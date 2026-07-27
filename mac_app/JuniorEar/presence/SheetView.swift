import AppKit

// MARK: - Feather masks
//
// A sheet has no border and no shadow. What makes it read as "no edge" is the mask:
// fully opaque in the middle, ramped to nothing before it reaches its own bounds, so the
// blur dissolves into the wall instead of ending at a hard shape.

enum Feather {

    /// Radial ramp, `closest-side` semantics (radius = half the shorter dimension).
    /// Orb sheet stops: opaque to 38%, then .62 @ 64%, .18 @ 84%, clear @ 100%.
    static func radial(size: CGSize,
                       scale: CGFloat,
                       stops: [(location: CGFloat, alpha: CGFloat)]) -> CGImage? {
        guard let ctx = context(size: size, scale: scale) else { return nil }
        let w = CGFloat(ctx.width), h = CGFloat(ctx.height)

        // Lead with an opaque stop at 0 so the core stays solid up to the first location.
        var locations: [CGFloat] = [0]
        var colors: [CGColor] = [gray(1)]
        for s in stops { locations.append(s.location); colors.append(gray(s.alpha)) }

        guard let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                 colors: colors as CFArray,
                                 locations: locations) else { return nil }

        let c = CGPoint(x: w / 2, y: h / 2)
        ctx.drawRadialGradient(g, startCenter: c, startRadius: 0,
                               endCenter: c, endRadius: min(w, h) / 2, options: [])
        return ctx.makeImage()
    }

    /// Two independent linear ramps multiplied together — the equivalent of stacking two
    /// mask gradients with `mask-composite: intersect`. Feathers all four sides of a panel.
    /// Panel sheet: horizontal 9%/91%, vertical 22%/78%.
    static func axial(size: CGSize,
                      scale: CGFloat,
                      horizontal: [(location: CGFloat, alpha: CGFloat)],
                      vertical: [(location: CGFloat, alpha: CGFloat)]) -> CGImage? {
        guard let ctx = context(size: size, scale: scale) else { return nil }
        let w = CGFloat(ctx.width), h = CGFloat(ctx.height)
        let space = CGColorSpaceCreateDeviceRGB()
        let opts: CGGradientDrawingOptions = [.drawsBeforeStartLocation, .drawsAfterEndLocation]

        guard let hg = CGGradient(colorsSpace: space,
                                  colors: horizontal.map { gray($0.alpha) } as CFArray,
                                  locations: horizontal.map { $0.location }),
              let vg = CGGradient(colorsSpace: space,
                                  colors: vertical.map { gray($0.alpha) } as CFArray,
                                  locations: vertical.map { $0.location }) else { return nil }

        ctx.drawLinearGradient(hg, start: .zero, end: CGPoint(x: w, y: 0), options: opts)
        // destinationIn keeps only the overlap of the two alphas == intersect.
        ctx.setBlendMode(.destinationIn)
        // CG bitmaps are bottom-up, so "to bottom" runs from y = h down to y = 0.
        ctx.drawLinearGradient(vg, start: CGPoint(x: 0, y: h), end: .zero, options: opts)
        return ctx.makeImage()
    }

    private static func gray(_ alpha: CGFloat) -> CGColor {
        CGColor(red: 0, green: 0, blue: 0, alpha: alpha)
    }

    private static func context(size: CGSize, scale: CGFloat) -> CGContext? {
        let w = Int((size.width * scale).rounded()), h = Int((size.height * scale).rounded())
        guard w > 0, h > 0 else { return nil }
        return CGContext(data: nil, width: w, height: h,
                         bitsPerComponent: 8, bytesPerRow: 0,
                         space: CGColorSpaceCreateDeviceRGB(),
                         bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    }
}

// MARK: - Sheet

/// A transparent pane that blurs the desktop behind the window, feathers to nothing on every
/// side, and carries an optional tint that exists only when legibility demands it.
/// Never a border, never a shadow, never hit-tested.
class SheetView: NSView {

