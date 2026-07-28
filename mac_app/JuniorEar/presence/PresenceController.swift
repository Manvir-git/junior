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
    private var mouseMonitorLocal: Any?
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
        // BOTH monitors, or the loop deadlocks: a GLOBAL monitor only sees events sent to OTHER apps —
        // the instant the window goes interactive (ignoresMouseEvents = false), moves are delivered to
        // US, the global monitor goes silent, and the window stays click-swallowing forever (the
        // "clicks don't work / Mac unclickable" bug). The LOCAL monitor covers that half of the cycle.
        mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved]) { [weak self] _ in
            self?.updateClickThrough()
        }
        mouseMonitorLocal = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved]) { [weak self] e in
            self?.updateClickThrough(); return e
        }
        updateClickThrough()
    }

    private func stopTrackingCursor() {
        if let m = mouseMonitor { NSEvent.removeMonitor(m) }
        if let m = mouseMonitorLocal { NSEvent.removeMonitor(m) }
        mouseMonitor = nil
        mouseMonitorLocal = nil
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

    // MARK: - Subtree search (point / act target resolution)

    /// A scored match: the element, its CG top-left rect (feed straight to junior.point/act),
    /// its best-matching label, role, and the raw AXUIElement (for AXPress in the actuator).
    struct Hit {
        let element: AXUIElement
        let rect: CGRect        // CG top-left, points — NO flip (renderer does fromAX)
        let label: String
        let role: String
        let score: Double
    }

    /// Roles worth boosting — the things a "click/point at" almost always means.
    private static let pressableRoles: Set<String> = [
        "AXButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXPopUpButton",
        "AXCheckBox", "AXRadioButton", "AXTab", "AXTextField", "AXSearchField",
        "AXComboBox", "AXTextArea", "AXCell", "AXRow", "AXStaticText", "AXImage"
    ]

    private static func rawAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
        var v: CFTypeRef?
        return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
    }

    /// Cheap relevance score in [0,1]: exact > prefix > substring > token-overlap.
    private static func fuzzyScore(_ query: String, _ candidate: String) -> Double {
        let a = query.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        let b = candidate.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !a.isEmpty, !b.isEmpty else { return 0 }
        if a == b { return 1.0 }
        if b.hasPrefix(a) || a.hasPrefix(b) { return 0.92 }
        if b.contains(a) { return 0.80 * Double(a.count) / Double(b.count) }
        if a.contains(b) { return 0.60 }
        let tok: (String) -> Set<Substring> = { Set($0.split { !$0.isLetter && !$0.isNumber }) }
        let ta = tok(a), tb = tok(b)
        guard !ta.isEmpty, !tb.isEmpty else { return 0 }
        let inter = ta.intersection(tb).count
        guard inter > 0 else { return 0 }
        return 0.5 * Double(inter) / Double(ta.union(tb).count)
    }

    /// The AX element for a running app by (fuzzy) name, else the frontmost app.
    static func appElement(named appHint: String?) -> AXUIElement? {
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        if let hint = appHint?.lowercased(), !hint.isEmpty {
            if let app = running.first(where: {
                ($0.localizedName?.lowercased().contains(hint) ?? false) ||
                ($0.bundleIdentifier?.lowercased().contains(hint) ?? false)
            }) {
                return AXUIElementCreateApplication(app.processIdentifier)
            }
        }
        guard let front = NSWorkspace.shared.frontmostApplication else { return nil }
        return AXUIElementCreateApplication(front.processIdentifier)
    }

    /// Descend into the largest on-screen AXWebArea (Chrome/Electron/Safari) to drop browser chrome.
    private static func largestWebArea(_ root: AXUIElement, maxDepth: Int = 8) -> AXUIElement? {
        var best: (AXUIElement, CGFloat)? = nil
        func walk(_ el: AXUIElement, _ d: Int) {
            if d > maxDepth { return }
            if (rawAttr(el, kAXRoleAttribute as String) as? String) == "AXWebArea",
               let f = frame(of: el) {
                let area = f.width * f.height
                if area > (best?.1 ?? 0) { best = (el, area) }
            }
            for c in (rawAttr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? [] { walk(c, d + 1) }
        }
        walk(root, 0)
        return best?.0
    }

    /// Recursive, fuzzy, role-aware, depth/breadth-capped best-element search.
    static func findElement(matching query: String,
                            inApp appHint: String? = nil,
                            maxDepth: Int = 40,
                            nodeBudget: Int = 8000) -> Hit? {
        guard trusted, let app = appElement(named: appHint) else { return nil }
        let root = largestWebArea(app) ?? app

        let screenArea: CGFloat = {
            let b = CGDisplayBounds(CGMainDisplayID()); return max(1, b.width * b.height)
        }()
        let screenUnion = NSScreen.screens.reduce(CGRect.null) { $0.union($1.frame) }

        var best: Hit? = nil
        var visited = 0

        func walk(_ el: AXUIElement, _ depth: Int) {
            if depth > maxDepth || visited >= nodeBudget { return }
            if let b = best, b.score >= 0.99 { return }   // exact hit — stop
            visited += 1

            let role  = rawAttr(el, kAXRoleAttribute as String) as? String ?? ""
            let f = frame(of: el)

            let cands: [String] = [
                rawAttr(el, kAXTitleAttribute as String) as? String,
                rawAttr(el, kAXDescriptionAttribute as String) as? String,
                rawAttr(el, kAXValueAttribute as String) as? String,
                rawAttr(el, "AXHelp") as? String,
                rawAttr(el, "AXPlaceholderValue") as? String
            ].compactMap { $0 }.filter { !$0.isEmpty }

            if let f = f, f.width >= 1, f.height >= 1 {
                var textScore = 0.0, bestLabel = ""
                for c in cands {
                    let s = fuzzyScore(query, c)
                    if s > textScore { textScore = s; bestLabel = c }
                }
                if textScore > 0 {
                    let roleBoost   = pressableRoles.contains(role) ? 1.0 : 0.55
                    let areaFrac    = min(1.0, (f.width * f.height) / screenArea)
                    let sizePenalty = areaFrac > 0.5 ? 0.5 : 1.0   // a "match" on a whole window is usually wrong
                    let final       = textScore * roleBoost * sizePenalty
                    if final > (best?.score ?? 0) {
                        best = Hit(element: el, rect: f, label: bestLabel.isEmpty ? label(of: el) : bestLabel,
                                   role: role, score: final)
                    }
                }
            }

            let useVisibleRows = (role == "AXTable" || role == "AXOutline")
            let kids = (useVisibleRows ? rawAttr(el, kAXVisibleRowsAttribute as String) as? [AXUIElement] : nil)
                     ?? rawAttr(el, kAXChildrenAttribute as String) as? [AXUIElement]
            guard let children = kids else { return }
            for child in children {
                if visited >= nodeBudget { break }
                if let cf = frame(of: child), !screenUnion.isNull,
                   !screenUnion.intersects(cf), cf.width > 0, cf.height > 0 { continue }
                walk(child, depth + 1)
            }
        }
        walk(root, 0)

        guard let hit = best, hit.score >= 0.30 else { return nil }   // below this, say "couldn't find it"
        return hit
    }
}

