// MacWakeDetector.swift — OUR OWN neural "junior" wake word on the Mac, ported from the phone's
// WakeWordDetector (JuniorPhone/WakeWordDetector.swift). A tiny Create ML sound classifier
// (JuniorWake.mlmodel, labels junior/not_junior, trained on 28 voices + hard negatives) streamed
// through SoundAnalysis on the raw mic tap.
//
// WHY this replaces substring-match on SFSpeech: it fires on the SOUND of "junior", not on a
// transcript — so it lands the wake even while music plays at 100% (SFSpeech-of-mixed-mush never
// contains "junior" when the music is loud; the classifier still hears the word's acoustic shape).
// After it fires we duck + let SFSpeech transcribe the COMMAND in the clear.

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

    var confidenceThreshold = 0.80
    var onWake: ((Double) -> Void)?      // confirmed "junior" (called on main)

    private var recentHits: [(at: Date, conf: Double)] = []
    private var lastFireAt = Date.distantPast

    func setLogger(_ f: @escaping (String) -> Void) { log = f }

    func attach(format: AVAudioFormat) {
        available = false; analyzer = nil; framePos = 0
        guard let url = Bundle.main.url(forResource: "JuniorWake", withExtension: "mlmodelc"),
              let model = try? MLModel(contentsOf: url) else {
            log("👂 wake model not in bundle — falling back to transcript wake"); return
        }
        do {
            let req = try SNClassifySoundRequest(mlModel: model)
            req.overlapFactor = 0.7   // ~every 0.3s so the word isn't split across analysis windows
            let a = SNAudioStreamAnalyzer(format: format)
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

    func request(_ request: SNRequest, didProduce result: SNResult) {
        guard let r = result as? SNClassificationResult,
              let top = r.classifications.first(where: { $0.identifier == "junior" }) else { return }
        let conf = top.confidence
        DispatchQueue.main.async { self.handleHit(conf) }
    }
    func request(_ request: SNRequest, didFailWithError error: Error) { available = false }

    // 2-WINDOW CONFIRMATION (from the phone's tuning): a real spoken "junior" (~0.5-0.8s word, 0.3s
    // hop) lands 2-3 strong windows; a music sting / random speech lands one. Fire only on two
    // ≥threshold windows within 1.0s, with a 2s refractory — far fewer false fires than a lone score.
    private func handleHit(_ conf: Double) {
        let now = Date()
        if conf >= 0.5 {
            recentHits.append((now, conf))
            recentHits.removeAll { now.timeIntervalSince($0.at) > 3 }
        }
        let strong = recentHits.filter { now.timeIntervalSince($0.at) <= 1.0 && $0.conf >= confidenceThreshold }
        guard strong.count >= 2, now.timeIntervalSince(lastFireAt) > 2 else {
            if conf >= confidenceThreshold { log("👂 wake \(String(format: "%.2f", conf)) — awaiting 2nd window") }
            return
        }
        lastFireAt = now
        log("👂 ✓✓ wake confirmed (\(String(format: "%.2f", max(conf, strong.map(\.conf).max() ?? conf))))")
        onWake?(max(conf, 0.96))
    }
}
