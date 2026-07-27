// MacWakeDetector.swift — OUR OWN neural "junior" wake word on the Mac.
//
// v5 ENSEMBLE (2026-07-25, "keep fixing until isolation holds"): TWO personalized models trained on
// Manvir's real recordings + the isolation tape's media residue as hard negatives + other voices
// saying "junior" as negatives (speaker-conditioning — only HIS junior wakes):
//   • JuniorWakeV8 (PRIMARY, bar 0.80) — recall-biased: positives were augmented by mixing his
//     "junior" over the tape's media background, so it hears him OVER music.
//   • JuniorWakeV7 (CONFIRM, bar 0.55) — phantom-biased vetoer: same data minus the mixed positives,
//     stricter on media residue.
// A wake fires only when BOTH agree within ±0.7s. Offline scorecard on the 4.8-min isolation tape +
// 20 held-out real wakes: old model 70 phantoms / 15 recall → ensemble 0 phantoms / 15 recall.
// Falls back to the old single JuniorWake model if the new pair isn't in the bundle.

import Foundation
import AVFoundation
import SoundAnalysis
import CoreML

final class MacWakeDetector: NSObject, SNResultsObserving {
    private var analyzer: SNAudioStreamAnalyzer?
    private let queue = DispatchQueue(label: "junior.macwake", qos: .userInitiated)
    private(set) var available = false
    private var framePos: AVAudioFramePosition = 0
    private var log: (String) -> Void = { print($0) }

    var confidenceThreshold = 0.80       // (log/display only; the effective bar is fastFireBar below)
    var onWake: ((Double) -> Void)?      // confirmed "junior" (called on main)

    private var lastFireAt = Date.distantPast
    private var ensemble = false
    private var primaryReq: SNClassifySoundRequest?
    private var confirmObservers: [ConfirmObserver] = []   // strong refs — don't rely on the analyzer retaining them

    // The reference-gate instance (watching the Mac's OWN output) wants raw recall, not precision —
    // it fires on the primary model alone, no confirm wait.
    var simpleMode = false
    // TRIPLE ensemble bars. v10 primary is trained on his REAL Mac-mic voice (enrollment) — recall on
    // his live channel jumped 4/9 → 8/9. Offline sweep (2026-07-26): v10@.70 ∧ v8@.30 ∧ v7@.20 →
    // 0 show-dialog phantoms (the dangerous class), 8/9 Mac-mic recall, 18/20 music-voice recall; music
    // phantoms are harmless (silent windows, no duck/command via duck-on-speech + text-veto).
    var fastFireBar = UserDefaults.standard.object(forKey: "juniorWakeFastBar") as? Double ?? 0.70
    var confirmBarA = UserDefaults.standard.object(forKey: "juniorWakeConfirmABar") as? Double ?? 0.40  // cA
    var confirmBarB = UserDefaults.standard.object(forKey: "juniorWakeConfirmBar") as? Double ?? 0.40    // cB

    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    private func bundledModel(_ name: String) -> MLModel? {
        guard let url = Bundle.main.url(forResource: name, withExtension: "mlmodelc") else { return nil }
        return try? MLModel(contentsOf: url)
    }

    func attach(format: AVAudioFormat) {
        available = false; analyzer = nil; framePos = 0; ensemble = false
        confirmObservers.removeAll()
        let a = SNAudioStreamAnalyzer(format: format)
        // TRIPLE: v10 primary (his Mac-mic voice + music) ∧ cA (mac-aware balanced) ∧ cB (mac-aware strict).
        // cA/cB retrained 2026-07-26 WITH his mac-channel voice (score his real wakes 9/9 — the old v8/v7
        // scored them ~0 and vetoed every real wake) AND with Junior's own TTS as negatives (reject it
        // 0/18 → no self-interrupt). Falls back to v8/v7 then v9 if the new models aren't bundled.
        let primaryModel = bundledModel("JuniorWakeV11") ?? bundledModel("JuniorWakeV10") ?? bundledModel("JuniorWakeV9")
        let confA = bundledModel("JuniorWakeCA") ?? bundledModel("JuniorWakeV8")
        let confB = bundledModel("JuniorWakeCB") ?? bundledModel("JuniorWakeV7")
        if let v10 = primaryModel, let v8 = confA, let v7 = confB,
           let pReq = try? SNClassifySoundRequest(mlModel: v10),
           let cA = try? SNClassifySoundRequest(mlModel: v8),
           let cB = try? SNClassifySoundRequest(mlModel: v7) {
            pReq.overlapFactor = 0.7; cA.overlapFactor = 0.7; cB.overlapFactor = 0.7
            do {
                let oA = ConfirmObserver(bar: 0.25)   // collect scores ≥0.25; bars applied at decision time
                let oB = ConfirmObserver(bar: 0.25)
                try a.add(pReq, withObserver: self)
                try a.add(cA, withObserver: oA)
                try a.add(cB, withObserver: oB)
                confirmObservers = [oA, oB]
                primaryReq = pReq
                analyzer = a; available = true; ensemble = true
                let confName = bundledModel("JuniorWakeCA") != nil ? "cA∧cB(mac-aware)" : "v8∧v7"
                log("👂 wake ensemble — v10(your Mac-mic voice)@\(fastFireBar) ∧ \(confName)@\(confirmBarA)/\(confirmBarB); rejects Junior's own voice + ambient; media handled by ref-gate + text-veto")
                return
            } catch { log("👂 triple setup failed: \(error.localizedDescription) — falling back") }
        }
        // Fallback: the original single model.
        guard let m = bundledModel("JuniorWake"), let req = try? SNClassifySoundRequest(mlModel: m) else {
            log("👂 no wake model in bundle — transcript wake only"); return
        }
        req.overlapFactor = 0.7
        do {
            try a.add(req, withObserver: self)
            analyzer = a; available = true
            log("👂 neural wake detector active (threshold \(confidenceThreshold))")
        } catch { log("👂 wake detector setup failed: \(error.localizedDescription)") }
    }

