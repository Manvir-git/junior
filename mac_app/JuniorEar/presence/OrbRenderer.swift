import AppKit

/// Port of `ambient-field.js` in `mode: 'orb'`.
///
/// In that mode the screen-wide drifting pool is empty (`POOL = 0`) and every particle belongs to the
/// star's own shell — so the whole drift/wrap/trail subsystem the mobile field needs is absent here.
/// What remains is the star: 200 shell particles on a rotating tilted sphere, the heart, the wake
/// burst, and the thinking wave. Constant names are kept from the source so the two can be diffed.
final class OrbRenderer {

    enum Mood: String { case idle, listening, thinking, error }

    // MARK: Inputs

    var mood: Mood = .idle {
        didSet {
            guard mood != oldValue else { return }
            // Coming out of rest is the only transition that flares: wake is a burst, and the star
            // re-forms from a point (matT) rather than snapping into existence.
            if oldValue == .idle, mood == .listening || mood == .thinking { burst = 1; matT = 0 }
        }
    }

    /// Dark surfaces get additive light; bright surfaces get pigment, because additive paint on white
    /// can only tint toward white and the gold would vanish.
    var dark = true { didSet { if dark != oldValue { rebuildPalette(); sprites.removeAll() } } }

    /// Live mic (listening) or TTS (speaking) level, 0…1. Junior breathes *out* on sound.
    var level: CGFloat = 0
    /// When false the renderer improvises a speech cadence instead of using `level`.
    var usesLevel = false
    /// Parallax in −1…1. Zero for a menu-bar orb; wire to the cursor for a full-screen one.
    var pointer: CGPoint = .zero

    var colourA = NSColor(hex: "#ffd75e")   // gold
    var colourB = NSColor(hex: "#ffdf90")   // ivory

    // MARK: Constants

    private let F: CGFloat = 380     // perspective focal length
    private let ON = 200             // particle count
    private let TX: CGFloat = 0.92   // base tilt of the orbital plane

    // MARK: Particles

    private struct Star {
        var px, py, pz: CGFloat
        var kind: Int
        var rad: CGFloat
        var seed, r, tw, ph, sc: CGFloat
        var fall: CGFloat
        var w1, w2, w3: CGFloat
    }

    private var stars: [Star] = []
    private var builtFor: CGFloat = 0    // glow radius the pool was built against

    // MARK: Animation state

    private var t: CGFloat = 0
    private var weights: [Mood: CGFloat] = [.idle: 1, .listening: 0, .thinking: 0, .error: 0]
    private var burst: CGFloat = 0
    private var impact: CGFloat = 0
    private var waveT: CGFloat = 10
    private var deadT: CGFloat = 0
    private var matT: CGFloat = 10
    private var gph: CGFloat = 0
    private var venv: CGFloat = 0, vTarget: CGFloat = 0, vTimer: CGFloat = 0
    private var pgx: CGFloat = 0, pgy: CGFloat = 0

    private var colA: [CGFloat] = []
    private var colB: [CGFloat] = []
    private var highlight: [CGFloat] = []
    private let errRed: [CGFloat] = [247, 85, 78]
    private let deadRed: [CGFloat] = [138, 54, 48]

    private var sprites: [Int: CGImage] = [:]

    init() { rebuildPalette() }

    private func rebuildPalette() {
        colA = colourA.rgb255
        colB = colourB.rgb255
        if !dark {
            // Gold is a light colour — on cream it has no value contrast and the star reads empty.
            // Drop the palette toward bronze. Hue is unchanged; only value moves.
            colA = mix(colA, [84, 48, 4], 0.55)
            colB = mix(colB, [84, 48, 4], 0.55)
        }
        // The hottest point is a light gold, never white — Junior's star is gold all the way in.
        highlight = dark ? [255, 219, 122] : mix(colA, [0, 0, 0], 0.14)
    }

    // MARK: Pool

