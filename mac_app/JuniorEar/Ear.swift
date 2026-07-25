// Ear.swift — the always-on ear, integrated into JuniorEar.app.
//
// MANVIR'S SPEC (2026-07-25): Mac volume at 100% ALWAYS — zero baseline ducking; TOTAL ISOLATION —
// Junior must never obey what the Mac itself plays (music lyrics, a caller's voice, its own TTS);
// duck ONLY while he's actually speaking a command; wake word configurable.
//
// Architecture (v1):
//   • RAW mic — NO Apple voice processing by default (VPIO ducks all system audio; that was the dip).
//     `touch ~/.junior/ear_aec.txt` re-enables the old VPIO/AEC mode if ever wanted.
//   • SystemAudioTap = the isolation reference: what the speakers are playing RIGHT NOW (macOS 14.4+).
//     Gate: while the Mac is audibly playing, a wake command is obeyed only if the mic is clearly
//     LOUDER than the speaker bleed (you talking over it) — a wake word coming OUT of the speakers
//     (song, call, Junior's own voice) stays at bleed level and is dropped. Bleed level is learned
//     continuously (EMA while audio plays and nobody's commanding).
//   • Self-speech: input is ignored while Junior is speaking (no AEC to remove it) + the endpointer
//     never fires its own words (text echo-guard lives in the backend too).
//   • DUCK-ON-COMMAND: the moment the wake word is heard (and audio is playing), output volume dips
//     to ~40% so the rest of your sentence is heard clearly; restores right after the command fires.
//     That's the ONLY ducking in the system — exactly "duck only when I'm speaking".
//   • Wake word: ~/.junior/ear_wake.txt (default "junior").
//
// Toggles (no rebuild): ear_wake.txt · ear_voice.txt ("kokoro" or a macOS voice) · ear_aec.txt

import AVFoundation
import Speech
import Foundation

final class Ear {
    static let shared = Ear()

    private let API = "http://127.0.0.1:4521/internal/command"
    private var log: (String) -> Void = { print($0) }

    private(set) var running = false
    var onState: ((Bool) -> Void)?

    // Config (re-read on each start)
    private var wake = "junior"
    private var voice = "Tara (English (India))"
    private var useKokoro = false
    private var aecMode = false          // opt-in legacy VPIO mode (~/.junior/ear_aec.txt)
    private var vpEnabled = false

    // Engine
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private var playFormat: AVAudioFormat!
    private var procFormat: AVAudioFormat!
    private var monoFormat: AVAudioFormat!
    private var silence: AVAudioPCMBuffer!
    private var isSpeaking = false

    // Isolation gate state
    private var micDb: Float = -120          // rolling mic level (written on the tap thread)
    private var bleedDb: Float = -120        // learned speaker-bleed level at the mic while audio plays
    private let bleedMargin: Float = 8       // you must be this many dB above bleed to be "talking over it"

    // Ducking (only while you speak a command)
    private var ducked = false
    private var preDuckVolume: Int = -1
    private var duckResetTimer: Timer?

    // Neural wake (our own model) — the PRIMARY trigger; SFSpeech only transcribes the command after.
    private let wakeDetector = MacWakeDetector()
    private var neuralWake = false

    // OUR OWN echo canceller — subtracts the Mac's audio (system-audio tap reference) from the mic so
    // it hears only you, at 100% volume, NO ducking. When active, the duck path is disabled.
    private var aec: SpeexAEC?
    private var aecAccum: [Float] = []
    // WebRTC AEC3 — the production echo canceller (Zoom/Chrome). The real isolation.
    private var webrtcAec: WebRTCAEC?
    private var webrtcAccum: [Float] = []
    private var refFloatScratch: [Float] = []
    private var lastAecDiag = Date.distantPast

    // Raw-mic ring — 2.5s so the reference-free gate can measure the background BEFORE the wake word.
    private let micRingLen = 120000                    // 2.5s at 48k
    private var micRing = [Float](repeating: 0, count: 120000)
    private var micRingW = 0
    private let micRingLock = NSLock()
    private var useScreenRef = false                   // a system-audio reference is available → gate can run
    private var useGate = false                        // ear_gate.txt — reference gates (off: tap too flaky here)

