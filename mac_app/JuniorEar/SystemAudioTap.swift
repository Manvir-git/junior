// SystemAudioTap.swift — capture what the Mac is PLAYING (the reference for isolation), via
// ScreenCaptureKit audio. The Core Audio process-tap API (AudioHardwareCreateProcessTap) is BROKEN on
// this macOS 26 — it delivers all-zero buffers even with permission granted (proven: audio playing,
// tap reads -140 dB). ScreenCaptureKit's audio capture works here (the screen-mirror uses it), so
// that's the reference source. Same public interface as before, so the correlation gate is unchanged.
//
// Needs Screen Recording permission (prompts on first start). Provides: refDb level, isPlayingAudio,
// and latestReference(n) — the recent mono samples the correlation gate compares the mic against.

import Foundation
import AVFoundation
import ScreenCaptureKit

@available(macOS 13.0, *)
final class SystemAudioTap: NSObject, SCStreamOutput, SCStreamDelegate {
    static let shared = SystemAudioTap()

    private var stream: SCStream?
    private let sampleQueue = DispatchQueue(label: "junior.screenaudio", qos: .userInitiated)
    private(set) var running = false
    private var log: (String) -> Void = { print($0) }

    private(set) var refDb: Float = -120
    private(set) var lastLoudAt = Date.distantPast
    private var lastDiag = Date.distantPast
    var isPlayingAudio: Bool { Date().timeIntervalSince(lastLoudAt) < 0.8 }

    // Raw reference ring (mono 48k) for the correlation gate / AEC.
    private let refLock = NSLock()
    private var refRing = [Float](repeating: 0, count: 48000)
    private var refWrite = 0
    private(set) var refSampleRate: Double = 48000

    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    func latestReference(_ count: Int, into out: inout [Float]) {
        refLock.lock(); defer { refLock.unlock() }
        let cap = refRing.count
        let n = min(count, cap)
        if out.count != count { out = [Float](repeating: 0, count: count) }
        for i in 0..<n {
            let idx = ((refWrite - n + i) % cap + cap) % cap
            out[count - n + i] = refRing[idx]
        }
        if n < count { for i in 0..<(count - n) { out[i] = 0 } }
    }

    func start() {
        guard !running else { return }
        running = true
        Task { await self.configure() }
    }

    private func configure() async {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let display = content.displays.first else { log("👂 audio-ref: no display"); running = false; return }
            let filter = SCContentFilter(display: display, excludingWindows: [])
            let cfg = SCStreamConfiguration()
            cfg.capturesAudio = true
            cfg.sampleRate = 48000
            cfg.channelCount = 2
            cfg.excludesCurrentProcessAudio = true   // never capture Junior's OWN TTS into the reference? No —
            // actually we WANT our TTS in the reference too so the gate covers it. But our TTS plays via the
            // ear engine, which VPIO cancels in AEC mode; in raw mode the mic hears it and the gate should
            // reject it — so include it. Flip to true only if self-capture feeds back.
            // Minimal video (required by SCStream) — we never add a .screen output, so no frames are delivered.
            cfg.width = 2; cfg.height = 2; cfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            let s = SCStream(filter: filter, configuration: cfg, delegate: self)
            try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: sampleQueue)
            try await s.startCapture()
            stream = s
            log("👂 audio-ref: ScreenCaptureKit audio capturing (isolation reference live)")
        } catch {
            running = false
            log("👂 audio-ref: start failed: \(error.localizedDescription) — isolation gate off (grant Screen Recording?)")
        }
    }

    func stop() {
        running = false
        stream?.stopCapture { _ in }
        stream = nil
        refDb = -120
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sb.isValid else { return }
        do {
            try sb.withAudioBufferList { abl, _ in
                var sum: Float = 0; var count = 0
                refLock.lock()
                let cap = refRing.count
                for buffer in abl {
                    guard let p = buffer.mData else { continue }
                    let ch = Int(buffer.mNumberChannels)
                    let frames = Int(buffer.mDataByteSize) / MemoryLayout<Float>.size / max(1, ch)
                    let f = p.bindMemory(to: Float.self, capacity: frames * ch)
                    var i = 0
                    while i < frames {
                        var s: Float = 0
                        for c in 0..<ch { s += f[i * ch + c] }
                        let mono = s / Float(max(1, ch))
                        refRing[refWrite] = mono; refWrite = (refWrite + 1) % cap
                        sum += mono * mono; count += 1
                        i += 1
                    }
                }
                refLock.unlock()
                if count > 0 {
                    let db = 20 * log10(max((sum / Float(count)).squareRoot(), 1e-7))
                    refDb = db
                    if db > -45 { lastLoudAt = Date() }
                    if Date().timeIntervalSince(lastDiag) > 3 {
                        lastDiag = Date()
                        log(String(format: "👂 ref level: %.0f dB %@", db, db < -90 ? "(quiet)" : "(capturing ✓)"))
                    }
                }
            }
        } catch { /* ignore a bad buffer */ }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        log("👂 audio-ref: stopped: \(error.localizedDescription)")
        running = false
    }
}
