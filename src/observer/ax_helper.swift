import Cocoa
import ApplicationServices

let juniorDir  = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior")
let eventsFile = juniorDir.appendingPathComponent("focus_events.jsonl")
let modeFile   = juniorDir.appendingPathComponent("mode.json")

if !FileManager.default.fileExists(atPath: eventsFile.path) {
    FileManager.default.createFile(atPath: eventsFile.path, contents: nil)
}

// ── Mode ──────────────────────────────────────────────────────────────────────

func getMode() -> String {
    guard let data = try? Data(contentsOf: modeFile),
          let obj  = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let mode = obj["mode"] as? String
    else { return "active" }
    return mode
}

// ── Helpers ───────────────────────────────────────────────────────────────────

func iso8601Now() -> String {
    ISO8601DateFormatter().string(from: Date())
}

func appendEvent(_ dict: [String: Any]) {
    guard var jsonData = try? JSONSerialization.data(withJSONObject: dict),
          let fh = FileHandle(forWritingAtPath: eventsFile.path)
    else { return }
    jsonData.append(contentsOf: "\n".utf8)
    fh.seekToEndOfFile()
    fh.write(jsonData)
    fh.closeFile()
}

func safeString(_ element: AXUIElement, _ attribute: String) -> String? {
    var value: AnyObject?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
          let str = value as? String, !str.isEmpty
    else { return nil }
    return str
}

func isSecureField(_ element: AXUIElement) -> Bool {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, "AXIsPasswordField" as CFString, &value) == .success
        && (value as? Bool == true)
}

func isPrivateBrowserWindow(_ title: String?) -> Bool {
    guard let t = title?.lowercased() else { return false }
    return t.contains("private") || t.contains("incognito")
}

// ── Reading permissions ───────────────────────────────────────────────────────

func canReadApp(_ appName: String) -> Bool {
    let permPath = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".junior/reading_permissions.json").path
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: permPath)),
          let perms = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return true }

    let mode = perms["mode"] as? String ?? "all"
    if mode == "blind" { return false }

    let blocked = perms["blocked"] as? [String] ?? []
    let normalized = appName.lowercased()
    return !blocked.contains { normalized.contains($0) || $0.contains(normalized) }
}

func canReadBundleId(_ bundleId: String) -> Bool {
    let alwaysSkip = [
        "com.apple.loginwindow",
        "com.apple.ActivityMonitor",
        "com.apple.finder",
    ]
    return !alwaysSkip.contains(bundleId)
}

// ── App-specific deep context ────────────────────────────────────────────────

func collectAllText(_ element: AXUIElement, maxDepth: Int = 6, maxChars: Int = 5000) -> String {
    var texts: [String] = []
    var charCount = 0
    let attrs: [CFString] = [kAXValueAttribute as CFString, kAXTitleAttribute as CFString, kAXDescriptionAttribute as CFString]

    func walk(_ el: AXUIElement, depth: Int) {
        guard depth > 0, charCount < maxChars else { return }
        // Skip menu bars and menu items — they're OS-level noise, not screen content
        var roleVal: AnyObject?
        if AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleVal) == .success,
           let role = roleVal as? String,
           role == "AXMenuBar" || role == "AXMenu" || role == "AXMenuItem" || role == "AXMenuBarItem" {
            return
        }
        for attr in attrs {
            var value: AnyObject?
            if AXUIElementCopyAttributeValue(el, attr, &value) == .success,
               let text = value as? String, text.count > 1 {
                texts.append(text)
                charCount += text.count
                break
            }
        }
        var children: AnyObject?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &children) == .success,
           let childArray = children as? [AXUIElement] {
            for child in childArray { walk(child, depth: depth - 1) }
        }
    }

    walk(element, depth: maxDepth)
    return texts.joined(separator: "\n")
}

func getFocusedValue(_ app: AXUIElement) -> String? {
    var focused: AnyObject?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
          let fr = focused else { return nil }
    var value: AnyObject?
    guard AXUIElementCopyAttributeValue(fr as! AXUIElement, kAXValueAttribute as CFString, &value) == .success
    else { return nil }
    return value as? String
}

