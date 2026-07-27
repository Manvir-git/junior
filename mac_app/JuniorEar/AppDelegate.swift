// JuniorEar — the Mac's reachability agent + (next) the always-on ear, as a real .app. Two reasons
// it must be an app bundle: (1) APNs push registration — the ONE channel that survives sleep+CGNAT,
// so the phone can poke the Mac awake (Apple Wake-on-Demand, the same mechanism that rings a
// sleeping Mac on calls); (2) the audio-capture TCC entitlement the ear's music-cancellation needs.
//
// POWER POLICY (Manvir's modes):
//   Plugged in → menu choice:
//     • "Always on"        — hold the Mac awake; the ambient ear can run 24/7. Free on AC.
//     • "Wake on command"  — sleep normally (<1%/hr); the phone's wake-push works on AC (proven).
//   On battery → sleeps normally by default (push queues until plugged/opened — OS gates battery
//     network wakes). "Keep awake now" holds it up for when he needs it (~5-9%/hr on the 72Wh
//     pack), with a 25% battery floor: below it the hold auto-releases and the phones get told,
//     so a forgotten toggle can't kill the battery.
//   A wake-POKE always gets a strong 10-min hold (DarkWake needs PreventSystemSleep — the idle
//   assertion let it fall back asleep in 11s, proven in pmset log), then the policy takes over.

