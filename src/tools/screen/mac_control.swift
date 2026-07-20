// mac_control — Junior's HANDS on the real screen. Companion to ax_helper (the eyes).
//
// Drives the ACTUAL cursor / keyboard / frontmost app via CGEvent + Accessibility, so it works on
// EVERY app (native, Instagram, anything) and Manvir SEES it happen. Uses the same Accessibility
// permission ax_helper already has.
//
// Commands (argv):
//   move X Y                  — move the real cursor
//   click [X Y]               — click (at X,Y, or current position)
//   rightclick X Y            — right-click
//   doubleclick X Y           — double-click
//   move-click X Y            — smooth move then click (human-ish)
//   type "text"               — type a string into the focused field
//   key <combo>               — press a key combo, e.g. cmd+c, cmd+shift+4, return, tab, esc
//   scroll <dx> <dy>          — scroll wheel
//   findclick "label"         — find a button/link/menu by its accessibility label in the FRONT app and press it (no coordinates)
//   frontapp                  — print the frontmost app name + focused element info
//   screenshot /path.png      — capture the whole screen to a file
//
// Prints a JSON line: {"ok":true,...} or {"ok":false,"error":"..."}.

import Foundation
import CoreGraphics
import AppKit
import ApplicationServices

func out(_ dict: [String: Any]) -> Never {
    if let d = try? JSONSerialization.data(withJSONObject: dict), let s = String(data: d, encoding: .utf8) { print(s) }
    exit((dict["ok"] as? Bool) == true ? 0 : 1)
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else { out(["ok": false, "error": "no command"]) }

// ── Mouse ─────────────────────────────────────────────────────────────────────
// ONE event source for the whole gesture — down/up posted from unrelated sources break click-state
// coalescing, a subtle cause of "clicks don't register" (research finding). hidSystemState matches
// the existing post().
let evSource = CGEventSource(stateID: .hidSystemState)
func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap) }
func moveTo(_ x: Double, _ y: Double) {
    post(CGEvent(mouseEventSource: evSource, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left))
}
// Place the cursor instantly via mouse EVENTS (they stick) — NOT CGWarpMouseCursorPosition. Warping
// then re-associating the mouse sometimes snapped the cursor back to the hardware position, so it
// never actually moved and the click missed (Manvir: "click only works when the cursor moves; it
// fails when the cursor doesn't move"). A couple of mouseMoved events land it reliably and instantly.
func warpTo(_ x: Double, _ y: Double) {
    moveTo(x, y); usleep(2500)
    moveTo(x, y); usleep(2500)
    moveTo(x, y)
}
func smoothMove(_ x: Double, _ y: Double, steps: Int = 18) {
    let start = CGEvent(source: nil)?.location ?? CGPoint(x: x, y: y)
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let ease = t * t * (3 - 2 * t)   // smoothstep
        moveTo(start.x + (x - start.x) * ease, start.y + (y - start.y) * ease)
        usleep(8000)
    }
}
func clickAt(_ x: Double, _ y: Double, button: CGMouseButton = .left, count: Int = 1) {
    let p = CGPoint(x: x, y: y)
    let down: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = button == .right ? .rightMouseUp : .leftMouseUp
    // clickState must RAMP 1,2,3… across a multi-click (double-click needs pair1=1, pair2=2 — setting
    // both to 2 makes some apps reject it). Single click = clickState 1.
    for i in 0..<count {
        let cs = Int64(i + 1)
        let d = CGEvent(mouseEventSource: evSource, mouseType: down, mouseCursorPosition: p, mouseButton: button)
        d?.setIntegerValueField(.mouseEventClickState, value: cs); post(d)
        usleep(14000)   // press duration — long enough that every app (incl. web fields) registers the click
        let u = CGEvent(mouseEventSource: evSource, mouseType: up, mouseCursorPosition: p, mouseButton: button)
        u?.setIntegerValueField(.mouseEventClickState, value: cs); post(u)
        usleep(24000)
    }
}