func readTelegramContext(_ app: AXUIElement, _ windowTitle: String) -> [String: Any] {
    var result: [String: Any] = ["app_context": "telegram"]
    let contact = windowTitle.components(separatedBy: " — ").first?
        .trimmingCharacters(in: .whitespaces) ?? ""
    if !contact.isEmpty && contact != "Telegram" { result["contact"] = contact }
    let allText = collectAllText(app, maxDepth: 8, maxChars: 3000)
    let lines = allText.components(separatedBy: "\n")
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { $0.count > 2 && !$0.hasPrefix("Telegram") }
    result["recent_messages"] = Array(lines.suffix(15))
    if let draft = getFocusedValue(app), !draft.isEmpty { result["draft"] = draft }
    return result
}

func readVSCodeContext(_ app: AXUIElement, _ windowTitle: String) -> [String: Any] {
    var result: [String: Any] = ["app_context": "vscode"]
    let parts = windowTitle.components(separatedBy: " — ")
    result["file"] = parts.first?.trimmingCharacters(in: .whitespaces) ?? ""
    if parts.count > 1 { result["project"] = parts[1].trimmingCharacters(in: .whitespaces) }
    let content = collectAllText(app, maxDepth: 8, maxChars: 4000)
    result["code_preview"] = String(content.prefix(3000))
    let errorKW = ["error", "Error", "ENOENT", "failed", "Cannot find", "undefined",
                   "TypeError", "SyntaxError", "ReferenceError"]
    let errorLines = content.components(separatedBy: "\n").filter { line in
        errorKW.contains { line.contains($0) }
    }
    result["has_error"] = !errorLines.isEmpty
    result["errors"] = Array(errorLines.prefix(3))
    return result
}

func readTerminalContext(_ app: AXUIElement, _ windowTitle: String) -> [String: Any] {
    var result: [String: Any] = ["app_context": "terminal"]
    let titleParts = windowTitle.components(separatedBy: " — ")
    result["project"] = titleParts.first?.trimmingCharacters(in: .whitespaces) ?? ""
    let content = collectAllText(app, maxDepth: 5, maxChars: 3000)
    result["output"] = String(content.suffix(2000))
    let cmdMarkers = ["$ ", "% ", "❯ ", "➜ "]
    let lines = content.components(separatedBy: "\n")
    if let lastCmd = lines.reversed().first(where: { line in cmdMarkers.contains { line.contains($0) } }) {
        var cleaned = lastCmd
        for marker in cmdMarkers {
            if let range = cleaned.range(of: marker) { cleaned = String(cleaned[range.upperBound...]); break }
        }
        result["last_command"] = cleaned.trimmingCharacters(in: .whitespaces)
    }
    let errorKW = ["error", "Error", "ENOENT", "failed", "not found", "permission denied", "EACCES", "Cannot"]
    if let errorLine = lines.reversed().first(where: { line in errorKW.contains { line.contains($0) } }) {
        result["has_error"] = true
        result["error_text"] = errorLine
    } else {
        result["has_error"] = false
        result["error_text"] = ""
    }
    return result
}

func readBrowserContext(_ app: AXUIElement, _ windowTitle: String) -> [String: Any] {
    var result: [String: Any] = ["app_context": "browser"]
    if windowTitle.contains("Claude") {
        result["app_context"] = "claude_work"
        result["topic"] = windowTitle.components(separatedBy: " - Claude").first?
            .trimmingCharacters(in: .whitespaces) ?? ""
        return result
    }
    if windowTitle.contains("WhatsApp") {
        result["app_context"] = "whatsapp_web"
        let content = collectAllText(app, maxDepth: 8, maxChars: 3000)
        let lines = content.components(separatedBy: "\n").filter { $0.count > 2 }
        result["recent_messages"] = Array(lines.suffix(20))
        if let draft = getFocusedValue(app), !draft.isEmpty { result["draft"] = draft }
        return result
    }
    if windowTitle.contains("Netflix") {
        result["app_context"] = "netflix"
        var show = windowTitle
        for s in ["- Netflix", "- Google Chrome", "- Safari"] { show = show.replacingOccurrences(of: s, with: "") }
        result["show"] = show.trimmingCharacters(in: .whitespaces) == "Home" ? "browsing" : show.trimmingCharacters(in: .whitespaces)
        return result
    }
    if windowTitle.contains("YouTube") {
        result["app_context"] = "youtube"
        var video = windowTitle
        for s in ["- YouTube", "- Google Chrome", "- Safari"] { video = video.replacingOccurrences(of: s, with: "") }
        let v = video.trimmingCharacters(in: .whitespaces)
        result["video"] = v
        let learningKW = ["tutorial", "course", "learn", "how to", "guide", "explained"]
        result["is_learning"] = learningKW.contains { v.lowercased().contains($0) }
        return result
    }
    let content = collectAllText(app, maxDepth: 6, maxChars: 2000)
    result["content_preview"] = content
    result["title"] = windowTitle
    return result
}

