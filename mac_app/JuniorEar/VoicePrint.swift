// VoicePrint.swift — "make Junior work on MY voice only" (Manvir, 2026-07-25).
//
// Speaker gate on the wake word: a wake is accepted only if the audio SOUNDS LIKE MANVIR — matching
// his enrolled spectral timbre (log-mel band energies) and pitch (F0). This is the same pattern as
// Apple's personalized "Hey Siri": the trigger is conditioned on the owner's voice, so another voice
// — a show, a song, a caller — saying "junior" doesn't pass even if the word is acoustically perfect.
//
// ZERO-SETUP ENROLLMENT: every push-to-talk / orb-tap command is by definition Manvir speaking, so
// those utterances auto-enroll the template (running mean of embeddings + median F0). After
// `minSamples` commands the gate arms itself. ~/.junior/ear_voiceprint.json persists it.
//
// This is a GATE, not a biometric lock: tunables `juniorVoiceSim` (cosine threshold, default 0.86)
// and `juniorVoiceGate` (on/off). Scores are logged on every wake so it can be tuned from the field.

import Foundation
import Accelerate

final class VoicePrint {
    static let shared = VoicePrint()

    private let bands = 24                 // log-spaced energy bands ≈ mel timbre signature
    private let fftSize = 1024
    private let minSamples = 5             // PTT utterances before the gate arms
    private var log: (String) -> Void = { print($0) }

    private var meanEmbedding: [Float] = []
    private var f0s: [Float] = []
    private var count = 0