// ── Keyboard ──────────────────────────────────────────────────────────────────
func typeString(_ s: String) {
    usleep(45000)   // let a just-focused field settle before the first keystroke — else the first type into a new textbox is often dropped
    for ch in s.unicodeScalars {
        let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
        var u = UniChar(ch.value == 10 ? 13 : ch.value)   // treat \n as return
        e?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
        post(e)
        usleep(3000)
        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
        post(up)
        usleep(16000)   // was 6ms — too fast, dropped chars into fields that re-render per keystroke
    }
}
let KEYCODES: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "esc": 53, "escape": 53,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "a": 0, "c": 8, "v": 9, "x": 7, "z": 6, "s": 1, "w": 13, "t": 17, "l": 37, "f": 3, "r": 15, "n": 45,
    "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25, "0": 29,
]
// Modifier keycodes — so we can post the modifier as a REAL held key, not just a flag. Command-Tab
// (the Dock switcher) and other hold-to-preview/release-to-commit shortcuts need the modifier
// genuinely held while the key is pressed and RELEASED to commit; a flag on the key event alone
// leaves the switcher HUD up but never commits (why cmd+tab "did nothing").
let MODCODES: [String: (CGKeyCode, CGEventFlags)] = [
    "cmd": (55, .maskCommand), "command": (55, .maskCommand),
    "shift": (56, .maskShift), "alt": (58, .maskAlternate), "option": (58, .maskAlternate), "opt": (58, .maskAlternate),
    "ctrl": (59, .maskControl), "control": (59, .maskControl),
]
func pressCombo(_ combo: String) -> Bool {
    let parts = combo.lowercased().split(separator: "+").map(String.init)
    guard let keyName = parts.last, let code = KEYCODES[keyName] else { return false }
    var mods: [(CGKeyCode, CGEventFlags)] = []
    for m in parts.dropLast() { if let mc = MODCODES[m] { mods.append(mc) } }
    var flags: CGEventFlags = []; for (_, f) in mods { flags.insert(f) }
    // Press each modifier DOWN as a real key (accumulating flags), so the OS sees it held.
    var acc: CGEventFlags = []
    for (mc, f) in mods { acc.insert(f); let e = CGEvent(keyboardEventSource: nil, virtualKey: mc, keyDown: true); e?.flags = acc; post(e); usleep(8000) }
    let d = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true); d?.flags = flags; post(d); usleep(20000)
    let u = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false); u?.flags = flags; post(u); usleep(12000)
    // Release modifiers in reverse — the release is what COMMITS a hold-to-commit shortcut like cmd+tab.
    for (mc, _) in mods.reversed() { acc.remove(mods.first(where: { $0.0 == mc })?.1 ?? []); let e = CGEvent(keyboardEventSource: nil, virtualKey: mc, keyDown: false); e?.flags = acc; post(e); usleep(8000) }
    return true
}

// ── Accessibility: find a control by label in the front app and press it ───────
func frontAppElement() -> (AXUIElement, String)? {
    guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
    return (AXUIElementCreateApplication(app.processIdentifier), app.localizedName ?? "app")
}
func attr(_ el: AXUIElement, _ a: String) -> AnyObject? {
    var v: AnyObject?; return AXUIElementCopyAttributeValue(el, a as CFString, &v) == .success ? v : nil
}
func findByLabel(_ root: AXUIElement, _ needle: String, depth: Int = 0) -> AXUIElement? {
    if depth > 12 { return nil }
    let n = needle.lowercased()
    for a in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
        if let s = attr(root, a as String) as? String, s.lowercased().contains(n) {
            if let role = attr(root, kAXRoleAttribute as String) as? String,
               role.contains("Button") || role.contains("Link") || role.contains("MenuItem") || role.contains("CheckBox") || role.contains("Radio") { return root }
        }
    }
    if let kids = attr(root, kAXChildrenAttribute as String) as? [AXUIElement] {
        for k in kids { if let hit = findByLabel(k, needle, depth: depth + 1) { return hit } }
    }
    return nil
}

// DEEP label search for WEB CONTENT — findByLabel's depth-12 never reaches Chrome's web elements
// (they sit 15-45 levels down), so findclick silently failed on every page control. Exact match wins
// over contains (so "Customer Service" can't land on "Customer Service Contact Info"); actionable roles only.
func findByLabelDeep(_ root: AXUIElement, _ needle: String) -> AXUIElement? {
    let n = needle.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    if n.isEmpty { return nil }
    var exact: AXUIElement? = nil
    var partial: AXUIElement? = nil
    func walk(_ el: AXUIElement, _ depth: Int) {
        if depth > 45 || exact != nil { return }
        if let role = attr(el, kAXRoleAttribute as String) as? String,
           role.contains("Button") || role.contains("Link") || role.contains("MenuItem") || role.contains("CheckBox") || role.contains("Radio") || role.contains("PopUp") || role.contains("Tab") {
            let lbl = axLabel(el).lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
            if !lbl.isEmpty {
                if lbl == n { exact = el; return }
                if partial == nil && (lbl.contains(n) || n.contains(lbl)) { partial = el }
            }
        }
        if let kids = attr(el, kAXChildrenAttribute as String) as? [AXUIElement] {
            for k in kids { walk(k, depth + 1); if exact != nil { return } }
        }
    }
    walk(root, 0)
    return exact ?? partial
}

// ── Enumerate interactive elements of the front app WITH screen coordinates ────
// This is what lets ANY model (even a text-only one) drive the screen: it picks an element by
// number from a labeled list; we click its real x,y. Coordinates come from Accessibility, so no
// vision is needed for labeled controls.
func axFrame(_ el: AXUIElement) -> CGRect? {
    var posV: AnyObject?, sizeV: AnyObject?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posV) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeV) == .success else { return nil }
    var pos = CGPoint.zero, size = CGSize.zero
    AXValueGetValue(posV as! AXValue, .cgPoint, &pos)
    AXValueGetValue(sizeV as! AXValue, .cgSize, &size)
    return CGRect(origin: pos, size: size)
}
let INTERACTIVE = ["Button", "Link", "MenuItem", "MenuBarItem", "CheckBox", "RadioButton", "TextField",
                   "TextArea", "PopUpButton", "ComboBox", "Tab", "Slider", "SearchField", "DisclosureTriangle"]