func readMessagesContext(_ app: AXUIElement, _ windowTitle: String) -> [String: Any] {
    var result: [String: Any] = ["app_context": "imessage"]
    result["contact"] = windowTitle
    let content = collectAllText(app, maxDepth: 8, maxChars: 3000)
    let lines = content.components(separatedBy: "\n").filter { $0.count > 2 }
    result["recent_messages"] = Array(lines.suffix(15))
    if let draft = getFocusedValue(app), !draft.isEmpty { result["draft"] = draft }
    return result
}

// ── Content fingerprinting state ─────────────────────────────────────────────

var contentHashCache: [String: String]   = [:]  // bundleId → text fingerprint
var lastTitleCache:   [String: String]   = [:]  // bundleId → last window title seen
var lastSeenTime:     [String: Date]     = [:]  // bundleId → when user left
var lastReadTime:     [String: Date]     = [:]  // bundleId → when last AX read
var knownMessages:    [String: [String]] = [:]  // contactKey → message array
var messageBookmark:  [String: String]   = [:]  // contactKey → last message seen
var previousBundleId: String?            = nil  // app being left on next switch

let MAX_CACHE_SIZE = 50

func trimCache<K: Hashable, V>(_ dict: inout [K: V]) {
    guard dict.count > MAX_CACHE_SIZE else { return }
    let excess = dict.count - MAX_CACHE_SIZE
    for key in dict.keys.prefix(excess) { dict.removeValue(forKey: key) }
}

// ── Fingerprint helpers ───────────────────────────────────────────────────────

func contentFingerprint(_ messages: [String]) -> String {
    let tail = messages.suffix(3).joined(separator: "|")
    let norm = tail
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: " +", with: " ", options: .regularExpression)
    return String(norm.prefix(64))
}

func textFingerprint(_ text: String) -> String {
    let norm = text
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .components(separatedBy: .newlines)
        .filter { !$0.isEmpty }
        .prefix(5)
        .joined(separator: "|")
    return String(norm.prefix(64))
}

// ── Message delta ─────────────────────────────────────────────────────────────

func getNewMessages(_ current: [String], contactKey: String) -> [String] {
    guard let bookmark = messageBookmark[contactKey] else {
        // First time — store bookmark, return only last 5 (not full history)
        messageBookmark[contactKey] = current.last ?? ""
        knownMessages[contactKey]   = current
        trimCache(&messageBookmark)
        trimCache(&knownMessages)
        return Array(current.suffix(5))
    }
    if let lastIdx = current.lastIndex(of: bookmark) {
        let newOnes = Array(current[(lastIdx + 1)...])
        if newOnes.isEmpty { return [] }
        messageBookmark[contactKey] = current.last ?? bookmark
        knownMessages[contactKey]   = current
        trimCache(&messageBookmark)
        trimCache(&knownMessages)
        return newOnes
    }
    // Bookmark not found (scrolled away or view changed) — safe delta of 3
    messageBookmark[contactKey] = current.last ?? ""
    knownMessages[contactKey]   = current
    trimCache(&messageBookmark)
    trimCache(&knownMessages)
    return Array(current.suffix(3))
}

// ── Read gate ─────────────────────────────────────────────────────────────────

func shouldRead(_ bundleId: String, _ windowTitle: String) -> Bool {
    let now = Date()
    let awayDuration: TimeInterval
    if let lastSeen = lastSeenTime[bundleId] {
        awayDuration = now.timeIntervalSince(lastSeen)
    } else {
        awayDuration = 999  // never seen → treat as long absence
    }
    // Away > 5 min → reset content cache, always read fresh
    if awayDuration > 300 {
        contentHashCache.removeValue(forKey: bundleId)
        lastReadTime.removeValue(forKey: bundleId)
        // Don't clear messageBookmark — keep delta position across short absences
        return true
    }
    // Same title, read within last 60s → nothing new to see
    if let lastTitle = lastTitleCache[bundleId],
       lastTitle == windowTitle,
       let lastRead = lastReadTime[bundleId],
       now.timeIntervalSince(lastRead) < 60 {
        return false
    }
    return true
}

func recordAppLeft(_ bundleId: String) {
    lastSeenTime[bundleId] = Date()
    trimCache(&lastSeenTime)
}

