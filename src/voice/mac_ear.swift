// mac_ear.swift — MILESTONE 2: the Mac ALWAYS-ON EAR.
//
// M1 proved the hard part: with AVAudioEngine voice processing, the mic hears Manvir clearly OVER Junior's
// own voice on the speakers (echo cancelled). This builds the real loop on that foundation:
//   listen (AEC) → hear "junior <command>" → run it via junior-api (/internal/command, localhost, no token)
//   → SPEAK the reply THROUGH the same engine (so the AEC cancels it too) → and BARGE IN: say "junior"
//   while Junior is talking and it stops and listens.
//
// Build: swiftc -O src/voice/mac_ear.swift -o src/voice/mac_ear \
//             -framework AVFoundation -framework Speech -framework Foundation
// Run (in a real Terminal — needs mic + speech permission): src/voice/mac_ear

import AVFoundation
import Speech
import Foundation

setbuf(stdout, nil)
func log(_ s: String) { print(s) }
let API = "http://127.0.0.1:4521/internal/command"
let WAKE = "junior"
// Reply voice: put a macOS voice name in ~/.junior/ear_voice.txt (e.g. "Tara (English (India))",
// "Aman (English (India))", "Jamie (Premium)") to switch with NO rebuild. "kokoro" = Junior's
// cross-platform Kokoro voice from the backend. Default: a premium macOS voice.
let voiceFile = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/ear_voice.txt")
let VOICE = ((try? String(contentsOf: voiceFile, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Tara (English (India))"
let useKokoro = VOICE.lowercased() == "kokoro"

// ── Permissions ──────────────────────────────────────────────────────────────
let micSem = DispatchSemaphore(value: 0); var micOK = false
if AVCaptureDevice.authorizationStatus(for: .audio) == .authorized { micOK = true; micSem.signal() }
else { AVCaptureDevice.requestAccess(for: .audio) { ok in micOK = ok; micSem.signal() } }
micSem.wait()
guard micOK else { log("ERR mic permission denied"); exit(1) }
let spSem = DispatchSemaphore(value: 0); var spOK = false
SFSpeechRecognizer.requestAuthorization { st in spOK = (st == .authorized); spSem.signal() }
spSem.wait()
guard spOK else { log("ERR speech recognition not authorized"); exit(1) }

// ── Engine + voice processing (AEC) — the M1-proven setup ────────────────────
let engine = AVAudioEngine()
let input = engine.inputNode
let player = AVAudioPlayerNode()
engine.attach(player)
// AEC toggle: `touch ~/.junior/ear_noaec.txt` to run WITHOUT voice processing → music stays at FULL
// volume (no ducking at all), at the cost of crisp barge-in over Junior's own voice. Delete it to re-enable.
let aecOff = FileManager.default.fileExists(atPath:
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/ear_noaec.txt").path)
if aecOff {
    log("🔊 AEC OFF — full music volume, no ducking (barge-in via echo-guard). rm ~/.junior/ear_noaec.txt to re-enable AEC.")
} else {
    do { try input.setVoiceProcessingEnabled(true); log("✅ AEC on (barge-in crisp; music dips slightly — `touch ~/.junior/ear_noaec.txt` for full music)") }
    catch { log("❌ AEC failed: \(error)"); exit(1) }
    if #available(macOS 14.0, *) {
        input.voiceProcessingOtherAudioDuckingConfiguration =
            AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: true, duckingLevel: .min)
    }
}
let procFormat = input.outputFormat(forBus: 0)                 // 9ch VP bus; ch0 = echo-cancelled mic
let playFormat = engine.outputNode.inputFormat(forBus: 0)      // connect player DIRECT to output (no mixer)
engine.connect(player, to: engine.outputNode, format: playFormat)
let monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: procFormat.sampleRate, channels: 1, interleaved: false)!

// ── Keep-alive: a SILENT loop so the engine keeps rendering (which is what drives the mic tap — an idle
// player left the input unfed, so it "did nothing"). Replies interrupt it, then it resumes.
let silence: AVAudioPCMBuffer = {
    let b = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: 24000)!   // ~0.5s
    b.frameLength = 24000
    for c in 0..<Int(playFormat.channelCount) { memset(b.floatChannelData![c], 0, 24000 * MemoryLayout<Float>.size) }
    return b
}()
var isSpeaking = false
func startKeepAlive() {
    player.scheduleBuffer(silence, at: nil, options: [.loops], completionHandler: nil)
    if !player.isPlaying { player.play() }
}
func stopPlayback() { player.stop(); isSpeaking = false; startKeepAlive() }

