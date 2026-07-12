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
func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap) }
func moveTo(_ x: Double, _ y: Double) {
    post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left))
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
    for _ in 0..<count {
        let d = CGEvent(mouseEventSource: nil, mouseType: down, mouseCursorPosition: p, mouseButton: button)
        if count > 1 { d?.setIntegerValueField(.mouseEventClickState, value: Int64(count)) }
        post(d)
        let u = CGEvent(mouseEventSource: nil, mouseType: up, mouseCursorPosition: p, mouseButton: button)
        if count > 1 { u?.setIntegerValueField(.mouseEventClickState, value: Int64(count)) }
        post(u)
        usleep(40000)
    }
}

// ── Keyboard ──────────────────────────────────────────────────────────────────
func typeString(_ s: String) {
    for ch in s.unicodeScalars {
        let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
        var u = UniChar(ch.value == 10 ? 13 : ch.value)   // treat \n as return
        e?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
        post(e)
        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
        post(up)
        usleep(6000)
    }
}
let KEYCODES: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "esc": 53, "escape": 53,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "a": 0, "c": 8, "v": 9, "x": 7, "z": 6, "s": 1, "w": 13, "t": 17, "l": 37, "f": 3, "r": 15, "n": 45,
    "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25, "0": 29,
]
func pressCombo(_ combo: String) -> Bool {
    let parts = combo.lowercased().split(separator: "+").map(String.init)
    guard let keyName = parts.last, let code = KEYCODES[keyName] else { return false }
    var flags: CGEventFlags = []
    for m in parts.dropLast() {
        switch m { case "cmd", "command": flags.insert(.maskCommand); case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate); case "ctrl", "control": flags.insert(.maskControl); default: break }
    }
    let d = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true); d?.flags = flags; post(d)
    usleep(20000)
    let u = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false); u?.flags = flags; post(u)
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
func enumerate(_ root: AXUIElement) -> [[String: Any]] {
    var out: [[String: Any]] = []
    func label(_ el: AXUIElement) -> String {
        for a in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, "AXHelp", "AXPlaceholderValue"] {
            if let s = attr(el, a as String) as? String, !s.trimmingCharacters(in: .whitespaces).isEmpty {
                return String(s.prefix(60)).replacingOccurrences(of: "\n", with: " ")
            }
        }
        return ""
    }
    func walk(_ el: AXUIElement, _ depth: Int) {
        if depth > 16 || out.count >= 70 { return }
        if let role = attr(el, kAXRoleAttribute as String) as? String {
            let short = role.replacingOccurrences(of: "AX", with: "")
            if INTERACTIVE.contains(short), let f = axFrame(el), f.width > 2, f.height > 2 {
                let lbl = label(el)
                let isField = short.contains("TextField") || short.contains("TextArea") || short.contains("SearchField")
                if !lbl.isEmpty || isField {
                    out.append(["i": out.count, "role": short, "label": lbl.isEmpty ? "(\(short))" : lbl,
                                "x": Int(f.midX), "y": Int(f.midY), "field": isField])
                }
            }
        }
        if let kids = attr(el, kAXChildrenAttribute as String) as? [AXUIElement] {
            for k in kids { walk(k, depth + 1) }
        }
    }
    walk(root, 0)
    return out
}

// ── Dispatch ──────────────────────────────────────────────────────────────────
switch cmd {
case "enumerate":
    guard let (app, name) = frontAppElement() else { out(["ok": false, "error": "no front app"]) }
    let els = enumerate(app)
    out(["ok": true, "app": name, "elements": els])
case "move":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { out(["ok": false, "error": "move X Y"]) }
    smoothMove(x, y); out(["ok": true])
case "click", "leftclick":
    if args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) { smoothMove(x, y); usleep(60000); clickAt(x, y) }
    else { let p = CGEvent(source: nil)?.location ?? .zero; clickAt(p.x, p.y) }
    out(["ok": true])
case "rightclick":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { out(["ok": false, "error": "rightclick X Y"]) }
    smoothMove(x, y); usleep(60000); clickAt(x, y, button: .right); out(["ok": true])
case "doubleclick":
    guard args.count >= 3, let x = Double(args[1]), let y = Double(args[2]) else { out(["ok": false, "error": "doubleclick X Y"]) }
    smoothMove(x, y); usleep(60000); clickAt(x, y, count: 2); out(["ok": true])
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
    guard let el = findByLabel(app, args[1]) else { out(["ok": false, "error": "no control matching \"\(args[1])\" in \(name)"]) }
    let r = AXUIElementPerformAction(el, kAXPressAction as CFString)
    out(["ok": r == .success, "app": name, "action": "press"])
case "screeninfo":
    // Logical point size of the main screen + backing scale. Vision reads a Retina screenshot
    // (native pixels), but clicks use points — so coordinates must be divided by (pixels/points).
    if let scr = NSScreen.main {
        out(["ok": true, "pointsW": Int(scr.frame.width), "pointsH": Int(scr.frame.height),
             "scale": scr.backingScaleFactor])
    } else { out(["ok": false, "error": "no main screen"]) }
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
default:
    out(["ok": false, "error": "unknown command: \(cmd)"])
}