// ── Deep read ─────────────────────────────────────────────────────────────────

func deepReadApp(_ appName: String, _ bundleId: String, _ windowTitle: String) -> [String: Any]? {
    guard canReadBundleId(bundleId) else { return nil }
    guard canReadApp(appName) else { return ["app_context": "blocked_by_user"] }

    let terminalBundleIds: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2",
        "dev.warp.Warp-Stable", "com.mitchellh.ghostty", "io.alacritty",
    ]
    if terminalBundleIds.contains(bundleId) {
        return ["app_context": "terminal_skipped"]
    }

    // Gate: skip read if nothing has changed since last visit
    guard shouldRead(bundleId, windowTitle) else {
        return ["app_context": "unchanged", "skipped": true]
    }

    guard let frontApp = NSWorkspace.shared.frontmostApplication else { return nil }
    let axApp = AXUIElementCreateApplication(frontApp.processIdentifier)

    var result: [String: Any]
    let isChatApp: Bool

    switch bundleId {
    case "ru.keepcoder.Telegram":
        result = readTelegramContext(axApp, windowTitle)
        isChatApp = true
    case "com.apple.MobileSMS":
        result = readMessagesContext(axApp, windowTitle)
        isChatApp = true
    case "com.microsoft.VSCode", "com.todesktop.230313mzl4w4u92":
        result = readVSCodeContext(axApp, windowTitle)
        isChatApp = false
    case "com.google.Chrome", "com.apple.Safari", "org.mozilla.firefox":
        result = readBrowserContext(axApp, windowTitle)
        let ctx = result["app_context"] as? String ?? ""
        isChatApp = (ctx == "whatsapp_web")
    default:
        return nil
    }

    // Update read-time immediately after AX access — throttles future shouldRead checks
    lastTitleCache[bundleId] = windowTitle
    lastReadTime[bundleId]   = Date()
    trimCache(&lastTitleCache)
    trimCache(&lastReadTime)

    let appCtx = result["app_context"] as? String ?? ""

    if isChatApp {
        // Determine contact key for delta tracking
        let contact: String
        let prefix: String
        switch appCtx {
        case "telegram":
            contact = result["contact"] as? String ?? "unknown"
            prefix  = "telegram"
        case "whatsapp_web":
            contact = windowTitle.components(separatedBy: " - WhatsApp").first?
                .trimmingCharacters(in: .whitespaces) ?? windowTitle
            prefix  = "whatsapp"
        default:  // imessage
            contact = result["contact"] as? String ?? "unknown"
            prefix  = "imessage"
        }
        let contactKey  = "\(prefix)_\(contact)"
        let allMessages = result["recent_messages"] as? [String] ?? []
        let newMessages = getNewMessages(allMessages, contactKey: contactKey)
        if newMessages.isEmpty {
            return ["app_context": "no_new_messages", "skipped": true]
        }
        result["recent_messages"] = newMessages
        result["is_delta"]        = true
        return result
    } else {
        // Non-chat: fingerprint visible content, skip if unchanged
        let contentText = (result["code_preview"]    as? String) ??
                          (result["content_preview"] as? String) ??
                          (result["output"]          as? String) ?? ""
        let newFP = textFingerprint(contentText)
        let oldFP = contentHashCache[bundleId] ?? ""
        if !contentText.isEmpty && newFP == oldFP {
            return ["app_context": "unchanged", "skipped": true]
        }
        contentHashCache[bundleId] = newFP
        trimCache(&contentHashCache)
        return result
    }
}

// Read up to 2000 chars from the focused element (and its parent as fallback)
func getDeepText(_ appElement: AXUIElement) -> String? {
    var focusedRaw: AnyObject?
    AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedRaw)
    guard let fr = focusedRaw else { return nil }
    let el = fr as! AXUIElement  // CF type: unconditional bridge
    if isSecureField(el) { return nil }

    if let val = safeString(el, kAXValueAttribute as String) {
        let s = String(val.prefix(2000)).trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.isEmpty { return s }
    }

    var parentRaw: AnyObject?
    AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &parentRaw)
    if let pr = parentRaw {
        let parent = pr as! AXUIElement
        if let val = safeString(parent, kAXValueAttribute as String) {
            let s = String(val.prefix(2000)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !s.isEmpty { return s }
        }
    }
    return nil
}

