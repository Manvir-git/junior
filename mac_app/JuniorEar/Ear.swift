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
import notify   // Darwin notes → the presence orb (same channel as jrpttd PTT)
import Speech
import Foundation
import AppKit
import CoreAudio
import AudioToolbox

final class Ear {
    static let shared = Ear()

    private let API = "http://127.0.0.1:4521/internal/command"
    private var log: (String) -> Void = { print($0) }

    private(set) var running = false
    var onState: ((Bool) -> Void)?

    // Activity state → drives the floating overlay (Siri-like) + any UI. idle → listening (wake heard)
    // → thinking (brain call) → speaking (reply), back to idle. This is the "did Junior hear me?"
    // feedback the menu bar alone couldn't give.
    enum Activity { case idle, listening, thinking, speaking }
    private(set) var activity: Activity = .idle
    var onActivity: ((Activity) -> Void)?
    var onMicLevel: ((Float) -> Void)?             // 0..1 while listening → overlay orb breathe
    var onTranscript: ((String, Bool) -> Void)?    // (text, done) → overlay live caption

    /// Live "I hear you" for the presence orb (separate app): distributed notifications DO carry
    /// payloads across processes — the words appear under the star as he speaks them.
    static func streamHear(_ text: String, final: Bool) {
        DistributedNotificationCenter.default().postNotificationName(
            Notification.Name("com.junior.hear"), object: nil,
            userInfo: ["text": text, "final": final], deliverImmediately: true)
    }
    // Structured result → the presence overlay (reply text, blocks[], per-kind card|nil, category|nil).
    var onResult: ((String, [[String: Any]], [String: Any]?, String?) -> Void)?
    var suppressSpeech: () -> Bool = { false }   // whisper mode: reply is shown but not spoken
    private func setActivity(_ a: Activity) {
        activity = a
        DispatchQueue.main.async { self.onActivity?(a) }
    }

    // Wake chime KEPT (Manvir 2026-07-26: "keep it — it tells me when Junior misfires"). It plays on
    // every wake that reaches acceptWake (post AND-gate + reference-gate), so during tuning a stray tick
    // = a misfire he can hear. Subtle + short.
    private func playWakeChime() { DispatchQueue.main.async { NSSound(named: "Tink")?.play() } }

    // Config (re-read on each start)
    private var wake = "junior"
    private var voice = "Tara (English (India))"
    private var useKokoro = false
    private var aecMode = false          // opt-in legacy VPIO mode (~/.junior/ear_aec.txt)
    private var vpEnabled = false

    // ALWAYS-ON WAKE WORD — ON by default (2026-07-25). Manvir: "just speak and it's done." The earlier
    // wait-for-enrollment policy silently swallowed HIS real wakes (log: ✓ wake 1.00 → nothing) — wrong
    // call. The rebuilt isolation (render-cadence AEC3 + aggressive suppressor + reference gate) already
    // survived 8 speaker-"junior"s incl. a 40s show-sim with 0 fires, so always-on is on immediately;
    // the VOICEPRINT tightens it automatically once armed (5 push-to-talk commands teach it his voice —
    // then wakes must also SOUND like him). `juniorWakeWordOn` false = push-to-talk only.
    private var wakeWordEnabled: Bool {
        UserDefaults.standard.object(forKey: "juniorWakeWordOn") as? Bool ?? true
    }
    var wakeWordActive: Bool { wakeWordEnabled }   // for the menu checkmark

    // Engine
    private var engine = AVAudioEngine()   // var: replaced with a fresh instance on stop() so VPIO's audio
                                           // unit fully deallocates (releasing the mic indicator + the duck)
    private let player = AVAudioPlayerNode()
    private var playFormat: AVAudioFormat!
    private var procFormat: AVAudioFormat!
    private var monoFormat: AVAudioFormat!
    private var silence: AVAudioPCMBuffer!
    private var isSpeaking = false

    // Isolation gate state
    private var micDb: Float = -120          // rolling mic level (written on the tap thread)
    // NOISE FLOOR (dynamic gates, 2026-07-26): tracks the ambient level the mic ACTUALLY sees AFTER VPIO
    // (so it's low for suppressed music, but rises for wind / un-cancelled noise that really buries his
    // voice). Snaps down to a new quiet low, creeps up slowly through his speech → approximates the floor.
    private var noiseFloorDb: Float = -60
    private var bleedDb: Float = -120        // learned speaker-bleed level at the mic while audio plays
    private let bleedMargin: Float = 8       // you must be this many dB above bleed to be "talking over it"

    // Ducking (only while you speak a command)
    private var ducked = false
    private var preDuckVolume: Int = -1
    private var duckResetTimer: Timer?
    private var lastUnduckAt = Date.distantPast   // post-restore refractory (AEC3 re-convergence burst)
    // DUCK↔AEC3 DESYNC FIX: the tap reference is PRE-master-volume, so a duck (88→26) makes the real
    // echo ~3.4× quieter than the reference — the filter miscalibrates, echo leaks, phantom re-wakes
    // cascade (field-proven). Scale the reverse stream by the duck ratio so the reference tracks what
    // the speakers actually emit.
    private var refGain: Float = 1.0

    // Neural wake (our own model) — the PRIMARY trigger; SFSpeech only transcribes the command after.
    private let wakeDetector = MacWakeDetector()
    private var neuralWake = false

    // REFERENCE TRANSCRIPT (text-domain isolation, 2026-07-25 — Manvir: "junior shouldn't obey ANYTHING
    // that comes out of the Mac's speakers… it will trigger somehow"): a second SFSpeech recognizer
    // transcribes WHAT THE SPEAKERS ARE PLAYING (the tap reference). Any command whose words match the
    // speakers' recent words came from the Mac — dropped at the final gate regardless of how it slipped
    // past the acoustic layers. Catches show dialog, lyrics, calls — anything transcribable.
    private let refRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var refRequest: SFSpeechAudioBufferRecognitionRequest?
    private var refTask: SFSpeechRecognitionTask?
    private var refTranscript = ""                    // rolling text of the speakers' recent speech
    private var refTranscriptAt = Date.distantPast
    private var refRecStartedAt = Date.distantPast
    private let refTranscriptLock = NSLock()