func axLabel(_ el: AXUIElement) -> String {
    for a in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, "AXHelp", "AXPlaceholderValue"] {
        if let s = attr(el, a as String) as? String, !s.trimmingCharacters(in: .whitespaces).isEmpty {
            return String(s.prefix(60)).replacingOccurrences(of: "\n", with: " ")
        }
    }
    return ""
}

// Find the largest ON-SCREEN AXWebArea in the front app — the visible page's content root. Browsers
// (Chrome/Safari/Brave/Edge/Arc, Electron apps) bury the real page here; the toolbar + tab bar are
// SIBLINGS, not children, so enumerating inside it drops all the browser-chrome noise (tabs, Close
// buttons, Back/Forward) that was crowding the real page out of the 70-element budget.
func bestWebArea(_ root: AXUIElement) -> AXUIElement? {
    var best: AXUIElement? = nil; var bestArea: CGFloat = 0
    var q = [root]; var seen = 0
    while !q.isEmpty && seen < 9000 {
        let el = q.removeFirst(); seen += 1
        if (attr(el, kAXRoleAttribute as String) as? String) == "AXWebArea", let f = axFrame(el) {
            let a = f.width * f.height
            if a > bestArea && f.width > 200 && f.height > 200 { bestArea = a; best = el }
        }
        if let kids = attr(el, kAXChildrenAttribute as String) as? [AXUIElement] { q.append(contentsOf: kids) }
    }
    return best
}

// Enumerate interactive elements. For a browser, pass the AXWebArea as `root` with `clip` = its
// visible frame so only ON-SCREEN, in-viewport controls are returned (every coordinate is actually
// clickable; below-the-fold elements appear only after a scroll). For a native app, root = the app
// and clip = nil (whole-window behaviour, as before).
// A structural path from the web-content root to an element: role + index-among-same-role-siblings at
// each level ("web>Group[0]>Button[2]"). It's the AX analogue of a CSS selector — stable across TEXT
// changes, so replay can re-find an element even when its label changed. The recorder's axPath()
// (up-walk) uses the identical scheme, so recorded paths match enumerated paths.
func axPath(_ el: AXUIElement) -> String {
    var segs: [String] = []
    var cur: AXUIElement? = el
    var d = 0
    while let e = cur, d < 40 {
        let role = ((attr(e, kAXRoleAttribute as String) as? String) ?? "?").replacingOccurrences(of: "AX", with: "")
        if role == "WebArea" { break }
        var idx = 0
        if let p = attr(e, kAXParentAttribute as String) {
            let pe = p as! AXUIElement
            if let kids = attr(pe, kAXChildrenAttribute as String) as? [AXUIElement] {
                var c = 0
                for k in kids {
                    let kr = ((attr(k, kAXRoleAttribute as String) as? String) ?? "?").replacingOccurrences(of: "AX", with: "")
                    if kr == role { if CFEqual(k, e) { idx = c; break }; c += 1 }
                }
            }
            cur = pe
        } else { cur = nil }
        segs.append("\(role)[\(idx)]")
        d += 1
    }
    return (["web"] + segs.reversed()).joined(separator: ">")
}
func enumerate(_ root: AXUIElement, clip: CGRect? = nil, cap: Int = 70, maxDepth: Int = 16) -> [[String: Any]] {
    var out: [[String: Any]] = []
    let screenH = NSScreen.main?.frame.height ?? 100000
    let screenW = NSScreen.main?.frame.width ?? 100000
    func walk(_ el: AXUIElement, _ depth: Int, _ path: String) {
        if depth > maxDepth || out.count >= cap { return }
        if let role = attr(el, kAXRoleAttribute as String) as? String {
            let short = role.replacingOccurrences(of: "AX", with: "")
            if INTERACTIVE.contains(short), let f = axFrame(el), f.width > 2, f.height > 2 {
                let lbl = axLabel(el)
                let isField = short.contains("TextField") || short.contains("TextArea") || short.contains("SearchField")
                let cx = f.midX, cy = f.midY
                let onScreen = cx >= 0 && cx <= screenW && cy >= 0 && cy <= screenH
                let inClip = clip == nil || (cy >= clip!.minY - 4 && cy <= clip!.maxY + 4 && cx >= clip!.minX - 4 && cx <= clip!.maxX + 4)
                if (!lbl.isEmpty || isField) && onScreen && inClip {
                    out.append(["i": out.count, "role": short, "label": lbl.isEmpty ? "(\(short))" : lbl,
                                "x": Int(cx), "y": Int(cy), "field": isField, "path": path])
                }
            }
        }
        if let kids = attr(el, kAXChildrenAttribute as String) as? [AXUIElement] {
            var roleCount: [String: Int] = [:]
            for k in kids {
                let kr = ((attr(k, kAXRoleAttribute as String) as? String) ?? "?").replacingOccurrences(of: "AX", with: "")
                let idx = roleCount[kr, default: 0]; roleCount[kr] = idx + 1
                walk(k, depth + 1, path.isEmpty ? "\(kr)[\(idx)]" : "\(path)>\(kr)[\(idx)]")
            }
        }
    }
    walk(root, 0, "web")
    return out
}