    private func build(glowRadius GR: CGFloat) {
        guard abs(GR - builtFor) > 0.5 || stars.isEmpty else { return }
        builtFor = GR
        let CR = GR * 0.62
        stars = (0 ..< ON).map { i in
            var x: CGFloat = 0, y: CGFloat = 0, z: CGFloat = 0, m: CGFloat = 0
            repeat {
                x = .random(in: -1 ... 1); y = .random(in: -1 ... 1); z = .random(in: -1 ... 1)
                m = x * x + y * y + z * z
            } while m > 1 || m < 0.02
            let n = sqrt(m)
            // 86 of them sit on the outer shell; the rest fill the volume, weighted outward.
            let shellR: CGFloat = i < 86
                ? 0.90 + 0.10 * .random(in: 0 ... 1)
                : 0.10 + 0.80 * pow(.random(in: 0 ... 1), 1.25)
            let px = (x / n) * CR * shellR, py = (y / n) * CR * shellR, pz = (z / n) * CR * shellR
            return Star(px: px, py: py, pz: pz, kind: 0,
                        rad: sqrt(px * px + py * py + pz * pz),
                        seed: .random(in: 0 ... 1),
                        r: 0.78 * (0.8 + CGFloat(i % 3) * 0.35),
                        tw: 1 + .random(in: 0 ... 3),
                        ph: .random(in: 0 ... 6.283),
                        sc: .random(in: 0 ... 1),
                        fall: 0,
                        w1: 0.5 + .random(in: 0 ... 0.7),
                        w2: 0.4 + .random(in: 0 ... 0.6),
                        w3: 0.3 + .random(in: 0 ... 0.5))
        }
    }

    // MARK: Render