// MARK: - Actuator (the hands behind junior.act)

/// Performs the action for an "act" block: AXPress when the element supports it and we don't need a
/// visible cursor; otherwise a synthesized CGEvent click at the element center. AX/CG mouse coords
/// share the SAME top-left points space, so rect.mid* clicks with no flip.
enum AXActuator {

    @discardableResult
    static func act(_ hit: AXReader.Hit, demonstrate: Bool = true) -> Bool {
        AXUIElementPerformAction(hit.element, "AXScrollToVisible" as CFString)

        var actionsRef: CFArray?
        let hasPress = AXUIElementCopyActionNames(hit.element, &actionsRef) == .success
            && ((actionsRef as? [String])?.contains(kAXPressAction as String) ?? false)

        // AXPress is silent + reliable for NATIVE controls, but inside an AXWebArea it often reports
        // success while doing nothing — so for web + demo we synthesize a real click.
        let inWeb = isInsideWebArea(hit.element)
        if hasPress && !demonstrate && !inWeb {
            if AXUIElementPerformAction(hit.element, kAXPressAction as CFString) == .success { return true }
        }
        return clickAt(x: hit.rect.midX, y: hit.rect.midY)
    }

    private static func isInsideWebArea(_ el: AXUIElement, maxUp: Int = 30) -> Bool {
        var cur: AXUIElement? = el, up = 0
        while let c = cur, up < maxUp {
            var v: CFTypeRef?
            if AXUIElementCopyAttributeValue(c, kAXRoleAttribute as CFString, &v) == .success,
               (v as? String) == "AXWebArea" { return true }
            var p: CFTypeRef?
            cur = AXUIElementCopyAttributeValue(c, kAXParentAttribute as CFString, &p) == .success
                ? (p as! AXUIElement?) : nil
            up += 1
        }
        return false
    }

    /// One shared HID event source for the whole gesture; move-then-settle-then-click.
    @discardableResult
    static func clickAt(x: CGFloat, y: CGFloat) -> Bool {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return false }
        let p = CGPoint(x: x, y: y)   // CG top-left == AX == mouse coords — no conversion

        CGEvent(mouseEventSource: src, mouseType: .mouseMoved,
                mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(12_000)

        let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown,
                           mouseCursorPosition: p, mouseButton: .left)
        down?.setIntegerValueField(.mouseEventClickState, value: 1)
        down?.post(tap: .cghidEventTap)
        usleep(14_000)

        let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp,
                         mouseCursorPosition: p, mouseButton: .left)
        up?.setIntegerValueField(.mouseEventClickState, value: 1)
        up?.post(tap: .cghidEventTap)
        return true
    }
}