func getUIElements(_ appElement: AXUIElement) -> [[String: String]] {
    var results: [[String: String]] = []
    let interactiveRoles: Set<String> = [
        "AXButton", "AXLink", "AXTextField", "AXTextArea",
        "AXTextView", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
        "AXMenuItem", "AXTab", "AXCell"
    ]

    func walk(_ el: AXUIElement, depth: Int) {
        guard depth < 8 else { return }

        let role = safeString(el, kAXRoleAttribute as String) ?? ""
        if role == "AXMenuBar" || role == "AXMenuBarItem" { return }

        let label = safeString(el, kAXTitleAttribute as String)
            ?? safeString(el, kAXDescriptionAttribute as String)
            ?? safeString(el, kAXValueAttribute as String)
            ?? ""

        if interactiveRoles.contains(role) && !label.isEmpty {
            var item: [String: String] = [
                "role":  role,
                "label": String(label.prefix(100))
            ]
            var enabled: AnyObject?
            if AXUIElementCopyAttributeValue(el, kAXEnabledAttribute as CFString, &enabled) == .success,
               let isEnabled = enabled as? Bool, !isEnabled {
                item["disabled"] = "true"
            }
            var focused: AnyObject?
            if AXUIElementCopyAttributeValue(el, kAXFocusedAttribute as CFString, &focused) == .success,
               let isFocused = focused as? Bool, isFocused {
                item["focused"] = "true"
            }
            results.append(item)
        }

        var childrenRaw: AnyObject?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRaw) == .success,
           let children = childrenRaw as? [AXUIElement] {
            for child in children.prefix(30) {
                walk(child, depth: depth + 1)
            }
        }
    }

    walk(appElement, depth: 0)
    return Array(results.prefix(50))
}

// Capture a snapshot of the active app and emit it as JSON on stdout + file
func emitEvent(type: String, app: NSRunningApplication, bundleId: String) {
    let mode = getMode()
    if mode == "private" { return }

    let pid        = app.processIdentifier
    let appName    = app.localizedName ?? ""
    let appElement = AXUIElementCreateApplication(pid)

    // Window title
    var winEl: AnyObject?
    AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &winEl)
    let winTitle = winEl.flatMap { safeString($0 as! AXUIElement, kAXTitleAttribute as String) }
    if isPrivateBrowserWindow(winTitle) { return }

    // URL (browser address bar via focused element)
    var focusedRaw2: AnyObject?
    AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedRaw2)
    var url: String? = nil
    var isTyping = false
    if let fr2 = focusedRaw2 {
        let el = fr2 as! AXUIElement  // CF type: unconditional bridge
        url = safeString(el, "AXURL") ?? safeString(el, kAXURLAttribute as String)
        if type == "value_change" {
            let role = safeString(el, kAXRoleAttribute as String) ?? ""
            isTyping = (role == "AXTextArea" || role == "AXTextField" || role == "AXTextView")
        }
    }

    // Document path (VS Code / editors)
    var docEl: AnyObject?
    AXUIElementCopyAttributeValue(appElement, kAXDocumentAttribute as CFString, &docEl)
    let doc = docEl as? String

    // Visible text — only for structured events; skip for typing/value_change noise
    let visibleText = (type == "app_switch" || type == "focus_change") ? getDeepText(appElement) : nil

    var event: [String: Any] = [
        "ts":       iso8601Now(),
        "event":    type,
        "app":      appName,
        "bundleId": bundleId,
        "passive":  mode == "passive",
    ]
    if let t = winTitle    { event["windowTitle"] = t }
    if let u = url         { event["url"] = u }
    if let d = doc         { event["document"] = d }
    if let v = visibleText { event["visibleText"] = v }
    if isTyping            { event["isTyping"] = true }

    // Deep structured context for known apps
    if type == "app_switch" || type == "focus_change" {
        if let deepCtx = deepReadApp(appName, bundleId, winTitle ?? "") {
            event["deepContext"] = deepCtx
        }
        // Capture UI controls
        let controls = getUIElements(appElement)
        if !controls.isEmpty {
            event["controls"] = controls
        }
    }

    if let data = try? JSONSerialization.data(withJSONObject: event),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }

    // Only write app_switch and focus_change to file — typing / value changes
    // fire dozens of times per second and bloat focus_events.jsonl rapidly.
    if type == "app_switch" || type == "focus_change" {
        appendEvent(event)
    }
}

// ── Universal screen context capture ─────────────────────────────────────────
// ── Chat conversation reader ──────────────────────────────────────────────────
// For chat apps (WhatsApp, Telegram, iMessage): reads only the open conversation,
// not the sidebar/chat list. Walks up from the focused element to find a scroll area,
// then collects all text within that container.

