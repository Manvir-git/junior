import AppKit
import WebKit

// PresenceOverlay — the Mac face of the Junior Presence Layer (design_handoff_junior_presence_layer).
// A transparent, always-on-top, click-THROUGH NSPanel hosting a full-screen WKWebView. Clicks pass to
// the apps behind it EXCEPT over the interactive regions the web reports (the orb + any open panel).
// This is the shell; features (wake→card, AX point/act, recall, scope, media…) wire onto it one by one.
//
// Click-through is the one genuinely-new native piece: a 60Hz poll of the cursor toggles the panel's
// ignoresMouseEvents based on whether the cursor sits inside a web-reported interactive rect.
final class PresenceOverlay: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    static let shared = PresenceOverlay()

    private var panel: OverlayPanel?
    private var web: WKWebView?
    private var orbSheet: NSVisualEffectView?     // native behind-window blur sheet behind the orb
    private var orbSheetD: CGFloat = 0
    private var hitRects: [NSRect] = []     // interactive regions in SCREEN coords (bottom-left origin)
    private var poll: Timer?
    private(set) var visible = false
    var onTapToTalk: ((Bool) -> Void)?      // orb tap → start/stop the ear (Bool = stop)
    private var log: (String) -> Void = { print($0) }
    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    // MARK: - Show / hide
    func show() {
        let fresh = panel == nil
        if fresh { build() }
        else { web?.reload() }          // reload latest presence assets on re-show (edits load on toggle)
        panel?.orderFrontRegardless()
        startPoll()
        visible = true
        log("🪟 presence overlay ON")
    }
    func hide() {
        poll?.invalidate(); poll = nil
        orbSheet?.isHidden = true
        panel?.orderOut(nil)
        panel?.ignoresMouseEvents = true
        visible = false
        log("🪟 presence overlay OFF")
    }
    func toggle() { visible ? hide() : show() }

    // MARK: - Build the panel + webview
    private func build() {
        guard let screen = NSScreen.main else { return }
        let frame = screen.frame

        let cfg = WKWebViewConfiguration()
        let ucc = WKUserContentController()
        ucc.add(self, name: "bridge")
        cfg.userContentController = ucc
        cfg.setURLSchemeHandler(Self.scheme, forURLScheme: Self.schemeName)
        cfg.websiteDataStore = .nonPersistent()      // never cache — always serve the latest presence assets from disk   // serve local assets so the runtime's fetch() works
        let wv = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: cfg)
        wv.setValue(false, forKey: "drawsBackground")     // transparent webview
        if #available(macOS 12.0, *) { wv.underPageBackgroundColor = .clear }
        wv.navigationDelegate = self
        wv.autoresizingMask = [.width, .height]
        web = wv

        let p = OverlayPanel(contentRect: frame,
                             styleMask: [.borderless, .nonactivatingPanel],
                             backing: .buffered, defer: false)
        p.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.screenSaverWindow)) + 1)  // above fullscreen
        p.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.isMovableByWindowBackground = false
        p.ignoresMouseEvents = true       // default: clicks pass through; the poll flips it over the orb

        // A REAL behind-window blur sheet behind the orb — CSS backdrop-filter can't blur the native
        // desktop through a transparent webview. Circular + feathered, placed from the web-reported orb.
        let container = NSView(frame: NSRect(origin: .zero, size: frame.size))
        container.autoresizingMask = [.width, .height]
        let sheet = NSVisualEffectView()
        sheet.material = .hudWindow
        sheet.blendingMode = .behindWindow
        sheet.state = .active
        sheet.wantsLayer = true
        sheet.isHidden = true
        container.addSubview(sheet)          // behind
        container.addSubview(wv)             // transparent webview on top → the orb star renders over the blur
        orbSheet = sheet
        p.contentView = container
        panel = p

        loadPresence(into: wv)
    }

    // Feathered circular alpha mask for the blur sheet (matches the CSS radial mask: opaque to 38%,
    // → .62 @64%, → .18 @84%, → 0 @100%) so the blur dissolves into the desktop with no edge.
    private static func orbSheetMask(_ d: CGFloat) -> NSImage {
        let img = NSImage(size: NSSize(width: d, height: d))
        img.lockFocus()
        if let ctx = NSGraphicsContext.current?.cgContext {
            let cs = CGColorSpaceCreateDeviceRGB()
            let colors = [CGColor(red: 1, green: 1, blue: 1, alpha: 1),
                          CGColor(red: 1, green: 1, blue: 1, alpha: 1),
                          CGColor(red: 1, green: 1, blue: 1, alpha: 0.62),
                          CGColor(red: 1, green: 1, blue: 1, alpha: 0.18),
                          CGColor(red: 1, green: 1, blue: 1, alpha: 0)] as CFArray
            let locs: [CGFloat] = [0, 0.38, 0.64, 0.84, 1.0]
            if let grad = CGGradient(colorsSpace: cs, colors: colors, locations: locs) {
                let c = CGPoint(x: d / 2, y: d / 2)
                ctx.drawRadialGradient(grad, startCenter: c, startRadius: 0, endCenter: c, endRadius: d / 2, options: [])
            }
        }
        img.unlockFocus()
        return img
    }

    // The presence web assets live in the repo. Dev: load from source so HTML/JS edits reload
    // with just an overlay toggle (no app rebuild). Ship: swap to Bundle.main resources.
    private static let presenceDir = URL(fileURLWithPath:
        "/Users/manvirsingh/Documents/junior/mac_app/JuniorEar/presence", isDirectory: true)
    private static let schemeName = "junior"
    private static let scheme = PresenceSchemeHandler(root: presenceDir)

    private func loadPresence(into wv: WKWebView) {
        let page = Self.presenceDir.appendingPathComponent("presence.dc.html")
        if FileManager.default.fileExists(atPath: page.path) {
            // Load over the custom scheme (not file://) so the runtime's fetch() of sibling
            // .dc.html components resolves — file:// fetch is blocked by WKWebView.
            wv.load(URLRequest(url: URL(string: "\(Self.schemeName)://presence/presence.dc.html")!))
        } else {
            wv.loadHTMLString(Self.testPage, baseURL: nil)     // fallback: the proof orb
        }
    }

    // MARK: - Click-through
    private func startPoll() {
        poll?.invalidate()
        poll = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
            guard let self, let p = self.panel, p.isVisible else { return }
            let m = NSEvent.mouseLocation                         // screen coords, bottom-left origin
            let over = self.hitRects.contains { $0.contains(m) }
            if p.ignoresMouseEvents == over { p.ignoresMouseEvents = !over }
        }
    }

    // MARK: - Bridge (web → native)
    func userContentController(_ ucc: WKUserContentController, didReceive msg: WKScriptMessage) {
        if msg.name == "controls" {                        // separate controls window → forward straight into the overlay
            if let js = msg.body as? String { log("🪟 ctl→ \(js.prefix(72))"); send(js) }
            return
        }
        guard msg.name == "bridge", let body = msg.body as? [String: Any],
              let type = body["type"] as? String else { return }
        switch type {
        case "rects":
            // Interactive regions from the web, CSS px (top-left, full-screen viewport = points 1:1).
            guard let f = panel?.frame, let arr = body["rects"] as? [[String: Any]] else { return }
            hitRects = arr.compactMap { r in
                guard let x = r["x"] as? Double, let y = r["y"] as? Double,
                      let w = r["w"] as? Double, let h = r["h"] as? Double else { return nil }
                return NSRect(x: f.minX + x, y: f.maxY - (y + h), width: w, height: h)   // web TL → screen BL
            }
        case "orb":
            guard let r = body["rect"] as? [String: Any],
                  let x = r["x"] as? Double, let y = r["y"] as? Double,
                  let w = r["w"] as? Double, let h = r["h"] as? Double,
                  let sheet = orbSheet, let f = panel?.frame else { return }
            let d = CGFloat(w) * 0.8                            // ~ orb tile*1.06 (reported rect is the ~1.55x field canvas)
            let cx = CGFloat(x) + CGFloat(w) / 2
            let cy = f.height - (CGFloat(y) + CGFloat(h) / 2)   // web top-left → AppKit bottom-left
            sheet.frame = NSRect(x: cx - d / 2, y: cy - d / 2, width: d, height: d)
            if abs(orbSheetD - d) > 1 { orbSheetD = d; sheet.maskImage = Self.orbSheetMask(d) }
            if sheet.isHidden { sheet.isHidden = false }
        case "event":
            if let name = body["name"] as? String {
                if let data = body["data"], !(data is NSNull) {
                    log("🪟 presence event: \(name) — \(data)")
                } else {
                    log("🪟 presence event: \(name)")
                }
                if name == "tapToTalk" {
                    let stop = (body["data"] as? [String: Any])?["stop"] as? Bool ?? false
                    DispatchQueue.main.async { self.onTapToTalk?(stop) }
                }
                if name == "choice", let cmd = (body["data"] as? [String: Any])?["command"] as? String, !cmd.isEmpty {
                    DispatchQueue.main.async { self.onChoice?(cmd) }
                }
            }
        default: break
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        log("🪟 presence page loaded")
        // Inject the bridge/reporter from disk each load → iterate the bridge without a rebuild.
        let bridge = Self.presenceDir.appendingPathComponent("bridge.js")
        if let js = try? String(contentsOf: bridge, encoding: .utf8) {
            webView.evaluateJavaScript(js, completionHandler: nil)
        } else {
            log("🪟 ⚠️ bridge.js not found at \(bridge.path)")
        }
    }

    // native → web
    func send(_ js: String) { web?.evaluateJavaScript(js, completionHandler: nil) }

    // Typed drive helpers → the __presence API on the overlay.
    func setMode(_ m: String) { send("window.junior&&window.junior.state('\(m)')") }
    func micLevel(_ v: Float) { send("window.junior&&window.junior.micLevel(\(v),true)") }
    func levelOff() { send("window.junior&&window.junior.micLevel(0,false)") }
    func caption(_ text: String, done: Bool) { send("window.junior&&window.junior.hear(\(Self.js(text)),{final:\(done)})") }
    func textCard(_ title: String) { send("window.junior&&window.junior.card({eyebrow:'Junior',title:\(Self.js(title)),meta:'',life:6})") }
    static func js(_ s: String) -> String {
        if let d = try? JSONEncoder().encode(s), let j = String(data: d, encoding: .utf8) { return j }
        return "\"\""
    }
    // Structured drivers — pass a whole object through to the matching __presence container.
    private static func jsonArg(_ obj: Any) -> String {
        if let d = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: d, encoding: .utf8) { return s }
        return "null"
    }
    func presenceCard(_ o: [String: Any])   { send("window.junior&&window.junior.card(\(Self.jsonArg(o)))") }
    func presenceAnswer(_ o: [String: Any]) { send("window.junior&&window.junior.answer(\(Self.jsonArg(o)))") }
    func presenceMedia(_ o: [String: Any])  { send("window.junior&&window.junior.media(\(Self.jsonArg(o)))") }

    // A choice chip tapped in the overlay → route its command back through the ear.
    var onChoice: ((String) -> Void)?

    // MARK: - Separate controls window (test harness → drives the overlay via __presence)
    private var ctrlPanel: NSPanel?
    private var ctrlWeb: WKWebView?
    private(set) var controlsVisible = false

    func showControls() {
        show()                                   // ensure the overlay is up so drive calls land
        let fresh = ctrlPanel == nil
        if fresh { buildControls() } else { ctrlWeb?.reload() }   // reload settings page each open
        NSApp.activate(ignoringOtherApps: true)
        ctrlPanel?.makeKeyAndOrderFront(nil)
        controlsVisible = true
        log("🪟 presence settings ON")
    }
    func hideControls() { ctrlPanel?.orderOut(nil); controlsVisible = false; log("🪟 presence controls OFF") }
    func toggleControls() { controlsVisible ? hideControls() : showControls() }

    private func buildControls() {
        let cfg = WKWebViewConfiguration()
        let ucc = WKUserContentController()
        ucc.add(self, name: "controls")
        cfg.userContentController = ucc
        cfg.setURLSchemeHandler(Self.scheme, forURLScheme: Self.schemeName)
        let size = NSSize(width: 330, height: 460)
        let wv = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: cfg)
        wv.autoresizingMask = [.width, .height]
        ctrlWeb = wv

        let p = NSPanel(contentRect: NSRect(origin: .zero, size: size),
                        styleMask: [.titled, .closable, .utilityWindow],
                        backing: .buffered, defer: false)
        p.title = "Junior — UI settings"
        p.isFloatingPanel = true
        p.level = .floating
        p.hidesOnDeactivate = false
        p.contentView = wv
        p.center()
        ctrlPanel = p
        wv.load(URLRequest(url: URL(string: "\(Self.schemeName)://presence/controls.html")!))
    }
}

