// face_id — Junior's on-device face memory (100% local, Apple Vision framework).
//
//   face_id enroll <person> <image>   detect the largest face in <image>, store its feature print
//   face_id identify <image>          match every face in <image> against enrolled people
//   face_id list                      enrolled people + sample counts
//
// Storage: ~/.junior/faces/index.json  { person: [ base64-featureprint, ... ] }
// Matching: VNFeaturePrintObservation.computeDistance — lower is more similar.
// Threshold tuned conservatively: unknown faces must say "unknown", never guess a family member.

import Foundation
import Vision
import AppKit

let FACES_DIR = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".junior/faces")
let INDEX = FACES_DIR.appendingPathComponent("index.json")
let MATCH_THRESHOLD: Float = 0.78   // computeDistance; same-person crops usually land well below

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(("ERROR: " + msg + "\n").data(using: .utf8)!)
    exit(1)
}

func loadImage(_ path: String) -> CGImage {
    guard let img = NSImage(contentsOfFile: path),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fail("cannot read image \(path)") }
    return cg
}

// Detect faces → crop each with margin → feature print per face
func faceFeaturePrints(_ cg: CGImage) -> [(rect: CGRect, print: VNFeaturePrintObservation)] {
    let detect = VNDetectFaceRectanglesRequest()
    try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([detect])
    guard let faces = detect.results, !faces.isEmpty else { return [] }
    var out: [(CGRect, VNFeaturePrintObservation)] = []
    let W = CGFloat(cg.width), H = CGFloat(cg.height)
    for f in faces {
        // Vision returns normalized rect, origin bottom-left. Add 25% margin for context.
        let bb = f.boundingBox
        let m: CGFloat = 0.25
        let x = max(0, (bb.minX - bb.width * m) * W)
        let y = max(0, (1 - bb.maxY - bb.height * m) * H)
        let w = min(W - x, bb.width * (1 + 2 * m) * W)
        let h = min(H - y, bb.height * (1 + 2 * m) * H)
        guard let crop = cg.cropping(to: CGRect(x: x, y: y, width: w, height: h)) else { continue }
        let fp = VNGenerateImageFeaturePrintRequest()
        try? VNImageRequestHandler(cgImage: crop, options: [:]).perform([fp])
        if let obs = fp.results?.first as? VNFeaturePrintObservation {
            out.append((CGRect(x: x, y: y, width: w, height: h), obs))
        }
    }
    return out
}

func loadIndex() -> [String: [String]] {
    guard let data = try? Data(contentsOf: INDEX),
          let idx = try? JSONSerialization.jsonObject(with: data) as? [String: [String]] else { return [:] }
    return idx
}
func saveIndex(_ idx: [String: [String]]) {
    try? FileManager.default.createDirectory(at: FACES_DIR, withIntermediateDirectories: true)
    if let data = try? JSONSerialization.data(withJSONObject: idx, options: [.prettyPrinted, .sortedKeys]) {
        try? data.write(to: INDEX)
    }
}

// VNFeaturePrintObservation archiving round-trip
func encode(_ obs: VNFeaturePrintObservation) -> String? {
    (try? NSKeyedArchiver.archivedData(withRootObject: obs, requiringSecureCoding: true))?.base64EncodedString()
}
func decode(_ b64: String) -> VNFeaturePrintObservation? {
    guard let data = Data(base64Encoded: b64) else { return nil }
    return try? NSKeyedUnarchiver.unarchivedObject(ofClass: VNFeaturePrintObservation.self, from: data)
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail("usage: face_id enroll <person> <image> | identify <image> | list") }

switch args[1] {
case "enroll":
    guard args.count == 4 else { fail("usage: face_id enroll <person> <image>") }
    let person = args[2], imgPath = args[3]
    let faces = faceFeaturePrints(loadImage(imgPath))
    guard let biggest = faces.max(by: { $0.rect.width * $0.rect.height < $1.rect.width * $1.rect.height }) else {
        fail("no face found in \(imgPath)")
    }
    guard let b64 = encode(biggest.print) else { fail("could not encode feature print") }
    var idx = loadIndex()
    idx[person, default: []].append(b64)
    saveIndex(idx)
    print("{\"ok\":true,\"person\":\"\(person)\",\"samples\":\(idx[person]!.count)}")

case "identify":
    guard args.count == 3 else { fail("usage: face_id identify <image>") }
    let faces = faceFeaturePrints(loadImage(args[2]))
    let idx = loadIndex()
    var results: [[String: Any]] = []
    for (rect, print) in faces {
        var best: (person: String, dist: Float)? = nil
        for (person, samples) in idx {
            for b64 in samples {
                guard let enrolled = decode(b64) else { continue }
                var d: Float = .infinity
                try? print.computeDistance(&d, to: enrolled)
                if best == nil || d < best!.dist { best = (person, d) }
            }
        }
        let match = (best != nil && best!.dist <= MATCH_THRESHOLD) ? best!.person : "unknown"
        results.append(["person": match,
                        "distance": best == nil ? -1 : Double(best!.dist),
                        "box": ["x": Int(rect.minX), "y": Int(rect.minY), "w": Int(rect.width), "h": Int(rect.height)]])
    }
    let out = try! JSONSerialization.data(withJSONObject: ["faces": results])
    print(String(data: out, encoding: .utf8)!)

case "list":
    let idx = loadIndex()
    let out = idx.mapValues { $0.count }
    let data = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
    print(String(data: data, encoding: .utf8)!)

default:
    fail("unknown command \(args[1])")
}