    /// Draw one frame. `dt` is clamped the way the source clamps it, so a stalled frame cannot
    /// teleport the star.
    func render(in ctx: CGContext, size: CGSize, dt rawDT: CGFloat) {
        let w = size.width, h = size.height
        guard w > 1, h > 1 else { return }

        let dt = min(0.05, max(0, rawDT))
        t += dt

        // CSS canvas origin is top-left; CoreGraphics is bottom-left. Flip once so the port stays literal.
        ctx.saveGState()
        ctx.translateBy(x: 0, y: h)
        ctx.scaleBy(x: 1, y: -1)

        let GR = min(w, h) * 0.35
        let CR = GR * 0.62
        build(glowRadius: GR)

        let cx = w / 2, cy = h / 2

        burst *= 0.93
        impact *= 0.94
        deadT = mood == .error ? min(8, deadT + dt) : deadT * 0.94
        matT += dt
        let matE = 1 - pow(1 - min(1, matT * 1.5), 3)
        let matScale = 0.12 + 0.88 * matE

        // Breathe to the real level when the host supplies one; otherwise improvise speech cadence.
        if usesLevel {
            vTarget = min(1, level * 2.4)
        } else {
            vTimer -= dt
            if vTimer <= 0 {
                vTimer = 0.08 + .random(in: 0 ... 0.18)
                vTarget = CGFloat.random(in: 0 ... 1) < 0.3 ? 0.05 : pow(.random(in: 0 ... 1), 0.6)
            }
        }
        venv += (vTarget - venv) * min(1, dt * 10)
        pgx += (pointer.x * 6 - pgx) * 0.04
        pgy += (pointer.y * 6 - pgy) * 0.04

        for m in [Mood.idle, .listening, .thinking, .error] {
            weights[m, default: 0] += ((mood == m ? 1 : 0) - weights[m, default: 0]) * 0.075
        }
        let wIdle = weights[.idle]!, wListen = weights[.listening]!
        let wThink = weights[.thinking]!, wErr = weights[.error]!
        _ = wIdle

        ctx.setBlendMode(dark ? .plusLighter : .normal)

        let dead = wErr, alive = 1 - dead
        let orbCol = mix(mix(colA, colB, 0.5), deadRed, dead)
        let stut = 1 - dead * 0.92
        let omega = 0.22 * (1 + wThink * 1.6 + burst * 3) * (1 - wListen * 0.3) * stut
        gph += omega * dt

        // Breathe OUT with the voice, not in.
        let contract = 1 + wListen * (0.04 + venv * 0.14) + burst * 0.10
        let bright = (0.4 + alive * 0.6) * (1 + wListen * (0.20 + venv * 0.30) + burst * 0.8) * 1.2

        let tx = TX + 0.10 * sin(t * 0.09)
        let cosTX = cos(tx), sinTX = sin(tx)
        let cg1 = cos(gph), sg1 = sin(gph)

        func project(_ px: CGFloat, _ py: CGFloat, _ pz: CGFloat) -> (CGFloat, CGFloat, CGFloat, CGFloat) {
            let x1 = px * cg1 - py * sg1
            let y1 = px * sg1 + py * cg1
            let y2 = y1 * cosTX - pz * sinTX
            let z2 = y1 * sinTX + pz * cosTX
            let persp = F / (F - z2)
            return (cx + x1 * persp, cy + y2 * persp, z2, persp)
        }

        waveT += dt
        if wThink > 0.8, waveT > 1.9 { waveT = 0; impact = min(1, impact + 0.45) }
        let wavePh = min(1, waveT * 0.8)
        let waveR = wavePh * GR * 1.35
        let waveA = wThink * (1 - wavePh)

        // MARK: Heart

        let breath = 1 + (0.038 * sin(t * 0.9) + impact * 0.075 + venv * 0.07 * wListen) * alive
        let hb = fmod(t, 3.4)
        let thump = exp(-pow(hb * 7, 2)) * 0.8 + exp(-pow((hb - 0.5) * 7, 2)) * 0.5
        let flick = 1 - dead * (0.62 - thump * 0.45)
        let decay = min(1, deadT / 6)
        let heart = mix(orbCol, highlight, 0.75)
        let ox3 = pgx * 0.3, oy3 = pgy * 0.3
        let hc = CGPoint(x: cx + ox3, y: cy + oy3)

        if dark {
            // Core only. No halo — dark ground, core, particles, nothing else.
            let a0 = min(1, 0.95 * bright * flick * (1 + waveA * 0.4 + impact * 0.5 + venv * 0.55 * wListen))
            radial(ctx, at: hc, radius: CR * 0.6 * breath, stops: [
                (0.00, rgba(heart, a0)),
                (0.35, rgba(heart, min(1, 0.34 * bright * flick))),
                (1.00, rgba(heart, 0)),
            ])
        } else {
            // On a bright wall the heart is pigment, and it uses a clean amber rather than the derived
            // colour — deepening the palette desaturates toward grey-brown and paints a smudge.
            let heartL: [CGFloat] = [152, 97, 10]
            let cA = min(1, 0.98 * bright * flick * (1 + waveA * 0.3 + impact * 0.4 + venv * 0.4 * wListen))
            radial(ctx, at: hc, radius: CR * 0.30 * breath, stops: [
                (0.00, rgba(heartL, cA)),
                (0.50, rgba(heartL, cA * 0.8)),
                (0.82, rgba(heartL, cA * 0.26)),
                (1.00, rgba(heartL, 0)),
            ])
            if waveA > 0.02 {
                ctx.setStrokeColor(rgba(mix(colA, colB, 0.5), waveA * 0.5))
                ctx.setLineWidth(2)
                ctx.strokeEllipse(in: CGRect(x: hc.x - (GR * 0.5 + waveR), y: hc.y - (GR * 0.5 + waveR),
                                             width: (GR * 0.5 + waveR) * 2, height: (GR * 0.5 + waveR) * 2))
            }
        }

        // MARK: Particles

        struct Dot { var x, y, pr: CGFloat; var col: [CGFloat]; var inten: CGFloat; var z: CGFloat }
        var dots: [Dot] = []
        dots.reserveCapacity(stars.count)

        for i in stars.indices {
            var s = stars[i]
            let loosen = (1 + dead * decay * (0.4 + 0.5 * s.sc)) * contract * matScale * breath
            let swim: CGFloat = 0.4 * alive
            let ox = sin(t * s.w1 + s.ph) * swim
            let oy = sin(t * s.w2 + s.ph * 1.7) * swim
            let oz = sin(t * s.w3 + s.ph * 2.3) * swim
            let (sx, sy, z2, persp) = project(s.px * loosen + ox, s.py * loosen + oy, s.pz * loosen + oz)

            // Error: the star comes apart and the pieces drift down.
            if dead > 0.5, s.sc > 0.8, deadT > 1.2 { s.fall += dt * (2 + s.sc * 3) * decay }
            else { s.fall *= 0.96 }
            if s.fall > 70 { s.fall = dead > 0.5 ? 0.01 : 0 }
            stars[i] = s

            let droop = (dead * decay * (6 + 14 * s.sc) + dead * 2 * sin(t * 0.3 + s.ph)) * (GR / 72)
            let sway = sin(t * 0.7 + s.ph * 3) * min(7, s.fall * 0.12)
            let dn = max(0, min(1, (z2 / GR + 1) / 2))
            let twk = dark ? 0.72 + 0.28 * sin(t * s.tw * (1 - dead * 0.8) + s.ph)
                           : 0.88 + 0.12 * sin(t * s.tw * (1 - dead * 0.8) + s.ph)

            let rn = min(1, s.rad / CR)
            var col = mix(colA, colB, min(1, rn * 0.85 + s.seed * 0.2))
            if rn < 0.4 {
                col = mix(col, dark ? [255, 206, 84] : [104, 60, 4], (1 - rn / 0.4) * 0.55)
            }
            col = mix(col, errRed, dead * 0.72)
            if !dark {
                // Fake a light source so the pigment dots have form instead of reading flat.
                let lit = ((cx - sx) + (cy - sy)) / (GR * 2)
                let sh = max(-0.35, min(0.4, lit + (dn - 0.5) * 0.3))
                col = sh >= 0 ? mix(col, [228, 180, 90], sh) : mix(col, [62, 34, 2], -sh)
            }

            let base: CGFloat = dark ? 0.97 : 0.99
            var inten = min(1, base * twk * bright * (dark ? 0.35 + 0.65 * dn : 0.82 + 0.18 * dn))
            let flare = waveA * exp(-pow(s.rad * loosen - waveR, 2) / 160)
            inten = min(1, inten * (1 + flare * 1.6))
            inten *= max(0, 1 - s.fall / 65)
            inten *= 0.55 + 0.45 * flick
            inten *= 0.25 + 0.75 * matE

            dots.append(Dot(x: sx + sway + pgx * 0.3,
                            y: sy + droop + s.fall * (GR / 72) + pgy * 0.3,
                            pr: s.r * persp * (0.8 + 0.4 * dn) * (1 + flare * 0.5) * (dark ? 1 : 1.35),
                            col: col, inten: inten, z: z2))
        }

        dots.sort { $0.z < $1.z }
        for d in dots { paint(ctx, d.x, d.y, d.pr, d.col, d.inten) }

        // MARK: Wake ring

        if burst > 0.02 {
            let rr = GR + (1 - burst) * min(w, h) * 0.24 * 2.4
            ctx.setStrokeColor(rgba(mix(orbCol, [255, 255, 255], 0.4), burst * 0.55))
            ctx.setLineWidth(2 + burst * 2)
            ctx.strokeEllipse(in: CGRect(x: cx - rr, y: cy - rr, width: rr * 2, height: rr * 2))
        }

        ctx.restoreGState()
    }

