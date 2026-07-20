// mirror.swift — long-lived macOS display capturer for the phone remote (Manvir: "the system is
// unusable", the old path spawned screencapture + sips EVERY frame ~209ms). This is ONE process:
// ScreenCaptureKit streams the main display, the GPU downscales to a target width, we JPEG-encode
// and write length-prefixed frames to stdout. Idle frames are skipped, so CPU falls to ~0 when the
// screen is static. ~10-30x less load than the spawn approach.
//
// Build:  swiftc -O mirror.swift -o mirror -framework ScreenCaptureKit -framework CoreMedia \
//              -framework CoreVideo -framework CoreGraphics -framework ImageIO -framework Foundation
//         codesign --force --sign - mirror   # ad-hoc sign so the Screen-Recording grant sticks
// Run:    ./mirror --width 1400 --fps 12 --quality 0.6
// Emits on stdout, repeatedly: [4-byte big-endian UInt32 length][JPEG bytes]. Logs go to stderr.

import Foundation
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

@inline(__always) func logErr(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }

func argValue(_ name: String, _ def: Double) -> Double {
    let a = CommandLine.arguments
    if let i = a.firstIndex(of: name), i + 1 < a.count, let v = Double(a[i + 1]) { return v }
    return def
}
let targetWidth = Int(argValue("--width", 1400))
let fps         = max(1, Int(argValue("--fps", 12)))
let quality     = min(max(argValue("--quality", 0.6), 0.1), 1.0)

final class Mirror: NSObject, SCStreamOutput, SCStreamDelegate {
    private var stream: SCStream?
    private let sampleQueue = DispatchQueue(label: "mirror.samples", qos: .userInitiated)
    private let out = FileHandle.standardOutput
    private var lastJpeg: Data?          // last encoded frame, for the idle keepalive
    private var lastEmit = Date()

    func start() {
        if !CGPreflightScreenCaptureAccess() {
            logErr("mirror: requesting Screen Recording permission…")
            if !CGRequestScreenCaptureAccess() {
                logErr("mirror: Screen Recording permission denied. Grant it in System Settings ▸ Privacy & Security ▸ Screen Recording, then rerun.")
                exit(2)
            }
        }
        Task { await self.configureAndRun() }
    }

    private func configureAndRun() async {
        do {
            let content = try await SCShareableContent.current
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                logErr("mirror: no displays found"); exit(3)
            }
            let aspect = Double(display.height) / Double(display.width)
            let w = targetWidth
            let h = max(2, Int((Double(w) * aspect).rounded()) & ~1)   // even height, exact aspect

            let filter = SCContentFilter(display: display, excludingWindows: [])
            let cfg = SCStreamConfiguration()
            cfg.width  = w
            cfg.height = h
            cfg.scalesToFit = true
            cfg.captureResolution = .best                  // full-res render then GPU-downscale → crisp text
            cfg.pixelFormat = kCVPixelFormatType_32BGRA
            cfg.colorSpaceName = CGColorSpace.sRGB         // SDR sRGB (correct on HDR/EDR panels)
            cfg.showsCursor = false                        // target-lock: the phone draws the reticle; don't bake a 2nd stale OS cursor into frames
            cfg.queueDepth = 4
            cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))

            let s = SCStream(filter: filter, configuration: cfg, delegate: self)
            try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: sampleQueue)
            try await s.startCapture()
            self.stream = s
            // Geometry is logged to stderr; stdout carries ONLY length-prefixed binary JPEG frames (no header).
            logErr("mirror: streaming \(w)x\(h) @ \(fps)fps q=\(quality) display=\(display.displayID) pts=\(display.width)x\(display.height)")
        } catch {
            logErr("mirror: setup failed: \(error)"); exit(4)
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, CMSampleBufferIsValid(sampleBuffer) else { return }
        if let atts = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let raw = atts.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw), status != .complete {
            // Idle/blank: don't re-encode, but KEEPALIVE — re-emit the last frame if the pipe's gone
            // quiet, so Node knows we're alive and its stall-watchdog doesn't false-trip on a static screen.
            if let last = lastJpeg, Date().timeIntervalSince(lastEmit) > 1.3 { writeFrame(last) }
            return
        }
        guard let pb = sampleBuffer.imageBuffer, let cg = Self.cgImage(from: pb), let jpeg = Self.encodeJPEG(cg, quality: quality) else { return }
        lastJpeg = jpeg
        writeFrame(jpeg)
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) { logErr("mirror: stream stopped: \(error)"); exit(5) }

    // GRACEFUL shutdown — call stopCapture() so ScreenCaptureKit releases the session and macOS clears
    // the recording indicator (the purple dot). SIGKILL'ing us instead left the dot stuck even after
    // the process was gone. Fallback-exit guards against stopCapture's completion never firing.
    func shutdown() {
        if let s = stream {
            s.stopCapture { _ in exit(0) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) { exit(0) }
        } else { exit(0) }
    }

    private static func cgImage(from pb: CVPixelBuffer) -> CGImage? {
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
        let width = CVPixelBufferGetWidth(pb), height = CVPixelBufferGetHeight(pb), bpr = CVPixelBufferGetBytesPerRow(pb)
        let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        guard let ctx = CGContext(data: base, width: width, height: height, bitsPerComponent: 8, bytesPerRow: bpr, space: cs, bitmapInfo: bitmapInfo) else { return nil }
        return ctx.makeImage()
    }
    private static func encodeJPEG(_ image: CGImage, quality: Double) -> Data? {
        let data = CFDataCreateMutable(nil, 0)!
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }
    private func writeFrame(_ jpeg: Data) {
        lastEmit = Date()
        var len = UInt32(jpeg.count).bigEndian
        var frame = Data(bytes: &len, count: 4); frame.append(jpeg)
        do { try out.write(contentsOf: frame) } catch { logErr("mirror: stdout closed, exiting"); exit(0) }
    }
}

signal(SIGPIPE, SIG_IGN)                              // a closed Node pipe must not SIGKILL us mid-write
signal(SIGTERM, SIG_IGN); signal(SIGINT, SIG_IGN)     // default-ignore; handled gracefully via dispatch sources
let mirror = Mirror()
// Parent-death watchdog: if Node/pm2 dies while the screen is STATIC (no frame write to notice the
// broken pipe), exit GRACEFULLY (releasing the ScreenCaptureKit session) within ~2s of reparenting.
let ppid0 = getppid()
DispatchQueue.global(qos: .background).async {
    while true { if getppid() != ppid0 { mirror.shutdown() }; Thread.sleep(forTimeInterval: 2) }
}
// Graceful shutdown on TERM/INT → stopCapture() releases the stream so macOS clears the purple dot.
let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main); termSrc.setEventHandler { mirror.shutdown() }; termSrc.resume()
let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main); intSrc.setEventHandler { mirror.shutdown() }; intSrc.resume()
mirror.start()
dispatchMain()
