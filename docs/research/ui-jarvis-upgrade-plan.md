I have everything I need — including the crucial fact that Junior's orb is a **gold solar star**, not the cyan JARVIS cliché. Here is the deliverable.

---

# Junior Presence Layer — JARVIS Upgrade Plan

## 0. The one design fact that shapes everything

Your orb is **not** a cyan JARVIS orb — it's a **gold solar star** (`#ffd75e` core → `#ffdf90` ivory, `#e4b45a` amber accent), additive on dark walls, pigment on bright ones, with a solar palette across modes (`working` = `#6bd6f2`, `result` = `#66de8f`, `error` = `#f7554e`). Almost every "JARVIS orb" repo in the research is cyan. **Do not adopt their color** — port their *technique* (bloom, fresnel rim, fbm turbulence, audio reactivity, state→param tables) and keep your gold identity. This is your differentiator; the research is a parts bin, not a style guide.

Your architecture is already excellent for 24/7: `OrbView.setRunning(false)` invalidates the `DisplayLink` and every probe timer, idle throttles to 30fps, `PresenceModel.sleep()` cuts all pending work. **Every upgrade below preserves that dormancy contract** — the win from Metal is *lower active cost + real bloom*, not a change to the idle story.

---

## 1. Ranked upgrade list (highest JARVIS-feel first)