// Read the WORDS on screen — headings + instruction/label text a human reads to know what to do. The
// control list alone (buttons/checkboxes) hides the sentence "Select the items you want to cancel",
// so Junior never knew the checkbox was a prerequisite. This surfaces that text, in reading order.
func collectText(_ root: AXUIElement, clip: CGRect?) -> [[String: Any]] {
    var out: [[String: Any]] = []
    let screenH = NSScreen.main?.frame.height ?? 100000
    func walk(_ el: AXUIElement, _ depth: Int) {
        if depth > 45 || out.count >= 34 { return }
        if let role = attr(el, kAXRoleAttribute as String) as? String {
            let short = role.replacingOccurrences(of: "AX", with: "")
            if short == "StaticText" || short == "Heading", let f = axFrame(el), f.width > 2, f.height > 2 {
                let cx = f.midX, cy = f.midY
                let onScreen = cy >= 0 && cy <= screenH
                let inClip = clip == nil || (cy >= clip!.minY - 4 && cy <= clip!.maxY + 4)
                if onScreen && inClip {
                    let raw = (attr(el, kAXValueAttribute as String) as? String)
                        ?? (attr(el, kAXTitleAttribute as String) as? String)
                        ?? (attr(el, kAXDescriptionAttribute as String) as? String) ?? ""
                    let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    // sentence-like text only: skip tiny fragments, single words, and pure numbers/prices
                    let isInstruction = t.range(of: "select|choose|enter|pick|reason|required|must|please|provide|why are you|cancel|confirm|review", options: [.regularExpression, .caseInsensitive]) != nil
                    if t.count >= 12 && t.count <= 220 && (t.contains(" ") || isInstruction) {
                        out.append(["s": String(t.prefix(200)).replacingOccurrences(of: "\n", with: " "),
                                    "x": Int(cx), "y": Int(cy), "heading": short == "Heading", "instruction": isInstruction])
                    }
                }
            }
        }
        if let kids = attr(el, kAXChildrenAttribute as String) as? [AXUIElement] { for k in kids { walk(k, depth + 1) } }
    }
    walk(root, 0)
    // reading order: top-to-bottom, then left-to-right (how a person scans a page)
    out.sort { a, b in
        let ay = a["y"] as! Int, by = b["y"] as! Int
        if abs(ay - by) > 8 { return ay < by }
        return (a["x"] as! Int) < (b["x"] as! Int)
    }
    return out
}

// Browser-aware enumerate: if the front app exposes a visible web page, return page-only controls
// (plus the address bar so navigation still works) AND the readable text. Otherwise fall back.
func enumerateSmart(_ app: AXUIElement, cap: Int = 120) -> (web: Bool, els: [[String: Any]], text: [[String: Any]], wa: [String: Any]) {
    guard let wa = bestWebArea(app), let waFrame = axFrame(wa) else { return (false, enumerate(app), [], [:]) }
    let waBounds: [String: Any] = ["x": Int(waFrame.minX), "y": Int(waFrame.minY), "w": Int(waFrame.width), "h": Int(waFrame.height)]
    var els = enumerate(wa, clip: waFrame, cap: cap, maxDepth: 45)
    let text = collectText(wa, clip: waFrame)
    // Append the address/search bar (an AXTextField in the toolbar, above the web area) so the model
    // can navigate. Search the app shallowly for a text field labelled Address/Search near the top.
    func findAddressBar(_ el: AXUIElement, _ d: Int) -> [String: Any]? {
        if d > 10 { return nil }
        if let role = attr(el, kAXRoleAttribute as String) as? String, role == "AXTextField" || role == "AXComboBox" {
            let lbl = axLabel(el).lowercased()
            if lbl.contains("address") || lbl.contains("search bar") || lbl.contains("url") {
                if let f = axFrame(el), f.minY < waFrame.minY {
                    return ["role": "TextField", "label": "Address and search bar", "x": Int(f.midX), "y": Int(f.midY), "field": true]
                }
            }
        }
        if let kids = attr(el, kAXChildrenAttribute as String) as? [AXUIElement] {
            for k in kids { if let hit = findAddressBar(k, d + 1) { return hit } }
        }
        return nil
    }
    if let bar = findAddressBar(app, 0) { els.insert(bar, at: 0) }
    // Re-index after the possible insert.
    for i in 0..<els.count { els[i]["i"] = i }
    return (true, els, text, waBounds)
}

