// SpeexAEC.swift — OUR OWN acoustic echo canceller (what Apple's VPIO does internally), built on the
// speexdsp echo canceller. Reference = the system-audio tap (what the Mac plays). We SUBTRACT the
// Mac's own audio from the mic in software, so the mic hears only YOU — with the music/TTS still at
// 100% volume and NO ducking. Plus a noise/residual-echo preprocessor to clean what's left.
//
// This is the "copy Apple's isolation, tweak to full volume" path. The tradeoffs (honest): it's a
// LINEAR canceller, so cheap-speaker distortion at max volume isn't fully removed, and the mic↔ref
// alignment is approximate (the filter tail absorbs the speaker→mic delay). Tunable via the ctls.

import Foundation
import AVFoundation

final class SpeexAEC {
    private var st: OpaquePointer?           // SpeexEchoState*
    private var pre: OpaquePointer?          // SpeexPreprocessState*
    private let frame: Int                   // samples per process call
    private let rate: Int32
    private var log: (String) -> Void = { print($0) }

    // Scratch (int16 frames — speex works on 16-bit PCM)
    private var micI = [Int16]()
    private var refI = [Int16]()
    private var outI = [Int16]()
    private var refF = [Float]()

    // frame ~10-21ms; tail ~150ms absorbs the speaker→mic delay + room.
    init(sampleRate: Double, frame: Int = 512, tailMs: Int = 150) {
        self.frame = frame
        self.rate = Int32(sampleRate)
        let tail = Int(sampleRate) * tailMs / 1000
        st = speex_echo_state_init(Int32(frame), Int32(tail))
        var sr = Int32(sampleRate)
        _ = withUnsafeMutablePointer(to: &sr) { speex_echo_ctl(st, SPEEX_ECHO_SET_SAMPLING_RATE, $0) }
        pre = speex_preprocess_state_init(Int32(frame), Int32(sampleRate))
        // Link the preprocessor to the echo state so it suppresses RESIDUAL echo the linear filter left.
        _ = speex_preprocess_ctl(pre, SPEEX_PREPROCESS_SET_ECHO_STATE, UnsafeMutableRawPointer(st))
        var on: Int32 = 1
        _ = withUnsafeMutablePointer(to: &on) { speex_preprocess_ctl(pre, SPEEX_PREPROCESS_SET_DENOISE, $0) }
        micI = [Int16](repeating: 0, count: frame)
        refI = [Int16](repeating: 0, count: frame)
        outI = [Int16](repeating: 0, count: frame)
        refF = [Float](repeating: 0, count: frame)
    }

    deinit {
        if let pre { speex_preprocess_state_destroy(pre) }
        if let st { speex_echo_state_destroy(st) }
    }

    func setLogger(_ f: @escaping (String) -> Void) { log = f }
    var frameSize: Int { frame }

    // Cancel one frame of `frame` mono float mic samples against the current tap reference.
    // Writes cleaned float samples back into `mic`. No-op passthrough if the tap has no reference.
    func process(mic: UnsafeMutablePointer<Float>, count: Int) {
        guard count == frame else { return }   // caller must chunk to frame size
        if #available(macOS 14.4, *) {
            SystemAudioTap.shared.latestReference(frame, into: &refF)
        } else {
            for i in 0..<frame { refF[i] = 0 }
        }
        // float[-1,1] → int16
        for i in 0..<frame {
            micI[i] = Int16(max(-32768, min(32767, Int(mic[i] * 32767))))
            refI[i] = Int16(max(-32768, min(32767, Int(refF[i] * 32767))))
        }
        micI.withUnsafeBufferPointer { m in
            refI.withUnsafeBufferPointer { r in
                outI.withUnsafeMutableBufferPointer { o in
                    speex_echo_cancellation(st, m.baseAddress, r.baseAddress, o.baseAddress)
                    _ = speex_preprocess_run(pre, o.baseAddress)
                }
            }
        }
        for i in 0..<frame { mic[i] = Float(outI[i]) / 32767.0 }
    }
}