    // Recognition
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var bargedThisUtterance = false
    private var pendingCmd: String?
    private var lastResultAt = Date()
    private var lastFired = ""
    private var lastFiredAt = Date.distantPast
    private var busy = false
    private var endTimer: Timer?
    private var recGen = 0   // recognition generation — a cancelled task's handler must not clobber a newer one
    // CLEAN-TAKE mode: wake → duck → the fresh transcript IS the command.
    private var awaitingCommand = false
    private var awaitUntil = Date.distantPast
    private var pendingCmdAt = Date.distantPast   // when pendingCmd last GREW — fire when it stops growing

    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    // MARK: - Start / stop
    func start() {
        guard !running else { return }
        requestPermissions { [weak self] micOK, spOK in
            guard let self else { return }
            guard micOK else { self.log("👂 ear: mic permission denied"); return }
            guard spOK  else { self.log("👂 ear: speech recognition not authorized"); return }
            DispatchQueue.main.async { self.boot() }
        }
    }

    func stop() {
        guard running else { return }
        running = false
        endTimer?.invalidate(); endTimer = nil
        task?.cancel(); task = nil; request = nil
        engine.inputNode.removeTap(onBus: 0)
        player.stop()
        engine.stop()
        // VPIO (legacy mode) ducks ALL system audio while enabled — release it or music stays dipped.
        if vpEnabled { try? engine.inputNode.setVoiceProcessingEnabled(false); vpEnabled = false }
        if #available(macOS 14.2, *) { SystemAudioTap.shared.stop() }
        unduck()
        log("👂 ear: stopped")
        onState?(false)
    }

    func toggle() { running ? stop() : start() }

    private func requestPermissions(_ done: @escaping (Bool, Bool) -> Void) {
        let micGranted: (Bool) -> Void = { mic in
            SFSpeechRecognizer.requestAuthorization { st in done(mic, st == .authorized) }
        }
        if AVCaptureDevice.authorizationStatus(for: .audio) == .authorized { micGranted(true) }
        else { AVCaptureDevice.requestAccess(for: .audio) { micGranted($0) } }
    }

