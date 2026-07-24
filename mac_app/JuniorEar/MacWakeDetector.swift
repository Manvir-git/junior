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

    // FIRE FAST — a single near-certain window IS a wake. The phone's strict 2-window rule dropped
    // tons of real 0.93-1.00 single hits on the Mac mic (field: 1/8 executed). Now: one window ≥0.90
    // fires immediately; a lower 0.80-0.90 window still needs a 2nd within 1.2s (guards the fuzzy
    // zone). 1.2s refractory so one word fires once.
    var fastFireBar = UserDefaults.standard.object(forKey: "juniorWakeFastBar") as? Double ?? 0.90
    private func handleHit(_ conf: Double) {
        let now = Date()
        recentHits.append((now, conf))
        recentHits.removeAll { now.timeIntervalSince($0.at) > 3 }
        guard now.timeIntervalSince(lastFireAt) > 1.2 else { return }

        let single = conf >= fastFireBar
        let doubled = recentHits.filter { now.timeIntervalSince($0.at) <= 1.2 && $0.conf >= confidenceThreshold }.count >= 2
        guard single || doubled else {
            if conf >= confidenceThreshold { log("👂 wake \(String(format: "%.2f", conf)) — awaiting confirm") }
            return
        }
        lastFireAt = now
        log("👂 ✓ wake (\(String(format: "%.2f", conf)))")
        onWake?(max(conf, 0.96))
    }
}
