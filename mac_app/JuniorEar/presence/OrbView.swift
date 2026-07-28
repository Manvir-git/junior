import AppKit
import QuartzCore
import SwiftUI

/// Backing layer for the orb. Repaints on demand; the renderer owns all animation state, so the layer
/// stays a dumb surface.
final class OrbLayer: CALayer {
    let renderer = OrbRenderer()
    var dt: CGFloat = 1.0 / 60

    override func draw(in ctx: CGContext) {
        renderer.render(in: ctx, size: bounds.size, dt: dt)
    }
}

/// The orb. Not a view that hides itself when idle — when Junior is dormant this stops entirely:
/// the display link is invalidated and nothing is scheduled. That is the whole point of `setRunning`.
final class OrbView: NSView {

    private let orb = OrbLayer()
    private var link: DisplayLink?
    private var lastFrame = CACurrentMediaTime()
    private var probeTimer: Timer?
    /// nil = sample the wall live (auto); true/false = the user forced dark/light via appearance.
    var forcedDark: Bool? = nil { didSet { if let f = forcedDark { renderer.dark = f } } }

    var renderer: OrbRenderer { orb.renderer }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer = orb
        orb.isOpaque = false
        orb.needsDisplayOnBoundsChange = true
        orb.contentsScale = window?.backingScaleFactor ?? 2
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) unavailable") }

    /// The orb never intercepts the cursor. Interaction lives on the chrome around it.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        orb.contentsScale = window?.backingScaleFactor ?? 2
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { setRunning(false) }
    }

    /// The `__orbSetRun` bridge: true while Junior is awake, false the moment he recedes.
    func setRunning(_ run: Bool) {
        if run {
            guard link == nil else { return }
            lastFrame = CACurrentMediaTime()
            link = DisplayLink(view: self) { [weak self] in self?.tick() }
            // Live backdrop probe — only while awake, so no 24/7 cost. ~3Hz; the wall is near-static.
            probeTimer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { [weak self] _ in self?.probe() }
            probe()
        } else {
            link?.invalidate(); link = nil
            probeTimer?.invalidate(); probeTimer = nil
        }
    }

    // The star is additive on dark walls, pigment on bright ones — flip it as the wall changes under it.
    private func probe() {
        if let f = forcedDark { renderer.dark = f; return }   // user pinned light/dark → don't sample
        guard let window = window else { return }
        let screen = window.convertToScreen(convert(bounds, to: nil))
        if let wall = BackdropProbe.sample(rect: screen, below: window) {
            renderer.dark = !wall.isLight
        }
    }

    var isRunning: Bool { link != nil }

    private var accum: CGFloat = 0
    private func tick() {
        let now = CACurrentMediaTime()
        accum += CGFloat(now - lastFrame)
        lastFrame = now
        // At rest, idle drift doesn't need full refresh — throttle to ~30fps so a 24/7-awake orb stays
        // light; active states (listening/thinking/speaking) render every frame.
        let minInterval: CGFloat = renderer.mood == .idle ? (1.0 / 30) : 0
        if accum < minInterval { return }
        orb.dt = accum
        accum = 0
        orb.setNeedsDisplay()
    }
}

// MARK: - Display link

/// `CADisplayLink` on macOS 14+, `CVDisplayLink` below it. Both deliver on the main thread.
final class DisplayLink {

    private var ca: Any?
    private var cv: CVDisplayLink?
    private let onFrame: () -> Void

    init(view: NSView, onFrame: @escaping () -> Void) {
        self.onFrame = onFrame
        if #available(macOS 14.0, *) {
            let l = view.displayLink(target: self, selector: #selector(fire))
            l.add(to: .main, forMode: .common)
            ca = l
        } else {
            var ref: CVDisplayLink?
            CVDisplayLinkCreateWithActiveCGDisplays(&ref)
            guard let ref else { return }
            CVDisplayLinkSetOutputHandler(ref) { _, _, _, _, _ in
                DispatchQueue.main.async { onFrame() }
                return kCVReturnSuccess
            }
            CVDisplayLinkStart(ref)
            cv = ref
        }
    }