| # | Upgrade | What changes | Borrow from | Effort |
|---|---------|--------------|-------------|--------|
| **1** | **GPU solar core (bloom + fresnel rim + fbm corona)** | Move the orb's *core/corona/rim* off `CGContext` (CPU, 200 sprite draws + radial gradients/frame) onto a Metal `colorEffect`. Real inverse-distance bloom and a fresnel rim band that the CPU raster can't cheaply do. Gate with `TimelineView(.animation(paused: !running))` = same dormancy you have now. Keep gold; keep additive-on-dark / pigment-on-light via a `dark` uniform. | Fresnel/rim recipe `pow(clamp(1-dot(n,-rd),0,1),5)` — [inspirnathan pt.12](https://inspirnathan.com/posts/58-shadertoy-tutorial-part-12/); noise-displacement + fresnel GLSL — [aguscruiz/voiceorb `app.js`](https://github.com/aguscruiz/voiceorb/blob/main/app.js); SwiftUI shader wiring/perf model — [Inferno](https://github.com/twostraws/Inferno), [Jacob Bartlett](https://blog.jacobstechtavern.com/p/metal-in-swiftui-how-to-write-shaders) | **L** |
| **2** | **Audio-reactive turbulence + wake "transition energy"** | Route your existing `model.level` through an attack/release envelope (fast attack 0.5 / slow release 0.12) into the shader's turbulence + pulse; on `idle→listening/thinking` spike a decaying `burst` so the star *flares and re-forms* (you already do `burst=1; matT=0` in `OrbRenderer` — lift it to the shader). State→param table (reactivity/floor per mood) so `thinking` self-shimmers with no mic. | Per-state radius/speed/brightness tables + "transition energy" tumble — [ethanplusai/jarvis `orb.ts`](https://github.com/ethanplusai/jarvis/blob/main/frontend/src/orb.ts); RMS attack/release + `isActive` idle gate — the `MicLevel` pattern in the audio-render research (`vDSP_rmsqv`) | **M** |
| **3** | **Animated glass panel border (gold rim-light + breathing halo)** | Add a top-lit gradient rim stroke to `panelSheet()` (sells glass more than the blur does), and a breathing multi-layer gold halo that turns on **only** for live-attention surfaces (`asking`, `error`, streaming). Static rim = zero cost; halo runs a `TimelineView` that exists only while the panel does (panels vanish when dormant). | Apple-Intelligence multi-stroke breathing glow — [Livsy](https://livsycode.com/swiftui/an-apple-intelligence-style-glow-effect-in-swiftui/); reusable `.glow()` — [uvolchyk](https://uvolchyk.me/blog/making-things-glow-and-shine-with-swiftui); "invest in the border, not the surface" — [Klarity](https://www.klaritydisk.com/blog/building-liquid-glass-ui-macos) | **S–M** |
| 4 | **Panel glass tiering: `NSVisualEffectView .behindWindow` as default, capture-blur as fallback** | Your `CapturedPanelSheetView` captures + `CIGaussianBlur`s per refresh for *every panel*. For panels (not the orb sheet), a `.behindWindow` `.hudWindow` material live-samples the desktop on the GPU for free and never captures. Keep the capture path only where you need the exact `blur(30) saturate(.86)` look (the orb sheet). | [`.behindWindow` docs](https://developer.apple.com/documentation/appkit/nsvisualeffectview/blendingmode/behindwindow); material/blend reference — [tauri window-vibrancy](https://github.com/tauri-apps/window-vibrancy); bridge — [Alan Quatermain](https://alanquatermain.me/programming/swiftui/2019-11-18-VisualEffectView/) | M |
| 5 | **Streaming Answer + count-up hero figure + skeleton rows** | `Answer.figure` should **count up** to value (0.4s ease-out) on appear; rows fade/slide in staggered ~40ms at *final dimensions* (reserve height → no reflow). Never stream single numbers. Cuts perceived wait 55–70%. | [aiuxplayground streaming](https://aiuxplayground.com/pattern/streaming/); Perplexity restraint — [designmd](https://www.designmd.co/d/perplexity) | M |
| 6 | **Sparklines in `Answer.Row` (stroke-trim draw-in)** | Augment the 2px `% bar` with an optional single-accent sparkline that draws left→right via `.trim` animation — reads as an instrument trend, not a chatbot bar. | Raycast `Detail.Metadata` schema — [API](https://developers.raycast.com/api-reference/user-interface/detail) | S |
| 7 | **Media carousel: dominant-color art tint + peeking next card + focused scale** | Extract dominant color from `MediaItem.image` to tint the card bg (ties to your now-playing local-art work); show ~16px of the next card; de-focused cards at 0.94 scale + reduced opacity so "current" is obvious. | Raycast `Grid` — [API](https://developers.raycast.com/api-reference/user-interface/grid); GA carousel patterns — [rich responses](https://developers.google.com/assistant/df-asdk/rich-responses) | M |
| 8 | **Task list → hero current step + collapsed done + Stop control** | Promote the running `TaskRow` to a hero row (bigger, subtle accent pulse); collapse completed steps to a thin checked list above; add a visible **Stop** (table-stakes for anything running). One determinate ring, never a bare spinner. | Live Activities compact↔expanded — [WWDC23](https://developer.apple.com/videos/play/wwdc2023/10194/); Stop mandate — [aiuxplayground](https://aiuxplayground.com/pattern/streaming/) | M |
| 9 | **Notice toast → teaser that taps to expand into full card** | Toast carries one line + optional single action; tap expands into the `Answer`/`Card`. Announce via a **polite** live region (start/complete), not per-token. Live-value notices become a mini live-activity rather than re-firing toasts. | Apple Snippets result-vs-confirmation — [HIG](https://developer.apple.com/design/human-interface-guidelines/snippets) | S–M |
| 10 | **Wake edge-bloom moment (`.wake` 400ms flash)** | On `.wake`, bloom a gold `MeshGradient` in from the nearest screen edge behind the orb — the "I heard you" tell — then settle. macOS 14+. | [metasidd/Prototype-Siri-Screen-Animation](https://github.com/metasidd/Prototype-Siri-Screen-Animation) | M |
| 11 | **Optional CRT/scanline texture on `trace`/dev panels only** | Faint interlace on the dev/trace surfaces for the "JARVIS screen" read; a one-shot glitch on `error`. Keep it **off** the premium answer surfaces — overused it cheapens them. | [Inferno Interlace](https://github.com/twostraws/Inferno); [SwiftUIShaders `bcsGlitch`](https://github.com/krispuckett/SwiftUIShaders) | S |
| 12 | **CAEmitterLayer ember accent on `speaking`** | Optional GPU-cheap sparks rising off the star while speaking. Accent layer only, not the orb. | [NSHipster CAEmitterLayer](https://nshipster.com/caemitterlayer/) | S |

**Do the top 3 first** — they carry ~80% of the "this feels like JARVIS" jump and #1 also *reduces* your 24/7-active CPU.

---

## 2. Top 3 — ready-to-adapt code

All three respect dormancy: nothing animates while `running == false` / the surface is absent.

### Upgrade 1 + 2 (shared) — Metal solar-orb shader + audio-reactive driver

The shader reproduces your gold star on the GPU: bright core, inverse-distance corona bloom, fresnel rim band, fbm-perturbed boundary that **breathes out** on sound, plus a wake ring. `dark` switches additive-glow ↔ bronze pigment exactly like your `OrbRenderer.rebuildPalette()` logic.

**`JuniorEar/presence/Orb.metal`** (new file — add to the target's compile sources):

```metal
#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

static float hash21(float2 p) {
    p = fract(p * float2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}
static float vnoise(float2 p) {
    float2 i = floor(p), f = fract(p);
    float2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i), b = hash21(i + float2(1, 0));
    float c = hash21(i + float2(0, 1)), d = hash21(i + float2(1, 1));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
static float fbm(float2 p) {
    float v = 0.0, amp = 0.5;
    for (int i = 0; i < 5; i++) { v += amp * vnoise(p); p *= 2.0; amp *= 0.5; }
    return v;
}

// Junior's solar star. accent = gold (#ffd75e) from Swift; dark = 1 additive / 0 pigment.
// level = smoothed audio envelope 0..1; burst = decaying wake/transition energy 0..1.
[[ stitchable ]]
half4 solarOrb(float2 pos, half4 cur,
               float2 size, float time, float level, float burst, half4 accent, float dark) {
    float2 uv  = (pos - 0.5 * size) / min(size.x, size.y);
    float dist = length(uv);
    float ang  = atan2(uv.y, uv.x);

    // Breathe OUT on sound (matches your renderer's `contract`/`bright`), tumble on burst.
    float base   = 0.26;
    float pulse  = level * 0.05 + burst * 0.06;
    float turb   = fbm(float2(ang * 2.0 + time * 0.15, time * 0.5)) - 0.5;
    float radius = base + pulse + turb * (0.03 + level * 0.06);

    float edge = 0.015 + level * 0.02;
    float core = smoothstep(radius + edge, radius - edge, dist);            // soft core

    float glow = pow(clamp(radius / (dist + 1e-3), 0.0, 1.0), 2.0)          // corona bloom
               * (0.45 + level * 0.9 + burst);

    float rim  = smoothstep(radius - 0.05, radius, dist)                    // fresnel-style band
               * smoothstep(radius + 0.05, radius, dist);

    float ringR = base + burst * 0.9;                                       // wake ring
    float ring  = smoothstep(0.012, 0.0, abs(dist - ringR)) * burst * 0.8;

    half3 gold = accent.rgb;
    half3 hot  = mix(gold, half3(1.0, 0.86, 0.48), 0.5h);                   // hottest = light gold, never white

    half3 col; float alpha;
    if (dark > 0.5) {
        col   = mix(gold, hot, half(core));
        col  += half3(rim)  * hot  * half(1.0 + level);
        col  += half3(glow) * gold * 0.5h;
        col  += half3(ring) * hot;
        alpha = clamp(core + glow * 0.75 + rim + ring, 0.0, 1.0);
    } else {
        // Bright wall: pigment toward bronze instead of adding light (your rebuildPalette rule).
        half3 bronze = mix(gold, half3(0.33, 0.19, 0.02), 0.55h);
        col   = bronze * half(core + rim * 0.6);
        alpha = clamp(core + rim * 0.5, 0.0, 1.0);
    }
    return half4(col * half(alpha), half(alpha));                           // premultiplied
}
```

**`JuniorEar/presence/OrbDrive.swift`** (new — Upgrade 2, the audio-reactive turbulence + transition-energy hook):

```swift
import QuartzCore

/// Bridges `model.level` (mic while listening, TTS while speaking) into the shader's
/// `level`/`burst` uniforms. Attack/release smoothing + a decaying wake flare, plus a
/// state→param table so `thinking` shimmers with no external level. Not @Published — the
/// TimelineView already re-renders every frame; we just read `env`/`burst` at draw time.
final class OrbDrive: ObservableObject {
    private(set) var env: Float = 0        // smoothed audio → turbulence + pulse
    private(set) var burst: Float = 0      // transition energy, decays to 0

    private var last = CACurrentMediaTime()
    private var mood: Mode = .idle

    private struct Params { var reactivity: Float; var floor: Float }
    private func params(_ m: Mode) -> Params {
        switch m.field {
        case .listening: return .init(reactivity: 1.0,  floor: 0.06)
        case .thinking:  return .init(reactivity: 0.35, floor: 0.22)   // self-driven
        case .error:     return .init(reactivity: 0.0,  floor: 0.0)
        case .idle:      return .init(reactivity: 0.0,  floor: 0.02)
        }
    }

    /// Call once at the top of each TimelineView tick.
    func tick(now: Date, rawLevel: Float, mood newMood: Mode) {
        if newMood != mood {
            // Coming out of rest flares — same trigger as OrbRenderer's `burst = 1; matT = 0`.
            if mood.field == .idle && (newMood.field == .listening || newMood.field == .thinking) {
                burst = 1
            }
            mood = newMood
        }

        let t  = now.timeIntervalSinceReferenceDate
        let cm = CACurrentMediaTime()
        let dt = Float(min(0.05, max(0, cm - last)))
        last = cm

        let p = params(mood)
        let drive: Float = mood.field == .thinking
            ? p.floor + 0.12 * (0.5 + 0.5 * sinf(Float(t) * 1.7))          // improvise a shimmer
            : max(p.floor, min(1, rawLevel * 2.4 * p.reactivity))

        let a: Float = drive > env ? 0.5 : 0.12                            // fast attack, slow release
        env  += (drive - env) * a
        burst *= powf(0.90, dt * 60)                                       // frame-rate-independent decay
    }
}
```

**`JuniorEar/presence/MetalOrbView.swift`** (new — the dormancy-safe SwiftUI host; drop it into `JuniorOrb`'s `ZStack` in place of `OrbSurface`, or A/B behind an `Appearance` flag). Requires macOS 14+ (you already branch on that in `DisplayLink`):

```swift
import SwiftUI

/// GPU solar orb. When `running == false` the TimelineView is paused → SwiftUI schedules
/// zero redraws → ~0% GPU/CPU. Same dormancy guarantee as OrbView.setRunning(false).
struct MetalOrbView: View {
    var size: CGFloat
    var mode: Mode
    var level: Double
    var running: Bool
    var dark: Bool                 // wire from OrbView's BackdropProbe (renderer.dark)
    var accent: Color = Color(nsColor: NSColor(hex: "#ffd75e"))

    @StateObject private var drive = OrbDrive()
    private let start = Date()

    var body: some View {
        TimelineView(.animation(minimumInterval: mode.field == .idle ? 1.0/30 : 1.0/60,
                                paused: !running)) { tl in
            let _ = drive.tick(now: tl.date, rawLevel: Float(level), mood: mode)
            let t = Float(tl.date.timeIntervalSince(start))
            // colorEffect runs over the view bounds only (140px² is trivial on Apple Silicon).
            Rectangle()
                .fill(.black.opacity(0.0001))
                .visualEffect { content, proxy in
                    content.colorEffect(
                        ShaderLibrary.solarOrb(
                            .float2(proxy.size),
                            .float(t),
                            .float(drive.env),
                            .float(drive.burst),
                            .color(accent),
                            .float(dark ? 1 : 0)))
                }
        }
        .frame(width: size, height: size)
        .allowsHitTesting(false)
    }
}
```

Notes for adapting into your tree:
- **Keep the particles if you love them:** the star's *identity* is the 200-particle shell. Cheapest high-impact move is to render **core + corona + rim on the GPU (this shader) and keep the CPU particle pass on top** — you delete the expensive per-frame radial heart/halo gradients from `OrbRenderer` and let the shader do bloom. Or go all-GPU and retire the CPU raster; your call on how attached you are to the discrete shell dots.
- Drive `dark` from your existing `BackdropProbe` (`OrbView.probe()` already sets `renderer.dark`); pass the current `Mode.accent(onLight:)` as `accent` so per-mode hues (working cyan, result green, error red) flow through unchanged.
- If you'd rather keep your bespoke `DisplayLink`/`CAMetalLayer` for multi-pass control later, the escalation path is a demand-driven `CAMetalLayer` (`isPaused = true`, present only from the throttled frame callback) — same dormancy, more code. Start with the SwiftUI path above.

### Upgrade 3 — Animated gold glass border for `panelSheet()`

Static top-lit rim (zero cost, always on) + a breathing gold halo that only runs for live-attention surfaces. Uses your `Palette`.

**`JuniorEar/presence/GoldRim.swift`** (new):

```swift
import SwiftUI

/// The border does most of the "glass + JARVIS" work. Static rim = free. The breathing
/// halo only animates when `active` (asking / error / streaming) — and panels only exist
/// while awake, so nothing here runs against a dormant layer.
struct GoldRim: View {
    var palette: Palette = .dark
    var active: Bool = false
    var cornerRadius: CGFloat = 16

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        ZStack {
            // Top-lit rim: bright at the top edge, fading down — reads as light catching glass.
            shape.strokeBorder(
                LinearGradient(colors: [palette.accent.opacity(0.55), palette.hair, .clear],
                               startPoint: .top, endPoint: .bottom),
                lineWidth: 1)

            if active {
                TimelineView(.animation(paused: !active)) { tl in
                    let p = (sin(tl.date.timeIntervalSinceReferenceDate * 1.6) + 1) / 2   // breathe
                    ZStack {
                        ForEach(0..<3, id: \.self) { i in
                            shape.strokeBorder(palette.accent.opacity(0.45 - Double(i) * 0.12),
                                               lineWidth: CGFloat(2 + i * 3))
                                .blur(radius: CGFloat(2 + i * 5))
                        }
                    }
                    .opacity(0.35 + 0.65 * p)
                }
            }
        }
        .allowsHitTesting(false)
    }
}

extension View {
    /// Add to any panel. `active` lights the breathing halo for surfaces that need a reply.
    func goldRim(_ palette: Palette, active: Bool = false, cornerRadius: CGFloat = 16) -> some View {
        overlay(GoldRim(palette: palette, active: active, cornerRadius: cornerRadius))
    }
}
```

Wire into your existing `panelSheet()` composition — e.g. give `CardView`/`AnswerView` the rim, and pass `active` for the surfaces that await a decision:

```swift
// CardView.body — a question that needs the user's call breathes; a receipt doesn't.
.panelSheet()
.goldRim(palette, active: !card.choices.isEmpty)

// AnswerView.body — breathe while streaming in, then settle.
.panelSheet()
.goldRim(palette, active: /* isStreaming */ false)
```

---

## 3. JARVIS aesthetic direction (so every surface is one system)

**Identity — solar, not cyan.** Junior is a gold star, warm and alive, not a cold sci-fi HUD. That warmth *is* the brand. Cyan/green/red are **state accents only**, never the resting color.

**Palette (one accent per surface, semantic):**
- Core / resting accent: gold `#ffd75e` → ivory `#ffdf90`; hottest point light-gold, **never white**.
- Surface accent (dark): amber `#e4b45a`; (light): bronze `#a16207` — same hue, value drops so the star keeps weight on a bright wall.
- State hues (already in `Mode.accent`): working cyan `#6bd6f2`, result green `#66de8f`, asking sand `#efe7d6`, error red `#f7554e`, muted `#878794`.
- Ink `#f5f4f9` / muted `#adacb8` / `#878794`; hairlines at 10% opacity. Canvas stays your captured-blur glass — dark, translucent, adaptive.

**Glow language:** additive light on dark walls, pigment on bright walls (your existing rule — keep it, it's rare and correct). Bloom is **inverse-distance corona + a thin fresnel rim**, not a big soft halo. Invest in the *rim* on panels (gradient stroke, bright top → subtle) over surface fills; shadows small-radius, low-opacity. One accent glow per surface — a second chromatic glow breaks the restraint.

**Motion language:**
- **Breathe *out* on sound**, never in (your renderer already does this — the shader inherits it).
- Springs everywhere: `response 0.30–0.40, damping 0.80` (you already use `0.34/0.82` on `awake`).
- **Wake = flare + re-form**: burst ring + turbulence spike that settles (your `burst=1; matT=0`, now in the shader's `burst`).
- Numbers **count up** to value; sparklines **draw** left→right via `.trim`; rows enter **staggered ~40ms**; completed task steps check in with a quick spring.
- Halos breathe **only** when a surface awaits the user (asking/error/streaming). Ambient ≠ animated.

**Typography & hierarchy (Perplexity discipline):** two weights (regular + medium), never bold-for-hierarchy; monospace all-caps eyebrows (you have `Eyebrow`); hero figure 34–48pt; hierarchy from color + space, not weight; group with hairline separators, not boxes-in-boxes. The target read is **instrument gauge, not chatbot** — one glanceable hero fact per panel, everything else secondary.

**North star:** the whole layer should feel like a single warm gold intelligence that flares awake, breathes with your voice, and settles to nothing when you're done — the panels are its readouts, all lit by the same gold rim-light, all speaking the same restrained instrument language.

---

**Files touched / added:** new `Orb.metal`, `OrbDrive.swift`, `MetalOrbView.swift`, `GoldRim.swift` under `/Users/manvirsingh/Documents/junior/mac_app/JuniorEar/presence/`; integration points are `OrbView.swift` (`JuniorOrb` ZStack, `renderer.dark` → `dark` uniform), `Panels.swift` (`.goldRim()` on `CardView`/`AnswerView`), and optionally retiring the CPU heart/halo pass in `OrbRenderer.swift` once the shader core lands.