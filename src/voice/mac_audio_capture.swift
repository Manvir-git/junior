// mac_audio_capture.swift — B/Part-1 (audio-only): capture the Mac's SYSTEM AUDIO (the music) as a
// reference signal WITHOUT Screen Recording permission. Uses the macOS 14.4+ Core Audio PROCESS TAP API
// (AudioHardwareCreateProcessTap + an aggregate device) — a proper audio tap, no screen access at all.
//
// This is the reference an echo-canceller subtracts from the mic so music stays at full volume while
// Junior hears only you. A global tap that EXCLUDES our own process = it never captures Junior's voice.
//
// Build: swiftc -O src/voice/mac_audio_capture.swift -o src/voice/mac_audio_capture \
//             -framework CoreAudio -framework AudioToolbox -framework Foundation
// Run: src/voice/mac_audio_capture

import CoreAudio
import AudioToolbox
import Foundation

setbuf(stdout, nil)
func log(_ s: String) { print(s) }

// ── Create a GLOBAL system-audio tap that excludes our own process (so Junior's voice is never captured).
var tapID = AudioObjectID(kAudioObjectUnknown)
let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])   // [] = exclude none = all system audio
desc.isPrivate = true
desc.muteBehavior = .unmuted
var st = AudioHardwareCreateProcessTap(desc, &tapID)
guard st == noErr, tapID != kAudioObjectUnknown else {
    log("ERR AudioHardwareCreateProcessTap failed (\(st)). Needs macOS 14.4+; if it prompts for permission it's AUDIO, not screen.")
    exit(1)
}
log("✅ created system-audio tap (audio-only, no screen recording)")

// Read the tap's UID so we can attach it to an aggregate device.
func tapUID(_ id: AudioObjectID) -> CFString? {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var uid: CFString = "" as CFString
    var size = UInt32(MemoryLayout<CFString>.size)
    let s = withUnsafeMutablePointer(to: &uid) { AudioObjectGetPropertyData(id, &addr, 0, nil, &size, $0) }
    return s == noErr ? uid : nil
}
guard let uid = tapUID(tapID) else { log("ERR could not read tap UID"); exit(1) }

// The aggregate must be DRIVEN by a real device (a tap alone has no clock → it delivers silence).
// Attach the current default OUTPUT device so the aggregate runs at the right rate and the tap captures
// exactly what's going to the speakers.
func defaultOutputUID() -> CFString? {
    var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var dev = AudioObjectID(0); var s = UInt32(MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &dev) == noErr else { return nil }
    var ua = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var u: CFString = "" as CFString; var us = UInt32(MemoryLayout<CFString>.size)
    guard withUnsafeMutablePointer(to: &u, { AudioObjectGetPropertyData(dev, &ua, 0, nil, &us, $0) }) == noErr else { return nil }
    return u
}
let outUID = defaultOutputUID()

// ── Build an aggregate device that contains the tap, so we can run an IOProc over it.
let aggUID = "junior-audio-tap-\(getpid())"
var aggDict: [String: Any] = [
    kAudioAggregateDeviceNameKey as String: "Junior Audio Tap",
    kAudioAggregateDeviceUIDKey as String: aggUID,
    kAudioAggregateDeviceIsPrivateKey as String: true,
    kAudioAggregateDeviceIsStackedKey as String: false,
    kAudioAggregateDeviceTapAutoStartKey as String: true,
    kAudioAggregateDeviceTapListKey as String: [
        [ kAudioSubTapUIDKey as String: uid, kAudioSubTapDriftCompensationKey as String: true ]
    ],
]
if let outUID = outUID {
    aggDict[kAudioAggregateDeviceMainSubDeviceKey as String] = outUID
    aggDict[kAudioAggregateDeviceSubDeviceListKey as String] = [[ kAudioSubDeviceUIDKey as String: outUID ]]
}
var aggID = AudioObjectID(kAudioObjectUnknown)
st = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &aggID)
guard st == noErr, aggID != kAudioObjectUnknown else { log("ERR create aggregate device failed (\(st))"); exit(1) }

// ── IOProc: read the captured audio and report its level (proves we have the music signal).
// Diagnostic: what INPUT format does the aggregate expose? (0ch/0Hz → the tap isn't feeding it → permission)
var fmt = AudioStreamBasicDescription()
var fmtAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamFormat, mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
let fst = AudioObjectGetPropertyData(aggID, &fmtAddr, 0, nil, &fmtSize, &fmt)
log("aggregate input format: \(fst == noErr ? "\(fmt.mSampleRate)Hz \(fmt.mChannelsPerFrame)ch fmtID=\(fmt.mFormatID) flags=\(fmt.mFormatFlags)" : "query failed \(fst)")")

var lastLog = Date()
var didDiag = false
var procID: AudioDeviceIOProcID?
let ioBlock: AudioDeviceIOBlock = { _, inInputData, _, _, _ in
    let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
    if !didDiag {
        didDiag = true
        var info = "IOProc firing: \(abl.count) buffer(s)"
        for (i, b) in abl.enumerated() { info += " | buf\(i): \(b.mNumberChannels)ch \(b.mDataByteSize)B mData=\(b.mData != nil ? "yes" : "NIL")" }
        log(info)
    }
    var sum: Float = 0; var n = 0
    for b in abl {
        guard let p = b.mData else { continue }
        let count = Int(b.mDataByteSize) / MemoryLayout<Float>.size
        let f = p.bindMemory(to: Float.self, capacity: count)
        for i in 0..<count { sum += f[i]*f[i] }
        n += count
    }
    if n > 0 {
        let db = 20 * log10(max((sum / Float(n)).squareRoot(), 1e-7))
        if Date().timeIntervalSince(lastLog) > 0.5 {
            lastLog = Date()
            let bar = String(repeating: "▮", count: max(0, min(30, Int((db + 60) / 2))))
            log(String(format: "music %6.1f dB %@%@", db, bar, db > -50 ? "  ← got the music signal" : ""))
        }
    }
}
st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, nil, ioBlock)
guard st == noErr, let proc = procID else { log("ERR create IOProc failed (\(st))"); exit(1) }
st = AudioDeviceStart(aggID, proc)
guard st == noErr else { log("ERR AudioDeviceStart failed (\(st))"); exit(1) }

log("▶ capturing system audio (audio-only, NO screen recording). Play music — the level should rise.")
log("  This is the reference the echo-canceller will subtract from the mic. Ctrl-C to stop.\n")

signal(SIGINT) { _ in
    if let p = procID { AudioDeviceStop(aggID, p); AudioDeviceDestroyIOProcID(aggID, p) }
    AudioHardwareDestroyAggregateDevice(aggID)
    AudioHardwareDestroyProcessTap(tapID)
    exit(0)
}
RunLoop.main.run()