    @objc private func fire() { onFrame() }

    func invalidate() {
        if #available(macOS 14.0, *), let l = ca as? CADisplayLink { l.invalidate() }
        if let cv { CVDisplayLinkStop(cv) }
        ca = nil
        cv = nil
    }

    deinit { invalidate() }
}

// MARK: - SwiftUI

/// The orb plus its adaptive sheet, sized and centred together.
///
///     JuniorOrb(size: 96, mode: model.mode, level: model.level, running: model.awake)
///
struct JuniorOrb: View {
    var size: CGFloat
    var mode: Mode
    var level: Double
    var running: Bool
    var ink: SheetAdaptor.Ink = .auto

    var body: some View {
        ZStack {
            CapturedOrbSheet(size: size, running: running)
                .frame(width: size * 1.06, height: size * 1.06)
            OrbSurface(size: size, mode: mode, level: level, running: running, ink: ink)
                .frame(width: size, height: size)
        }
        .allowsHitTesting(false)
    }
}

struct OrbSurface: NSViewRepresentable {
    var size: CGFloat
    var mode: Mode
    var level: Double
    var running: Bool
    var ink: SheetAdaptor.Ink = .auto

    func makeNSView(context: Context) -> OrbView {
        let v = OrbView(frame: NSRect(x: 0, y: 0, width: size, height: size))
        v.forcedDark = forced(ink)
        v.setRunning(running)
        return v
    }

    func updateNSView(_ v: OrbView, context: Context) {
        v.renderer.mood = OrbRenderer.Mood(rawValue: mode.field.rawValue) ?? .idle
        v.renderer.level = CGFloat(level)
        v.renderer.usesLevel = true
        v.forcedDark = forced(ink)   // auto → live probe; light/dark → pinned
        if v.isRunning != running { v.setRunning(running) }
    }

    private func forced(_ ink: SheetAdaptor.Ink) -> Bool? {
        switch ink { case .light: return false; case .dark: return true; case .auto: return nil }
    }

    static func dismantleNSView(_ v: OrbView, coordinator: ()) { v.setRunning(false) }
}

/// The real capture-blur sheet behind the orb: captures the desktop below it, gaussian-blurs it, and
/// tints only as much as contrast needs — refreshed on a slow timer (AWAKE-ONLY, so no 24/7 cost) so it
/// tracks the live wall. This is the "transparent + blur that changes with the background".
struct CapturedOrbSheet: NSViewRepresentable {
    var size: CGFloat
    var running: Bool

    func makeNSView(context: Context) -> CapturedOrbSheetView {
        let v = CapturedOrbSheetView(frame: NSRect(x: 0, y: 0, width: size * 1.06, height: size * 1.06))
        context.coordinator.view = v
        context.coordinator.setRunning(running)
        return v
    }
    func updateNSView(_ v: CapturedOrbSheetView, context: Context) { context.coordinator.setRunning(running) }
    static func dismantleNSView(_ v: CapturedOrbSheetView, coordinator: Coordinator) { coordinator.setRunning(false) }
    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        weak var view: CapturedOrbSheetView?
        private var timer: Timer?
        func setRunning(_ run: Bool) {
            if run {
                guard timer == nil else { return }
                timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in self?.refresh() }
                DispatchQueue.main.async { [weak self] in self?.refresh() }
            } else { timer?.invalidate(); timer = nil }
        }
        private func refresh() {
            guard let v = view, let window = v.window, v.bounds.width > 1 else { return }
            let pad = v.blurRadius * 3
            let padded = v.bounds.insetBy(dx: -pad, dy: -pad)
            let screen = window.convertToScreen(v.convert(padded, to: nil))
            guard let img = BackdropProbe.capture(rect: screen, below: window) else { return }
            v.update(backdrop: img, padding: pad)
            if let wall = BackdropProbe.mean(of: img) {
                v.tintIsLight = wall.isLight
                v.tintAlpha = ContrastSolver.tintAlpha(over: wall, isLight: wall.isLight)
            }
        }
    }
}
