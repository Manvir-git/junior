// SystemAudioTap.swift — capture what the Mac is PLAYING as an isolation reference, via a Core Audio
// PROCESS TAP done CORRECTLY (macOS 14.4+). This lives at the audio HAL — it never touches the screen,
// so it does NOT blank DRM/OTT video (unlike ScreenCaptureKit) and needs no audio routing (works with
// any output device — speakers, AirPods — universally, no duck).
//
// The earlier -140 dB / all-zero read was an IMPLEMENTATION bug (confirmed against insidegui/AudioCap):
//   • the tap was referenced by kAudioTapPropertyUID instead of the CATapDescription's own uuid;
//   • desc.uuid was never set.
// Fixed here: set desc.uuid, reference the tap by desc.uuid.uuidString, anchor the aggregate on the
// real default-output device (clock master) + TapAutoStart, IOProc on the AGGREGATE with a non-nil
// queue. Plus a zero-run watchdog for the separate intermittent macOS-26 drop-to-zero regression
// (rebuild the whole stack) and rebuild on default-output change (AirPods switch).
//
// Needs a SIGNED build + com.apple.security.device.audio-input + NSAudioCaptureUsageDescription.

import Foundation
import AVFoundation
import CoreAudio
import AudioToolbox

@available(macOS 14.2, *)
final class SystemAudioTap {
    static let shared = SystemAudioTap()

    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private let ioQueue = DispatchQueue(label: "junior.systemtap.io", qos: .userInitiated)
    private(set) var running = false
    private var log: (String) -> Void = { print($0) }

    private(set) var refDb: Float = -120
    private(set) var lastLoudAt = Date.distantPast
    private var lastDiag = Date.distantPast
    var isPlayingAudio: Bool { Date().timeIntervalSince(lastLoudAt) < 0.8 }

    private let refLock = NSLock()
    private var refRing = [Float](repeating: 0, count: 48000)
    private var refWrite = 0
    private(set) var refSampleRate: Double = 48000

    // Zero-run watchdog (macOS 26 intermittent drop-to-zero regression)
    private var lastNonZeroAt = Date()
    private var watchdog: Timer?
    private var outputListenerAdded = false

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

    // FIFO dequeue for the AEC — advances a READ cursor by `count` each call so the reference is fed to
    // the canceller in lockstep with the mic (one frame each), which is what AEC3 needs to align the
    // echo. Keeps the cursor a target lag behind the write pointer; resyncs on under/overrun (drift).
    private var refReadPtr = -1
    func nextReferenceFrame(_ count: Int, into out: inout [Float]) {
        refLock.lock(); defer { refLock.unlock() }
        let cap = refRing.count
        if out.count != count { out = [Float](repeating: 0, count: count) }
        // Target: keep the read cursor ~2 frames behind write (a small, steady lag AEC3 can estimate).
        let targetLag = count * 2
        if refReadPtr < 0 { refReadPtr = ((refWrite - targetLag) % cap + cap) % cap }
        let avail = ((refWrite - refReadPtr) % cap + cap) % cap
        if avail < count { refReadPtr = ((refWrite - targetLag) % cap + cap) % cap }        // underrun → resync
        else if avail > cap / 2 { refReadPtr = ((refWrite - targetLag) % cap + cap) % cap }  // fell far behind → resync
        for i in 0..<count { out[i] = refRing[(refReadPtr + i) % cap] }
        refReadPtr = (refReadPtr + count) % cap
    }

    func start() {
        guard !running else { return }
        if buildStack() {
            running = true
            startWatchdog()
            addOutputChangeListener()
        }
    }

    // MARK: - Build the tap + aggregate correctly
    private func buildStack() -> Bool {
        guard let outUID = defaultOutputUID() else { log("👂 tap: no default output"); return false }

        // 1) Global tap of the whole system mix. Set desc.uuid EXPLICITLY — the aggregate references
        //    the tap by THIS uuid, not by kAudioTapPropertyUID. Do NOT touch .isExclusive (flipping it
        //    inverts a global tap into "only my own PID" = silence).
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        desc.uuid = UUID()
        desc.isPrivate = true
        desc.muteBehavior = .unmuted
        var st = AudioHardwareCreateProcessTap(desc, &tapID)
        guard st == noErr, tapID != kAudioObjectUnknown else { log("👂 tap: create failed (\(st))"); return false }

        // Reference the tap by the DESCRIPTION's uuid string (the fix), anchor on the real output
        // device as clock master + sub-device, and TapAutoStart so it actually pulls audio.
        let aggDict: [String: Any] = [
            kAudioAggregateDeviceNameKey as String: "JuniorEar Tap",
            kAudioAggregateDeviceUIDKey as String: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey as String: outUID,
            kAudioAggregateDeviceIsPrivateKey as String: true,
            kAudioAggregateDeviceIsStackedKey as String: false,
            kAudioAggregateDeviceTapAutoStartKey as String: true,
            kAudioAggregateDeviceSubDeviceListKey as String: [[kAudioSubDeviceUIDKey as String: outUID]],
            kAudioAggregateDeviceTapListKey as String: [[
                kAudioSubTapDriftCompensationKey as String: true,
                kAudioSubTapUIDKey as String: desc.uuid.uuidString,
            ]],
        ]
        st = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &aggID)
        guard st == noErr, aggID != kAudioObjectUnknown else { log("👂 tap: aggregate failed (\(st))"); teardown(); return false }