// ── Playback: speak a reply THROUGH the engine (so it's echo-cancellable) ────
func playWav(_ url: URL) {
    guard let file = try? AVAudioFile(forReading: url),
          let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else { return }
    try? file.read(into: src)
    guard let conv = AVAudioConverter(from: file.processingFormat, to: playFormat) else { return }
    let cap = AVAudioFrameCount(Double(src.frameLength) * (playFormat.sampleRate / file.processingFormat.sampleRate)) + 4096
    guard let out = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: cap) else { return }
    var fed = false
    conv.convert(to: out, error: nil) { _, s in if fed { s.pointee = .noDataNow; return nil }; fed = true; s.pointee = .haveData; return src }
    player.stop()                                   // interrupt the silent loop
    isSpeaking = true
    player.scheduleBuffer(out, at: nil, options: []) { isSpeaking = false; DispatchQueue.main.async { startKeepAlive() } }
    player.play()
}
func speak(_ text: String) {
    let clean = text.replacingOccurrences(of: "\"", with: "'")
    let aiff = FileManager.default.temporaryDirectory.appendingPathComponent("ear_say.aiff")
    let wav  = FileManager.default.temporaryDirectory.appendingPathComponent("ear_say.wav")
    let s = Process(); s.launchPath = "/usr/bin/say"
    s.arguments = ["-v", VOICE, "-o", aiff.path, clean]   // premium/Siri macOS voice → natural prosody
    try? s.run(); s.waitUntilExit()
    let c = Process(); c.launchPath = "/usr/bin/afconvert"
    c.arguments = ["-f", "WAVE", "-d", "LEI16", aiff.path, wav.path]
    try? c.run(); c.waitUntilExit()
    playWav(wav)
}

// ── Run a command via junior-api and speak the reply ─────────────────────────
var busy = false
func runCommand(_ cmd: String) {
    if busy { return }
    busy = true
    stopPlayback()
    log("→ \(cmd)")
    var req = URLRequest(url: URL(string: API)!)
    req.httpMethod = "POST"; req.timeoutInterval = 90
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["message": cmd, "kokoro": useKokoro])
    URLSession.shared.dataTask(with: req) { data, _, err in
        defer { busy = false }
        var reply = "Sorry, I couldn't reach my brain."
        var ttsPath: String? = nil
        if let d = data, let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            if let r = j["reply"] as? String, !r.isEmpty { reply = r }
            if let p = j["ttsPath"] as? String, FileManager.default.fileExists(atPath: p) { ttsPath = p }
        } else if let e = err { reply = "Error: \(e.localizedDescription)" }
        log("← \(reply)")
        // macOS premium/Siri voice by default (natural prosody); Kokoro only if configured.
        if useKokoro, let p = ttsPath { playWav(URL(fileURLWithPath: p)) } else { speak(reply) }
    }.resume()
}

// ── Extract the command after the LAST "junior" in a transcript ──────────────
func commandAfterWake(_ transcript: String) -> String? {
    let t = transcript.lowercased()
    guard let r = t.range(of: WAKE, options: .backwards) else { return nil }
    var cmd = String(transcript[r.upperBound...])
    cmd = cmd.trimmingCharacters(in: CharacterSet(charactersIn: " ,.!?…-").union(.whitespacesAndNewlines))
    return cmd.count >= 2 ? cmd : nil
}