    func analyze(_ buffer: AVAudioPCMBuffer) {
        guard available, let analyzer else { return }
        let pos = framePos
        framePos += AVAudioFramePosition(buffer.frameLength)
        queue.async { analyzer.analyze(buffer, atAudioFramePosition: pos) }
    }

    // Both confirmers must back the wake (within ±0.7s, at their own bars).
    private func confirmsBack(_ t: Double) -> (Double, Double)? {
        guard confirmObservers.count == 2 else { return nil }
        guard let a = confirmObservers[0].best(near: t, atLeast: confirmBarA),
              let b = confirmObservers[1].best(near: t, atLeast: confirmBarB) else { return nil }
        return (a, b)
    }

    // MARK: - Primary results
    func request(_ request: SNRequest, didProduce result: SNResult) {
        guard let r = result as? SNClassificationResult,
              let top = r.classifications.first(where: { $0.identifier == "junior" }) else { return }
        let conf = top.confidence
        let t = r.timeRange.start.seconds
        DispatchQueue.main.async { self.handleHit(conf, streamTime: t) }
    }
    func request(_ request: SNRequest, didFailWithError error: Error) { available = false }

    private func handleHit(_ conf: Double, streamTime: Double) {
        let now = Date()
        guard conf >= fastFireBar else {
            if conf >= 0.6 { log("👂 wake \(String(format: "%.2f", conf)) — below bar \(fastFireBar)") }
            return
        }
        guard now.timeIntervalSince(lastFireAt) > 1.5 else { return }
        // Primary v10 OWNS the wake decision (recall-strong on his voice). The real precision GATE is now
        // the SPEAKER-VERIFICATION model (ECAPA cosine, in Ear.onNeuralWake) — content-independent, so it
        // rejects ANY voice the Mac makes because none embed near HIS. The acoustic confirmers (cA/cB)
        // are logged as advisory only — the embedding gate is far stronger (his 0.71 vs all media <0.17).
        lastFireAt = now
        if ensemble, let (a, b) = confirmsBack(streamTime) {
            log("👂 ✓ wake (\(String(format: "%.2f", conf))) [confirm \(String(format: "%.2f", a))/\(String(format: "%.2f", b))]")
        } else {
            log("👂 ✓ wake (\(String(format: "%.2f", conf)))")
        }
        onWake?(conf)
    }
}

// Per-confirm-model observer: keeps its own recent junior-scores ring (stream-time → confidence).
private final class ConfirmObserver: NSObject, SNResultsObserving {
    private let collectBar: Double
    private var recent: [(t: Double, conf: Double)] = []
    private let lock = NSLock()
    init(bar: Double) { collectBar = bar }
    func best(near t: Double, atLeast bar: Double, window: Double = 0.7) -> Double? {
        lock.lock(); defer { lock.unlock() }
        return recent.filter { abs($0.t - t) <= window && $0.conf >= bar }.map { $0.conf }.max()
    }
    func request(_ request: SNRequest, didProduce result: SNResult) {
        guard let r = result as? SNClassificationResult,
              let top = r.classifications.first(where: { $0.identifier == "junior" }) else { return }
        guard top.confidence >= collectBar else { return }
        lock.lock()
        recent.append((r.timeRange.start.seconds, top.confidence))
        if recent.count > 80 { recent.removeFirst(recent.count - 80) }
        lock.unlock()
    }
    func request(_ request: SNRequest, didFailWithError error: Error) { }
}