    // MARK: Painting

    private func paint(_ ctx: CGContext, _ x: CGFloat, _ y: CGFloat,
                       _ pr: CGFloat, _ col: [CGFloat], _ inten: CGFloat) {
        guard inten > 0.01 else { return }

        // A dark rim under each dot separates the star from a dark tile. On a bright wall it paints a
        // muddy ring around every particle, so it is dark-only.
        if dark {
            let rr = pr * 1.9
            ctx.setBlendMode(.normal)
            let k = min(1, inten * 1.5)
            radial(ctx, at: CGPoint(x: x, y: y), radius: rr, stops: [
                (0.00, rgba([5, 4, 10], 0.92 * k)),
                (0.55, rgba([5, 4, 10], 0.55 * k)),
                (1.00, rgba([5, 4, 10], 0)),
            ])
            ctx.setBlendMode(.plusLighter)
        }

        let R2 = pr * 2.2
        ctx.saveGState()
        ctx.setAlpha(min(1, inten))
        ctx.draw(sprite(col), in: CGRect(x: x - R2, y: y - R2, width: R2 * 2, height: R2 * 2))
        ctx.restoreGState()

        // Pigment dot. On a bright wall this IS the particle (the soft sprite only tints it);
        // additively on dark it is the hot centre of the glow.
        let r = pr * (dark ? 1.15 : 1.3)
        ctx.setFillColor(rgba(col, min(1, inten * (dark ? 1.15 : 1.75))))
        ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
    }

    /// One 64pt soft sprite per quantised colour — a few dozen images serve all 200 particles.
    private func sprite(_ col: [CGFloat]) -> CGImage {
        let q = (Int(col[0]) & 0xF0) | ((Int(col[1]) & 0xF0) << 4) | ((Int(col[2]) & 0xF0) << 8)
        if let s = sprites[q] { return s }
        let n = 64
        let ctx = CGContext(data: nil, width: n, height: n, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        radial(ctx, at: CGPoint(x: 32, y: 32), radius: 32, stops: [
            (0.00, rgba(col, 0.40)),
            (0.45, rgba(col, 0.16)),
            (1.00, rgba(col, 0)),
        ])
        let img = ctx.makeImage()!
        sprites[q] = img
        return img
    }

    private func radial(_ ctx: CGContext, at p: CGPoint, radius: CGFloat,
                        stops: [(CGFloat, CGColor)]) {
        guard radius > 0,
              let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                 colors: stops.map { $0.1 } as CFArray,
                                 locations: stops.map { $0.0 }) else { return }
        ctx.drawRadialGradient(g, startCenter: p, startRadius: 0,
                               endCenter: p, endRadius: radius, options: [])
    }

    // MARK: Colour maths

    private func mix(_ a: [CGFloat], _ b: [CGFloat], _ k: CGFloat) -> [CGFloat] {
        [0, 1, 2].map { (a[$0] + (b[$0] - a[$0]) * k).rounded() }
    }

    private func rgba(_ c: [CGFloat], _ a: CGFloat) -> CGColor {
        CGColor(red: c[0] / 255, green: c[1] / 255, blue: c[2] / 255, alpha: max(0, min(1, a)))
    }
}
