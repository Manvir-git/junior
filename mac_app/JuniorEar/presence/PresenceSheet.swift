import AppKit
import SwiftUI

// MARK: - Adaptor
//
// Owns the probe→solve→apply cycle for one sheet. Ask it to refresh when something moves;
// it never polls harder than `minimumInterval`.

final class SheetAdaptor {

    /// System-appearance override, matching the layer's `ink` setting.
    enum Ink { case auto, light, dark }

    var ink: Ink = .auto
    var minimumInterval: TimeInterval = 0.4

    private weak var window: NSWindow?
    private var lastRun: TimeInterval = 0
    private let apply: (CGFloat, Bool) -> Void

    /// - Parameter apply: receives `(tintAlpha, isLight)` — assign both onto your sheet view.
    init(window: NSWindow?, apply: @escaping (CGFloat, Bool) -> Void) {
        self.window = window
        self.apply = apply
    }

    /// `sheetFrame` is the sheet's frame in AppKit screen coordinates.
    func refresh(sheetFrame: NSRect, force: Bool = false) {
        let now = ProcessInfo.processInfo.systemUptime
        guard force || now - lastRun >= minimumInterval else { return }
        lastRun = now

        guard let window else { return }
        // No permission or no capture: blur only, ink from the system appearance.
        guard let wall = BackdropProbe.sample(rect: sheetFrame, below: window) else {
            apply(0, resolvedIsLight(for: .unknownDark))
            return
        }
        let isLight = resolvedIsLight(for: wall)
        apply(ContrastSolver.tintAlpha(over: wall, isLight: isLight), isLight)
    }

    private func resolvedIsLight(for wall: Backdrop) -> Bool {
        switch ink {
        case .light: return true
        case .dark: return false
        case .auto: return wall.isLight
        }
    }
}

// MARK: - Window
//
// The sheet only works if the window it lives in is genuinely transparent — an opaque window
// gives `.behindWindow` blending nothing to blur.

extension NSWindow {

    /// Configure a borderless, click-through overlay window for the presence layer.
    static func presenceOverlay(size: NSSize) -> NSWindow {
        let w = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                         styleMask: [.borderless],
                         backing: .buffered,
                         defer: false)
        w.isOpaque = false
        w.backgroundColor = .clear
        w.hasShadow = false
        w.level = .statusBar                 // above normal windows, below system alerts
        w.ignoresMouseEvents = true          // flip false while the orb is interactive
        w.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary]
        w.isMovableByWindowBackground = false
        w.contentView?.wantsLayer = true
        return w
    }
}

// MARK: - SwiftUI

/// Circular sheet sized to the orb. Place it under the orb in a `ZStack`.
///
///     ZStack {
///         OrbSheet(orbSize: 100)
///             .frame(width: 106, height: 106)   // OrbSheetView.size(forOrb:)
///         OrbView()
///     }
///
struct OrbSheet: NSViewRepresentable {

    var orbSize: CGFloat
    var ink: SheetAdaptor.Ink = .auto

    final class Coordinator {
        var adaptor: SheetAdaptor?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> OrbSheetView {
        let view = OrbSheetView()
        view.frame = NSRect(origin: .zero, size: OrbSheetView.size(forOrb: orbSize))
        return view
    }

    func updateNSView(_ view: OrbSheetView, context: Context) {
        if context.coordinator.adaptor == nil, let window = view.window {
            context.coordinator.adaptor = SheetAdaptor(window: window) { [weak view] alpha, isLight in
                view?.tintAlpha = alpha
                view?.tintIsLight = isLight
            }
        }
        context.coordinator.adaptor?.ink = ink
        guard let window = view.window else { return }
        let onScreen = window.convertToScreen(view.convert(view.bounds, to: nil))
        context.coordinator.adaptor?.refresh(sheetFrame: onScreen)
    }
}

/// Feathered rectangular sheet behind a panel. Bleeds 26pt horizontally, 20pt vertically past
/// its content, so give it that much extra room (or use `.padding(-…)` on the content instead).
struct PanelSheet: NSViewRepresentable {

    var ink: SheetAdaptor.Ink = .auto

    final class Coordinator {
        var adaptor: SheetAdaptor?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> PanelSheetView { PanelSheetView() }

    func updateNSView(_ view: PanelSheetView, context: Context) {
        if context.coordinator.adaptor == nil, let window = view.window {
            context.coordinator.adaptor = SheetAdaptor(window: window) { [weak view] alpha, isLight in
                view?.tintAlpha = alpha
                view?.tintIsLight = isLight
            }
        }
        context.coordinator.adaptor?.ink = ink
        guard let window = view.window else { return }
        let onScreen = window.convertToScreen(view.convert(view.bounds, to: nil))
        context.coordinator.adaptor?.refresh(sheetFrame: onScreen)
    }
}

extension View {
    /// Wrap any panel in an adaptive sheet, bleeding past its edges the way the design does.
    func panelSheet(ink: SheetAdaptor.Ink = .auto) -> some View {
        background(
            PanelSheet(ink: ink)
                .padding(EdgeInsets(top: -20, leading: -26, bottom: -20, trailing: -26))
                .allowsHitTesting(false)
        )
    }
}