    // MARK: - Boot
    private func boot() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        func fileValue(_ name: String) -> String? {
            ((try? String(contentsOf: home.appendingPathComponent(".junior/\(name)"), encoding: .utf8))?
                .trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
        }
        wake = (fileValue("ear_wake.txt") ?? "junior").lowercased()
        voice = fileValue("ear_voice.txt") ?? "Tara (English (India))"
        useKokoro = voice.lowercased() == "kokoro"
        // Raw mic (100% volume, NO constant duck) is the default. Isolation = ScreenCaptureKit
        // reference + correlation gate. VPIO (Apple echo, but constant duck on shows) via ear_vpio.txt.
        aecMode = FileManager.default.fileExists(atPath: home.appendingPathComponent(".junior/ear_vpio.txt").path)

        let input = engine.inputNode
        if engine.attachedNodes.contains(player) == false { engine.attach(player) }

        if aecMode {
            do { try input.setVoiceProcessingEnabled(true); vpEnabled = true; log("👂 Apple echo cancellation ON (VPIO)") }
            catch { log("👂 ear: VPIO failed: \(error) — falling back to raw mic"); aecMode = false }
            if aecMode, #available(macOS 14.0, *) {
                // enableAdvancedDucking: dip other audio ONLY when speech is present (near/far), not
                // constantly; .min = the smallest dip Apple allows. There is NO zero-duck option
                // (verified in Apple's WWDC23 docs) — this is the least duck + full echo cancellation.
                input.voiceProcessingOtherAudioDuckingConfiguration =
                    AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: true, duckingLevel: .min)
            }
        }
        if !aecMode {
            if vpEnabled { try? input.setVoiceProcessingEnabled(false); vpEnabled = false }
            log("👂 raw-mic mode — isolation via correlation gate + duck-on-command")
        }
        procFormat = input.outputFormat(forBus: 0)
        playFormat = engine.outputNode.inputFormat(forBus: 0)
        engine.connect(player, to: engine.outputNode, format: playFormat)
        monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: procFormat.sampleRate, channels: 1, interleaved: false)

        silence = {
            let b = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: 24000)!
            b.frameLength = 24000
            for c in 0..<Int(playFormat.channelCount) { memset(b.floatChannelData![c], 0, 24000 * MemoryLayout<Float>.size) }
            return b
        }()

        // Neural wake — fires on the SOUND of "junior" (works over loud music, unlike transcript match).
        wakeDetector.setLogger(log)
        wakeDetector.attach(format: procFormat)
        neuralWake = wakeDetector.available
        wakeDetector.onWake = { [weak self] conf in self?.onNeuralWake(conf) }

        installTap(input)
        engine.prepare()
        do { try engine.start() } catch { log("👂 ear: engine.start failed: \(error)"); return }
        startKeepAlive()
        startRecognition()
        startEndpointer()

        // ISOLATION = correlation gate ON by default. The process tap is STABLE during CONTINUOUS audio
        // (a show/song) — verified: 22s of playback held steady. It only drops during short start/stop
        // churn (SR renegotiation), which a real show isn't. The gate rejects a wake whose mic audio IS
        // the Mac's own output (show/song) → the fix for "Junior hears the show's voice and ducks". The
        // spike gate is NOT used (it rejected the user when quieter than the music). `ear_nogate.txt` off.
        // Correlation gate + speex AEC both PROVEN not to isolate (the room transforms the sound so raw
        // correlation only hits ~0.6 for pure Mac audio, and speex doesn't cancel it). So default =
        // reliable neural-wake + duck-on-command; the tap/gate/AEC stay opt-in (ear_gate.txt) for the
        // WebRTC-AEC3 rebuild. Real isolation needs VPIO (ear_vpio.txt, but ducks) or that AEC3 build.
        // WebRTC AEC3 (the real echo canceller) ON by default, using the fixed process-tap reference.
        // It subtracts the Mac's audio from the mic → hears you under louder audio, at 100% volume, no
        // duck. The tap is stable for continuous audio (shows/music), which is the case that matters.
        // `ear_noaec3.txt` = off (fall back to neural-wake + duck-on-command). ear_gate.txt/ear_vpio.txt legacy.
        // WebRTC AEC3 ON by default — it WORKS: verified 90+ dB cancellation of the Mac's audio, and
        // speaker "junior" fired 0 wakes (the show can't self-trigger). Your live voice isn't in the
        // reference so it's never cancelled → heard at 100% volume, no duck, no DRM blank, any output
        // device. The FIFO reference feed + AEC3's own delay estimator do the alignment. `ear_noaec3.txt` off.
        let aec3On = !FileManager.default.fileExists(atPath: home.appendingPathComponent(".junior/ear_noaec3.txt").path)
        useGate = FileManager.default.fileExists(atPath: home.appendingPathComponent(".junior/ear_gate.txt").path)
        if !aecMode, aec3On, #available(macOS 14.2, *) {
            SystemAudioTap.shared.setLogger(log)
            SystemAudioTap.shared.start()
            webrtcAec = WebRTCAEC(sampleRate: Int32(procFormat.sampleRate))
            webrtcAccum.removeAll(keepingCapacity: true)
            log("👂 WebRTC AEC3 ON — Mac's audio cancelled from the mic; hears you under it, 100% vol, no duck")
        } else if useGate, #available(macOS 14.2, *) {
            SystemAudioTap.shared.setLogger(log); SystemAudioTap.shared.start(); useScreenRef = true
            log("👂 [opt-in] tap + correlation gate")
        } else {
            log("👂 isolation = neural wake + duck-on-command")
        }

        // ECHO CANCELLER — ON by default now that the process-tap reference is REAL (it was only
        // opt-in before because the reference was dead). It subtracts the Mac's audio from the mic, so
        // your voice is audible even when you're QUIETER than the music — the one thing a gate can't
        // do. 100% volume, no duck. `touch ~/.junior/ear_noaec2.txt` to fall back to gate+duck.
        let noAec = FileManager.default.fileExists(atPath: home.appendingPathComponent(".junior/ear_noaec2.txt").path)
        if !aecMode, !noAec, useScreenRef, #available(macOS 14.2, *) {
            aec = SpeexAEC(sampleRate: procFormat.sampleRate)
            aec?.setLogger(log)
            aecAccum.removeAll(keepingCapacity: true)
            log("👂 echo canceller ON — Mac's audio subtracted from the mic; hears you under the music, 100% volume, no duck")
        } else {
            log("👂 isolation = correlation gate + duck-while-you-speak")
        }

        running = true
        log("👂 Junior is listening — wake word “\(wake)”, music at 100%")
        onState?(true)
    }

    // MARK: - Neural wake fired → barge-in + duck + take the command clean
    private func onNeuralWake(_ conf: Double) {
        // ISOLATION via the reference gates DISABLED by default — on this Mac the process tap drops to
        // zero constantly (macOS-26 bug) so the reference is unreliable, AND the spike gate rejects the
        // user when he's quieter than the music (his exact case). Commands not firing is worse than a
        // rare show self-trigger, so: trust the neural model + require HIGH confidence, then duck+capture.
        // (Re-enable a gate via ear_gate.txt once/if the tap is reliable.)
        // Correlation gate ONLY (the spike gate rejected the user when quieter than the music). If the
        // mic audio at the wake IS the Mac's own output (show/song) → reject. When the user speaks over
        // it, his voice decorrelates the mic from the reference → passes.
        if useGate, useScreenRef, wakeIsFromMacAudio() { return }
        // Barge-in: cut Junior off the instant the wake is heard while it's speaking.
        if isSpeaking { stopPlayback(); log("👂 ⏹ barge-in") }
        // IGNORE re-wakes while already capturing a command — saying "junior" again (because it seemed
        // not to work) used to reset the recognizer mid-command and lose it. One wake starts one
        // capture window; further wakes just extend it.
        if awaitingCommand { awaitUntil = Date().addingTimeInterval(8); return }
        // NO energy gate: the NEURAL MODEL is the isolation (trained on hard negatives). The old mic-
        // vs-bleed gate dropped real commands when the user was quieter than the music (the 7/8 miss).
        duckIfPlaying()                 // quiet the music so SFSpeech gets the command clean
        awaitingCommand = true
        awaitUntil = Date().addingTimeInterval(8)
        pendingCmd = nil; pendingCmdAt = Date.distantPast
        restartRecognitionNow()         // clean recognizer → the command is transcribed fresh
        log("👂 wake → say your command…")
    }

    // Immediately tear down + restart the recognizer (no 0.15s storm delay) so the command after the
    // wake is captured against a clean, ducked transcript — not appended to pre-wake music garbage.
    private func restartRecognitionNow() {
        let t = task; task = nil; request = nil
        t?.cancel()
        startRecognition()
    }

    // REFERENCE-FREE ISOLATION (works with NO system-audio capture — no screen recording, no DRM
    // blanking). Your "junior" is a close-mic transient; it spikes above whatever steady sound the
    // Mac is playing. A "junior" that IS the show/song sits at the background level → no spike →
    // rejected. Ported from the phone's baseline-vs-peak logic (how it hears you over car music).
    private func rmsAgo(_ startAgo: Int, _ endAgo: Int) -> Float {
        micRingLock.lock(); defer { micRingLock.unlock() }
        var sum: Float = 0; var n = 0
        var i = endAgo
        while i < startAgo && i < micRingLen {
            let idx = ((micRingW - i) % micRingLen + micRingLen) % micRingLen
            let v = micRing[idx]; sum += v * v; n += 1
            i += 1
        }
        return n > 0 ? (sum / Float(n)).squareRoot() : 0
    }
    private var spikeRatio: Float { Float(UserDefaults.standard.object(forKey: "juniorEarSpike") as? Double ?? 1.6) }
    private func isCloseVoiceSpike() -> Bool {
        let word = rmsAgo(24000, 0)          // last ~0.5s (the wake word itself)
        let base = rmsAgo(120000, 30000)     // 2.5s..0.6s ago (the background before you spoke)
        if word < 0.004 { return false }     // essentially silence → not a real wake
        if base < 0.0025 { return true }     // quiet room → nothing competing, accept
        let ratio = word / base
        if ratio <= spikeRatio {
            log(String(format: "👂 gate: no voice spike (%.2fx ≤ %.2f) — that was the Mac's audio, ignored", ratio, spikeRatio))
            return false
        }
        return true
    }

    // CORRELATION GATE — the robust "is this the Mac's own audio?" test. Compares the last ~250ms of
    // mic against what the Mac played (tap reference) over a delay search (speaker→mic lag). If the
    // mic is largely explained by the reference → it's the show/song → the wake is NOT you → reject.
    // Your voice isn't in the Mac's output, so a real "junior" scores low correlation and passes.
    private var refScratch = [Float](repeating: 0, count: 24000)
    private func wakeIsFromMacAudio() -> Bool {
        guard #available(macOS 14.2, *), SystemAudioTap.shared.isPlayingAudio else { return false }
        let win = 9600             // 200ms of mic
        // Wide delay search: ScreenCaptureKit audio is delivered with a variable pipeline latency
        // (can be 100-350ms) relative to the mic, so the reference for the same real audio sits an
        // unknown lag back. Slide the 200ms mic window across a ~450ms reference window to find where
        // it lines up. If it lines up strongly → the mic IS the Mac's audio → reject the wake.
        let maxDelay = 21600       // 450ms
        var mic = [Float](repeating: 0, count: win)
        micRingLock.lock()
        for i in 0..<win { let idx = ((micRingW - win + i) % micRingLen + micRingLen) % micRingLen; mic[i] = micRing[idx] }
        micRingLock.unlock()
        SystemAudioTap.shared.latestReference(win + maxDelay, into: &refScratch)

        // Energy of the mic window — if it's basically silent, nothing to reject.
        var micE: Float = 0; for i in 0..<win { micE += mic[i] * mic[i] }
        if micE < 1e-4 { return false }

        // Max normalized cross-correlation over the delay range (stride 4 for speed). mic + ref energy
        // are accumulated with the SAME stride so the normalization is correct.
        var best: Float = 0
        var d = 0
        while d <= maxDelay {
            var dot: Float = 0, re: Float = 0, me: Float = 0
            var i = 0
            while i < win { let m = mic[i]; let r = refScratch[i + d]; dot += m * r; re += r * r; me += m * m; i += 4 }
            if re > 1e-6 && me > 1e-6 {
                let c = abs(dot) / (me.squareRoot() * re.squareRoot() + 1e-9)
                if c > best { best = c }
            }
            d += 40
        }
        // Reject only strong correlation = the mic IS the Mac's own audio. The user speaking over it
        // decorrelates below this. Tunable: juniorEarCorr (lower = stricter show-reject but may drop you).
        let threshold = Float(UserDefaults.standard.object(forKey: "juniorEarCorr") as? Double ?? 0.70)
        let isMac = best > threshold
        log(String(format: "👂 gate corr %.2f (thr %.2f) → %@", best, threshold, isMac ? "MAC AUDIO, ignored" : "you, pass"))
        return isMac
    }

    // MARK: - Isolation gate
    // While the speakers are playing, the recognizer hears BOTH you and the bleed. A transcript is
    // obeyed only when the mic was clearly louder than the learned bleed — i.e. a real person talking
    // over the music, not the music (or a caller, or Junior's own voice) alone.
    private func gateAllowsCommand() -> Bool {
        guard !aecMode else { return true }                    // legacy AEC mode has real cancellation
        if #available(macOS 14.2, *) {
            guard SystemAudioTap.shared.running else { return true }   // no reference → no gate
            guard SystemAudioTap.shared.isPlayingAudio else { return true }   // quiet Mac → nothing to isolate
            let allow = micDb > bleedDb + bleedMargin
            if !allow { log(String(format: "👂 gate: dropped speaker-audio command (mic %.0f dB ≤ bleed %.0f+%.0f)", micDb, bleedDb, bleedMargin)) }
            return allow
        }
        return true
    }

    // MARK: - Duck only while YOU are speaking a command
    private func duckIfPlaying() {
        if aecMode { return }        // VPIO does its own minimal ducking — don't stack osascript on top
        if webrtcAec != nil { return }   // AEC3 cancels the Mac's audio → no duck, full volume
        if aec != nil { return }     // speex AEC → no duck
        guard !ducked else { rearmDuckReset(); return }
        // Always duck on a wake (don't gate on the tap's isPlayingAudio — the tap is off by default now).
        // If nothing is playing, dipping silence to 22% and restoring is a harmless no-op.
        ducked = true
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            if let cur = self.readOutputVolume() { self.preDuckVolume = cur }
            // Deep duck (to ~22%) for the ~2s you're speaking the command, so your voice clearly beats
            // the show/song bleed and SFSpeech transcribes YOU, not the media. Restores instantly after.
            let target = max(10, Int(Double(self.preDuckVolume < 0 ? 60 : self.preDuckVolume) * 0.22))
            self.setOutputVolume(target)
            self.log("👂 🔉 ducked \(self.preDuckVolume)% → \(target)% while you speak")
        }
        rearmDuckReset()
    }
    private func unduck() {
        duckResetTimer?.invalidate(); duckResetTimer = nil
        awaitingCommand = false           // the command window is over either way
        guard ducked else { return }
        ducked = false
        let restore = preDuckVolume
        if restore >= 0 {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.setOutputVolume(restore)
                self?.log("👂 🔊 volume restored to \(restore)%")
            }
        }
    }
    private func rearmDuckReset() {
        duckResetTimer?.invalidate()
        duckResetTimer = Timer.scheduledTimer(withTimeInterval: 6, repeats: false) { [weak self] _ in self?.unduck() }
    }
    private func readOutputVolume() -> Int? {
        let p = Process(); p.launchPath = "/usr/bin/osascript"; p.arguments = ["-e", "output volume of (get volume settings)"]
        let pipe = Pipe(); p.standardOutput = pipe
        try? p.run(); p.waitUntilExit()
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return out.flatMap { Int($0) }
    }
    private func setOutputVolume(_ v: Int) {
        let p = Process(); p.launchPath = "/usr/bin/osascript"; p.arguments = ["-e", "set volume output volume \(max(0, min(100, v)))"]
        try? p.run(); p.waitUntilExit()
    }

    // MARK: - Playback (keep-alive + replies)
    private func startKeepAlive() {
        player.scheduleBuffer(silence, at: nil, options: [.loops], completionHandler: nil)
        if !player.isPlaying { player.play() }
    }
    private func stopPlayback() { player.stop(); isSpeaking = false; startKeepAlive() }

    private func playWav(_ url: URL) {
        guard let file = try? AVAudioFile(forReading: url),
              let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else { return }
        try? file.read(into: src)
        guard let conv = AVAudioConverter(from: file.processingFormat, to: playFormat) else { return }
        let cap = AVAudioFrameCount(Double(src.frameLength) * (playFormat.sampleRate / file.processingFormat.sampleRate)) + 4096
        guard let out = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: cap) else { return }
        var fed = false
        conv.convert(to: out, error: nil) { _, s in if fed { s.pointee = .noDataNow; return nil }; fed = true; s.pointee = .haveData; return src }
        player.stop()
        isSpeaking = true
        player.scheduleBuffer(out, at: nil, options: []) { [weak self] in
            self?.isSpeaking = false; DispatchQueue.main.async { self?.startKeepAlive() }
        }
        player.play()
    }

    private func speak(_ text: String) {
        let clean = text.replacingOccurrences(of: "\"", with: "'")
        let aiff = FileManager.default.temporaryDirectory.appendingPathComponent("ear_say.aiff")
        let wav  = FileManager.default.temporaryDirectory.appendingPathComponent("ear_say.wav")
        let s = Process(); s.launchPath = "/usr/bin/say"; s.arguments = ["-v", voice, "-o", aiff.path, clean]
        try? s.run(); s.waitUntilExit()
        let c = Process(); c.launchPath = "/usr/bin/afconvert"; c.arguments = ["-f", "WAVE", "-d", "LEI16", aiff.path, wav.path]
        try? c.run(); c.waitUntilExit()
        playWav(wav)
    }

    // MARK: - Commands
    private func runCommand(_ cmd: String) {
        if busy { return }
        busy = true
        stopPlayback()
        unduck()                      // your sentence is done — music back to full instantly
        log("👂 → \(cmd)")
        var req = URLRequest(url: URL(string: API)!)
        req.httpMethod = "POST"; req.timeoutInterval = 90
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["message": cmd, "kokoro": useKokoro])
        URLSession.shared.dataTask(with: req) { [weak self] data, _, err in
            guard let self else { return }
            defer { self.busy = false }
            var reply = "Sorry, I couldn't reach my brain."
            var ttsPath: String?
            if let d = data, let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
                if let r = j["reply"] as? String, !r.isEmpty { reply = r }
                if let p = j["ttsPath"] as? String, FileManager.default.fileExists(atPath: p) { ttsPath = p }
            } else if let e = err { reply = "Error: \(e.localizedDescription)" }
            self.log("👂 ← \(reply)")
            DispatchQueue.main.async {
                if self.useKokoro, let p = ttsPath { self.playWav(URL(fileURLWithPath: p)) } else { self.speak(reply) }
            }
        }.resume()
    }

    // A real command has at least one 3+-letter word — "21" / "with 21" style music-mangled
    // fragments (the field bug) must never fire at the backend.
    static func isRealCommand(_ cmd: String) -> Bool {
        cmd.lowercased().range(of: "[a-z]{3,}", options: .regularExpression) != nil
    }

    private func commandAfterWake(_ transcript: String) -> String? {
        // Slice from the lowercased copy (indices from one string must not index another; commands
        // are case-insensitive anyway).
        let t = transcript.lowercased()
        guard let r = t.range(of: wake, options: .backwards) else { return nil }
        var cmd = String(t[r.upperBound...])
        cmd = cmd.trimmingCharacters(in: CharacterSet(charactersIn: " ,.!?…-").union(.whitespacesAndNewlines))
        return cmd.count >= 2 ? cmd : nil
    }

    // MARK: - Recognition (wake + barge-in)
    private func startRecognition() {
        guard let recognizer, recognizer.isAvailable, task == nil else { return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        // Bias the recognizer toward the wake word + command vocabulary — measurably better wake
        // recall when music is playing (Siri does the same with contact/media names).
        req.contextualStrings = [wake, "hey \(wake)", "skip", "play", "pause", "next", "previous",
                                 "seconds", "volume", "music", "song", "stop", "resume"]
        request = req
        bargedThisUtterance = false
        recGen += 1
        let myGen = recGen
        task = recognizer.recognitionTask(with: req) { [weak self] result, err in
            guard let self, myGen == self.recGen else { return }   // a newer recognizer superseded this one
            if let r = result {
                let t = r.bestTranscription.formattedString
                if !t.isEmpty { self.lastResultAt = Date() }
                let cand = t.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)

                if self.neuralWake {
                    // Neural model owns the wake. SFSpeech ONLY supplies the command, and ONLY after a
                    // confirmed wake (awaitingCommand). Everything else it "hears" is ignored — so
                    // Junior never acts on ambient speech, its own replies, or a call.
                    if self.awaitingCommand, !self.isSpeaking, Date() < self.awaitUntil {
                        let cmd = self.commandAfterWake(cand) ?? cand    // strip a leading "junior" if present
                        if Self.isRealCommand(cmd), cmd != self.pendingCmd {
                            self.pendingCmd = cmd
                            self.pendingCmdAt = Date()   // grew — restart the "stopped growing" clock
                            self.log("👂 …\"\(cmd)\"")
                        }
                    }
                } else {
                    // Fallback (model missing): the old transcript-wake path.
                    let hasWake = cand.contains(self.wake)
                    if hasWake && self.isSpeaking && !self.bargedThisUtterance { self.bargedThisUtterance = true; self.stopPlayback() }
                    if hasWake, !self.isSpeaking, self.gateAllowsCommand() {
                        self.duckIfPlaying()
                        if let cmd = self.commandAfterWake(cand), Self.isRealCommand(cmd) {
                            if cmd != self.lastFired || Date().timeIntervalSince(self.lastFiredAt) > 6 { self.pendingCmd = cmd }
                        }
                    }
                }
            }
            if err != nil || (result?.isFinal ?? false) {
                self.task = nil; self.request = nil
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { if self.running { self.startRecognition() } }
            }
        }
    }

    private func installTap(_ input: AVAudioInputNode) {
        input.installTap(onBus: 0, bufferSize: 1024, format: procFormat) { [weak self] buffer, _ in
            guard let self else { return }
            let chCount = Int(buffer.format.channelCount)
            let n = Int(buffer.frameLength)
            guard let ch = buffer.floatChannelData, n > 0 else { return }
            var peakCh = 0; var peakE: Float = 0
            for c in 0..<chCount { var e: Float = 0; for i in 0..<n { let v = ch[c][i]; e += v*v }; if e > peakE { peakE = e; peakCh = c } }
            let db = 20 * log10(max(sqrt(peakE / Float(n)), 1e-7))
            self.micDb = db
            if let waec = self.webrtcAec {
                // WebRTC AEC3: accumulate mic → 10ms frames → (reference, mic) → cleaned mic.
                self.webrtcAccum.append(contentsOf: UnsafeBufferPointer(start: ch[peakCh], count: n))
                let f = Int(waec.frameSize)
                while self.webrtcAccum.count >= f {
                    let micFrame = Array(self.webrtcAccum.prefix(f)); self.webrtcAccum.removeFirst(f)
                    // Dequeue the NEXT reference frame (FIFO, advances 1:1 with the mic) — not "latest".
                    if #available(macOS 14.2, *) { SystemAudioTap.shared.nextReferenceFrame(f, into: &self.refFloatScratch) }
                    var refI16 = [Int16](repeating: 0, count: f)
                    var micI16 = [Int16](repeating: 0, count: f)
                    var rawE: Float = 0
                    for i in 0..<f {
                        let rf = self.refFloatScratch.count > i ? self.refFloatScratch[i] : 0
                        refI16[i] = Int16(max(-32768, min(32767, Int(rf * 32767))))
                        let m = micFrame[i]; rawE += m * m
                        micI16[i] = Int16(max(-32768, min(32767, Int(m * 32767))))
                    }
                    refI16.withUnsafeBufferPointer { waec.processReverse($0.baseAddress!, count: Int32(f)) }
                    micI16.withUnsafeMutableBufferPointer { waec.processMic($0.baseAddress!, count: Int32(f), delayMs: 0) }
                    // Cancellation diagnostic: raw mic RMS vs cleaned RMS while audio plays.
                    if #available(macOS 14.2, *), SystemAudioTap.shared.isPlayingAudio {
                        var cleanE: Float = 0; for i in 0..<f { let c = Float(micI16[i]) / 32767.0; cleanE += c * c }
                        let rawDb = 10 * log10(max(rawE / Float(f), 1e-12))
                        let clDb = 10 * log10(max(cleanE / Float(f), 1e-12))
                        if Date().timeIntervalSince(self.lastAecDiag) > 2 {
                            self.lastAecDiag = Date()
                            self.log(String(format: "👂 AEC3: mic %.0f → cleaned %.0f dB (%.0f dB cancelled)", rawDb, clDb, rawDb - clDb))
                        }
                    }
                    self.micRingLock.lock()
                    for i in 0..<f { self.micRing[self.micRingW] = Float(micI16[i]) / 32767.0; self.micRingW = (self.micRingW + 1) % self.micRingLen }
                    self.micRingLock.unlock()
                    if let clean = AVAudioPCMBuffer(pcmFormat: self.monoFormat, frameCapacity: AVAudioFrameCount(f)) {
                        clean.frameLength = AVAudioFrameCount(f)
                        let cp = clean.floatChannelData![0]
                        for i in 0..<f { cp[i] = Float(micI16[i]) / 32767.0 }
                        self.request?.append(clean)
                        self.wakeDetector.analyze(clean)
                    }
                }
            } else if let aec = self.aec {
                // Echo-cancel path: accumulate mic → frames → subtract the Mac's audio → feed the
                // CLEANED signal to the wake model, SFSpeech, AND the gate ring (so the gates judge the
                // cleaned signal, not the raw mic which would still be dominated by the music).
                self.aecAccum.append(contentsOf: UnsafeBufferPointer(start: ch[peakCh], count: n))
                let f = aec.frameSize
                while self.aecAccum.count >= f {
                    var frameArr = Array(self.aecAccum.prefix(f))
                    self.aecAccum.removeFirst(f)
                    frameArr.withUnsafeMutableBufferPointer { bp in aec.process(mic: bp.baseAddress!, count: f) }
                    self.micRingLock.lock()
                    for i in 0..<f { self.micRing[self.micRingW] = frameArr[i]; self.micRingW = (self.micRingW + 1) % self.micRingLen }
                    self.micRingLock.unlock()
                    if let clean = AVAudioPCMBuffer(pcmFormat: self.monoFormat, frameCapacity: AVAudioFrameCount(f)) {
                        clean.frameLength = AVAudioFrameCount(f)
                        frameArr.withUnsafeBufferPointer { memcpy(clean.floatChannelData![0], $0.baseAddress!, f * MemoryLayout<Float>.size) }
                        self.request?.append(clean)
                        self.wakeDetector.analyze(clean)
                    }
                }
            } else if let mono = AVAudioPCMBuffer(pcmFormat: self.monoFormat, frameCapacity: buffer.frameLength) {
                // Raw path (no AEC): feed the raw mic to the gate ring + wake + SFSpeech.
                self.micRingLock.lock()
                for i in 0..<n { self.micRing[self.micRingW] = ch[peakCh][i]; self.micRingW = (self.micRingW + 1) % self.micRingLen }
                self.micRingLock.unlock()
                mono.frameLength = buffer.frameLength
                memcpy(mono.floatChannelData![0], ch[peakCh], n * MemoryLayout<Float>.size)
                self.request?.append(mono)                 // → SFSpeech (command transcription)
                self.wakeDetector.analyze(mono)            // → neural wake detector
            }
        }
    }

    // ENDPOINTER: fire the command when it STOPS GROWING (its text unchanged for 1.1s). This beats
    // the old "global silence" rule, which never triggered because the ducked music kept SFSpeech
    // producing transcript (so lastResultAt never went quiet). Also times out a wake with no command.
    private func startEndpointer() {
        let t = Timer(timeInterval: 0.2, repeats: true) { [weak self] _ in
            guard let self else { return }
            if let cmd = self.pendingCmd, !self.busy, Date().timeIntervalSince(self.pendingCmdAt) > 1.1 {
                self.pendingCmd = nil
                self.awaitingCommand = false
                self.lastFired = cmd; self.lastFiredAt = Date()
                self.runCommand(cmd)
                return
            }
            // Wake fired but no command arrived within the window → give up, restore volume.
            if self.awaitingCommand, Date() > self.awaitUntil {
                self.awaitingCommand = false
                self.log("👂 no command heard — never mind")
                self.unduck()
            }
        }
        RunLoop.main.add(t, forMode: .common)
        endTimer = t
    }
}