func readChatConversation(_ axApp: AXUIElement) -> String {
    // Try to find the focused element and walk up to the scroll area (message list)
    var focused: AnyObject?
    guard AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
          let focusedEl = focused else {
        // Fallback: read the focused window content only
        var winEl: AnyObject?
        guard AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &winEl) == .success,
              let win = winEl else { return "" }
        return collectAllText(win as! AXUIElement, maxDepth: 6, maxChars: 3000)
    }

    // Walk up from focused element looking for a scroll area (the message pane)
    var current = focusedEl as! AXUIElement
    var scrollContainer: AXUIElement? = nil
    for _ in 0..<8 {
        var roleVal: AnyObject?
        if AXUIElementCopyAttributeValue(current, kAXRoleAttribute as CFString, &roleVal) == .success,
           let role = roleVal as? String, role == "AXScrollArea" {
            scrollContainer = current
            break
        }
        var parent: AnyObject?
        if AXUIElementCopyAttributeValue(current, kAXParentAttribute as CFString, &parent) == .success,
           let p = parent { current = p as! AXUIElement } else { break }
    }

    if let container = scrollContainer {
        return collectAllText(container, maxDepth: 6, maxChars: 3000)
    }

    // Fallback: read focused window but skip nav elements
    var winEl: AnyObject?
    guard AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &winEl) == .success,
          let win = winEl else { return "" }
    return collectAllText(win as! AXUIElement, maxDepth: 6, maxChars: 3000)
}

// Fires 2s after the last AX change in any app.
// Reads the complete visible screen — full conversation, full code, AI response.
// Writes to screen_context.json for the brain layer to understand.

let screenContextFile = juniorDir.appendingPathComponent("screen_context.json")
var _screenTimer:  Timer?  = nil
var _lastScreenFP: String  = ""

func resetScreenTimer() {
    _screenTimer?.invalidate()
    _screenTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: false) { _ in
        captureScreenContext()
    }
}