// A panel that never steals focus / key — the overlay must never become active.
final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

// Serves the presence web assets over a custom scheme (junior://presence/<path>) so the template
// runtime's fetch() of sibling .dc.html components resolves. WKWebView blocks fetch() of file://
// URLs even with read access, which is why the orb (a fetched sibling) rendered as an empty box.
final class PresenceSchemeHandler: NSObject, WKURLSchemeHandler {
    private let root: URL
    init(root: URL) { self.root = root; super.init() }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { task.didFailWithError(URLError(.badURL)); return }
        var rel = url.path
        if rel.hasPrefix("/") { rel.removeFirst() }
        if rel.isEmpty { rel = "presence.dc.html" }
        let file = root.appendingPathComponent(rel)
        guard let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        let mime: String
        switch file.pathExtension.lowercased() {
        case "js":          mime = "text/javascript"
        case "css":         mime = "text/css"
        case "html", "htm": mime = "text/html"
        case "json":        mime = "application/json"
        case "png":         mime = "image/png"
        case "jpg", "jpeg": mime = "image/jpeg"
        case "gif":         mime = "image/gif"
        case "webp":        mime = "image/webp"
        case "svg":         mime = "image/svg+xml"
        case "mp4":         mime = "video/mp4"
        case "woff2":       mime = "font/woff2"
        default:            mime = "application/octet-stream"
        }
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                   headerFields: ["Content-Type": mime,
                                                  "Access-Control-Allow-Origin": "*",
                                                  "Cache-Control": "no-store"])!
        task.didReceive(resp)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// MARK: - Minimal proof page (a draggable orb that reports its rect + logs taps; everything else passes through)
