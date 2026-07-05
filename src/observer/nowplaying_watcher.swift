// Event-driven NowPlaying watcher using MRMediaRemote private framework.
// Listens for kMRMediaRemoteNowPlayingInfoDidChangeNotification via
// DistributedNotificationCenter — fires only when track/playback changes.
// Emits a JSON line to ~/.junior/nowplaying_events.jsonl on each change.
// Runs standalone so it has its own GUI session (required for MRMediaRemote).

import Foundation
import AppKit

// ── Load MediaRemote ──────────────────────────────────────────────────────────

private let mrPath = "/System/Library/PrivateFrameworks/MediaRemote.framework"
guard let mrBundle = CFBundleCreate(kCFAllocatorDefault, NSURL(fileURLWithPath: mrPath)) else {
    fputs("[nowplaying] MediaRemote.framework unavailable\n", stderr)
    exit(1)
}

private typealias RegisterFn = @convention(c) (DispatchQueue) -> Void
private typealias GetInfoFn  = @convention(c) (DispatchQueue, @escaping ([String: Any]) -> Void) -> Void

private func load<T>(_ sym: String) -> T? {
    guard let ptr = CFBundleGetFunctionPointerForName(mrBundle, sym as CFString) else { return nil }
    return unsafeBitCast(ptr, to: T.self)
}

private let mrRegister: RegisterFn? = load("MRMediaRemoteRegisterForNowPlayingNotifications")
private let mrGetInfo:  GetInfoFn?  = load("MRMediaRemoteGetNowPlayingInfo")

guard mrRegister != nil, mrGetInfo != nil else {
    fputs("[nowplaying] MRMediaRemote functions not found\n", stderr)
    exit(1)
}

// ── Output file ───────────────────────────────────────────────────────────────

private let eventsFile: String = {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let dir  = home + "/.junior"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    return dir + "/nowplaying_events.jsonl"
}()

// ── Emit ──────────────────────────────────────────────────────────────────────

private var lastKey = ""

func fetchAndEmit() {
    mrGetInfo!(DispatchQueue.main) { info in
        guard !info.isEmpty else { return }

        let title    = info["kMRMediaRemoteNowPlayingInfoTitle"]        as? String ?? ""
        let artist   = info["kMRMediaRemoteNowPlayingInfoArtist"]       as? String ?? ""
        let album    = info["kMRMediaRemoteNowPlayingInfoAlbum"]        as? String
        let duration = info["kMRMediaRemoteNowPlayingInfoDuration"]     as? Double ?? 0
        let elapsed  = info["kMRMediaRemoteNowPlayingInfoElapsedTime"]  as? Double ?? 0
        let rate     = info["kMRMediaRemoteNowPlayingInfoPlaybackRate"] as? Double ?? 0

        if title.isEmpty { return }

        let key = "\(title)__\(artist)__\(rate > 0 ? "playing" : "paused")"
        if key == lastKey { return }
        lastKey = key

        var bundleId = ""
        if let clientData = info["kMRMediaRemoteNowPlayingInfoClientPropertiesData"] as? Data,
           let plist = (try? PropertyListSerialization.propertyList(from: clientData, options: [], format: nil)) as? [String: Any] {
            bundleId = plist["kMRMediaRemoteNowPlayingInfoClientBundleIdentifier"] as? String ?? ""
        }

        let source: String
        if bundleId == "com.apple.Music" || bundleId == "com.apple.iTunes" {
            source = "apple_music"
        } else if bundleId.lowercased().contains("spotify") {
            source = "spotify"
        } else if bundleId.lowercased().contains("chrome") || bundleId.contains("safari") {
            source = "youtube_music"
        } else {
            source = "other"
        }

        let event: [String: Any] = [
            "ts":        ISO8601DateFormatter().string(from: Date()),
            "title":     title,
            "artist":    artist,
            "album":     album as Any,
            "duration":  duration,
            "elapsed":   elapsed,
            "rate":      rate,
            "isPlaying": rate > 0,
            "bundleId":  bundleId,
            "source":    source,
        ]

        guard let data = try? JSONSerialization.data(withJSONObject: event),
              var line = String(data: data, encoding: .utf8) else { return }
        line += "\n"

        if let handle = FileHandle(forWritingAtPath: eventsFile) {
            handle.seekToEndOfFile()
            handle.write(line.data(using: .utf8)!)
            handle.closeFile()
        } else {
            try? line.write(toFile: eventsFile, atomically: false, encoding: .utf8)
        }

        fputs("[nowplaying] \(title) — \(artist) (\(rate > 0 ? "playing" : "paused")) [\(source)]\n", stderr)
    }
}

// ── Start: run loop first, then register ─────────────────────────────────────
// MRMediaRemote registration and DistributedNotificationCenter both require
// the run loop to be active. asyncAfter defers until after app.run() fires up.

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
    // Register with MRMediaRemote (required before GetNowPlayingInfo returns data)
    mrRegister!(DispatchQueue.main)

    // Event-driven: fire on every NowPlaying change
    let dnc = DistributedNotificationCenter.default()
    dnc.addObserver(forName: NSNotification.Name("kMRMediaRemoteNowPlayingInfoDidChangeNotification"),
                    object: nil, queue: .main) { _ in fetchAndEmit() }
    dnc.addObserver(forName: NSNotification.Name("kMRMediaRemoteNowPlayingApplicationIsPlayingDidChangeNotification"),
                    object: nil, queue: .main) { _ in fetchAndEmit() }
    dnc.addObserver(forName: NSNotification.Name("kMRMediaRemoteNowPlayingApplicationDidChangeNotification"),
                    object: nil, queue: .main) { _ in fetchAndEmit() }

    // Initial fetch + fallback poll every 30s (catches edge cases)
    fetchAndEmit()
    Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { _ in fetchAndEmit() }

    fputs("[nowplaying] registered for MRMediaRemote notifications\n", stderr)
}

fputs("[nowplaying] started — waiting for run loop\n", stderr)
app.run()