    private let blur = NSVisualEffectView()
    private let tint = CALayer()
    private let tintMask = CALayer()

    /// 0 means colourless — blur alone. Raised only by `ContrastSolver`.
    var tintAlpha: CGFloat = 0 { didSet { applyTint() } }

    /// Which body the tint mixes toward: white over a bright wall, near-black over a dark one.
    var tintIsLight: Bool = false { didSet { applyTint() } }

    init(material: NSVisualEffectView.Material = .hudWindow) {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = false

        blur.material = material
        blur.blendingMode = .behindWindow   // blur the desktop, not our own siblings
        blur.state = .active
        blur.autoresizingMask = [.width, .height]
        addSubview(blur)

        tint.actions = ["opacity": NSNull(), "backgroundColor": NSNull()]
        tintMask.contentsGravity = .resize
        tint.mask = tintMask
        layer?.addSublayer(tint)

        applyTint()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }

    /// pointer-events: none — clicks pass straight through to whatever is underneath.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        let scale = window?.backingScaleFactor ?? 2
        blur.frame = bounds
        tint.frame = bounds
        tintMask.frame = bounds
        tintMask.contentsScale = scale

        guard bounds.width > 0, bounds.height > 0,
              let mask = featherMask(size: bounds.size, scale: scale) else { return }
        // The effect view masks its own blur; the tint layer masks itself with the same ramp.
        blur.maskImage = NSImage(cgImage: mask, size: bounds.size)
        tintMask.contents = mask
    }

    /// Subclasses supply the alpha ramp that dissolves the pane into the wall.
    func featherMask(size: CGSize, scale: CGFloat) -> CGImage? { nil }

    private func applyTint() {
        tint.backgroundColor = (tintIsLight
            ? CGColor(red: 1, green: 1, blue: 1, alpha: 1)
            : CGColor(red: 8 / 255, green: 7 / 255, blue: 12 / 255, alpha: 1))
        tint.opacity = Float(max(0, min(1, tintAlpha)))
    }
}

// MARK: - Orb sheet

/// The pane behind the orb. Circular, 6% larger than the orb, centred on it.
final class OrbSheetView: SheetView {

    /// Matches `orbSize * 1.06` in the reference layer.
    static func size(forOrb orbSize: CGFloat) -> CGSize {
        let side = (orbSize * 1.06).rounded()
        return CGSize(width: side, height: side)
    }

    /// Centre the sheet on the orb's centre, in the orb's parent coordinate space.
    func center(on orbCenter: CGPoint, orbSize: CGFloat) {
        let s = Self.size(forOrb: orbSize)
        frame = CGRect(x: (orbCenter.x - s.width / 2).rounded(),
                       y: (orbCenter.y - s.height / 2).rounded(),
                       width: s.width, height: s.height)
    }

    override func featherMask(size: CGSize, scale: CGFloat) -> CGImage? {
        Feather.radial(size: size, scale: scale, stops: [
            (0.38, 1.00),
            (0.64, 0.62),
            (0.84, 0.18),
            (1.00, 0.00),
        ])
    }
}

// MARK: - Panel sheet

/// The pane behind a text panel (caption, answer card, task list). Extends past its content
/// so the ramp has room to fade out before it reaches the ink.
final class PanelSheetView: SheetView {

    /// Reference layer uses `inset: -20px -26px`.
    static let bleed = NSEdgeInsets(top: 20, left: 26, bottom: 20, right: 26)

    /// Frame this sheet around a panel's frame, in their shared parent coordinate space.
    func wrap(_ contentFrame: CGRect) {
        frame = contentFrame.insetBy(dx: -Self.bleed.left, dy: -Self.bleed.top).integral
    }

    override func featherMask(size: CGSize, scale: CGFloat) -> CGImage? {
        Feather.axial(size: size, scale: scale,
                      horizontal: [(0.00, 0), (0.09, 1), (0.91, 1), (1.00, 0)],
                      vertical:   [(0.00, 0), (0.22, 1), (0.78, 1), (1.00, 0)])
    }
}