extension PresenceOverlay {
    static let testPage = """
    <!doctype html><html><head><meta charset="utf-8">
    <style>
      html,body{margin:0;height:100%;background:transparent;overflow:hidden;font-family:-apple-system,sans-serif}
      #orb{position:fixed;left:calc(50vw - 32px);top:calc(50vh - 32px);width:64px;height:64px;border-radius:34%;
           background:#0B0A10;box-shadow:inset 0 0 0 1px rgba(255,255,255,.08),0 6px 20px rgba(4,3,10,.55);
           display:flex;align-items:center;justify-content:center;cursor:grab;color:#e4b45a;font-size:13px;user-select:none}
      #hint{position:fixed;left:50%;top:calc(50vh + 54px);transform:translateX(-50%);color:#e4b45a;
            font-size:12px;text-shadow:0 1px 6px #000,0 0 2px #000;white-space:nowrap;pointer-events:none}
    </style></head><body>
      <div id="orb">◆</div>
      <div id="hint">drag / click the orb → logs to the app · click anywhere else → passes through</div>
      <script>
        const orb = document.getElementById('orb');
        const B = window.webkit.messageHandlers.bridge;
        function report(){ const r = orb.getBoundingClientRect();
          B.postMessage({type:'rects', rects:[{x:r.left,y:r.top,w:r.width,h:r.height}]}); }
        new ResizeObserver(report).observe(orb); addEventListener('resize', report); report();
        let drag = null;
        orb.addEventListener('pointerdown', e => { const r = orb.getBoundingClientRect();
          drag = {dx:e.clientX-r.left, dy:e.clientY-r.top, moved:false}; orb.setPointerCapture(e.pointerId); e.preventDefault(); });
        orb.addEventListener('pointermove', e => { if(!drag) return; drag.moved = true;
          orb.style.left = (e.clientX-drag.dx)+'px'; orb.style.top = (e.clientY-drag.dy)+'px'; report(); });
        orb.addEventListener('pointerup', e => { const moved = drag && drag.moved; drag = null;
          if(!moved) B.postMessage({type:'event', name:'orb-tapped'}); });
      </script>
    </body></html>
    """
}
