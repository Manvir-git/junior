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
    private var feedTimer: Timer?               // proactive-notice poll → junior.notify (brief/proactive/alerts → UI)
    private var feedSeen = Set<String>()
    private var feedFirst = true
    private var taskTimer: Timer?               // running-work poll → junior.tasks (live progress panel)
    private var taskSig = ""                     // only act on real change — never re-rouse a dormant orb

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

        // Presence overlay RETIRED here (2026-07-27): the definitive layer now lives in the JuniorApp
        // Mac app (JuniorApp/Presence/ + PresenceBridge reading AppState) — Manvir's new swift drop.
        // Two orbs is not presence, so this app no longer installs its own window. The ear still
        // drives junior.* below — with install() skipped it mutates an invisible model, harmlessly —
        // and everything user-facing (chat, tasks, approvals, feed) reaches the orb via the backend.
        let presence = PresenceController()
        self.presence = presence
        presence.log = { [weak self] s in self?.log("🔵presence " + s) }
        // presence.install()   // ← intentionally OFF; the JuniorApp orb is the single presence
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
        Ear.shared.suppressSpeech = { [weak self] in MainActor.assumeIsolated { self?.presence?.model.whisper ?? false } }
        startFeedPoll()   // proactive / morning brief / alerts → junior.notify (surfaced on the UI)
        startTaskPoll()   // running work → junior.tasks (live progress panel, change-gated so it never wakes a dormant orb)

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
        let retrain = NSMenuItem(title: "Re-train my voice (say wake ×6)", action: #selector(retrainVoice), keyEquivalent: "")
        retrain.target = self; menu.addItem(retrain)
        // Always-on wake word — SELF-ARMING: turns on once the voiceprint has learned Manvir's voice
        // (5 push-to-talk commands), and then answers ONLY his voice. Menu = manual override both ways.
        let wakeWord = NSMenuItem(title: "Wake word (arms with voice lock)", action: #selector(toggleWakeWord), keyEquivalent: "")
        wakeWord.target = self; itemWakeWord = wakeWord; menu.addItem(wakeWord)
        menu.addItem(.separator())
        // Siri-like orb + access points.
        let orb = NSMenuItem(title: "Show Junior orb", action: #selector(toggleOrb), keyEquivalent: "")
        orb.target = self; itemOrb = orb; menu.addItem(orb)
        // (Orb appearance / whisper / transcript menu REMOVED — presence settings live in the
        // Junior app: Controls → PRESENCE. The ear keeps only ear things.)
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

    private func ap(_ change: (inout Appearance) -> Void) { MainActor.assumeIsolated { presence?.junior.appearance(change) } }
    @objc private func apBoxed()    { ap { $0.boxed.toggle() } }
    @objc private func apRings()    { ap { $0.rings.toggle() } }
    @objc private func apGlass()    { ap { $0.glass.toggle() } }
    @objc private func apSolid()    { ap { $0.material = ($0.material == "solid" ? "sheet" : "solid") } }
    @objc private func apInkAuto()  { ap { $0.ink = "auto" } }
    @objc private func apInkLight() { ap { $0.ink = "light" } }
    @objc private func apInkDark()  { ap { $0.ink = "dark" } }
    @objc private func apBigger()   { ap { $0.orbScale = min(2.0, $0.orbScale + 0.15) } }
    @objc private func apSmaller()  { ap { $0.orbScale = max(0.6, $0.orbScale - 0.15) } }
    @objc private func retrainVoice()     { Ear.shared.beginReenroll() }
    @objc private func toggleWhisper()    { MainActor.assumeIsolated { presence?.junior.whisper(!(presence?.model.whisper ?? false)) } }
    @objc private func toggleTranscript() { MainActor.assumeIsolated { presence?.junior.transcript(!(presence?.model.transcript ?? false)) } }

    // Route a structured command result to ONE native surface: question/confirm → ask, else a text card.
    // (Media + per-kind answer projection come next.)
    @MainActor
    private func renderPresence(_ junior: Junior, reply: String, blocks: [[String: Any]], card: [String: Any]?, category: String?) {
        // (0) media — collect ALL image cards → load them → the native carousel (swipeable)
        var mediaSrcs: [(String, String)] = []      // (absolute url, caption)
        for b in blocks where (b["type"] as? String) == "cards" {
            for c in (b["cards"] as? [[String: Any]]) ?? [] {
                if let s = (c["image"] as? String) ?? (c["url"] as? String) {
                    mediaSrcs.append((absMedia(s), genericCaption(c["title"] as? String) ?? ""))
                }
            }
        }
        if !mediaSrcs.isEmpty {
            loadMediaItems(mediaSrcs) { items in junior.media(.images, items: items) }
            return
        }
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
            case "point", "act":
                // Resolve an on-screen UI target by AX search, point at it, and (for "act") click it.
                let query = (b["query"] as? String) ?? ""
                let appHint = b["app"] as? String
                let isAct = (b["type"] as? String) == "act"
                if query.isEmpty { break }
                DispatchQueue.global(qos: .userInitiated).async {
                    guard AXReader.trusted else {
                        DispatchQueue.main.async {
                            AXReader.requestTrust()
                            var c = Card(); c.eyebrow = "Junior"
                            c.title = "I need Accessibility permission to point at things."; c.life = 6
                            junior.card(c)
                        }
                        return
                    }
                    let hit = AXReader.findElement(matching: query, inApp: appHint)
                    DispatchQueue.main.async {
                        guard let hit = hit else {
                            var c = Card(); c.eyebrow = "Junior"
                            c.title = "Couldn't find \"\(query)\" on screen."; c.life = 5
                            junior.card(c)
                            return
                        }
                        // hit.rect is CG top-left — pass straight through; the overlay flips via fromAX.
                        junior.point(at: hit.rect, label: hit.label.isEmpty ? query : hit.label,
                                     sub: isAct ? "clicking…" : "")
                        if isAct {
                            junior.act(on: hit.rect)                                    // ghost cursor ripple
                            // let the pointer land visibly, then really click
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { _ = AXActuator.act(hit, demonstrate: true) }
                        }
                    }
                }
                return
            default: break
            }
        }
        // single-fact data (music/wifi/battery-single) → a compact card
        if let card = card, let kind = card["kind"] as? String, let fc = cardFor(kind: kind, card: card) {
            junior.card(fc); return
        }
        // rich data result → the answer panel (figure + rows). Falls through to a text card otherwise.
        if let card = card, let kind = card["kind"] as? String, let ans = answerFor(kind: kind, card: card, reply: reply) {
            junior.answer(ans); return
        }
        var c = Card(); c.eyebrow = "Junior"; c.title = reply; c.life = 6
        junior.card(c)
    }

    // Project a backend data card (weather/sleep/…) into the rich answer panel. nil → let it be a text card.
    private func answerFor(kind: String, card: [String: Any], reply: String) -> Answer? {
        func i(_ v: Any?) -> Int { (v as? NSNumber)?.intValue ?? Int((v as? Double) ?? 0) }
        switch kind {
        case "weather":
            guard let w = card["weather"] as? [String: Any] else { return nil }
            var a = Answer()
            a.eyebrow = "Weather · \(w["place"] as? String ?? "")"
            a.meta = (w["dateLabel"] as? String) ?? ""
            a.figure = "\(i(w["tempC"]))°"
            let feels = w["feelsC"] != nil ? "feels \(i(w["feelsC"]))°  ·  " : ""
            a.body = "\(w["condition"] as? String ?? "")  ·  \(feels)humidity \(i(w["humidity"]))%"
            if let days = w["days"] as? [[String: Any]] {
                a.rows = days.prefix(4).map { d in
                    Answer.Row(name: d["day"] as? String ?? "", amount: "\(i(d["min"]))–\(i(d["max"]))°", percent: Double(i(d["rainPct"])))
                }
            }
            a.life = 13
            return a
        case "sleep":
            guard let s = card["sleep"] as? [String: Any], let nights = s["nights"] as? [[String: Any]], let last = nights.last else { return nil }
            var a = Answer()
            a.eyebrow = "Sleep"
            let m = i(last["minutes"]); a.figure = "\(m / 60)h \(m % 60)m"
            a.body = reply
            a.rows = nights.suffix(5).map { n in
                let mm = i(n["minutes"])
                return Answer.Row(name: n["day"] as? String ?? "", amount: "\(mm / 60)h\(mm % 60)m", percent: min(100, Double(mm) / 6.0))
            }
            a.life = 13
            return a
        case "health":
            guard let h = card["health"] as? [String: Any], let metrics = h["metrics"] as? [[String: Any]], let first = metrics.first else { return nil }
            var a = Answer(); a.eyebrow = "Health"
            if let ago = h["asOfMinutes"] { a.meta = "as of \(i(ago))m ago" }
            a.figure = "\(first["value"] ?? "") \(first["unit"] ?? "")"
            a.body = reply
            a.rows = metrics.map { m in
                let steps = (m["key"] as? String)?.lowercased() == "steps"
                return Answer.Row(name: m["key"] as? String ?? "", amount: "\(m["value"] ?? "") \(m["unit"] ?? "")", percent: steps ? min(100, Double(i(m["value"])) / 100.0) : 0)
            }
            a.life = 13; return a
        case "workouts":
            guard let ws = card["workouts"] as? [[String: Any]], let top = ws.first else { return nil }
            var a = Answer(); a.eyebrow = "Workouts"; a.meta = "\(ws.count) on record"
            a.figure = "\(i(top["minutes"])) min"
            a.body = "\(top["type"] as? String ?? "") · \(i(top["calories"]))kcal"
            a.rows = ws.prefix(8).map { Answer.Row(name: $0["type"] as? String ?? "", amount: "\(i($0["minutes"]))m · \(i($0["calories"]))kcal", percent: 0) }
            a.life = 13; return a
        case "storage":
            guard let st = card["storage"] as? [String: Any], let rows = st["rows"] as? [[String: Any]], let f = rows.first else { return nil }
            var a = Answer(); a.eyebrow = "Storage"
            a.figure = "\(i(f["freeGB"])) GB free"; a.body = reply
            a.rows = rows.map { r in
                let free = i(r["freeGB"]), total = max(1, i(r["totalGB"]))
                return Answer.Row(name: r["device"] as? String ?? "", amount: "\(free) / \(total) GB", percent: Double(total - free) / Double(total) * 100)
            }
            a.life = 13; return a
        case "battery":
            guard let b = card["battery"] as? [String: Any], let rows = b["rows"] as? [[String: Any]], rows.count > 1 else { return nil }
            var a = Answer(); a.eyebrow = "Battery"
            a.figure = "\(i(rows[0]["pct"]))%"
            a.body = (rows[0]["timeLeft"] as? String).map { "\($0) left" } ?? ""
            a.rows = rows.map { r in
                let pct = i(r["pct"]); let chg = (r["charging"] as? Bool) ?? false
                return Answer.Row(name: r["device"] as? String ?? "", amount: chg ? "\(pct)% ⚡" : "\(pct)%", percent: Double(pct))
            }
            a.life = 13; return a
        case "system":
            guard let sys = card["system"] as? [String: Any] else { return nil }
            var a = Answer(); a.eyebrow = "System"
            if let up = sys["uptime"] as? String { a.meta = "up \(up)" }
            if let w = sys["wifi"] as? [String: Any] { a.body = "Wi-Fi \(w["ssid"] as? String ?? "—") · \(w["ip"] as? String ?? "")" }
            var rows: [Answer.Row] = []
            for r in (sys["battery"] as? [[String: Any]]) ?? [] { rows.append(Answer.Row(name: r["device"] as? String ?? "", amount: "\(i(r["pct"]))%", percent: Double(i(r["pct"])))) }
            for r in (sys["storage"] as? [[String: Any]]) ?? [] {
                let free = i(r["freeGB"]), total = max(1, i(r["totalGB"]))
                rows.append(Answer.Row(name: r["device"] as? String ?? "", amount: "\(free) GB free", percent: Double(total - free) / Double(total) * 100))
            }
            a.rows = rows; a.life = 13; return a
        case "calls":
            guard let calls = card["calls"] as? [[String: Any]], !calls.isEmpty else { return nil }
            var a = Answer(); a.eyebrow = "Recent calls"; a.meta = "\(calls.count) calls"; a.body = reply
            a.rows = calls.prefix(8).map { c in
                let glyph = (c["outgoing"] as? Bool) ?? false ? "↗" : (c["missed"] as? Bool) ?? false ? "↙ missed" : "↘"
                return Answer.Row(name: (c["name"] as? String) ?? (c["number"] as? String) ?? "", amount: "\(c["when"] as? String ?? "") \(glyph)", percent: 0)
            }
            a.life = 13; return a
        case "news":
            guard let items = card["news"] as? [[String: Any]], !items.isEmpty else { return nil }
            var a = Answer(); a.eyebrow = "News"; a.body = reply
            a.rows = items.prefix(8).map { Answer.Row(name: $0["title"] as? String ?? "", amount: $0["source"] as? String ?? "", percent: 0) }
            a.life = 13; return a
        case "compare":
            guard let cmp = card["compare"] as? [String: Any], let rows = cmp["rows"] as? [[String]] else { return nil }
            var a = Answer(); a.eyebrow = "Compare"; a.body = reply
            a.rows = rows.prefix(10).map { Answer.Row(name: $0.first ?? "", amount: $0.count > 1 ? $0[1] : "", percent: 0) }
            a.life = 13; return a
        default:
            return nil
        }
    }

    // Single-fact data (music / wifi / battery-single) → a compact card (not the rows panel).
    private func cardFor(kind: String, card: [String: Any]) -> Card? {
        func i(_ v: Any?) -> Int { (v as? NSNumber)?.intValue ?? Int((v as? Double) ?? 0) }
        switch kind {
        case "music":
            guard let m = card["music"] as? [String: Any] else { return nil }
            var c = Card(); c.mode = .result
            c.eyebrow = (m["state"] as? String).map { $0 == "playing" ? "Now playing" : $0.capitalized } ?? "Now playing"
            c.title = m["title"] as? String ?? ""
            var artist = m["artist"] as? String ?? ""
            if let al = m["album"] as? String, !al.isEmpty { artist += " — \(al)" }
            c.sub = artist
            c.meta = "\(m["app"] as? String ?? "") · \(m["device"] as? String ?? "")"
            c.life = nil
            return c
        case "wifi":
            guard let w = card["wifi"] as? [String: Any] else { return nil }
            var c = Card(); c.eyebrow = "Wi-Fi"
            let hidden = (w["nameHidden"] as? Bool) ?? false, connected = (w["connected"] as? Bool) ?? false
            c.title = (w["ssid"] as? String) ?? (hidden ? "Connected (name hidden)" : connected ? "Connected" : "Offline")
            c.sub = w["ip"] as? String ?? ""; c.meta = w["iface"] as? String ?? ""
            return c
        case "battery":
            guard let b = card["battery"] as? [String: Any], let rows = b["rows"] as? [[String: Any]], rows.count == 1 else { return nil }
            let r = rows[0]; var c = Card(); c.eyebrow = "Battery"
            c.title = "\(i(r["pct"]))%"
            let chg = (r["charging"] as? Bool) ?? false
            c.sub = chg ? "Charging" : (r["timeLeft"] as? String).map { "\($0) left" } ?? ""
            c.meta = r["device"] as? String ?? ""
            return c
        default: return nil
        }
    }

    // Load N images in parallel (order preserved) → one carousel.
    private func loadMediaItems(_ srcs: [(String, String)], _ done: @escaping @MainActor ([MediaItem]) -> Void) {
        var items = [MediaItem?](repeating: nil, count: srcs.count)
        let group = DispatchGroup()
        for (i, pair) in srcs.enumerated() {
            group.enter()
            loadMediaImage(pair.0) { image in
                var item = MediaItem(); item.image = image; item.caption = pair.1
                items[i] = item
                group.leave()
            }
        }
        group.notify(queue: .main) { Task { @MainActor in done(items.compactMap { $0 }) } }
    }

    // Load a /media or http(s) image off-main; hand the NSImage back on the main actor to the carousel.
    private func loadMediaImage(_ urlStr: String, _ done: @escaping @MainActor (NSImage?) -> Void) {
        guard let url = URL(string: urlStr) else { Task { @MainActor in done(nil) }; return }
        URLSession.shared.dataTask(with: url) { data, _, _ in
            let img = data.flatMap { NSImage(data: $0) }
            Task { @MainActor in done(img) }
        }.resume()
    }
    private func absMedia(_ src: String) -> String {
        src.hasPrefix("/media/") ? "http://127.0.0.1:4521" + src : src
    }
    private func genericCaption(_ s: String?) -> String? {
        guard let s = s, !s.isEmpty else { return nil }
        return ["image", "video", "screenshot"].contains(s.lowercased()) ? nil : s
    }

    // Proactive channel → UI. Poll /internal/feed; anything Junior surfaces on its own (morning brief,
    // proactive voice, alerts) becomes a native notice on the orb. First poll marks existing as seen so
    // there's no launch flood — only notices arriving AFTER launch pop.
    private func startFeedPoll() {
        feedTimer?.invalidate()
        feedTimer = Timer.scheduledTimer(withTimeInterval: 6, repeats: true) { [weak self] _ in self?.pollFeed() }
    }
    private func pollFeed() {
        guard let url = URL(string: "\(backend)/internal/feed") else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self, let data = data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let items = obj["items"] as? [[String: Any]] else { return }
            DispatchQueue.main.async {
                let first = self.feedFirst; self.feedFirst = false
                for it in items {
                    let id = it["id"] as? String ?? ""
                    if id.isEmpty || self.feedSeen.contains(id) { continue }
                    self.feedSeen.insert(id)
                    if first { continue }   // don't flood on launch
                    var n = Notice()
                    n.app = it["app"] as? String ?? "Junior"
                    n.title = it["title"] as? String ?? ""
                    n.body = it["body"] as? String ?? ""
                    n.life = 9
                    MainActor.assumeIsolated { self.presence?.junior.notify(n) }
                }
            }
        }.resume()
    }

    // Running work → the orb's task panel. Change-gated: an unchanged list touches nothing, so a
    // dormant orb is NEVER re-roused by polling. A push happens only when work starts or its progress
    // moves (bloom + live progress); when work drains we clear the panel WITHOUT rousing.
    private func startTaskPoll() {
        taskTimer?.invalidate()
        taskTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.pollTasks() }
    }
    private func pollTasks() {
        guard let url = URL(string: "\(backend)/internal/tasks") else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self, let data = data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let arr = obj["tasks"] as? [[String: Any]] else { return }
            let rows: [(name: String, percent: Double?)] = arr.compactMap {
                guard let name = $0["name"] as? String, !name.isEmpty else { return nil }
                return (name, $0["percent"] as? Double)   // JSON null → nil → indeterminate
            }
            let sig = rows.map { "\($0.name)|\($0.percent.map { String(Int($0)) } ?? "-")" }.joined(separator: ";")
            DispatchQueue.main.async {
                guard sig != self.taskSig else { return }   // no change → don't touch the orb
                self.taskSig = sig
                MainActor.assumeIsolated {
                    if rows.isEmpty {
                        self.presence?.model.tasks = []          // drain: clear the panel, do NOT rouse
                    } else {
                        self.presence?.junior.tasks(rows)        // live work: bloom + show progress
                    }
                }
            }
        }.resume()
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
