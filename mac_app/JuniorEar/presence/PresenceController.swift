import AppKit
import SwiftUI

/// Owns the overlay window, keeps it on the right display, and decides — continuously — whether the
/// cursor should pass through it.
@MainActor
final class PresenceController {

    let model = PresenceModel()
    lazy var junior = Junior(model: model)

    private var window: NSWindow?
    private var mouseMonitor: Any?
    private var orbView: OrbView?
    var log: (String) -> Void = { NSLog("[JP] %@", $0) }

    /// Distance from the top-right of the active screen where the orb rests.
    var anchor = CGSize(width: -132, height: -96)

    // MARK: Lifecycle

    func install() {
        log("install")
        // Screen Recording powers BackdropProbe (orb dark/light) + the captured blur sheet. Prompt once;
        // if denied it degrades to blur-only. Costs nothing while dormant — only sampled while awake.
        if !CGPreflightScreenCaptureAccess() { CGRequestScreenCaptureAccess() }
        model.onWaken = { [weak self] in self?.log("onWaken→spinUp"); self?.spinUp() }
        model.onSleep = { [weak self] in self?.spinDown() }

        NotificationCenter.default.addObserver(
            self, selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)

        // A dormant Junior has no window at all. It is built on the first rouse.
    }

    private func spinUp() {
        if window == nil { buildWindow() }
        moveToActiveScreen()
        window?.orderFrontRegardless()
        orbView?.setRunning(true)
        startTrackingCursor()
        log("spinUp window=\(window != nil) visible=\(window?.isVisible ?? false) frame=\(NSStringFromRect(window?.frame ?? .zero))")
    }

    private func spinDown() {
        orbView?.setRunning(false)
        stopTrackingCursor()
        window?.orderOut(nil)
    }

    // MARK: Window

    private func buildWindow() {
        guard let screen = activeScreen else { log("buildWindow NO SCREEN"); return }
        log("buildWindow screen=\(NSStringFromRect(screen.frame))")
        let w = NSWindow.presenceOverlay(size: screen.frame.size)
        w.setFrame(screen.frame, display: false)

        let host = NSHostingView(rootView: PresenceView(model: model, junior: junior)
            .environmentObject(model))
        host.frame = w.contentRect(forFrameRect: w.frame)
        host.autoresizingMask = [.width, .height]
        // A hosting view paints an opaque background unless told otherwise.
        host.wantsLayer = true
        host.layer?.backgroundColor = .clear
        w.contentView = host

        window = w
    }

    // MARK: Multiple displays
    //
    // One orb, not one per screen — three Juniors staring at you is not presence, it is wallpaper.
    // The window moves to whichever display the user is actually working on, and only ever between
    // turns: an orb that hops mid-sentence because the cursor wandered would be worse than a stale one.

    /// The display the user is on: the one under the cursor, else the one with the key window.
    private var activeScreen: NSScreen? {
        let mouse = NSEvent.mouseLocation
        return NSScreen.screens.first { $0.frame.contains(mouse) }
            ?? NSScreen.main
            ?? NSScreen.screens.first
    }

    private func moveToActiveScreen() {
        guard let w = window, let screen = activeScreen, w.frame != screen.frame else { return }
        w.setFrame(screen.frame, display: true)
    }

    @objc private func screensChanged() {
        // A display was added, removed, or resized. Re-place, and drop any remembered layer positions
        // that no longer land on screen.
        moveToActiveScreen()
        guard let w = window else { return }
        let bounds = w.frame.size
        let stale = model.layout.filter { _, p in
            p.x < -40 || p.y < -40 || p.x > bounds.width - 40 || p.y > bounds.height - 40
        }
        if !stale.isEmpty {
            for key in stale.keys { model.layout[key] = nil }
            LayoutStore.save(model.layout)
        }
    }

    // MARK: Click-through
    //
    // The overlay ignores the mouse everywhere *except* where Junior has something interactive. The
    // rule is simply "does anything hit-test here" — `OrbView` and `SheetView` both return nil from
    // `hitTest`, so the orb and its sheet are transparent to the cursor for free, and any real control
    // in the SwiftUI tree makes the window live under it.