// ── Continuous recognition on the AEC'd mic; wake + barge-in ─────────────────
let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))!
var request: SFSpeechAudioBufferRecognitionRequest?
var task: SFSpeechRecognitionTask?
var bargedThisUtterance = false
var pendingCmd: String? = nil       // latest "junior <command>" waiting for you to finish talking
var lastResultAt = Date()           // when the transcript last grew (speech activity)
var lastFired = ""                  // debounce: the command we just ran…
var lastFiredAt = Date.distantPast  // …and when, so the leftover transcript can't re-fire it
func startRecognition() {
    guard recognizer.isAvailable, task == nil else { return }   // never run two tasks at once (storm guard)
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
    request = req
    bargedThisUtterance = false
    task = recognizer.recognitionTask(with: req) { result, err in
        // "No speech detected" / "canceled" are NORMAL end-of-listen events — restart quietly, don't spam.
        if let e = err {
            let d = e.localizedDescription.lowercased()
            if !d.contains("no speech") && !d.contains("cancel") { log("   (recognizer: \(e.localizedDescription))") }
        }
        if let r = result {
            let t = r.bestTranscription.formattedString
            if !t.isEmpty { log("   hearing: \(t)"); lastResultAt = Date() }
            let hasWake = t.lowercased().contains(WAKE)
            // BARGE-IN: the instant we hear the wake word while Junior is talking, cut Junior off.
            if hasWake && isSpeaking && !bargedThisUtterance {
                bargedThisUtterance = true
                stopPlayback()
                log("⏹  barge-in — stopped speaking, listening…")
            }
            // Stage the command; the silence endpointer (below) fires it once you pause. Don't re-stage
            // the command we JUST ran (its words linger in the transcript → caused the double-fire).
            // In no-AEC mode, ignore input WHILE Junior is speaking (the mic is hearing Junior's own reply,
            // and there's no echo cancellation to remove it).
            if hasWake, let cmd = commandAfterWake(t), !(aecOff && isSpeaking) {
                if cmd != lastFired || Date().timeIntervalSince(lastFiredAt) > 6 { pendingCmd = cmd }
            }
        }
        if err != nil || (result?.isFinal ?? false) {
            task = nil; request = nil
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { startRecognition() }
        }
    }
}

// ── Mic tap: echo-cancelled ch0 → recognizer ─────────────────────────────────
var lastLevel = Date()
input.installTap(onBus: 0, bufferSize: 1024, format: procFormat) { buffer, _ in
    let chCount = Int(buffer.format.channelCount)
    let n = Int(buffer.frameLength)
    guard let ch = buffer.floatChannelData, n > 0 else { return }
    var peakCh = 0; var peakE: Float = 0
    for c in 0..<chCount { var e: Float = 0; for i in 0..<n { let v = ch[c][i]; e += v*v }; if e > peakE { peakE = e; peakCh = c } }
    if let mono = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: buffer.frameLength) {
        mono.frameLength = buffer.frameLength
        memcpy(mono.floatChannelData![0], ch[peakCh], n * MemoryLayout<Float>.size)
        request?.append(mono)
    }
    // heartbeat level meter (proves the mic tap is alive) — only when there's actual signal
    let db = 20 * log10(max(sqrt(peakE / Float(n)), 1e-7))
    if db > -35 && Date().timeIntervalSince(lastLevel) > 0.7 { lastLevel = Date(); log(String(format: "   · mic %.0f dB (you're being heard)", db)) }
}

engine.prepare()
do { try engine.start() } catch { log("ERR engine.start: \(error)"); exit(1) }
startKeepAlive()
startRecognition()

// SILENCE ENDPOINTER: on-device recognition almost never emits isFinal on a natural pause, so we fire the
// staged "junior <command>" after ~1.0s with no new transcript (i.e. you stopped talking), then reset the
// recognizer for the next one.
let endTimer = Timer(timeInterval: 0.25, repeats: true) { _ in
    // Fire only after you've clearly paused (1.3s) so we don't cut "junior play … music" into "play".
    guard let cmd = pendingCmd, !busy, Date().timeIntervalSince(lastResultAt) > 1.3 else { return }
    pendingCmd = nil
    lastFired = cmd; lastFiredAt = Date()   // the debounce (not a recognizer restart) prevents re-firing
    runCommand(cmd)
}
RunLoop.main.add(endTimer, forMode: .common)
log("")
log("👂 Junior is listening (echo-cancelled, always on).")
log("   Say:  “Junior, what's the time”  ·  “Junior, play some music”  ·  “Junior, what's my battery”")
log("   Barge in: while Junior is talking, say “Junior …” and it stops and listens.")
log("   Ctrl-C to stop.\n")
RunLoop.main.run()
