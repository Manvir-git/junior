// Ear.swift — the always-on ear, integrated into JuniorEar.app (ported from the proven src/voice/mac_ear.swift
// CLI, wrapped in a start/stop class the menu-bar app drives).
//
// The hard part was proven in M1: AVAudioEngine voice processing lets the mic hear Manvir clearly OVER
// Junior's own voice on the speakers (echo cancelled). The loop:
//   listen (AEC) → hear "junior <command>" → run it via junior-api (/internal/command, localhost) →
//   SPEAK the reply THROUGH the same engine (so AEC cancels it too) → BARGE IN: say "junior" while
//   Junior is talking and it stops and listens.
//
// Toggles (no rebuild): ~/.junior/ear_voice.txt = a macOS voice name (or "kokoro"); ~/.junior/ear_noaec.txt
// = run without voice processing (full music volume, no ducking).

import AVFoundation
import Speech
import Foundation

final class Ear {
    static let shared = Ear()

    private let API = "http://127.0.0.1:4521/internal/command"
    private let WAKE = "junior"
    private var log: (String) -> Void = { print($0) }

    private(set) var running = false
    var onState: ((Bool) -> Void)?    // menu can reflect listening/heard state

    // Config (re-read on each start)
    private var voice = "Tara (English (India))"
    private var useKokoro = false
    private var aecOff = false

    // Engine
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private var playFormat: AVAudioFormat!
    private var procFormat: AVAudioFormat!
    private var monoFormat: AVAudioFormat!
    private var silence: AVAudioPCMBuffer!
    private var isSpeaking = false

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
    private var lastLevel = Date()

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

    // MARK: - Boot the engine + recognition (M1-proven setup)
    private func boot() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        voice = ((try? String(contentsOf: home.appendingPathComponent(".junior/ear_voice.txt"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Tara (English (India))"
        useKokoro = voice.lowercased() == "kokoro"
        aecOff = FileManager.default.fileExists(atPath: home.appendingPathComponent(".junior/ear_noaec.txt").path)

        let input = engine.inputNode
        if engine.attachedNodes.contains(player) == false { engine.attach(player) }

        if aecOff {
            log("👂 AEC OFF — full music volume (barge-in via echo-guard)")
        } else {
            do { try input.setVoiceProcessingEnabled(true); log("👂 AEC on (barge-in crisp; music dips slightly)") }
            catch { log("👂 ear: AEC failed: \(error)"); return }
            if #available(macOS 14.0, *) {
                input.voiceProcessingOtherAudioDuckingConfiguration =
                    AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: true, duckingLevel: .min)
            }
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

        installTap(input)
        engine.prepare()
        do { try engine.start() } catch { log("👂 ear: engine.start failed: \(error)"); return }
        startKeepAlive()
        startRecognition()
        startEndpointer()

        running = true
        log("👂 Junior is listening (echo-cancelled, always on)")
        onState?(true)
    }

    // MARK: - Playback (through the engine so AEC cancels it)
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

    // MARK: - Run a command via junior-api
    private func runCommand(_ cmd: String) {
        if busy { return }
        busy = true
        stopPlayback()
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

    private func commandAfterWake(_ transcript: String) -> String? {
        let t = transcript.lowercased()
        guard let r = t.range(of: WAKE, options: .backwards) else { return nil }
        var cmd = String(transcript[r.upperBound...])
        cmd = cmd.trimmingCharacters(in: CharacterSet(charactersIn: " ,.!?…-").union(.whitespacesAndNewlines))
        return cmd.count >= 2 ? cmd : nil
    }

    // MARK: - Recognition (wake + barge-in)
    private func startRecognition() {
        guard let recognizer, recognizer.isAvailable, task == nil, running || engine.isRunning else { return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        request = req
        bargedThisUtterance = false
        task = recognizer.recognitionTask(with: req) { [weak self] result, err in
            guard let self else { return }
            if let r = result {
                let t = r.bestTranscription.formattedString
                if !t.isEmpty { self.lastResultAt = Date() }
                let hasWake = t.lowercased().contains(self.WAKE)
                if hasWake && self.isSpeaking && !self.bargedThisUtterance {
                    self.bargedThisUtterance = true
                    self.stopPlayback()
                    self.log("👂 ⏹ barge-in — listening…")
                }
                if hasWake, let cmd = self.commandAfterWake(t), !(self.aecOff && self.isSpeaking) {
                    if cmd != self.lastFired || Date().timeIntervalSince(self.lastFiredAt) > 6 { self.pendingCmd = cmd }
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
            if let mono = AVAudioPCMBuffer(pcmFormat: self.monoFormat, frameCapacity: buffer.frameLength) {
                mono.frameLength = buffer.frameLength
                memcpy(mono.floatChannelData![0], ch[peakCh], n * MemoryLayout<Float>.size)
                self.request?.append(mono)
            }
        }
    }

    // SILENCE ENDPOINTER: on-device recognition rarely emits isFinal on a pause, so fire the staged
    // command after ~1.3s of no new transcript, then reset for the next one.
    private func startEndpointer() {
        let t = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
            guard let self, let cmd = self.pendingCmd, !self.busy,
                  Date().timeIntervalSince(self.lastResultAt) > 1.3 else { return }
            self.pendingCmd = nil
            self.lastFired = cmd; self.lastFiredAt = Date()
            self.runCommand(cmd)
        }
        RunLoop.main.add(t, forMode: .common)
        endTimer = t
    }
}