func captureScreenContext() {
    guard getMode() != "private" else { return }
    guard let app = NSWorkspace.shared.frontmostApplication else { return }
    let appName  = app.localizedName ?? ""
    let bundleId = app.bundleIdentifier ?? ""
    guard canReadBundleId(bundleId) && canReadApp(appName) else { return }

    let pid   = app.processIdentifier
    let axApp = AXUIElementCreateApplication(pid)

    // Window title — skip private browser windows
    var winEl: AnyObject?
    AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &winEl)
    let winTitle = winEl.flatMap { safeString($0 as! AXUIElement, kAXTitleAttribute as String) } ?? ""
    guard !isPrivateBrowserWindow(winTitle) else { return }

    // For chat apps: read only the focused conversation pane (not the whole app incl. sidebar)
    // For everything else: read the full visible AX tree
    var fullContent: String
    let chatBundles = ["ru.keepcoder.Telegram", "com.apple.MobileSMS", "net.whatsapp.WhatsApp"]
    if chatBundles.contains(bundleId) {
        fullContent = readChatConversation(axApp)
    } else {
        fullContent = collectAllText(axApp, maxDepth: 8, maxChars: 3000)
    }
    let focusedText  = getFocusedValue(axApp) ?? ""

    // VS Code doesn't expose editor text via standard AX value — use deepRead fallback
    if fullContent.count < 20 {
        let deep = deepReadApp(appName, bundleId, winTitle)
        let preview = deep?["code_preview"] as? String
                   ?? deep?["content_preview"] as? String
                   ?? deep?["output"] as? String
                   ?? ""
        if preview.count > 20 { fullContent = preview }
    }

    // Skip if truly nothing to read — but always write for known app types (brain uses title at minimum)
    let isKnownApp = ["com.microsoft.VSCode", "com.todesktop.230313mzl4w4u92",
                      "ru.keepcoder.Telegram", "com.apple.MobileSMS", "net.whatsapp.WhatsApp",
                      "com.google.Chrome", "com.brave.Browser", "com.apple.Safari",
                      "org.mozilla.firefox", "com.apple.Terminal", "com.googlecode.iterm2",
                      "dev.warp.Warp-Stable"
                     ].contains(bundleId)
    guard fullContent.count > 10 || focusedText.count > 10 || isKnownApp else { return }
    // Include bundleId + title so fingerprint is always unique per app/window even with empty content
    let fp = textFingerprint(bundleId + winTitle + fullContent + focusedText)
    guard fp != _lastScreenFP else { return }
    _lastScreenFP = fp

    // Classify what type of content this is
    let contentType: String
    switch bundleId {
    case "ru.keepcoder.Telegram", "com.apple.MobileSMS", "net.whatsapp.WhatsApp":
        contentType = "chat"
    case "com.microsoft.VSCode", "com.todesktop.230313mzl4w4u92":
        contentType = "code"
    case "com.google.Chrome", "com.apple.Safari", "org.mozilla.firefox", "com.brave.Browser":
        contentType = winTitle.contains("WhatsApp") ? "chat" : "browser"
    case "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable":
        contentType = "terminal"
    default:
        contentType = "document"
    }

    // Extract contact name for chat apps
    var contact = ""
    if contentType == "chat" {
        // Try window title first (works for Telegram: "Name — Telegram")
        let titleContact = winTitle.components(separatedBy: " — ").first?
            .trimmingCharacters(in: .whitespaces) ?? ""
        if !titleContact.isEmpty && titleContact != appName {
            contact = titleContact
        } else {
            // WhatsApp: title stays "WhatsApp" — extract from content
            // Looks for: "Messages in chat with NAME" or "in chat with NAME"
            if let range = fullContent.range(of: "in chat with ", options: .caseInsensitive) {
                let after = String(fullContent[range.upperBound...])
                let name  = after.components(separatedBy: "\n").first?
                    .trimmingCharacters(in: .whitespaces) ?? ""
                // Strip trailing parenthetical nickname e.g. "Adarsh (dadaa Tyagi )" → "Adarsh"
                contact = name.components(separatedBy: " (").first?
                    .trimmingCharacters(in: .whitespaces) ?? name
            }
            if contact.isEmpty { contact = winTitle }
        }
    }

    let controls = getUIElements(axApp)
    var ctx: [String: Any] = [
        "app":         appName,
        "bundleId":    bundleId,
        "windowTitle": winTitle,
        "contentType": contentType,
        "contact":     contact,
        "content":     fullContent,
        "focusedText": focusedText,
        "updatedAt":   ISO8601DateFormatter().string(from: Date()),
    ]
    if !controls.isEmpty { ctx["controls"] = controls }

    if let data = try? JSONSerialization.data(withJSONObject: ctx, options: .prettyPrinted) {
        let tmp = screenContextFile.appendingPathExtension("tmp")
        try? data.write(to: tmp)
        _ = try? FileManager.default.replaceItem(
            at: screenContextFile, withItemAt: tmp,
            backupItemName: nil, options: [], resultingItemURL: nil
        )
        fputs("[ax] captured: \(appName) [\(contentType)] \(fullContent.count)chars\n", stderr)
    }
}

// ── Per-app AXObserver ────────────────────────────────────────────────────────

var currentObserver:    AXObserver? = nil
var currentObservedPid: pid_t       = 0

// C-compatible callback for AXObserverCreate
let axCallback: AXObserverCallback = { _, element, notification, _ in
    guard let app = NSWorkspace.shared.frontmostApplication else { return }
    let bundleId = app.bundleIdentifier ?? ""
    let notif    = notification as String

    // Value/text changes from ANY app → reset the 2s debounce timer.
    // Works for Telegram, iMessage, VS Code, browser, Notes, everything.
    // We no longer skip Telegram here — the debounce absorbs the noise.
    if notif == (kAXValueChangedNotification as String) ||
       notif == (kAXSelectedTextChangedNotification as String) {
        // "junior help" trigger — detect in focused textbox
        if notif == (kAXValueChangedNotification as String) {
            var focusedRaw: AnyObject?
            if AXUIElementCopyAttributeValue(
                AXUIElementCreateApplication(app.processIdentifier),
                kAXFocusedUIElementAttribute as CFString, &focusedRaw
            ) == .success, let fr = focusedRaw {
                let focusedEl = fr as! AXUIElement
                if let val = safeString(focusedEl, kAXValueAttribute as String),
                   val.lowercased().hasPrefix("junior help") {
                    // Clear the textbox
                    AXUIElementSetAttributeValue(focusedEl, kAXValueAttribute as CFString, "" as CFTypeRef)
                    // Emit junior_help event
                    var winEl2: AnyObject?
                    AXUIElementCopyAttributeValue(
                        AXUIElementCreateApplication(app.processIdentifier),
                        kAXFocusedWindowAttribute as CFString, &winEl2
                    )
                    let winT = winEl2.flatMap { safeString($0 as! AXUIElement, kAXTitleAttribute as String) } ?? ""
                    let helpEvent: [String: Any] = [
                        "ts":          iso8601Now(),
                        "event":       "junior_help",
                        "app":         app.localizedName ?? "",
                        "bundleId":    bundleId,
                        "windowTitle": winT,
                        "instruction": val.trimmingCharacters(in: .whitespacesAndNewlines),
                    ]
                    if let data = try? JSONSerialization.data(withJSONObject: helpEvent),
                       let line = String(data: data, encoding: .utf8) {
                        print(line)
                        fflush(stdout)
                    }
                    appendEvent(helpEvent)
                }
            }
        }
        resetScreenTimer()
        return
    }

    // Structural changes (window/title/focus) — skip Telegram noise for these only
    if bundleId == "ru.keepcoder.Telegram" { return }

    let type: String
    if notif == (kAXFocusedWindowChangedNotification as String) ||
       notif == (kAXTitleChangedNotification as String) {
        type = "title_change"
    } else {
        type = "focus_change"
    }

    emitEvent(type: type, app: app, bundleId: bundleId)
}