// ── WATCH MODE — the learn-by-watching recorder ─────────────────────────────────
// Records the USER's own actions (clicks + typing) as route steps: a listen-only global event tap;
// each click is AX hit-tested to the element under the cursor (role + label = the step's identity,
// replayable later by label through fresh perception, NOT blind coordinates). A run of typed chars
// is buffered and flushed as ONE "type" event on the next click / Return / Tab / 1.2s idle.
// SECRETS: keystrokes while a secure/password field is focused are recorded as "<SECRET>" — the real
// characters NEVER touch disk (filled from the vault at replay). Runs until killed by the JS side.
func emitEvent(_ d: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: d), let s = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
    }
}
func systemWideElementAt(_ p: CGPoint) -> AXUIElement? {
    let sys = AXUIElementCreateSystemWide()
    var el: AXUIElement?
    if AXUIElementCopyElementAtPosition(sys, Float(p.x), Float(p.y), &el) == .success { return el }
    return nil
}
func watchFrontApp() -> String { return NSWorkspace.shared.frontmostApplication?.localizedName ?? "" }
func isBrowserFront() -> Bool {
    let n = watchFrontApp().lowercased()
    return n.contains("chrome") || n.contains("safari") || n.contains("firefox") || n.contains("edge") || n.contains("brave") || n.contains("arc") || n.contains("chromium")
}
// Is this element INSIDE the web page (has an AXWebArea ancestor)? Browser chrome — the address bar,
// tabs, back/forward, bookmarks — is NOT, so this is how we scope recording to page actions ONLY
// (Manvir: we have the AX tree, just capture the PAGE, not the browser UI). Walk up to the root.
func isInWebContent(_ el: AXUIElement) -> Bool {
    var cur: AXUIElement? = el; var d = 0
    while let e = cur, d < 40 {
        if let r = attr(e, kAXRoleAttribute as String) as? String, r == "AXWebArea" { return true }
        cur = attr(e, kAXParentAttribute as String).map { $0 as! AXUIElement }; d += 1
    }
    return false
}
// Recorder state — the event-tap callback is a C function pointer, so it can't capture; use globals.
var typeBuffer = ""
var typeSecret = false
var typeFieldLabel = ""
var typeFieldRole = ""
var lastKeyAt = Date()
// The element the user last CLICKED into — lets us label a typing run with NO accessibility call in
// the keystroke path. AX-in-callback stalled the tap → macOS dropped keystrokes ("github" → "gi").
var lastClickLabel = ""
var lastClickRole = ""
var lastClickSecure = false
var watchTapRef: CFMachPort? = nil
// A secret sink: role/subrole secure OR a label that reads like one — its characters are NEVER stored.
let secretLabelRe = try! NSRegularExpression(pattern: "password|passcode|\\botp\\b|\\bcvv\\b|card number|security code|\\bpin\\b|verification code", options: [.caseInsensitive])
func labelLooksSecret(_ s: String) -> Bool {
    return secretLabelRe.firstMatch(in: s, options: [], range: NSRange(s.startIndex..., in: s)) != nil
}
// Read the CURRENTLY-FOCUSED field's real label + value (AX ground truth). One AX call, done only at
// a flush boundary (Return / a click after typing / idle) — never in the rapid keystroke path — so it
// can't drop keystrokes. This is Manvir's insight: don't trust the keystrokes, read what ACTUALLY
// ended up in the box (handles autocomplete, corrections, and typing that went to a two-stage widget).
func focusedFieldSnapshot() -> (label: String, value: String, path: String) {
    guard let (app, _) = frontAppElement(),
          let f = attr(app, kAXFocusedUIElementAttribute as String) else { return ("", "", "") }
    let fe = f as! AXUIElement
    let value = (attr(fe, kAXValueAttribute as String) as? String) ?? ""
    return (axLabel(fe), value, axPath(fe))
}
func flushType() {
    if typeBuffer.isEmpty && !typeSecret { return }
    // SCOPE: on a browser, drop typing into browser chrome (the address bar) — it's navigation, not a
    // page action; the route's startUrl already covers where the user navigated.
    if isBrowserFront(), let (app, _) = frontAppElement(), let f = attr(app, kAXFocusedUIElementAttribute as String) {
        if !isInWebContent(f as! AXUIElement) { typeBuffer = ""; typeSecret = false; typeFieldLabel = ""; typeFieldRole = ""; return }
    }
    var value = typeBuffer
    var label = typeFieldLabel
    var path = ""
    if !typeSecret {
        let snap = focusedFieldSnapshot()
        if !snap.value.isEmpty { value = snap.value }       // authoritative: what's really in the field
        if snap.label.count > 1 { label = snap.label }      // the actual input's label (not the opener's)
        path = snap.path
    } else {
        let snap = focusedFieldSnapshot(); path = snap.path
    }
    emitEvent(["kind": "type", "t": Date().timeIntervalSince1970,
               "text": typeSecret ? "<SECRET>" : typeBuffer,
               "value": typeSecret ? "<SECRET>" : value, "secret": typeSecret,
               "app": watchFrontApp(), "label": label, "role": typeFieldRole, "path": path])
    typeBuffer = ""; typeSecret = false; typeFieldLabel = ""; typeFieldRole = ""
}
// The user often clicks a placeholder / scroll container / static text rather than the exact control.
// Walk UP the AX tree to the nearest ancestor that is an actionable, labelled control, so the route
// step records "Issues" (the tab) not "" (the scroll area) or "Type" (the box's placeholder text).
let actionableRoles: Set<String> = ["AXButton", "AXLink", "AXRadioButton", "AXMenuItem", "AXCheckBox",
    "AXPopUpButton", "AXTextField", "AXComboBox", "AXTab", "AXMenuButton", "AXSearchField", "AXTextArea"]