    private func startTrackingCursor() {
        guard mouseMonitor == nil else { return }
        mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved]) { [weak self] _ in
            self?.updateClickThrough()
        }
        updateClickThrough()
    }

    private func stopTrackingCursor() {
        if let m = mouseMonitor { NSEvent.removeMonitor(m) }
        mouseMonitor = nil
        window?.ignoresMouseEvents = true
    }

    private func updateClickThrough() {
        guard let w = window, let content = w.contentView else { return }
        let inWindow = w.mouseLocationOutsideOfEventStream
        w.ignoresMouseEvents = content.hitTest(inWindow) == nil
    }

    // MARK: Placement

    /// Where the orb sits, in the overlay window's coordinate space.
    func orbCenter(in size: CGSize, orbSize: CGFloat) -> CGPoint {
        let half = orbSize / 2
        let x = anchor.width < 0 ? size.width + anchor.width : anchor.width
        let y = anchor.height < 0 ? size.height + anchor.height : anchor.height
        // Clamp so the star never gets cropped by a screen edge.
        return CGPoint(x: min(max(half, x), size.width - half),
                       y: min(max(half, y), size.height - half))
    }
}

// MARK: - Coordinates
//
// Three coordinate systems meet in this layer and getting them wrong is the classic bug: the
// accessibility API and `CGWindowList` use a top-left origin on the primary display, AppKit uses
// bottom-left, and each view has its own local space.

enum ScreenGeometry {

    private static var primaryHeight: CGFloat { NSScreen.screens.first?.frame.height ?? 0 }

    /// Accessibility / CoreGraphics rect (top-left origin) → AppKit screen rect.
    static func fromAX(_ r: CGRect) -> NSRect {
        NSRect(x: r.minX, y: primaryHeight - r.maxY, width: r.width, height: r.height)
    }

    /// AppKit screen rect → accessibility / CoreGraphics rect.
    static func toAX(_ r: NSRect) -> CGRect {
        CGRect(x: r.minX, y: primaryHeight - r.maxY, width: r.width, height: r.height)
    }

    /// AppKit screen point → a point inside `window`'s content view.
    static func local(_ p: NSPoint, in window: NSWindow) -> NSPoint {
        let inWindow = window.convertPoint(fromScreen: p)
        return window.contentView?.convert(inWindow, from: nil) ?? inWindow
    }
}

// MARK: - Accessibility

/// Reading a target out of the focused app, for `junior.point(at:)`.
///
/// Requires the Accessibility permission (`AXIsProcessTrustedWithOptions`). Returns rects in
/// top-left screen coordinates — pass through `ScreenGeometry.fromAX` before drawing.
enum AXReader {

    static var trusted: Bool { AXIsProcessTrusted() }

    static func requestTrust() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }

    /// Frame of the currently focused UI element, in top-left screen coordinates.
    static func focusedElementFrame() -> CGRect? {
        let system = AXUIElementCreateSystemWide()
        var app: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedApplicationAttribute as CFString, &app) == .success,
              let appEl = app as! AXUIElement? else { return nil }

        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
              let el = focused as! AXUIElement? else { return nil }

        return frame(of: el)
    }

    static func frame(of element: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?, sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success
        else { return nil }

        guard let pos = posRef as! AXValue?, let sz = sizeRef as! AXValue? else { return nil }
        var origin = CGPoint.zero, size = CGSize.zero
        AXValueGetValue(pos, .cgPoint, &origin)
        AXValueGetValue(sz, .cgSize, &size)
        return CGRect(origin: origin, size: size)
    }

    /// Best-effort label for a target, for the pointer's caption.
    static func label(of element: AXUIElement) -> String {
        for attr in [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute] {
            var v: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, attr as CFString, &v) == .success,
               let s = v as? String, !s.isEmpty { return s }
        }
        return ""
    }
}