func setupAXObserver(for app: NSRunningApplication) {
    let pid = app.processIdentifier
    if pid == currentObservedPid { return }

    // Tear down previous observer
    if let old = currentObserver {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(old), .defaultMode)
    }
    currentObserver    = nil
    currentObservedPid = pid

    var obs: AXObserver?
    guard AXObserverCreate(pid, axCallback, &obs) == .success, let observer = obs else { return }

    let appEl = AXUIElementCreateApplication(pid)
    let notifications: [CFString] = [
        kAXFocusedWindowChangedNotification    as CFString,
        kAXTitleChangedNotification            as CFString,
        kAXValueChangedNotification            as CFString,
        kAXSelectedTextChangedNotification     as CFString,
        kAXFocusedUIElementChangedNotification as CFString,
    ]
    for n in notifications {
        AXObserverAddNotification(observer, appEl, n, nil)
    }

    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
    currentObserver = observer
}

// ── Accessibility check ───────────────────────────────────────────────────────

let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
if !AXIsProcessTrustedWithOptions(opts) {
    fputs("[ax_helper] Need Accessibility access — grant in System Settings → Privacy → Accessibility\n", stderr)
}

fputs("[ax_helper] started — event-driven (no polling)\n", stderr)

// ── App switch (NSWorkspace) ──────────────────────────────────────────────────

NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification,
    object:  nil,
    queue:   .main
) { note in
    guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    else { return }
    if getMode() == "private" { return }
    let bundleId = app.bundleIdentifier ?? ""
    // Record previous app as left before reading the new one
    if let prev = previousBundleId { recordAppLeft(prev) }
    previousBundleId = bundleId
    _lastScreenFP = ""  // reset fingerprint — new app, full read needed
    setupAXObserver(for: app)
    emitEvent(type: "app_switch", app: app, bundleId: bundleId)
    resetScreenTimer()  // capture new app's full content after 2s settle
}

// Observe the frontmost app on startup
if let front = NSWorkspace.shared.frontmostApplication {
    setupAXObserver(for: front)
}

// Capture the frontmost app on startup after a short settle
resetScreenTimer()

// ── Clipboard monitor ─────────────────────────────────────────────────────────
var _lastClipboardCount: Int = NSPasteboard.general.changeCount
var _lastClipboardText: String = ""

Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { _ in
    let pb = NSPasteboard.general
    let currentCount = pb.changeCount

    guard currentCount != _lastClipboardCount else { return }
    _lastClipboardCount = currentCount

    guard let text = pb.string(forType: .string),
          !text.isEmpty,
          text != _lastClipboardText else { return }

    _lastClipboardText = text

    guard text.count < 10000 else { return }
    if getMode() == "private" { return }

    let preview = String(text.prefix(100))
        .replacingOccurrences(of: "\n", with: " ")

    let event: [String: Any] = [
        "ts":       iso8601Now(),
        "event":    "clipboard_change",
        "app":      NSWorkspace.shared.frontmostApplication?.localizedName ?? "",
        "bundleId": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "",
        "preview":  preview,
        "length":   text.count,
        "content":  String(text.prefix(5000)),
    ]

    if let data = try? JSONSerialization.data(withJSONObject: event),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
    appendEvent(event)
}

RunLoop.main.run()