    private var fileURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/ear_voiceprint.json")
    }

    var enrolled: Bool { count >= minSamples && meanEmbedding.count == bands }
    var samplesCollected: Int { count }
    private var simThreshold: Float { Float(UserDefaults.standard.object(forKey: "juniorVoiceSim") as? Double ?? 0.86) }
    var gateEnabled: Bool { UserDefaults.standard.object(forKey: "juniorVoiceGate") as? Bool ?? true }

    init() { load() }
    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    // MARK: - Embedding = normalized log-band energies of the voiced part
    private func embedding(_ samples: [Float], rate: Double) -> [Float]? {
        guard samples.count >= fftSize else { return nil }
        var spectrum = [Float](repeating: 0, count: fftSize / 2)
        var window = [Float](repeating: 0, count: fftSize)
        vDSP_hann_window(&window, vDSP_Length(fftSize), Int32(vDSP_HANN_NORM))
        guard let dft = vDSP.DFT(count: fftSize, direction: .forward, transformType: .complexReal, ofType: Float.self) else { return nil }
        var frames = 0
        var re = [Float](repeating: 0, count: fftSize / 2)
        var im = [Float](repeating: 0, count: fftSize / 2)
        var inRe = [Float](repeating: 0, count: fftSize)
        var inIm = [Float](repeating: 0, count: fftSize)
        var pos = 0
        while pos + fftSize <= samples.count {
            // Skip near-silent frames — only voiced audio shapes the signature.
            var e: Float = 0
            vDSP_measqv(Array(samples[pos..<pos + fftSize]), 1, &e, vDSP_Length(fftSize))
            if e.squareRoot() > 0.008 {
                for i in 0..<fftSize { inRe[i] = samples[pos + i] * window[i] }
                dft.transform(inputReal: inRe, inputImaginary: inIm, outputReal: &re, outputImaginary: &im)
                for i in 0..<fftSize / 2 { spectrum[i] += re[i] * re[i] + im[i] * im[i] }
                frames += 1
            }
            pos += fftSize / 2
        }
        guard frames >= 3 else { return nil }   // not enough voiced audio to fingerprint

        // Log-spaced bands 80 Hz → 6 kHz (where voice timbre lives).
        let binHz = Float(rate) / Float(fftSize)
        let fLo: Float = 80, fHi: Float = 6000
        var emb = [Float](repeating: 0, count: bands)
        for b in 0..<bands {
            let lo = fLo * pow(fHi / fLo, Float(b) / Float(bands))
            let hi = fLo * pow(fHi / fLo, Float(b + 1) / Float(bands))
            let i0 = max(1, Int(lo / binHz)), i1 = min(fftSize / 2 - 1, Int(hi / binHz))
            var sum: Float = 0
            if i1 >= i0 { for i in i0...i1 { sum += spectrum[i] } }
            emb[b] = log10(max(sum / Float(frames), 1e-12))
        }
        // Mean-normalize → loudness/distance-invariant; unit-normalize → cosine-ready.
        var mean: Float = 0
        vDSP_meanv(emb, 1, &mean, vDSP_Length(bands))
        for b in 0..<bands { emb[b] -= mean }
        var norm: Float = 0
        vDSP_svesq(emb, 1, &norm, vDSP_Length(bands))
        let inv = 1.0 / max(norm.squareRoot(), 1e-9)
        for b in 0..<bands { emb[b] *= inv }
        return emb
    }

    // Median F0 by autocorrelation over 40ms hops (male/female fundamental 60–400 Hz).
    private func pitch(_ samples: [Float], rate: Double) -> Float {
        let frame = Int(rate * 0.04)
        let minLag = Int(rate / 400), maxLag = Int(rate / 60)
        guard samples.count >= frame, maxLag < frame else { return 0 }
        var f0List: [Float] = []
        var pos = 0
        while pos + frame <= samples.count {
            let seg = Array(samples[pos..<pos + frame])
            var e: Float = 0
            vDSP_measqv(seg, 1, &e, vDSP_Length(frame))
            if e.squareRoot() > 0.01 {
                var bestLag = 0; var bestVal: Float = 0
                var lag = minLag
                while lag <= maxLag {
                    var v: Float = 0
                    vDSP_dotpr(seg, 1, Array(seg[lag...]) + [Float](repeating: 0, count: lag), 1, &v, vDSP_Length(frame - lag))
                    if v > bestVal { bestVal = v; bestLag = lag }
                    lag += 2
                }
                var e0: Float = 0
                vDSP_dotpr(seg, 1, seg, 1, &e0, vDSP_Length(frame))
                if bestLag > 0, e0 > 0, bestVal / e0 > 0.30 {   // voiced enough
                    f0List.append(Float(rate) / Float(bestLag))
                }
            }
            pos += frame
        }
        guard !f0List.isEmpty else { return 0 }
        return f0List.sorted()[f0List.count / 2]
    }

    // MARK: - Enroll (from push-to-talk = guaranteed Manvir)
    func enroll(_ samples: [Float], rate: Double) {
        guard let emb = embedding(samples, rate: rate) else { return }
        let f0 = pitch(samples, rate: rate)
        if meanEmbedding.count != bands { meanEmbedding = emb; count = 1 }
        else {
            let w = Float(min(count, 20))                       // cap the window so the print can drift with him
            for b in 0..<bands { meanEmbedding[b] = (meanEmbedding[b] * w + emb[b]) / (w + 1) }
            count += 1
        }
        if f0 > 0 { f0s.append(f0); if f0s.count > 40 { f0s.removeFirst() } }
        save()
        log("👤 voiceprint: learned from your command (\(count)/\(minSamples)\(enrolled ? " — armed" : ""))")
    }

    // MARK: - Verify a wake window
    func verify(_ samples: [Float], rate: Double) -> (ok: Bool, sim: Float, f0Ok: Bool) {
        guard enrolled, gateEnabled else { return (true, 1, true) }       // gate open until armed
        // No voiced frames in the window = NO EVIDENCE either way — fail OPEN. (Field 2026-07-25: the
        // over-aggressive suppressor crushed Manvir's voice to silence → nil embedding → this returned
        // (false, 0, false) → his retries were rejected as "not you". Absence of voice must never
        // count as proof of an impostor; the wake model already cleared its own bar.)
        guard let emb = embedding(samples, rate: rate) else { return (true, 0, true) }
        var sim: Float = 0
        var unit = meanEmbedding
        var norm: Float = 0
        vDSP_svesq(unit, 1, &norm, vDSP_Length(bands))
        let inv = 1.0 / max(norm.squareRoot(), 1e-9)
        for b in 0..<bands { unit[b] *= inv }
        vDSP_dotpr(emb, 1, unit, 1, &sim, vDSP_Length(bands))
        // Pitch check: within a wide band of his median (voice varies with mood/loudness — ±45%).
        var f0Ok = true
        if !f0s.isEmpty {
            let med = f0s.sorted()[f0s.count / 2]
            let f0 = pitch(samples, rate: rate)
            if f0 > 0 { f0Ok = f0 > med * 0.55 && f0 < med * 1.45 }
        }
        return (sim >= simThreshold && f0Ok, sim, f0Ok)
    }

    // MARK: - Persistence
    private func save() {
        let d: [String: Any] = ["emb": meanEmbedding, "f0s": f0s, "count": count, "bands": bands]
        if let j = try? JSONSerialization.data(withJSONObject: d) { try? j.write(to: fileURL) }
    }
    private func load() {
        guard let j = try? Data(contentsOf: fileURL),
              let d = try? JSONSerialization.jsonObject(with: j) as? [String: Any],
              d["bands"] as? Int == bands else { return }
        meanEmbedding = (d["emb"] as? [Double])?.map(Float.init) ?? (d["emb"] as? [Float] ?? [])
        f0s = (d["f0s"] as? [Double])?.map(Float.init) ?? (d["f0s"] as? [Float] ?? [])
        count = d["count"] as? Int ?? 0
    }
    func reset() {
        meanEmbedding = []; f0s = []; count = 0
        try? FileManager.default.removeItem(at: fileURL)
    }
}