        // Tap format (channel count) from kAudioTapPropertyFormat.
        var asbd = AudioStreamBasicDescription()
        var sz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var fa = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        if AudioObjectGetPropertyData(tapID, &fa, 0, nil, &sz, &asbd) == noErr, asbd.mSampleRate > 0 {
            refSampleRate = asbd.mSampleRate
        }
        let tapChannels = Int(asbd.mChannelsPerFrame == 0 ? 2 : asbd.mChannelsPerFrame)

        // 3) IOProc on the AGGREGATE (not the tap), with a NON-NIL queue (nil silently fails on 26).
        let block: AudioDeviceIOBlock = { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            var sum: Float = 0; var count = 0
            self.refLock.lock()
            let cap = self.refRing.count
            for b in abl {
                guard let p = b.mData else { continue }
                let ch = Int(b.mNumberChannels == 0 ? UInt32(tapChannels) : b.mNumberChannels)
                let frames = Int(b.mDataByteSize) / MemoryLayout<Float>.size / max(1, ch)
                let f = p.bindMemory(to: Float.self, capacity: frames * ch)
                var i = 0
                while i < frames {
                    var s: Float = 0
                    for c in 0..<ch { s += f[i * ch + c] }
                    let mono = s / Float(max(1, ch))
                    self.refRing[self.refWrite] = mono; self.refWrite = (self.refWrite + 1) % cap
                    sum += mono * mono; count += 1
                    i += 1
                }
            }
            self.refLock.unlock()
            if count > 0 {
                let db = 20 * log10(max((sum / Float(count)).squareRoot(), 1e-7))
                self.refDb = db
                if db > -70 { self.lastNonZeroAt = Date() }
                if db > -45 { self.lastLoudAt = Date() }
                if Date().timeIntervalSince(self.lastDiag) > 3 {
                    self.lastDiag = Date()
                    self.log(String(format: "👂 ref level: %.0f dB %@", db, db < -110 ? "(quiet/zero)" : "(capturing ✓)"))
                }
            }
        }
        st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, ioQueue, block)
        guard st == noErr, let proc = procID else { log("👂 tap: IOProc failed (\(st))"); teardown(); return false }
        st = AudioDeviceStart(aggID, proc)
        guard st == noErr else { log("👂 tap: start failed (\(st))"); teardown(); return false }
        log("👂 process tap capturing (DRM-safe reference, \(Int(refSampleRate))Hz \(tapChannels)ch)")
        return true
    }

    private func teardown() {
        if let p = procID, aggID != kAudioObjectUnknown { AudioDeviceStop(aggID, p); AudioDeviceDestroyIOProcID(aggID, p) }
        procID = nil
        if aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggID); aggID = kAudioObjectUnknown }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID); tapID = kAudioObjectUnknown }
        refDb = -120
    }

    func stop() {
        running = false
        watchdog?.invalidate(); watchdog = nil
        teardown()
    }

    // Rebuild the whole stack — for the macOS-26 drop-to-zero regression + output-device changes.
    private func rebuild(_ why: String) {
        guard running else { return }
        log("👂 tap: rebuilding (\(why))")
        teardown()
        lastNonZeroAt = Date()
        _ = buildStack()
    }

    private func startWatchdog() {
        watchdog?.invalidate()
        watchdog = Timer.scheduledTimer(withTimeInterval: 4, repeats: true) { [weak self] _ in
            guard let self, self.running else { return }
            // If an output device is active but we've had only zeros for >6s, the 26.x regression hit.
            if Date().timeIntervalSince(self.lastNonZeroAt) > 12 { self.rebuild("zero-run watchdog") }
        }
    }

    // Rebuild when the default output changes (AirPods connect etc.) so the reference follows the sound.
    private func addOutputChangeListener() {
        guard !outputListenerAdded else { return }
        outputListenerAdded = true
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, DispatchQueue.main) { [weak self] _, _ in
            self?.rebuild("default output changed")
        }
    }

    private func defaultOutputUID() -> CFString? {
        var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var dev = AudioObjectID(0); var s = UInt32(MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &s, &dev) == noErr, dev != 0 else { return nil }
        var ua = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var u: CFString = "" as CFString; var us = UInt32(MemoryLayout<CFString>.size)
        guard withUnsafeMutablePointer(to: &u, { AudioObjectGetPropertyData(dev, &ua, 0, nil, &us, $0) }) == noErr else { return nil }
        return u
    }
}