func resolveClickable(_ hit: AXUIElement, role: String, label: String) -> (el: AXUIElement, role: String, label: String) {
    if actionableRoles.contains(role) && label.count > 1 { return (hit, role, label) }   // already good
    var cur: AXUIElement? = hit
    var depth = 0
    while let el = cur, depth < 5 {
        let r = (attr(el, kAXRoleAttribute as String) as? String) ?? ""
        let l = axLabel(el)
        if actionableRoles.contains(r) && l.count > 1 { return (el, r, l) }
        cur = attr(el, kAXParentAttribute as String).map { $0 as! AXUIElement }
        depth += 1
    }
    return (hit, role, label)   // nothing better found — keep the raw hit
}
// Point hit-testing (AXUIElementCopyElementAtPosition) can pierce THROUGH an overlay (autocomplete
// dropdown, popover) and return the page element BEHIND it. When the hit is a bare container, fall back
// to the web-area ENUMERATE and take the nearest interactive element to the click — that list has the
// real overlay control (a MenuItem/Option) with its label + path.
// FAST spatial hit-test: from the hit element, drill DOWN following the single child whose frame
// contains the point (one path, not the whole tree — cheap enough for the tap callback), then climb UP
// to the actionable control. This resolves article-body links that AXUIElementCopyElementAtPosition
// returns as the bare AXWebArea root.
func webElementNear(_ hit: AXUIElement, _ x: Double, _ y: Double) -> (role: String, label: String, path: String)? {
    let p = CGPoint(x: x, y: y)
    var node = hit
    for _ in 0..<30 {
        guard let kids = attr(node, kAXChildrenAttribute as String) as? [AXUIElement] else { break }
        var next: AXUIElement? = nil
        for k in kids { if let f = axFrame(k), f.contains(p) { next = k; break } }
        if let n = next { node = n } else { break }
    }
    let better = resolveClickable(node, role: (attr(node, kAXRoleAttribute as String) as? String) ?? "", label: axLabel(node))
    if better.label.count > 1 { return (better.role, better.label, axPath(better.el)) }
    return nil
}
let watchCallback: CGEventTapCallBack = { _, type, event, _ in
    // Re-arm if macOS disabled the tap for being slow / on user input — else all further events vanish.
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let t = watchTapRef { CGEvent.tapEnable(tap: t, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    let now = Date()
    if type == .leftMouseDown || type == .rightMouseDown {
        flushType()
        let loc = event.location
        var role = "", label = "", sub = "", clickPath = "", fx = 0.0, fy = 0.0, fw = 0.0, fh = 0.0
        // AX hit-test is OK here — clicks arrive at human speed, not in rapid bursts like typing.
        if let el = systemWideElementAt(loc) {
            // SCOPE: on a browser, only record clicks INSIDE the web page. A click on the address bar /
            // tabs / toolbar is browser chrome, not a route step — skip it entirely.
            if isBrowserFront() && !isInWebContent(el) { return Unmanaged.passUnretained(event) }
            role = (attr(el, kAXRoleAttribute as String) as? String) ?? ""
            sub = (attr(el, kAXSubroleAttribute as String) as? String) ?? ""
            label = axLabel(el)
            if let fr = axFrame(el) { fx = fr.minX; fy = fr.minY; fw = fr.width; fh = fr.height }
            let better = resolveClickable(el, role: role, label: label)   // climb to the real control
            role = better.role; label = better.label
            clickPath = axPath(better.el)   // structural identity of the real control
            // Overlay pierce-through: hit-test gave a bare unlabeled container → use the enumerate's
            // nearest interactive element (the real dropdown/menu item under the cursor).
            if label.count <= 1 || !actionableRoles.contains(role) {
                if let alt = webElementNear(el, loc.x, loc.y) { role = alt.role; label = alt.label; clickPath = alt.path }
            }
        }
        lastClickLabel = label; lastClickRole = role
        lastClickSecure = sub.contains("Secure") || role.contains("Secure") || labelLooksSecret(label)
        let containerRoles: Set<String> = ["", "AXGroup", "AXScrollArea", "AXStaticText", "AXUnknown", "AXSplitGroup", "AXLayoutArea", "AXImage"]
        let hit = label.count > 1 || (actionableRoles.contains(role) && !containerRoles.contains(role))
        emitEvent(["kind": "click", "t": now.timeIntervalSince1970,
                   "button": type == .rightMouseDown ? "right" : "left",
                   "x": Int(loc.x), "y": Int(loc.y), "app": watchFrontApp(),
                   "role": role, "label": label, "hit": hit, "path": clickPath,
                   "frame": ["x": Int(fx), "y": Int(fy), "w": Int(fw), "h": Int(fh)]])
    } else if type == .keyDown {
        let keycode = event.getIntegerValueField(.keyboardEventKeycode)
        if keycode == 36 || keycode == 76 || keycode == 48 {   // Return / Enter / Tab commit the field
            flushType()
            emitEvent(["kind": "key", "t": now.timeIntervalSince1970,
                       "key": keycode == 48 ? "tab" : "return", "app": watchFrontApp()])
        } else if keycode == 51 {   // Backspace — apply it to the buffer, don't store the control char
            if !typeSecret && !typeBuffer.isEmpty { typeBuffer.removeLast() }
        } else {
            // FAST PATH — no AX call. Field label + secret come from the preceding click. (Tab-into-
            // field moves focus without a click, so the label may be stale, but the secret flag and
            // label-regex still keep a password from ever being recorded as text.)
            if typeBuffer.isEmpty && !typeSecret {
                typeFieldLabel = lastClickLabel; typeFieldRole = lastClickRole
                typeSecret = lastClickSecure || labelLooksSecret(lastClickLabel)
            }
            if !typeSecret {
                var chars = [UniChar](repeating: 0, count: 4); var len = 0
                event.keyboardGetUnicodeString(maxStringLength: 4, actualStringLength: &len, unicodeString: &chars)
                if len > 0 { typeBuffer += String(utf16CodeUnits: chars, count: len) }
            }
        }
        lastKeyAt = now
    }
    return Unmanaged.passUnretained(event)
}
func runWatch() {
    let mask: CGEventMask = (1 << CGEventType.leftMouseDown.rawValue) |
                            (1 << CGEventType.rightMouseDown.rawValue) |
                            (1 << CGEventType.keyDown.rawValue)
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                      options: .listenOnly, eventsOfInterest: mask,
                                      callback: watchCallback, userInfo: nil) else {
        out(["ok": false, "error": "could not create event tap — grant Accessibility permission"])
    }
    watchTapRef = tap   // so the callback can re-arm it after a timeout
    let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    emitEvent(["kind": "ready", "t": Date().timeIntervalSince1970])
    let timer = Timer(timeInterval: 0.4, repeats: true) { _ in
        if (!typeBuffer.isEmpty || typeSecret) && Date().timeIntervalSince(lastKeyAt) > 1.2 { flushType() }
    }
    RunLoop.current.add(timer, forMode: .common)
    CFRunLoopRun()
}

switch cmd {
case "enumerate":
    // optional cap arg: `enumerate 240` — replay grounding asks for more on huge pages (Amazon's nav
    // overflowed 120 and "Customer Service" was never collected); default stays 120 for everyone else.
    guard let (app, name) = frontAppElement() else { out(["ok": false, "error": "no front app"]) }
    let capArg = args.count > 1 ? (Int(args[1]) ?? 120) : 120
    let r = enumerateSmart(app, cap: max(20, min(capArg, 400)))
    out(["ok": true, "app": name, "web": r.web, "elements": r.els, "text": r.text, "waFrame": r.wa])
case "focusedrole":
    // The role/subrole/value of the currently-focused element — replay checks this BEFORE typing so it
    // never types into the page body (which fires site shortcuts → the blank-tab bug on two-stage widgets).
    guard let (app, _) = frontAppElement() else { out(["ok": false, "error": "no front app"]) }
    if let f = attr(app, kAXFocusedUIElementAttribute as String) {
        let fe = f as! AXUIElement
        let role = (attr(fe, kAXRoleAttribute as String) as? String) ?? ""
        let sub = (attr(fe, kAXSubroleAttribute as String) as? String) ?? ""
        let val = (attr(fe, kAXValueAttribute as String) as? String) ?? ""
        out(["ok": true, "role": role, "subrole": sub, "value": val, "label": axLabel(fe)])
    } else { out(["ok": true, "role": "", "subrole": "", "value": "", "label": ""]) }
case "move":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { out(["ok": false, "error": "move X Y"]) }
    smoothMove(x, y); out(["ok": true])
case "click", "leftclick":
    if args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) { warpTo(x, y); usleep(12000); clickAt(x, y) }   // teleport + hover-settle so the click registers
    else { let p = CGEvent(source: nil)?.location ?? .zero; clickAt(p.x, p.y) }
    out(["ok": true])
case "rightclick":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { out(["ok": false, "error": "rightclick X Y"]) }
    warpTo(x, y); usleep(12000); clickAt(x, y, button: .right); out(["ok": true])
case "doubleclick":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { out(["ok": false, "error": "doubleclick X Y"]) }
    warpTo(x, y); usleep(12000); clickAt(x, y, count: 2); out(["ok": true])
case "type":
    guard args.count >= 2 else { out(["ok": false, "error": "type \"text\""]) }
    typeString(args[1]); out(["ok": true])
case "key":
    guard args.count >= 2, pressCombo(args[1]) else { out(["ok": false, "error": "unknown key combo"]) }
    out(["ok": true])
case "scroll":
    let dx = args.count > 1 ? Int32(args[1]) ?? 0 : 0, dy = args.count > 2 ? Int32(args[2]) ?? 0 : 0
    post(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
    out(["ok": true])
case "findclick":
    guard args.count >= 2, let (app, name) = frontAppElement() else { out(["ok": false, "error": "findclick \"label\""]) }
    // Search the WEB AREA deeply first (page controls live 15-45 levels down); app-shallow as fallback.
    let fcRoot: AXUIElement? = bestWebArea(app)
    let el = (fcRoot != nil ? findByLabelDeep(fcRoot!, args[1]) : nil) ?? findByLabel(app, args[1])
    guard let el else { out(["ok": false, "error": "no control matching \"\(args[1])\" in \(name)"]) }
    let r = AXUIElementPerformAction(el, kAXPressAction as CFString)
    var fcRes: [String: Any] = ["ok": r == .success, "app": name, "action": "press"]
    if let f = axFrame(el) { fcRes["x"] = Int(f.midX); fcRes["y"] = Int(f.midY) }   // fresh coords for a fallback click
    out(fcRes)
case "focus":
    // FOCUS — read only the CONTROLS + TEXT in a vertical band around (X,Y): the local "section" a
    // human shifts their gaze to. Cuts the noise on dense pages so the model concentrates on the part
    // that matters (e.g. the cancellation panel: its instruction + item checkbox + reason + button).
    guard args.count >= 3, let fx = Double(args[1]), let fy = Double(args[2]) else { out(["ok": false, "error": "focus X Y"]) }
    guard let (app, name) = frontAppElement() else { out(["ok": false, "error": "no front app"]) }
    let band = CGRect(x: 0, y: fy - 300, width: 100000, height: 600)
    if let wa = bestWebArea(app) {
        var fEls = enumerate(wa, clip: band, cap: 60, maxDepth: 45)
        for i in 0..<fEls.count { fEls[i]["i"] = i }
        out(["ok": true, "app": name, "web": true, "focused": true, "elements": fEls, "text": collectText(wa, clip: band)])
    } else {
        var fEls = enumerate(app, clip: band, cap: 60, maxDepth: 20)
        for i in 0..<fEls.count { fEls[i]["i"] = i }
        out(["ok": true, "app": name, "web": false, "focused": true, "elements": fEls, "text": []])
    }
case "screeninfo":
    // Logical point size of the main screen + backing scale. Vision reads a Retina screenshot
    // (native pixels), but clicks use points — so coordinates must be divided by (pixels/points).
    if let scr = NSScreen.main {
        out(["ok": true, "pointsW": Int(scr.frame.width), "pointsH": Int(scr.frame.height),
             "scale": scr.backingScaleFactor])
    } else { out(["ok": false, "error": "no main screen"]) }
case "missioncontrol":
    // Bulletproof, shortcut-independent (ctrl+up no-ops if the user remapped it). Shows all windows so
    // the phone can tap the one it wants.
    let mc = Process(); mc.launchPath = "/usr/bin/open"; mc.arguments = ["-a", "Mission Control"]; try? mc.run(); mc.waitUntilExit()
    out(["ok": true])
case "activate":
    // Raise an app to the front (by name) — used to re-focus the task's target app when the HUD or a
    // notification steals focus mid-task.
    guard args.count >= 2 else { out(["ok": false, "error": "activate \"App Name\""]) }
    let target = args[1].lowercased()
    let running = NSWorkspace.shared.runningApplications.first { ($0.localizedName ?? "").lowercased().contains(target) }
    if let r = running { r.activate(options: [.activateIgnoringOtherApps]); out(["ok": true, "app": r.localizedName ?? target]) }
    else { out(["ok": false, "error": "app not running: \(args[1])"]) }
case "frontapp":
    guard let (app, name) = frontAppElement() else { out(["ok": false, "error": "no front app"]) }
    let focused = attr(app, kAXFocusedUIElementAttribute as String)
    var focusInfo = ""
    if let f = focused { let fe = f as! AXUIElement; focusInfo = (attr(fe, kAXRoleAttribute as String) as? String) ?? "" }
    out(["ok": true, "app": name, "focused": focusInfo])
case "screenshot":
    guard args.count >= 2 else { out(["ok": false, "error": "screenshot /path.png"]) }
    let t = Process(); t.launchPath = "/usr/sbin/screencapture"; t.arguments = ["-x", args[1]]
    t.launch(); t.waitUntilExit()
    out(["ok": t.terminationStatus == 0, "path": args[1]])
case "watch":
    // LEARN-BY-WATCHING recorder. Streams ONE JSON line per USER action (a click, or a committed run
    // of typed text) to stdout until the process is killed. Each event carries the AX element under
    // the cursor (role + label + frame) and the frontmost app — enough to REPLAY the action later by
    // re-grounding that element through the eyes, not by blind coordinates. Passwords are never
    // recorded as text: a keystroke into a secure/password field is emitted as a <SECRET> marker so
    // the value is filled from the vault at replay, never captured here.
    runWatch()
default:
    out(["ok": false, "error": "unknown command: \(cmd)"])
}
