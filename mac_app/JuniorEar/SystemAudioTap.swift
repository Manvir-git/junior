// SystemAudioTap.swift — capture what the Mac is PLAYING (music, calls, TTS) as a live reference level,
// via the macOS 14.4+ Core Audio process-tap API (audio-only; no screen recording). Ported from the
// proven CLI prototype (src/voice/mac_audio_capture.swift) — which captured silence only because a CLI
// can't receive the system-audio TCC grant; this app bundle can (NSAudioCaptureUsageDescription).
//
// This is what makes TOTAL ISOLATION possible with music at 100%: the ear compares the mic level
// against this reference — if the Mac's speakers are loud and the mic isn't louder than their bleed,
// whatever the recognizer heard CAME FROM THE MAC (song lyric, a caller's voice, Junior's own reply)
// and must not be obeyed.

import CoreAudio
import AudioToolbox
import Foundation

@available(macOS 14.4, *)
final class SystemAudioTap {
    static let shared = SystemAudioTap()

    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private(set) var running = false
    private var log: (String) -> Void = { print($0) }

    // Rolling reference level (dBFS of what the speakers are playing). Written on the IOProc thread,
    // read from the recognizer thread — a plain Double is fine for a level meter (no partial writes
    // on arm64, and an occasionally-stale read is harmless here).
    private(set) var refDb: Float = -120
    private(set) var lastLoudAt = Date.distantPast
    var isPlayingAudio: Bool { Date().timeIntervalSince(lastLoudAt) < 0.8 }   // speakers active right now

    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    func start() {
        guard !running else { return }
        // Global tap, exclude NOTHING — the reference must include everything the speakers play,
        // Junior's own TTS included (so the gate covers it too).
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        desc.isPrivate = true
        desc.muteBehavior = .unmuted
        var st = AudioHardwareCreateProcessTap(desc, &tapID)
        guard st == noErr, tapID != kAudioObjectUnknown else {
            log("👂 tap: create failed (\(st)) — no isolation reference (gate disabled)"); return
        }
        guard let uid = tapUID(tapID) else { log("👂 tap: no UID"); cleanup(); return }

        var aggDict: [String: Any] = [
            kAudioAggregateDeviceNameKey as String: "Junior Audio Tap",
            kAudioAggregateDeviceUIDKey as String: "junior-ear-tap-\(getpid())",
            kAudioAggregateDeviceIsPrivateKey as String: true,
            kAudioAggregateDeviceIsStackedKey as String: false,
            kAudioAggregateDeviceTapAutoStartKey as String: true,
            kAudioAggregateDeviceTapListKey as String: [
                [kAudioSubTapUIDKey as String: uid, kAudioSubTapDriftCompensationKey as String: true]
            ],
        ]
        // Drive the aggregate with the real output device (a tap alone has no clock → silence).
        if let outUID = defaultOutputUID() {
            aggDict[kAudioAggregateDeviceMainSubDeviceKey as String] = outUID
            aggDict[kAudioAggregateDeviceSubDeviceListKey as String] = [[kAudioSubDeviceUIDKey as String: outUID]]
        }
        st = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &aggID)
        guard st == noErr, aggID != kAudioObjectUnknown else { log("👂 tap: aggregate failed (\(st))"); cleanup(); return }

        let block: AudioDeviceIOBlock = { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            var sum: Float = 0; var n = 0
            for b in abl {
                guard let p = b.mData else { continue }
                let count = Int(b.mDataByteSize) / MemoryLayout<Float>.size
                let f = p.bindMemory(to: Float.self, capacity: count)
                for i in 0..<count { sum += f[i] * f[i] }
                n += count
            }
            if n > 0 {
                let db = 20 * log10(max((sum / Float(n)).squareRoot(), 1e-7))
                self.refDb = db
                if db > -45 { self.lastLoudAt = Date() }   // "the speakers are actually saying something"
            }
        }
        st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, nil, block)
        guard st == noErr, let proc = procID else { log("👂 tap: IOProc failed (\(st))"); cleanup(); return }
        st = AudioDeviceStart(aggID, proc)
        guard st == noErr else { log("👂 tap: start failed (\(st))"); cleanup(); return }
        running = true
        log("👂 tap: capturing system audio (isolation reference live)")
    }

    func stop() { cleanup(); running = false }

    private func cleanup() {
        if let p = procID, aggID != kAudioObjectUnknown { AudioDeviceStop(aggID, p); AudioDeviceDestroyIOProcID(aggID, p) }
        procID = nil
        if aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggID); aggID = kAudioObjectUnknown }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID); tapID = kAudioObjectUnknown }
        refDb = -120
    }

    private func tapUID(_ id: AudioObjectID) -> CFString? {
        var addr = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var uid: CFString = "" as CFString
        var size = UInt32(MemoryLayout<CFString>.size)
        let s = withUnsafeMutablePointer(to: &uid) { AudioObjectGetPropertyData(id, &addr, 0, nil, &size, $0) }
        return s == noErr ? uid : nil
    }
    private func defaultOutputUID() -> CFString? {
        var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var dev = AudioObjectID(0); var s = UInt32(MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &dev) == noErr else { return nil }
        var ua = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var u: CFString = "" as CFString; var us = UInt32(MemoryLayout<CFString>.size)
        guard withUnsafeMutablePointer(to: &u, { AudioObjectGetPropertyData(dev, &ua, 0, nil, &us, $0) }) == noErr else { return nil }
        return u
    }
}