import Cocoa
import IOKit.pwr_mgt
import IOKit.ps

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem?
    private let backend = "http://127.0.0.1:4521"
    private let batteryFloor = 25
    private var policyTimer: Timer?

    // Menu item refs so refreshMenu() can flip checkmarks/status without rebuilding the menu.
    private var statusLine: NSMenuItem?
    private var itemAlways: NSMenuItem?
    private var itemWake:   NSMenuItem?
    private var itemBatt:   NSMenuItem?
    private var itemEar:    NSMenuItem?
    private var itemOrb:    NSMenuItem?
    private var itemDock:   NSMenuItem?
    private var itemPTT:    NSMenuItem?
    private var itemWakeWord: NSMenuItem?
    private var presence: PresenceController?   // native presence layer (Manvir's Swift port) — the real orb

    // Show a real Dock icon with the Junior app icon (Manvir: "dock icon — junior app should be there").
    // Default ON now. Toggle off from the menu if the Dock slot isn't wanted. Persisted.
    private var showDock: Bool {
        get { UserDefaults.standard.object(forKey: "juniorShowDock") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "juniorShowDock") }
    }

    // The ear runs when the user has it enabled (persisted). Default ON so the "always-on ear" is
    // on by default — it prompts for mic + speech permission the first time.
    private var earOn: Bool {
        get { UserDefaults.standard.object(forKey: "earOn") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "earOn") }
    }

    // AC default = always-on (the home-hub shape). Battery keep-awake is a session switch, not
    // a persisted preference — "I'll keep it awake WHEN I NEED IT".
    private var acMode: String {
        get { UserDefaults.standard.string(forKey: "earModeAC") ?? "always" }
        set { UserDefaults.standard.set(newValue, forKey: "earModeAC") }
    }
    private var batteryKeepAwake = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenuBar()
        NSApplication.shared.registerForRemoteNotifications()   // → didRegister… with the APNs token
        // Announce OUR wake so the backend nudges the phones to reconnect instantly (the fix for
        // "Mac is up but the phone showed Connecting for 30s+"). DarkWake doesn't fire this — the
        // push handler below announces for that path.
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(didWake), name: NSWorkspace.didWakeNotification, object: nil)
        // Going-to-sleep = the last moment to be honest with the phone. If the keep-awake the user
        // armed is being overridden (lid close on battery — nothing can stop that), tell them NOW,
        // while the network still works, instead of letting the "instant" path die silently.
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(willSleep), name: NSWorkspace.willSleepNotification, object: nil)
        applyPolicy()
        // Re-evaluate every 30s: catches AC↔battery flips, drain past the floor, and takes over
        // after a poke's strong window lapses. One IOKit read — negligible.
        policyTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.applyPolicy() }
        // The ear logs into the same file + reflects its state in the menu icon.
        Ear.shared.setLogger { [weak self] s in self?.log(s) }
        Ear.shared.onState = { [weak self] on in DispatchQueue.main.async { self?.refreshEar(on); JuniorOverlay.shared.setEarOn(on) } }

        // Siri-like floating orb — the always-visible access point AND the "did Junior hear me?"
        // feedback (it lights up on wake, spins while thinking, pulses while speaking). Hovers over any
        // app, drag to move, tap to talk, hide from the menu.
        // Native presence layer (Manvir's Swift port) is the orb + surfaces now — the ear drives junior.*.
        let presence = PresenceController()
        self.presence = presence
        presence.log = { [weak self] s in self?.log("🔵presence " + s) }
        presence.install()
        let junior = presence.junior
        junior.on("choice")  { d in if let c = d["choice"] as? String { Ear.shared.runText(c) } }
        junior.on("compose") { d in if let t = d["text"]   as? String { Ear.shared.runText(t) } }
        junior.on("tap")     { _ in Ear.shared.tapToTalk() }          // tap the orb → push-to-talk
        Ear.shared.onActivity = { [weak self] a in MainActor.assumeIsolated {
            self?.log("🔵ear activity=\(a)")
            switch a {
            case .idle:      junior.idle()
            case .listening: junior.listen()
            case .thinking:  junior.think()
            case .speaking:  junior.state(.speaking)
            }
        } }
        Ear.shared.onMicLevel   = { lvl in MainActor.assumeIsolated { junior.level(Double(lvl)) } }
        Ear.shared.onTranscript = { text, done in MainActor.assumeIsolated { junior.hear(text, final: done) } }
        Ear.shared.onResult     = { [weak self] reply, blocks, card, category in
            MainActor.assumeIsolated { self?.renderPresence(junior, reply: reply, blocks: blocks, card: card, category: category) }
        }

        // Hold-to-talk (Right ⌥) via CGEventTap — tapCreate is the real permission test (macOS 26 needs
        // INPUT MONITORING for keyboard events; Accessibility alone leaves NSEvent monitors silently
        // dead — the "hold to talk isn't working dammit" bug). It logs its own armed/needs-permission state.
        PushToTalkHotKey.shared.setLogger { [weak self] s in self?.log(s) }
        PushToTalkHotKey.shared.start()

        // Restore the Dock-icon preference (main.swift boots as .accessory = no Dock icon).
        if showDock { NSApp.setActivationPolicy(.regular) }

        if earOn { Ear.shared.start() }   // prompts for mic + speech permission on first run
        log("launched — registering for push")
    }

    // MARK: - Power source
    private func powerInfo() -> (ac: Bool, pct: Int) {
        guard let blob = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let list = IOPSCopyPowerSourcesList(blob)?.takeRetainedValue() as? [CFTypeRef] else { return (true, 100) }
        for ps in list {
            if let d = IOPSGetPowerSourceDescription(blob, ps)?.takeUnretainedValue() as? [String: Any] {
                let ac  = (d[kIOPSPowerSourceStateKey as String] as? String) == kIOPSACPowerValue
                let pct = d[kIOPSCurrentCapacityKey as String] as? Int ?? 100
                return (ac, pct)
            }
        }
        return (true, 100)   // no battery source = desktop
    }

    // MARK: - Policy
    @objc private func applyPolicy() {
        let p = powerInfo()
        let shouldHold: Bool
        if p.ac { shouldHold = (acMode == "always") }
        else    { shouldHold = batteryKeepAwake && p.pct > batteryFloor }

        if shouldHold { holdAwake(p.ac ? "Junior always-on (AC)" : "Junior keep-awake (battery)") }
        else          { releaseAwake() }
        // LID-CLOSE HONESTY: no assertion survives clamshell sleep on battery (OS hard rule — research
        // -verified). If the user armed keep-awake and then closes the lid, the Mac WILL sleep and the
        // instant path silently dies — so say it, on the phone, the moment it happens (willSleep below).

        // Battery floor: auto-release + tell the phones, so unreachability is announced, not silent.
        if !p.ac && batteryKeepAwake && p.pct <= batteryFloor {
            batteryKeepAwake = false
            log("battery floor (\(batteryFloor)%) hit — letting the Mac sleep normally")
            notifyPhones("Mac battery at \(p.pct)% — letting it sleep. It's reachable again once plugged in.")
        }
        refreshMenu(p)
    }

    // MARK: - Power assertions
    // BOTH tiers, belt and braces (research-audited): the idle assertion alone let a poked DarkWake
    // fall back asleep in 11s, and maintenance transitions can bypass it too — PreventSystemSleep
    // covers those where the OS honors it (fully on AC; battery where allowed). Neither survives a
    // lid close on battery — that's the OS hard rule willSleep() reports honestly.
    private var sleepAssertion: IOPMAssertionID = 0
    private var sleepAssertion2: IOPMAssertionID = 0
    private func holdAwake(_ reason: String) {
        guard sleepAssertion == 0 else { return }
        IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                                    IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                    reason as CFString, &sleepAssertion)
        IOPMAssertionCreateWithName(kIOPMAssertionTypePreventSystemSleep as CFString,
                                    IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                    reason as CFString, &sleepAssertion2)
    }
    private func releaseAwake() {
        if sleepAssertion  != 0 { IOPMAssertionRelease(sleepAssertion);  sleepAssertion  = 0 }
        if sleepAssertion2 != 0 { IOPMAssertionRelease(sleepAssertion2); sleepAssertion2 = 0 }
    }

    // A wake-push lands as a DARK wake, and only PreventSystemSleep holds one (the idle assertion
    // let the Mac fall back asleep 11s after the poke — pmset log proof). 10-min window, re-armed
    // per poke, auto-released so a stray poke can't drain the battery; then applyPolicy() rules.
    private var strongAssertion: IOPMAssertionID = 0
    private var strongReleaseTimer: Timer?
    private func holdAwakeStrong(_ reason: String, minutes: Double = 10) {
        if strongAssertion != 0 { IOPMAssertionRelease(strongAssertion); strongAssertion = 0 }
        IOPMAssertionCreateWithName(kIOPMAssertionTypePreventSystemSleep as CFString,
                                    IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                    reason as CFString, &strongAssertion)
        strongReleaseTimer?.invalidate()
        strongReleaseTimer = Timer.scheduledTimer(withTimeInterval: minutes * 60, repeats: false) { [weak self] _ in
            guard let self else { return }
            if self.strongAssertion != 0 { IOPMAssertionRelease(self.strongAssertion); self.strongAssertion = 0 }
            self.log("strong keep-awake released (poke window over) — policy takes it from here")
            self.applyPolicy()
        }
    }

    // MARK: - Wake announce (Mac → backend → phones reconnect instantly)
    @objc private func didWake(_ note: Notification) {
        log("💡 Mac woke — announcing to backend (nudges phones)")
        announceWoke(attempt: 0)
        applyPolicy()
    }

    @objc private func willSleep(_ note: Notification) {
        let p = powerInfo()
        if !p.ac && batteryKeepAwake {
            // Keep-awake was armed but the OS is sleeping anyway = the lid closed on battery.
            log("⚠️ sleeping DESPITE battery keep-awake (lid closed) — telling the phone")
            notifyPhones("Mac lid closed on battery — it's going to sleep. It reconnects the moment you open it or plug it in.")
        } else {
            log("💤 going to sleep (policy allows)")
        }
    }
    // Right after wake the loopback server is up instantly but Wi-Fi can take a few seconds —
    // retry so the phone nudge never silently dies while the network settles.
    private func announceWoke(attempt: Int) {
        guard attempt < 5, let url = URL(string: "\(backend)/internal/mac-woke") else { return }
        var req = URLRequest(url: url); req.httpMethod = "POST"; req.timeoutInterval = 5
        URLSession.shared.dataTask(with: req) { _, resp, err in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            if ok { self.log("wake announced (attempt \(attempt))") }
            else {
                self.log("wake announce failed (attempt \(attempt)): \(err?.localizedDescription ?? "http")")
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.announceWoke(attempt: attempt + 1) }
            }
        }.resume()
    }

    private func notifyPhones(_ body: String) {
        guard let url = URL(string: "\(backend)/internal/push") else { return }
        var req = URLRequest(url: url); req.httpMethod = "POST"; req.timeoutInterval = 5
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["title": "Junior", "body": body])
        URLSession.shared.dataTask(with: req).resume()
    }

    // MARK: - APNs
    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        log("APNs token: \(hex.prefix(16))…")
        registerToken(hex)
    }
    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        log("APNs register FAILED: \(error.localizedDescription) (needs push capability + signing with your team)")
    }
    // A wake-push arrived (Wake-on-Demand woke the Mac to deliver it — usually a DARK wake). Hold it
    // strongly and announce ourselves: NSWorkspace.didWakeNotification does NOT fire for DarkWake.
    func application(_ application: NSApplication, didReceiveRemoteNotification userInfo: [String : Any]) {
        log("⚡ wake push received — holding awake (strong, 10 min window)")
        holdAwakeStrong("woken by push")
        updateStatus("● awake (poked)")
        announceWoke(attempt: 0)
    }

    // Send our device token to Junior so it can target THIS Mac with a wake push (via the relay).
    private func registerToken(_ hex: String) {
        guard let url = URL(string: "\(backend)/internal/register-mac-push") else { return }
        var req = URLRequest(url: url); req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["token": hex, "kind": "mac_ear"])
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { self.updateStatus(ok ? "● registered" : "● token (backend?)") }
        }.resume()
    }

    // MARK: - Menu bar
    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        setBarIcon("waveform")   // proper monochrome menu-bar glyph, not an emoji
        let menu = NSMenu()
        let status = NSMenuItem(title: "JuniorEar", action: nil, keyEquivalent: ""); statusLine = status
        menu.addItem(status)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "When plugged in:", action: nil, keyEquivalent: ""))
        let always = NSMenuItem(title: "Always on (ear + reachable)", action: #selector(setACAlways), keyEquivalent: "")
        always.target = self; always.indentationLevel = 1; itemAlways = always; menu.addItem(always)
        let wake = NSMenuItem(title: "Wake on command (sleep normally)", action: #selector(setACWake), keyEquivalent: "")
        wake.target = self; wake.indentationLevel = 1; itemWake = wake; menu.addItem(wake)
        menu.addItem(.separator())
        let batt = NSMenuItem(title: "Keep awake now (battery)", action: #selector(toggleBatteryKeepAwake), keyEquivalent: "")
        batt.target = self; itemBatt = batt; menu.addItem(batt)
        menu.addItem(.separator())
        let ear = NSMenuItem(title: "Listening (always-on ear)", action: #selector(toggleEar), keyEquivalent: "")
        ear.target = self; itemEar = ear; menu.addItem(ear)
        // Always-on wake word — SELF-ARMING: turns on once the voiceprint has learned Manvir's voice
        // (5 push-to-talk commands), and then answers ONLY his voice. Menu = manual override both ways.
        let wakeWord = NSMenuItem(title: "Wake word (arms with voice lock)", action: #selector(toggleWakeWord), keyEquivalent: "")
        wakeWord.target = self; itemWakeWord = wakeWord; menu.addItem(wakeWord)
        menu.addItem(.separator())
        // Siri-like orb + access points.
        let orb = NSMenuItem(title: "Show Junior orb", action: #selector(toggleOrb), keyEquivalent: "")
        orb.target = self; itemOrb = orb; menu.addItem(orb)
        let presence = NSMenuItem(title: "Presence overlay (beta)", action: #selector(togglePresence), keyEquivalent: "")
        presence.target = self; menu.addItem(presence)
        let presenceCtl = NSMenuItem(title: "Presence settings (UI)", action: #selector(togglePresenceControls), keyEquivalent: "")
        presenceCtl.target = self; menu.addItem(presenceCtl)
        let ptt = NSMenuItem(title: "Hold-to-talk: Right ⌥", action: #selector(enablePTT), keyEquivalent: "")
        ptt.target = self; itemPTT = ptt; menu.addItem(ptt)
        let dock = NSMenuItem(title: "Show icon in Dock", action: #selector(toggleDock), keyEquivalent: "")
        dock.target = self; itemDock = dock; menu.addItem(dock)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit", action: #selector(quit), keyEquivalent: "q"))
        statusItem?.menu = menu
        refreshMenu(powerInfo())
        refreshExtras()
    }

    @objc private func togglePresence() {
        PresenceOverlay.shared.setLogger { [weak self] s in self?.log(s) }
        PresenceOverlay.shared.toggle()
    }
    @objc private func togglePresenceControls() {
        PresenceOverlay.shared.setLogger { [weak self] s in self?.log(s) }
        PresenceOverlay.shared.toggleControls()
    }

    // Route a structured command result to ONE native surface: question/confirm → ask, else a text card.
    // (Media + per-kind answer projection come next.)
    @MainActor
    private func renderPresence(_ junior: Junior, reply: String, blocks: [[String: Any]], card: [String: Any]?, category: String?) {
        for b in blocks {
            switch b["type"] as? String {
            case "question":
                var q = Card(); q.eyebrow = "Junior"; q.title = (b["question"] as? String) ?? reply
                q.sub = (b["summary"] as? String) ?? ""
                q.choices = ((b["options"] as? [[String: Any]]) ?? []).compactMap { ($0["label"] as? String) ?? ($0["command"] as? String) }
                if !q.choices.isEmpty { junior.ask(q); return }
            case "confirm":
                var q = Card(); q.eyebrow = "Confirm"; q.title = (b["summary"] as? String) ?? reply
                q.choices = ((b["actions"] as? [[String: Any]]) ?? []).compactMap { ($0["label"] as? String) ?? ($0["command"] as? String) }
                if !q.choices.isEmpty { junior.ask(q); return }
            default: break
            }
        }
        var c = Card(); c.eyebrow = "Junior"; c.title = reply; c.life = 6
        junior.card(c)
    }
    @objc private func setACAlways() { acMode = "always"; applyPolicy() }
    @objc private func setACWake()   { acMode = "wake";   applyPolicy() }
    @objc private func toggleEar() {
        earOn.toggle()
        log(earOn ? "ear enabled" : "ear disabled")
        earOn ? Ear.shared.start() : Ear.shared.stop()
        refreshEar(Ear.shared.running)
    }
    private func refreshEar(_ on: Bool) {
        itemEar?.state = on ? .on : .off
        // Proper monochrome menu-bar icons (template SF Symbols) — a live waveform when listening, a
        // slashed mic when off. They adapt to light/dark automatically and look native, not emoji.
        setBarIcon(on ? "waveform" : "mic.slash")
    }

    // Set the menu-bar glyph from an SF Symbol (template = tints to the bar). Falls back to text.
    private func setBarIcon(_ symbol: String) {
        guard let button = statusItem?.button else { return }
        if let img = NSImage(systemSymbolName: symbol, accessibilityDescription: "Junior Ear") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 15, weight: .regular)
            img.isTemplate = true
            button.image = img.withSymbolConfiguration(cfg) ?? img
            button.title = ""
        } else {
            button.image = nil
            button.title = "◉"   // last-resort glyph if the symbol is unavailable
        }
    }
    @objc private func toggleBatteryKeepAwake() {
        batteryKeepAwake.toggle()
        log(batteryKeepAwake ? "battery keep-awake ON (floor \(batteryFloor)%)" : "battery keep-awake OFF")
        applyPolicy()
    }

    // MARK: - Orb / Dock / hold-to-talk
    @objc private func toggleWakeWord() {
        let cur = Ear.shared.wakeWordActive
        UserDefaults.standard.set(!cur, forKey: "juniorWakeWordOn")   // explicit override either way
        log(!cur ? "wake word ON (manual override)" : "wake word OFF — push-to-talk only")
        refreshExtras()
    }
    @objc private func toggleOrb() { JuniorOverlay.shared.toggle(); refreshExtras() }
    @objc private func toggleDock() {
        showDock.toggle()
        NSApp.setActivationPolicy(showDock ? .regular : .accessory)
        log(showDock ? "Dock icon shown" : "Dock icon hidden")
        refreshExtras()
    }
    @objc private func enablePTT() {
        PushToTalkHotKey.shared.stop(); PushToTalkHotKey.shared.start()   // re-attempt the event tap
        // Still no tap → the OS is withholding Input Monitoring; open the exact pane.
        if !PushToTalkHotKey.shared.isRunning || !PushToTalkHotKey.accessibilityTrusted {
            PushToTalkHotKey.openInputMonitoringSettings()
        }
        refreshExtras()
    }
    // Clicking the Dock icon (when shown) has no window to open — surface the orb instead.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        JuniorOverlay.shared.show(); refreshExtras(); return true
    }
    private func refreshExtras() {
        itemWakeWord?.state = Ear.shared.wakeWordActive ? .on : .off
        itemOrb?.title  = JuniorOverlay.shared.visible ? "Hide Junior orb" : "Show Junior orb"
        itemDock?.state = showDock ? .on : .off
        itemPTT?.state = PushToTalkHotKey.shared.isRunning ? .on : .off
        itemPTT?.title = PushToTalkHotKey.shared.isRunning ? "Hold-to-talk: Right ⌥" : "Enable hold-to-talk (Input Monitoring)…"
    }

    private func refreshMenu(_ p: (ac: Bool, pct: Int)) {
        itemAlways?.state = acMode == "always" ? .on : .off
        itemWake?.state   = acMode == "wake"   ? .on : .off
        itemBatt?.state   = batteryKeepAwake   ? .on : .off
        itemBatt?.title   = "Keep awake now (battery, auto-off < \(batteryFloor)%)"
        let holding = sleepAssertion != 0 || strongAssertion != 0
        let src = p.ac ? "AC" : "battery \(p.pct)%"
        statusLine?.title = holding ? "● Holding awake (\(src))" : "○ Sleeping normally (\(src)) — wake by phone\(p.ac ? "" : " when plugged in")"
    }
    private func updateStatus(_ s: String) { statusItem?.button?.toolTip = s; log(s) }
    @objc private func quit() { releaseAwake(); NSApplication.shared.terminate(nil) }

    // MARK: - Log (file the backend/CLI can read)
    private func log(_ s: String) {
        let line = "\(ISO8601DateFormatter().string(from: Date()))  \(s)\n"
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior")
        let url = dir.appendingPathComponent("mac_ear_app.log")
        if let d = line.data(using: .utf8) {
            if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(d); try? h.close() }
            else { try? d.write(to: url) }
        }
        print(s)
    }
}