    private func startRefRecognition() {
        guard let recognizer = refRecognizer, recognizer.isAvailable else { return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        refRequest = req
        refRecStartedAt = Date()
        refTask = recognizer.recognitionTask(with: req) { [weak self] result, err in
            guard let self else { return }
            if let r = result {
                let t = r.bestTranscription.formattedString.lowercased()
                if !t.isEmpty {
                    self.refTranscriptLock.lock()
                    self.refTranscript = String(t.suffix(400))   // keep the tail — recent words
                    self.refTranscriptAt = Date()
                    self.refTranscriptLock.unlock()
                }
            }
            if err != nil || (result?.isFinal ?? false) {
                self.refTask = nil; self.refRequest = nil
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { if self.running { self.startRefRecognition() } }
            }
        }
    }
    // Recycle the ref recognizer every ~45s (SFSpeech tasks degrade near the 1-min mark).
    private func recycleRefRecognitionIfStale() {
        guard running, refTask != nil, Date().timeIntervalSince(refRecStartedAt) > 45 else { return }
        let t = refTask; refTask = nil; refRequest = nil
        t?.cancel()
        startRefRecognition()
    }
    // Does the command's text match what the speakers recently said? (≥60% of its real words, fresh.)
    private func commandMatchesSpeakers(_ cmd: String) -> Bool {
        refTranscriptLock.lock()
        let ref = refTranscript; let at = refTranscriptAt
        refTranscriptLock.unlock()
        guard !ref.isEmpty, Date().timeIntervalSince(at) < 12 else { return false }
        let refWords = Set(ref.split(separator: " ").map(String.init))
        let cmdWords = cmd.lowercased().split(separator: " ").map(String.init).filter { $0.count >= 3 }
        guard !cmdWords.isEmpty else { return false }
        let matched = cmdWords.filter { refWords.contains($0) }.count
        return Double(matched) / Double(cmdWords.count) >= 0.6
    }

    // ISOLATION GATE: a SECOND copy of the wake model, run on the Mac's OWN output (the tap reference).
    // AEC3 only lowers the echo's loudness — the word's SHAPE survives, so the mic model fires 1.00 on
    // the Mac's own "junior". But that same "junior" is in the Mac's OUTPUT, so this detector hears it
    // too. When both fire together → it's the Mac talking, reject. Your voice is never in the output.
    private let refWakeDetector = MacWakeDetector()
    private var lastRefWakeAt = Date.distantPast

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
    // RAW-mic ring (pre-AEC3, his voice at FULL level) — for SPEAKER-ID enroll + verify. The cleaned
    // ring crushes his voice to near-silence (rms 0.007, enrollment self-cosine 0.43) so ECAPA can't
    // embed it; raw gives his actual voice. Filled every buffer with the peak channel.
    private var rawMicRing = [Float](repeating: 0, count: 120000)
    private var rawMicRingW = 0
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
    private var lastRawLogged = ""   // diagnostic: last raw partial logged in a capture window

    // ISOLATION TAPE (Manvir's test, 2026-07-25): `touch ~/.junior/ear_record.txt` → the ear records
    // BOTH feeds side by side: ear_clean.wav = what Junior actually hears AFTER isolation (the exact
    // samples fed to the wake model + SFSpeech), ear_raw.wav = the raw mic. Play a show, then LISTEN
    // to ear_clean.wav — whatever survived is exactly what tickles the wake model (and becomes hard-
    // negative training data for the retrain). Remove the file (or 5-min cap) stops the tape.
    private var recClean: AVAudioFile?
    private var recRaw: AVAudioFile?
    private var recStartedAt = Date.distantPast
    private var recFlagPath: String { FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/ear_record.txt").path }

    private func pollRecorder() {
        let want = FileManager.default.fileExists(atPath: recFlagPath)
        let have = recClean != nil
        if want == have {
            if have, Date().timeIntervalSince(recStartedAt) > 300 {
                try? FileManager.default.removeItem(atPath: recFlagPath)
                stopRecorder("5-minute cap")
            }
            return
        }
        want ? startRecorder() : stopRecorder("flag removed")
    }
    private func startRecorder() {
        guard monoFormat != nil else { return }
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior")
        do {
            recClean = try AVAudioFile(forWriting: dir.appendingPathComponent("ear_clean.wav"),
                                       settings: monoFormat.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
            recRaw   = try AVAudioFile(forWriting: dir.appendingPathComponent("ear_raw.wav"),
                                       settings: monoFormat.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
            recStartedAt = Date()
            log("🎙 ISOLATION TAPE rolling — ear_clean.wav = what I hear after isolation · ear_raw.wav = raw mic")
        } catch { log("🎙 recorder failed: \(error.localizedDescription)") }
    }
    private func stopRecorder(_ why: String) {
        guard recClean != nil else { return }
        recClean = nil; recRaw = nil
        log("🎙 isolation tape stopped (\(why)) — compare ~/.junior/ear_clean.wav vs ear_raw.wav")
    }

    // BACKEND SELF-SPEECH GUARD: the backend's TTS (proactive messages, /internal/say) plays via afplay
    // — NOT through the ear's engine — and holds `junior_audio.lock` in the shared temp dir for exactly
    // the playback duration. While that lock exists (checked in the 0.2s endpointer tick), any wake IS
    // Junior hearing its own voice → reject. Field: "junior spoke proactively and ducked itself".
    private let backendAudioLock = NSTemporaryDirectory() + "junior_audio.lock"
    // The presence overlay (a separate process) touches this while it narrates the story deck, so the
    // ear can treat that narration like its own speech and not false-wake on it. Fresh = narrating now.
    private let overlaySpeakLock = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/ui_speaking.lock").path
    private var overlayNarrating: Bool {
        guard let a = try? FileManager.default.attributesOfItem(atPath: overlaySpeakLock),
              let m = a[.modificationDate] as? Date else { return false }
        return Date().timeIntervalSince(m) < 12
    }
    private var lastBackendSpeechAt = Date.distantPast
    // CLEAN-TAKE mode: wake → duck → the fresh transcript IS the command.
    private var awaitingCommand = false
    private var awaitUntil = Date.distantPast
    private var pendingCmdAt = Date.distantPast   // when pendingCmd last GREW — fire when it stops growing
    // WORD GATE (Manvir's "both gates" 2026-07-26): the neural model is only a fast CANDIDATE; the
    // speech transcript is the real word detector. A wake only fires if SFSpeech actually heard the wake
    // word — otherwise the neural model triggering on his normal speech (it's non-specific) + the speaker
    // gate passing (it IS his voice) = false wake. lastHeardText holds the rolling transcript.
    private var lastHeardText = ""
    private var lastHeardAt = Date.distantPast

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
        pendingPTTOpen = false; momentary = false; pttActive = false
        endTimer?.invalidate(); endTimer = nil
        task?.cancel(); task = nil; request = nil
        refTask?.cancel(); refTask = nil; refRequest = nil
        engine.inputNode.removeTap(onBus: 0)
        player.stop()
        // Release VPIO BEFORE stopping the engine. Disabling voice-processing on an ALREADY-STOPPED
        // engine silently no-ops (Apple), so VPIO kept holding the mic + the duck → "the mic won't turn
        // off" bug. Toggle it off while the engine is still live, THEN stop. (This is why the mic/duck
        // persisted after turning the ear off — it was VPIO, not our capture.)
        if vpEnabled { try? engine.inputNode.setVoiceProcessingEnabled(false); vpEnabled = false }
        engine.stop()
        // Toggling VPIO off + engine.stop() was NOT enough — the voice-processing audio unit stayed alive,
        // so the macOS mic indicator AND VPIO's duck persisted ("mic still working" after turning it off).
        // Replace the engine with a fresh instance: the old one (and its VPIO AU) deallocates, releasing
        // the mic + the duck. start() rebuilds the whole graph (attach player, VPIO, tap) on the new engine.
        engine = AVAudioEngine()
        if #available(macOS 14.2, *) { SystemAudioTap.shared.stop() }
        unduck()
        setActivity(.idle)
        log("👂 ear: stopped")
        onState?(false)
    }

    func toggle() { running ? stop() : start() }

    // MARK: - Manual invocation (orb tap + hold-to-talk key) — listen WITHOUT the wake word.
    private var pttActive = false
    private var lastAcceptWasManual = false   // PTT/orb-tap accepts = guaranteed Manvir → voiceprint enrollment

    // MARK: - Live re-enrollment (2026-07-27) — rebuild the speaker gallery from REAL wakes, captured on
    // the EXACT verify path, so enrollment and verification finally share an acoustic distribution.
    private var reenrolling = false
    private var reenrollCount = 0
    private let reenrollTarget = 6
    private var lastReenrollAt = Date.distantPast

    // Pull the most recent `seconds` of (cleaned) mic audio out of the ring — for voiceprint enroll/verify.
    private func recentMic(_ seconds: Double) -> [Float] {
        let n = min(micRingLen, Int(procFormat.sampleRate * seconds))
        var out = [Float](repeating: 0, count: n)
        micRingLock.lock()
        for i in 0..<n { out[i] = micRing[((micRingW - n + i) % micRingLen + micRingLen) % micRingLen] }
        micRingLock.unlock()
        return out
    }

    // RAW mic (pre-AEC3, full level) — for SPEAKER-ID enroll + verify (the cleaned ring is too suppressed).
    private func recentRawMic(_ seconds: Double) -> [Float] {
        let n = min(micRingLen, Int(procFormat.sampleRate * seconds))
        var out = [Float](repeating: 0, count: n)
        micRingLock.lock()
        for i in 0..<n { out[i] = rawMicRing[((rawMicRingW - n + i) % micRingLen + micRingLen) % micRingLen] }
        micRingLock.unlock()
        return out
    }

    // Tap the orb → open one listen window (ducks, listens, auto-fires when your command ends). Same
    // machinery as a neural wake, just triggered by hand — for when you'd rather tap than say "junior".
    func tapToTalk() {
        DispatchQueue.main.async {
            guard self.running, !self.awaitingCommand else { return }
            self.lastAcceptWasManual = true
            self.acceptWake(1.0, manual: true)   // explicit user action → skip gates, duck now
        }
    }

    // Programmatic command entry — overlay choice-chip taps POST the chosen command through here.
    func runText(_ cmd: String) { DispatchQueue.main.async { guard !self.busy else { return }; self.runCommand(cmd) } }

    // Hold the hotkey → listen for as long as it's held; release → fire what you said. No wake word,
    // no wondering if it heard the wake — you control the window. Great when a command was missed.
    //
    // MANVIR'S MODEL (2026-07-25): "always on = wake word and speak; no always on = just press the
    // button and speak." So when the EAR IS OFF, the held key boots the mic FOR THAT PRESS ONLY
    // (momentary session) and shuts it back down after the reply — the mic is truly off between uses.
    private var momentary = false
    private var pendingPTTOpen = false
    func beginPushToTalk() {
        DispatchQueue.main.async {
            if !self.running {
                self.momentary = true
                self.pendingPTTOpen = true    // boot() finishes async → opens the window then
                self.log("🎙 mic on for this press (ear is off — momentary session)")
                self.start()
                return
            }
            self.openPTTWindow()
        }
    }
    private func openPTTWindow() {
        if awaitingCommand { awaitUntil = Date().addingTimeInterval(30); return }
        pttActive = true
        lastAcceptWasManual = true
        acceptWake(1.0, manual: true)   // explicit user action → skip gates, duck now
        awaitUntil = Date().addingTimeInterval(30)   // stay open until release
    }
    // End a momentary session once the exchange is over (reply spoken / nothing heard / ear idle).
    private func endMomentaryIfDone() {
        guard momentary, !awaitingCommand, !busy, !isSpeaking else { return }
        momentary = false
        log("🎙 momentary session over — mic back off")
        stop()
    }
    func endPushToTalk() {
        DispatchQueue.main.async {
            guard self.pttActive else { return }
            self.pttActive = false
            // Short grace for the tail of the sentence, then the endpointer fires it (or times out).
            self.awaitUntil = Date().addingTimeInterval(1.2)
            if self.pendingCmd != nil { self.pendingCmdAt = Date(timeIntervalSinceNow: -0.9) }
            self.log("👂 push-to-talk released")
        }
    }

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
        // MUST attach with monoFormat (1ch): the tap ALWAYS feeds the detector mono buffers (peakCh →
        // monoFormat). In raw-mic mode procFormat happened to be mono so attaching with it worked; in
        // VPIO mode procFormat is MULTICHANNEL (e.g. 9ch/48k), and a mono buffer into a multichannel
        // analyzer is silently rejected → zero wake results (the "VPIO on, but nothing fires" bug).
        wakeDetector.setLogger(log)
        wakeDetector.attach(format: monoFormat)
        neuralWake = wakeDetector.available
        wakeDetector.onWake = { [weak self] conf in self?.onNeuralWake(conf) }

        // Reference detector (the isolation gate). Quiet logger; it exists only to timestamp when the
        // Mac's OWN audio contains "junior". Slightly lower bar so it reliably catches a Mac "junior".
        refWakeDetector.setLogger { _ in }
        refWakeDetector.simpleMode = true    // raw recall on the Mac's own output; no confirm latency
        refWakeDetector.attach(format: monoFormat)
        refWakeDetector.fastFireBar = 0.80
        refWakeDetector.onWake = { [weak self] _ in self?.lastRefWakeAt = Date() }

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
            // Lend the tap the mic's opinion: rebuild-on-zeros only when the MIC actually hears audio
            // (dead-tap detection), never in an honestly quiet room (the idle rebuild-loop bug).
            SystemAudioTap.shared.externallyAudible = { [weak self] in (self?.micDb ?? -120) > -45 }
            SystemAudioTap.shared.start()
            webrtcAec = WebRTCAEC(sampleRate: Int32(procFormat.sampleRate))
            webrtcAccum.removeAll(keepingCapacity: true)
            // THE ALIGNMENT FIX (2026-07-25): feed the reverse stream from the TAP's own callback, at
            // true render cadence — not FIFO-pulled from the mic thread (that jitter broke AEC3's delay
            // estimator; cancellation bounced 1–50 dB and the residual kept the word's shape). The same
            // frames also feed the reference wake detector (the isolation gate) at render cadence.
            if let waec = webrtcAec {
                SystemAudioTap.shared.setFrameConsumer(rate: procFormat.sampleRate, frameSize: Int(waec.frameSize)) { [weak self] frame in
                    guard let self, let waec = self.webrtcAec else { return }
                    // AEC3 reverse stream: scaled by the duck ratio so the reference matches what the
                    // speakers actually emit (the tap is pre-master-volume; see refGain above).
                    let g = self.refGain
                    var i16 = [Int16](repeating: 0, count: frame.count)
                    for i in 0..<frame.count { i16[i] = Int16(max(-32768, min(32767, Int(frame[i] * g * 32767)))) }
                    i16.withUnsafeBufferPointer { waec.processReverse($0.baseAddress!, count: Int32(frame.count)) }
                    // Reference wake detector gets the RAW (full-level) frame — detection should stay
                    // strong even while the speakers are ducked.
                    if let refBuf = AVAudioPCMBuffer(pcmFormat: self.monoFormat, frameCapacity: AVAudioFrameCount(frame.count)) {
                        refBuf.frameLength = AVAudioFrameCount(frame.count)
                        let rp = refBuf.floatChannelData![0]
                        for i in 0..<frame.count { rp[i] = frame[i] }
                        self.refWakeDetector.analyze(refBuf)
                        self.refRequest?.append(refBuf)   // → reference transcript (text-domain isolation)
                    }
                }
            }
            log("👂 WebRTC AEC3 ON (aggressive) — Mac's audio cancelled from the mic; render-cadence reference; 100% vol, no duck")
            startRefRecognition()   // transcribe the SPEAKERS — text-domain veto for commands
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
        VoicePrint.shared.setLogger(log)
        if !wakeWordEnabled {
            log("👂 Junior is ready — push-to-talk only (wake word disabled from the menu)")
        } else if VoicePrint.shared.enrolled {
            log("👂 Junior is listening — wake word “\(wake)”, locked to YOUR voice, music at 100%")
        } else {
            log("👂 Junior is listening — wake word “\(wake)” active. Voice lock learning: \(VoicePrint.shared.samplesCollected)/5 (hold Right ⌥ for commands to teach it — then only YOUR voice can wake it)")
        }
        onState?(true)
        // A held key started this boot (momentary session) → open its capture window now.
        if pendingPTTOpen { pendingPTTOpen = false; DispatchQueue.main.async { self.openPTTWindow() } }
    }

    // MARK: - Neural wake fired → isolation gate → barge-in + duck + take the command clean

    // GATE: reject the wake if the SAME "junior" is present in the Mac's own output (reference detector
    // fired too). Your voice is never in the Mac's output, so a real "junior" leaves the reference silent
    // and passes. Only gates while audio is playing; quiet-room wakes stay instant.
    private func onNeuralWake(_ conf: Double) {
        guard !enrolling else { return }   // enrollment says "junior" on purpose — don't self-trigger
        // JUNIOR IS SPEAKING → this wake is Junior hearing its OWN voice (2026-07-26: "it ticked its own
        // voice, that's why sentences don't complete"). Ignore it — no self-interrupt. Real barge-in
        // uses the hold key (never gated). AEC3 should cancel Junior's TTS, but residual still fired v10.
        if isSpeaking { return }
        // The PRESENCE OVERLAY is narrating (news story deck) through the speakers on a DIFFERENT
        // process, so `isSpeaking` is false here — the ear would otherwise hear that narration and
        // false-wake, cutting the story mid-sentence and jumping to the next. Same guard, cross-process.
        if overlayNarrating { return }
        // Wake word can be disabled (menu) → push-to-talk only. Say WHY a wake was dropped — a silently
        // swallowed wake looks like "command not firing" (exactly the field bug this line came from).
        guard wakeWordEnabled else {
            log("👂 wake heard (\(String(format: "%.2f", conf))) but wake word is OFF — hold Right ⌥ to command, or re-enable it from the menu")
            return
        }
        // LAYER 3 — VOICEPRINT, OBSERVE MODE (2026-07-25): v1 enforcement REJECTED MANVIR (sim -0.47 on
        // a 0.99 wake — the crude spectral signature falls apart when music residual mixes into the
        // window; it blocked the owner, the worst failure mode). So it OBSERVES: logs its score on every
        // wake but never blocks — AEC3 + the reference gate hold the false-wake line (proven 8/8).
        // Re-arm enforcement with `defaults write com.manvir.JuniorEar juniorVoiceStrict -bool YES`
        // once the logged field scores on HIS real wakes are consistently high.
        // (Old hand-rolled voiceprint REMOVED 2026-07-26 — replaced by the real ECAPA speaker-verification
        // gate below, which cleanly separates his voice (cos 0.71) from ALL Mac audio (<0.17). The gate
        // is applied at command decision — see verifySpeakerThenAccept().)
        // (Blind-window refusal REMOVED with duck v3 — with his current audio source the tap is blind
        // MOST of the time, so the hold was refusing HIS wakes ("command not captured"). Under duck v3 a
        // phantom wake costs a brief dip that self-restores in ≤5s — reliability wins.)
        // POST-RESTORE REFRACTORY: for ~2.5s after every volume restore, AEC3 is re-converging (the
        // volume curve isn't linear so the refGain mirror is approximate) and its residual burst is
        // exactly what spawned the "ducks itself again" phantoms (08:37:25 −0 dB cancelled → wake 0.99).
        // A real follow-up command lands after the spoken reply anyway; PTT is never gated.
        if Date().timeIntervalSince(lastUnduckAt) < 2.5, micDb > -45 {
            log("👂 ✗ settling after volume restore — say it again in a moment (or hold Right ⌥)")
            return
        }
        // BACKEND SELF-SPEECH: Junior's own TTS is playing (or just finished) via afplay — a wake now
        // is it hearing its own voice. Reject. (Proactive speech itself is also off by default now.)
        if Date().timeIntervalSince(lastBackendSpeechAt) < 2.5 {
            log("👂 ✗ that was my own voice (backend TTS) — ignored")
            return
        }
        let playing: Bool
        if #available(macOS 14.2, *) { playing = SystemAudioTap.shared.isPlayingAudio } else { playing = false }
        // TWO-STAGE SPEAKER GATE (2026-07-26): (1) a LENIENT pre-filter on the wake buffer here rejects
        // most media SILENTLY (no duck/chime = no "tipping"); (2) the STRICT verify on the command (over
        // ducked media, clean) is the real gate. His voice over full media is contaminated so stage-1 is
        // lenient (0.15); the command over ducked media is clean so stage-2 is strict (0.28).
        guard playing else { verifySpeakerThenAccept(conf); return }
        // LAYER 2 — REFERENCE GATE: mic + reference streams are near-simultaneous; wait ~250ms so the
        // reference detector can register a Mac-side "junior" before deciding. If it did → reject.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self, self.running else { return }
            if Date().timeIntervalSince(self.lastRefWakeAt) < 1.0 {
                self.log("👂 ✗ ignored — that “junior” came from the Mac's own audio (reference gate)")
                return
            }
            self.acceptWake(conf)
        }
    }

    // SPEAKER-VERIFICATION GATE (Manvir's architecture 2026-07-26): only HIS voice passes. Writes the
    // ~1.5s around the wake to a wav and asks the warm ECAPA service (127.0.0.1:4529) "is this Manvir?"
    // (cosine vs his enrolled embedding). Content-independent — it rejects ANY voice the Mac produces
    // because none embed near his (measured: his 0.71 vs all media <0.17). ~30ms, only on a wake hit, so
    // the always-on cost is zero. Fail-OPEN if the service is down (degrade to v10+ref-gate, not deaf).
    private let speakerVerifyURL = URL(string: "http://127.0.0.1:4529/verify")!
    // DYNAMIC GATE (Manvir 2026-07-26): the louder the ambient the mic actually sees (post-VPIO), the more
    // his voice is buried and the lower his speaker score, so relax the bar with the noise — but never
    // below 0.22 (media/impostors top out ~0.19, so they stay rejected in ANY noise). Quiet room = full bar.
    private func dynamicBar(_ base: Double) -> Double {
        let over = max(0, Double(noiseFloorDb) - (-55.0))   // dB above a quiet-room floor
        return max(0.22, min(base, base - 0.006 * over))
    }
    private func verifySpeakerThenAccept(_ conf: Double) {
        if reenrolling { reenrollCapture(); return }   // re-train mode: capture this wake, don't gate/run
        let wavPath = NSTemporaryDirectory() + "junior_wake_verify.wav"
        // TEXT-DEPENDENT (Siri-style): verify the WAKE PHRASE only, so enroll == verify content —
        // phonetic/duration variance held constant, which is why few-shot works. 1.4s, because the
        // detector fires MID-word: 0.85s caught fragments (self-cosine 0.58, live scores 0.2–1.0 vs a
        // 1.44 bar = locked out). RAW mic (cleaned is crushed).
        let samples = recentRawMic(1.4); let rate = procFormat.sampleRate
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            guard Ear.writeWav16(samples, rate: rate, to: wavPath) else {
                DispatchQueue.main.async { self.requireWakeWordThenAccept(conf) }; return
            }
            var req = URLRequest(url: self.speakerVerifyURL); req.httpMethod = "POST"; req.timeoutInterval = 1.5
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: ["path": wavPath])
            URLSession.shared.dataTask(with: req) { data, _, _ in
                var score = -1.0, thr = 0.0, accept: Bool? = nil
                if let d = data, let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
                    score = (j["score"] as? Double) ?? -1
                    thr = (j["threshold"] as? Double) ?? 0
                    accept = j["accept"] as? Bool
                } else { self.log("👂 ⚠️ speaker service down — accepting (degraded)") }
                // AS-NORM + text-dependent: the SERVICE now decides (accept), with a data-calibrated
                // threshold that transfers across rooms — so no more client-side cosine bar / dynamicBar
                // hack. This wake-word verify is the AUTHORITATIVE "is it Manvir?" check.
                let noData = (data == nil)
                let pass = noData ? true : (accept ?? (score >= thr))   // service down → fail open
                DispatchQueue.main.async {
                    guard self.running else { return }
                    if pass {
                        if !noData { self.log(String(format: "👂 speaker ✓ (%.2f ≥ %.2f, noise %.0fdB) — confirming the word…", score, thr, Double(self.noiseFloorDb))) }
                        self.requireWakeWordThenAccept(conf)   // WORD GATE next (speaker fail-open still needs the word)
                    } else { self.log(String(format: "👂 ✗ (speaker %.2f < %.2f) — not you, no duck", score, thr)) }
                }
            }.resume()
        }
    }
    // WORD GATE (Manvir's "both gates" — 2026-07-26): the neural model fires on his normal speech
    // (it's not word-specific), and the speaker gate can't reject his OWN voice — so a real wake and a
    // sentence of conversation look identical to those two. The DECIDER is the actual word: only accept
    // if SFSpeech transcribed the wake word. Polls the rolling transcript for up to ~1.1s (SFSpeech lags
    // the neural fire by a few hundred ms), accepts the instant the word appears, else vetoes silently.
    private func requireWakeWordThenAccept(_ conf: Double, deadline: Date? = nil) {
        let dl = deadline ?? Date().addingTimeInterval(1.6)   // give SFSpeech time — it lags the neural fire
        guard running, wakeWordEnabled, !isSpeaking else { return }
        if heardWakeWord() { acceptWake(conf); return }
        if Date() < dl {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
                self?.requireWakeWordThenAccept(conf, deadline: dl)
            }
        } else {
            self.log("👂 ✗ heard you, but no “\(wake)” in it — that was conversation, not the wake word")
        }
    }
    // Did SFSpeech actually hear the wake word recently? Fuzzy + position-aware:
    //  • multi-word wake ("hey junior") → the words must appear TOGETHER (punctuation-tolerant), so a bare
    //    "junior" mid-sentence doesn't fire.
    //  • single-word wake ("junior") → only at the START of the utterance (again, not mid-sentence).
    // Fuzzy on the final syllable ("juni") absorbs SFSpeech mangling (junior/junia/etc.) so real commands
    // aren't dropped.
    private func heardWakeWord() -> Bool {
        guard Date().timeIntervalSince(lastHeardAt) < 2.5 else { return false }
        let norm = lastHeardText.lowercased()
        let words = wake.split(separator: " ").map(String.init)
        func esc(_ s: String) -> String { NSRegularExpression.escapedPattern(for: s) }
        func stem(_ s: String) -> String { esc(String(s.prefix(max(3, s.count - 2)))) }  // fuzzy: drop ~2 trailing chars
        if words.count >= 2, let last = words.last {
            // "hey junior" → "hey\W*juni" : words adjacent (punctuation-tolerant), final word fuzzy
            let head = words.dropLast().map(esc).joined(separator: "\\W*")
            let pat = head + "\\W*" + stem(last)
            return norm.range(of: pat, options: .regularExpression) != nil
        } else {
            // single word → only at the start of the utterance (not mid-sentence)
            return norm.range(of: "^\\W*" + stem(wake), options: .regularExpression) != nil
        }
    }
    static func writeWav16(_ samples: [Float], rate: Double, to path: String) -> Bool {
        guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
              let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(samples.count)),
              let file = try? AVAudioFile(forWriting: URL(fileURLWithPath: path), settings: [
                  AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1,
                  AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false]) else { return false }
        buf.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { memcpy(buf.floatChannelData![0], $0.baseAddress!, samples.count * MemoryLayout<Float>.size) }
        return (try? file.write(from: buf)) != nil
    }

    // Verify the COMMAND (spoken over ducked media → clean) is Manvir's voice, then run it. Uses the RAW
    // mic (full level) — the cleaned stream is too suppressed for ECAPA. Fail-open if the service is down.
    private func verifyCommandThenRun(_ cmd: String) {
        // TEXT-DEPENDENT design: the authoritative "is it Manvir?" decision is already made on the WAKE
        // WORD (verifySpeakerThenAccept, ~0.85s). Verifying 2.5s of ARBITRARY command content against a
        // fixed bar was the text-independent trap — it's what sagged below threshold in new rooms. So run
        // the command NOW (no gate latency), and use the command audio only to GROW the gallery when it
        // clearly matches (safe implicit enrollment). The word gate + text-veto still protect upstream.
        runCommand(cmd)
        let wavPath = NSTemporaryDirectory() + "junior_cmd_verify.wav"
        let samples = recentRawMic(2.5); let rate = procFormat.sampleRate
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self, Ear.writeWav16(samples, rate: rate, to: wavPath) else { return }
            var req = URLRequest(url: self.speakerVerifyURL); req.httpMethod = "POST"; req.timeoutInterval = 1.5
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: ["path": wavPath])
            URLSession.shared.dataTask(with: req) { data, _, _ in
                var score = -1.0
                if let d = data, let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { score = (j["score"] as? Double) ?? -1 }
                if score >= 0.50 { self.growGallery(wavPath) }   // implicit enrollment on a clearly-him command
            }.resume()
        }
    }

    // Capped auto-grow: hand a confirmed high-confidence command buffer to the speaker service, which
    // adds it to a CAPPED adaptive gallery (newest N). Fire-and-forget; the buffer is stable for seconds.
    private func growGallery(_ wavPath: String) {
        guard let url = URL(string: "http://127.0.0.1:4529/add") else { return }
        var req = URLRequest(url: url); req.httpMethod = "POST"; req.timeoutInterval = 2
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["path": wavPath])
        URLSession.shared.dataTask(with: req).resume()
    }

    // Tiny POST-JSON helper for the speaker service (returns the parsed body on the calling queue).
    private func spkPost(_ pathComponent: String, _ body: [String: Any], _ done: @escaping ([String: Any]?) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:4529\(pathComponent)") else { done(nil); return }
        var req = URLRequest(url: url); req.httpMethod = "POST"; req.timeoutInterval = 6
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: req) { data, _, _ in
            done(data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        }.resume()
    }

    // Kick off a re-train: wipe the (broken) gallery, then capture the next `reenrollTarget` real wakes.
    // The wake word itself still has to fire — but instead of gating, each fire is FORCE-enrolled. The
    // prompt deliberately avoids the wake phrase so Junior's own voice can't self-trigger a capture.
    func beginReenroll() {
        guard running else { log("🎓 turn the ear on first (menu → Ear)"); return }
        reenrolling = true; reenrollCount = 0; lastReenrollAt = Date.distantPast
        spkPost("/reenroll_reset", [:]) { _ in }
        log("🎓 RE-TRAIN: say the wake phrase \(reenrollTarget) times, ~2 seconds apart")
        speak("Let's retrain my ears. Say the wake phrase \(reenrollTarget) times, a couple seconds apart.")
    }

    private func reenrollCapture() {
        let now = Date()
        guard !isSpeaking, now.timeIntervalSince(lastReenrollAt) > 1.2 else { return }   // debounce double-fires
        lastReenrollAt = now
        let idx = reenrollCount
        let wavPath = NSTemporaryDirectory() + "junior_reenroll_\(idx).wav"
        let samples = recentRawMic(0.85); let rate = procFormat.sampleRate              // wake-word segment — matches verify (text-dependent)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self, Ear.writeWav16(samples, rate: rate, to: wavPath) else { return }
            self.spkPost("/reenroll_add", ["path": wavPath]) { obj in
                DispatchQueue.main.async {
                    guard self.reenrolling else { return }
                    guard (obj?["ok"] as? Bool) == true else { self.log("🎓 no clear voice in that one — say it again"); return }
                    self.reenrollCount += 1
                    let sc = obj?["self_cosine"] as? Double
                    self.log(String(format: "🎓 captured %d/%d%@", self.reenrollCount, self.reenrollTarget,
                                     sc != nil ? String(format: " (self-cosine %.2f)", sc!) : ""))
                    NSSound(named: "Pop")?.play()
                    if self.reenrollCount >= self.reenrollTarget {
                        self.reenrolling = false
                        self.log("🎓 RE-TRAIN done — gallery rebuilt from your live voice. Try a command.")
                        self.speak("Got it. My ears are retrained. Try me.")
                    }
                }
            }
        }
    }
    private func acceptWake(_ conf: Double, manual: Bool = false) {
        // The presence overlay is narrating (its AVSpeech plays through a system output that VPIO's
        // echo-canceller does NOT cover, so the mic hears it clean) — never auto-accept a wake then.
        // The hold key (manual) is always allowed: that's a deliberate human action, not the bleed.
        if !manual, overlayNarrating { log("👂 wake ignored — overlay is narrating (own voice)"); return }
        // ISOLATION via the reference gates DISABLED by default — on this Mac the process tap drops to
        // zero constantly (macOS-26 bug) so the reference is unreliable, AND the spike gate rejects the
        // user when he's quieter than the music (his exact case). Commands not firing is worse than a
        // rare show self-trigger, so: trust the neural model + require HIGH confidence, then duck+capture.
        // (Re-enable a gate via ear_gate.txt once/if the tap is reliable.)
        // Correlation gate ONLY (the spike gate rejected the user when quieter than the music). If the
        // mic audio at the wake IS the Mac's own output (show/song) → reject. When the user speaks over
        // it, his voice decorrelates the mic from the reference → passes.
        if useGate, useScreenRef, wakeIsFromMacAudio() { return }
        // Tell the presence orb a GENUINE wake happened (all gates passed): it blooms + listens —
        // the visible "I heard you, and it's you" signal. Same Darwin channel jrpttd uses.
        notify_post("com.junior.ptt.start")
        // Barge-in: cut Junior off the instant the wake is heard while it's speaking.
        if isSpeaking { stopPlayback(); log("👂 ⏹ barge-in") }
        // IGNORE re-wakes while already capturing a command — saying "junior" again (because it seemed
        // not to work) used to reset the recognizer mid-command and lose it. One wake starts one
        // capture window; further wakes just extend it.
        if awaitingCommand { awaitUntil = Date().addingTimeInterval(5); return }
        // NO energy gate: the NEURAL MODEL is the isolation (trained on hard negatives). The old mic-
        // vs-bleed gate dropped real commands when the user was quieter than the music (the 7/8 miss).
        setActivity(.listening)         // overlay lights up so you SEE you were heard
        // ALEXA-STYLE FEEDBACK + CLEAN CAPTURE (2026-07-26): duck + chime IMMEDIATELY on wake. WHY the
        // change from duck-on-speech: (1) you need to KNOW you were heard the instant you say "junior"
        // (the music dip + chime are that signal); (2) ducking NOW means your whole command is spoken
        // over quiet audio → SFSpeech actually captures it (the "didn't execute / didn't finish my
        // sentence" bug was the command spoken over full-volume music). The reference-gate already
        // rejected any Mac-origin "junior" upstream, so this fires on YOU, not the show.
        duckIfPlaying()    // chime moved to command-accept (a chime now = a CONFIRMED command, never a misfire)
        awaitingCommand = true
        awaitUntil = Date().addingTimeInterval(2.8)   // his spec: close ~2s after wake if no command's duck restores faster
        pendingCmd = nil; pendingCmdAt = Date.distantPast
        lastHeardText = ""              // consumed this wake's word — don't let it satisfy the NEXT wake's word gate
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
    // DUCK v4 (2026-07-26, "app-level duck" — the fix a design review + my field logs both point to):
    // duck the PLAYING APP'S OWN volume (Spotify/Music), NOT the system master. WHY this is the right
    // fix: the process tap captures the system MIX. A system-master duck lowers the speaker echo AFTER
    // the tap → tap sees 100%, echo is 30% → AEC3's reference no longer matches the echo → filter
    // diverges (proven: cancellation collapsed to −1 dB right after every system duck). An APP duck
    // lowers what Spotify emits INTO the mix → the tap ALSO sees 30% → reference == echo → AEC3 stays
    // perfectly calibrated through the duck. No refGain hack needed, and it can't glitch the tap.
    private var duckedApp: String?
    private var preDuckAppVol: Int = -1
    private func duckIfPlaying() {
        if aecMode { return }            // VPIO does its own minimal ducking — don't stack on top
        guard !ducked else { rearmDuckReset(); return }
        ducked = true
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            if let (app, vol) = self.playingControllableApp() {
                // APP-LEVEL DUCK — the good path. Tap reference tracks it naturally → refGain stays 1.0.
                self.duckedApp = app; self.preDuckAppVol = vol; self.refGain = 1.0
                let target = max(8, Int(Double(vol) * 0.15))   // deeper duck → clean command
                self.setAppVolume(app, target)
                self.log("👂 🔉 ducked \(app) \(vol)% → \(target)% (app-level — AEC3 stays calibrated, no tap glitch)")
            } else {
                // Fallback: no script-controllable player (a browser video, a game). Duck the system
                // master; refGain compensates the reference so AEC3 doesn't desync. During the command
                // window this is acceptable — the audio is genuinely quieter for STT either way.
                let preScalar = self.readOutputScalar() ?? 0.6
                self.duckedApp = nil; self.preDuckVolume = Int(preScalar * 100)
                let targetScalar = max(0.08, preScalar * 0.15)   // deeper duck → clean command
                self.refGain = targetScalar / max(preScalar, 0.01)
                self.setOutputScalar(targetScalar)
                self.log("👂 🔉 ducked system \(Int(preScalar * 100))% → \(Int(targetScalar * 100))% (no controllable app)")
            }
        }
        rearmDuckReset()
    }

    // A script-controllable player that is PLAYING right now → (appName, its 0–100 volume). One osascript.
    private func playingControllableApp() -> (String, Int)? {
        let script = """
        set out to ""
        tell application "System Events" to set procs to name of every process
        if procs contains "Spotify" then
            try
                tell application "Spotify"
                    if player state is playing then set out to "Spotify:" & (sound volume as integer)
                end tell
            end try
        end if
        if out is "" and procs contains "Music" then
            try
                tell application "Music"
                    if player state is playing then set out to "Music:" & (sound volume as integer)
                end tell
            end try
        end if
        return out
        """
        guard let r = runOsa(script)?.trimmingCharacters(in: .whitespacesAndNewlines), r.contains(":") else { return nil }
        let parts = r.split(separator: ":")
        guard parts.count == 2, let v = Int(parts[1]) else { return nil }
        return (String(parts[0]), v)
    }
    private func setAppVolume(_ app: String, _ vol: Int) {
        _ = runOsa("tell application \"\(app)\" to set sound volume to \(max(0, min(100, vol)))")
    }
    @discardableResult private func runOsa(_ src: String) -> String? {
        let p = Process(); p.launchPath = "/usr/bin/osascript"; p.arguments = ["-e", src]
        let pipe = Pipe(); p.standardOutput = pipe; p.standardError = Pipe()
        try? p.run(); p.waitUntilExit()
        return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)
    }

    // Direct CoreAudio volume (surgical HAL property write). The osascript path went through Apple
    // Events + SystemEvents and correlated 3-for-3 with tap zero-drops; this touches ONE property.
    private func currentOutputDevice() -> AudioObjectID? {
        var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var dev = AudioObjectID(0); var s = UInt32(MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &dev) == noErr, dev != 0 else { return nil }
        return dev
    }
    private func readOutputScalar() -> Float? {
        guard let dev = currentOutputDevice() else { return nil }
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                                              mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        var v: Float = 0; var sz = UInt32(MemoryLayout<Float>.size)
        guard AudioObjectGetPropertyData(dev, &addr, 0, nil, &sz, &v) == noErr else { return nil }
        return v
    }
    private func setOutputScalar(_ v: Float) {
        guard let dev = currentOutputDevice() else { setOutputVolume(Int(v * 100)); return }   // osascript fallback
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                                              mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        var val = max(0, min(1, v))
        if AudioObjectSetPropertyData(dev, &addr, 0, nil, UInt32(MemoryLayout<Float>.size), &val) != noErr {
            setOutputVolume(Int(v * 100))   // osascript fallback if the HAL write is refused
        }
    }
    private func unduck() {
        duckResetTimer?.invalidate(); duckResetTimer = nil
        awaitingCommand = false           // the command window is over either way
        guard ducked else { return }
        ducked = false
        refGain = 1.0                     // back to full → reference back to full
        lastUnduckAt = Date()             // arms the 2.5s post-restore wake refractory
        let app = duckedApp; let appVol = preDuckAppVol; let sysRestore = preDuckVolume
        duckedApp = nil
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            if let app, appVol >= 0 {
                self.setAppVolume(app, appVol)
                self.log("👂 🔊 \(app) volume restored to \(appVol)%")
                // App-level duck never touched the system output → the tap was never glitched → no rebuild needed.
            } else if sysRestore >= 0 {
                self.setOutputScalar(Float(sysRestore) / 100.0)
                self.log("👂 🔊 volume restored to \(sysRestore)%")
                // System duck may have glitched the tap — heal it immediately (don't wait for the watchdog).
                if #available(macOS 14.2, *) {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { SystemAudioTap.shared.pokeRebuild("post-duck refresh") }
                }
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
        setActivity(.speaking)
        player.scheduleBuffer(out, at: nil, options: []) { [weak self] in
            self?.isSpeaking = false; self?.setActivity(.idle); DispatchQueue.main.async { self?.startKeepAlive() }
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
        notify_post("com.junior.ptt.stop")   // presence orb: listening → thinking
        setActivity(.thinking)        // overlay shows Junior working on it
        stopPlayback()
        unduck()                      // your sentence is done — music back to full instantly
        // VOICEPRINT ENROLLMENT: a command that came from push-to-talk / the orb is GUARANTEED Manvir
        // — learn his voice from it (the whole utterance is in the ring right now). Zero-setup Hey-Siri-
        // style personalization: after a few held-key commands, the wake word only answers HIS voice.
        if lastAcceptWasManual {
            lastAcceptWasManual = false
            // 3s window: the endpointer fires 1.1s AFTER speech stops, so a 2s window was ~half silence.
            // The voiced-frame filter inside enroll() keeps only the speech frames anyway.
            let utterance = recentRawMic(3.0)
            let rate = procFormat.sampleRate
            DispatchQueue.global(qos: .utility).async {
                VoicePrint.shared.enroll(utterance, rate: rate)
                // TRAINING COLLECTOR: PTT/orb commands = guaranteed-Manvir MAC-MIC audio — exactly the
                // channel the wake models will hear live. Saved for the next retrain (positives came
                // from the phone mic; these bridge the channel gap). ~/.junior/voice_training/mac_mic/
                Self.saveTrainingSample(utterance, rate: rate)
            }
        }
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
            var blocks: [[String: Any]] = []
            var card: [String: Any]?
            var category: String?
            var narrateInUI = false
            if let d = data, let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
                if let r = j["reply"] as? String {
                    if r.isEmpty {
                        // The brain dropped it (echo of Junior's own speech from a nearby device) —
                        // stay COMPLETELY silent, don't announce anything.
                        self.log("👂 (brain dropped it as an echo of Junior's own speech — staying silent)")
                        DispatchQueue.main.async { self.setActivity(.idle) }
                        return
                    }
                    reply = r
                }
                if let p = j["ttsPath"] as? String, FileManager.default.fileExists(atPath: p) { ttsPath = p }
                blocks   = (j["blocks"] as? [[String: Any]]) ?? []
                card     = j["card"] as? [String: Any]
                category = j["category"] as? String
                narrateInUI = (j["narrateInUI"] as? Bool) ?? false
            } else if let e = err { reply = "Error: \(e.localizedDescription)" }
            self.log("👂 ← \(reply)")
            DispatchQueue.main.async { self.onResult?(reply, blocks, card, category) }   // structured → overlay
            DispatchQueue.main.async {
                if self.suppressSpeech() { return }   // whisper mode: show the reply, stay silent
                // narrateInUI (e.g. news): the presence overlay speaks it story-by-story, so the ear
                // stays quiet — otherwise the whole headline list plays OVER the per-story narration.
                if narrateInUI { self.log("👂 (narrateInUI — overlay speaks; ear silent)"); return }
                if self.useKokoro, let p = ttsPath { self.playWav(URL(fileURLWithPath: p)) } else { self.speak(reply) }
            }
        }.resume()
    }

    // MARK: - GUIDED VOICE ENROLLMENT (the product wizard, and the fix for the phone→Mac channel gap:
    // every wake positive was phone-recorded, so the models only half-recognize him through the MAC mic
    // — live wakes scored 0.61–0.93 vs 0.9–1.0 on phone audio). `touch ~/.junior/ear_enroll.txt` →
    // Junior speaks prompts, records each answer through THIS mic into voice_training/mac_mic_wake/,
    // and those become true-channel positives for the next retrain.
    private var enrolling = false
    private var enrollFlagPath: String { FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/ear_enroll.txt").path }
    private let enrollPrompts = ["junior", "junior", "hey junior", "junior", "hey junior",
                                 "junior, what time is it", "junior, play some music",
                                 "junior", "junior, pause", "junior"]

    private func pollEnrollment() {
        guard !enrolling, FileManager.default.fileExists(atPath: enrollFlagPath) else { return }
        try? FileManager.default.removeItem(atPath: enrollFlagPath)
        enrolling = true
        log("🎓 voice enrollment starting — repeat after me, 10 quick prompts")
        enrollStep(0)
    }
    private func enrollStep(_ i: Int) {
        guard i < enrollPrompts.count else {
            enrolling = false
            log("🎓 enrollment DONE — 10 Mac-mic wake samples saved to voice_training/mac_mic_wake/. Tell Claude to retrain.")
            speak("Done. I know your voice on this mic now.")
            return
        }
        speak("Say: \(enrollPrompts[i])")
        // Wait for the prompt to finish playing, then record the next 2.5s (his answer).
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in self?.enrollWaitThenCapture(i, tries: 0) }
    }
    private func enrollWaitThenCapture(_ i: Int, tries: Int) {
        guard tries < 40 else { enrolling = false; return }   // prompt never finished — bail safely
        if isSpeaking { DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in self?.enrollWaitThenCapture(i, tries: tries + 1) }; return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.8) { [weak self] in
            guard let self else { return }
            let sample = self.recentRawMic(4.0)   // RAW + 4s → more voice for a robust ECAPA enrollment
            let rate = self.procFormat.sampleRate
            DispatchQueue.global(qos: .utility).async { Self.saveTrainingSample(sample, rate: rate, dir: "mac_mic_wake") }
            self.log("🎓 captured \(i + 1)/\(self.enrollPrompts.count)")
            self.enrollStep(i + 1)
        }
    }

    // Save a Mac-mic utterance for the nightly/next retrain (16-bit mono WAV, capped at 200 files).
    static func saveTrainingSample(_ samples: [Float], rate: Double, dir dirName: String = "mac_mic") {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/voice_training/\(dirName)")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let existing = (try? FileManager.default.contentsOfDirectory(atPath: dir.path))?.count ?? 0
        guard existing < 200 else { return }
        let url = dir.appendingPathComponent("ptt_\(Int(Date().timeIntervalSince1970)).wav")
        guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
              let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(samples.count)),
              let file = try? AVAudioFile(forWriting: url, settings: [
                  AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate,
                  AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16,
                  AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false]) else { return }
        buf.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { memcpy(buf.floatChannelData![0], $0.baseAddress!, samples.count * MemoryLayout<Float>.size) }
        try? file.write(from: buf)
    }

    // A real command has at least one 3+-letter word — "21" / "with 21" style music-mangled
    // fragments (the field bug) must never fire at the backend. And a 1-2 word command made ONLY of
    // filler/stopwords ("and", "ok boy", "so that") is conversation shrapnel, not a command — the
    // show's "and" fired to the brain (2026-07-25) and Junior chattily replied to a television.
    private static let fillerWords: Set<String> = ["and","the","ok","okay","but","so","my","a","an","to",
        "of","in","it","that","this","was","is","are","you","i","he","she","we","they","boy","oh","yeah",
        "no","yes","uh","um","like","just","then","now","well","what","who","did","do","for","on","at"]
    static func isRealCommand(_ cmd: String) -> Bool {
        guard cmd.lowercased().range(of: "[a-z]{3,}", options: .regularExpression) != nil else { return false }
        let words = cmd.lowercased().split(separator: " ").map(String.init)
        if words.count <= 2, words.allSatisfy({ fillerWords.contains($0) }) { return false }
        return true
    }

    private func commandAfterWake(_ transcript: String) -> String? {
        // Slice from the lowercased copy (indices from one string must not index another; commands
        // are case-insensitive anyway).
        let t = transcript.lowercased()
        // slice after the LAST word of the wake ("junior" of "hey junior") — tolerant of "hey, junior"
        let core = wake.split(separator: " ").last.map(String.init) ?? wake
        guard let r = t.range(of: core, options: .backwards) else { return nil }
        var cmd = String(t[r.upperBound...])
        cmd = cmd.trimmingCharacters(in: CharacterSet(charactersIn: " ,.!?…-").union(.whitespacesAndNewlines))
        return cmd.count >= 2 ? cmd : nil
    }

    // MARK: - Recognition (wake + barge-in)
    private func startRecognition() {
        guard let recognizer, recognizer.isAvailable, task == nil else {
            // DIAGNOSTIC: a silently-failed restart = every later window ends "no command heard".
            if recognizer == nil { log("👂 ⚠️ recognizer is nil — speech recognition unavailable") }
            else if !(recognizer?.isAvailable ?? false) { log("👂 ⚠️ recognizer UNAVAILABLE (throttled/offline?) — commands can't transcribe") }
            return
        }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        // Bias the recognizer toward the wake word + command vocabulary — measurably better wake
        // recall when music is playing (Siri does the same with contact/media names).
        req.contextualStrings = [wake, "hey \(wake)", "skip", "play", "pause", "next", "previous",
                                 "seconds", "volume", "music", "song", "stop", "resume"]
        request = req
        // PRIME with the last 2s from the ring: the neural wake fires ~0.6s AFTER "junior" ends, so by
        // restart time the user is words deep into the command ("junior play sidhu moose wala" → only
        // "moose wala" survived with a 0.5s primer). 2s reaches back past the wake word itself;
        // commandAfterWake strips everything through the last "junior", so pre-wake audio is harmless
        // (and under AEC3 it's basically silence anyway).
        if running, monoFormat != nil {
            let primer = recentMic(2.0)
            if let buf = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: AVAudioFrameCount(primer.count)) {
                buf.frameLength = AVAudioFrameCount(primer.count)
                primer.withUnsafeBufferPointer { memcpy(buf.floatChannelData![0], $0.baseAddress!, primer.count * MemoryLayout<Float>.size) }
                req.append(buf)
            }
        }
        bargedThisUtterance = false
        recGen += 1
        let myGen = recGen
        task = recognizer.recognitionTask(with: req) { [weak self] result, err in
            guard let self, myGen == self.recGen else { return }   // a newer recognizer superseded this one
            if let r = result {
                let t = r.bestTranscription.formattedString
                if !t.isEmpty { self.lastResultAt = Date() }
                let cand = t.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
                // WORD GATE feed: always keep the rolling transcript (even before a wake) so a neural-wake
                // candidate can be confirmed against what SFSpeech actually heard.
                if !cand.isEmpty { self.lastHeardText = cand; self.lastHeardAt = Date() }

                if self.neuralWake {
                    // Neural model owns the wake. SFSpeech ONLY supplies the command, and ONLY after a
                    // confirmed wake (awaitingCommand). Everything else it "hears" is ignored — so
                    // Junior never acts on ambient speech, its own replies, or a call.
                    if self.awaitingCommand, !self.isSpeaking, Date() < self.awaitUntil {
                        // DIAGNOSTIC: log every raw partial in the window (not just accepted commands) —
                        // "no command heard" was undebuggable without seeing what SFSpeech actually got.
                        if !cand.isEmpty, cand != self.lastRawLogged {
                            self.lastRawLogged = cand
                            self.log("👂 heard: \"\(cand)\"")
                        }
                        let cmd = self.commandAfterWake(cand) ?? cand    // strip a leading "junior" if present
                        if Self.isRealCommand(cmd), cmd != self.pendingCmd {
                            self.duckIfPlaying()         // DUCK-ON-SPEECH: real words arrived → NOW dip
                            self.pendingCmd = cmd
                            self.pendingCmdAt = Date()   // grew — restart the "stopped growing" clock
                            self.log("👂 …\"\(cmd)\"")
                            DispatchQueue.main.async { self.onTranscript?(cmd, false) }   // live caption
                            Ear.streamHear(cmd, final: false)   // → presence orb, live, cross-process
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
            if db < self.noiseFloorDb { self.noiseFloorDb = db }            // snap to a new quiet low
            else { self.noiseFloorDb += 0.003 * (db - self.noiseFloorDb) }  // creep up slowly (track the floor)
            // RAW mic → speaker-ID ring (full-level his voice, before AEC3 suppression).
            self.micRingLock.lock()
            for i in 0..<n { self.rawMicRing[self.rawMicRingW] = ch[peakCh][i]; self.rawMicRingW = (self.rawMicRingW + 1) % self.micRingLen }
            self.micRingLock.unlock()
            if let waec = self.webrtcAec {
                // WebRTC AEC3: accumulate mic → 10ms frames → cleaned mic. The REVERSE stream is fed
                // separately from the tap's render callback (true cadence) — this thread only does capture.
                self.webrtcAccum.append(contentsOf: UnsafeBufferPointer(start: ch[peakCh], count: n))
                let f = Int(waec.frameSize)
                while self.webrtcAccum.count >= f {
                    let micFrame = Array(self.webrtcAccum.prefix(f)); self.webrtcAccum.removeFirst(f)
                    var micI16 = [Int16](repeating: 0, count: f)
                    var rawE: Float = 0
                    for i in 0..<f {
                        let m = micFrame[i]; rawE += m * m
                        micI16[i] = Int16(max(-32768, min(32767, Int(m * 32767))))
                    }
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
                        // Isolation tape: the EXACT samples the wake model + SFSpeech receive.
                        if let rec = self.recClean { try? rec.write(from: clean) }
                        if let recR = self.recRaw, let rawBuf = AVAudioPCMBuffer(pcmFormat: self.monoFormat, frameCapacity: AVAudioFrameCount(f)) {
                            rawBuf.frameLength = AVAudioFrameCount(f)
                            let rp = rawBuf.floatChannelData![0]
                            for i in 0..<f { rp[i] = micFrame[i] }
                            try? recR.write(from: rawBuf)
                        }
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
            if self.awaitingCommand {           // live mic level → overlay orb breathe
                let lvl = max(Float(0), min(Float(1), (self.micDb + 60) / 60))
                DispatchQueue.main.async { self.onMicLevel?(lvl) }
            }
            if let cmd = self.pendingCmd, !self.busy, Date().timeIntervalSince(self.pendingCmdAt) > 1.1 {
                self.pendingCmd = nil
                self.awaitingCommand = false
                DispatchQueue.main.async { self.onTranscript?(cmd, true) }   // final caption
                Ear.streamHear(cmd, final: true)
                // FINAL TOLLGATE before the brain: the COMMAND AUDIO must sound like Manvir. Catches
                // the tap-dead case where the show's dialog transcribes (field specimen: "no i did it"
                // fired to the brain at sim below his band). His REAL command audio measures 0.86–0.96;
                // the 0.55 line sits far under it. Every verdict is logged for tuning (juniorCmdSim).
                // TEXT-DOMAIN VETO (the strongest gate): if the command's words match what the SPEAKERS
                // just said (reference transcript), it came out of the Mac — show dialog, lyrics, a call.
                // Catches the class no acoustic layer fully stops ("my sister-in-law", "and" — both field
                // specimens of Junior obeying the television).
                if self.commandMatchesSpeakers(cmd) {
                    self.log("👂 ✗ command dropped — the SPEAKERS said those words, not you: \"\(cmd)\"")
                    self.unduck()
                    return
                }
                // ECAPA SPEAKER VERIFY on the COMMAND audio — spoken over DUCKED media, so it's clean and
                // verifies reliably (unlike the wake word over full-blast media). Only Manvir's voice runs.
                self.lastFired = cmd; self.lastFiredAt = Date()
                self.verifyCommandThenRun(cmd)
                return
            }
            // Wake fired but no command arrived within the window → give up, restore volume.
            if self.awaitingCommand, Date() > self.awaitUntil {
                self.awaitingCommand = false
                self.setActivity(.idle)
                self.log("👂 no command heard — never mind")
                self.unduck()
            }
            // Momentary (key-press-only) session with nothing left to do → mic back off.
            self.endMomentaryIfDone()
            // Track backend TTS playback (afplay outside our engine) via its cross-process audio lock.
            if FileManager.default.fileExists(atPath: self.backendAudioLock) { self.lastBackendSpeechAt = Date() }
            // Track the PHONE speaking Junior's words nearby (took commands from it twice) — the backend
            // stamps ~/.junior/phone_speaking.json with an until-timestamp whenever it tells a device to speak.
            if let d = try? Data(contentsOf: URL(fileURLWithPath: NSHomeDirectory() + "/.junior/phone_speaking.json")),
               let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
               let until = j["until"] as? Double, Date().timeIntervalSince1970 * 1000 < until {
                self.lastBackendSpeechAt = Date()
            }
            // Isolation-tape flag (ear_record.txt) — start/stop live, no relaunch needed.
            self.pollRecorder()
            // Reference recognizer recycles before SFSpeech's ~1-min task limit degrades it.
            self.recycleRefRecognitionIfStale()
            // Guided voice enrollment (ear_enroll.txt) — the Mac-mic channel fix.
            self.pollEnrollment()
        }
        RunLoop.main.add(t, forMode: .common)
        endTimer = t
    }
}
