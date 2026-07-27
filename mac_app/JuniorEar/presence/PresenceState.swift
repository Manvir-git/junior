import Foundation
import SwiftUI

// MARK: - Modes

/// Everything Junior can be. `wake` is the 400ms "I heard you" flash, not a resting state.
enum Mode: String, CaseIterable {
    case idle, wake, listening, thinking, working, speaking, result, asking, error, muted, offline
}

/// The particle field implements only four moods; every mode maps onto one of them.
enum FieldMood: String { case idle, listening, thinking, error }

extension Mode {
    var field: FieldMood {
        switch self {
        case .wake, .listening:               return .listening
        case .thinking, .speaking, .working:  return .thinking
        case .error:                          return .error
        default:                              return .idle
        }
    }

    /// Solar palette. Gold on dark, amber/bronze on light — same hue, different value, so the star
    /// keeps its weight on a bright wall instead of disappearing.
    func accent(onLight: Bool) -> NSColor {
        let hex: String
        if onLight {
            switch self {
            case .wake, .listening, .speaking: hex = "#7d4d06"
            case .idle, .thinking:             hex = "#8a5a12"
            case .working:                     hex = "#0e6f8c"
            case .result:                      hex = "#1c7f45"
            case .asking:                      hex = "#6b5a3c"
            case .error:                       hex = "#b3241d"
            case .muted, .offline:             hex = "#6f6f7b"
            }
        } else {
            switch self {
            case .wake, .listening, .speaking: hex = "#ffd75e"
            case .idle, .thinking:             hex = "#f6c95f"
            case .working:                     hex = "#6bd6f2"
            case .result:                      hex = "#66de8f"
            case .asking:                      hex = "#efe7d6"
            case .error:                       hex = "#f7554e"
            case .muted, .offline:             hex = "#878794"
            }
        }
        return NSColor(hex: hex)
    }
}

// MARK: - Surfaces

/// Word-by-word caption. `shown` lets the brain stream a partial transcript.
struct Caption: Equatable {
    var words: [String]
    var shown: Int
    var done: Bool

    var text: String { words.prefix(shown).joined(separator: " ") }

    init(_ text: String, final: Bool = false) {
        words = text.split(whereSeparator: \.isWhitespace).map(String.init)
        shown = words.count
        done = final
    }
}

/// Receipt card — what Junior just did, or a question that needs your call.
struct Card: Equatable {
    var eyebrow: String = ""
    var title: String = ""
    var sub: String = ""
    var meta: String = ""
    var choices: [String] = []
    /// Seconds on screen; nil means it waits for you.
    var life: TimeInterval? = 6
    var mode: Mode = .result
}

/// A real answer with figures — pinned until dismissed or its life runs out.
struct Answer: Equatable {
    struct Row: Equatable { var name: String; var amount: String; var percent: Double }
    var eyebrow: String = ""
    var meta: String = ""
    var figure: String = ""
    var body: String = ""
    var rows: [Row] = []
    var life: TimeInterval? = 11
}

struct TaskRow: Equatable, Identifiable {
    let id = UUID()
    var name: String
    /// nil = indeterminate.
    var percent: Double?
    var color: NSColor

    static let palette = ["#e4b45a", "#6bd6f2", "#66de8f", "#c9a0ff"].map(NSColor.init(hex:))
}

/// Something Junior is pointing at, in screen coordinates, discovered via the accessibility API.
struct AXTarget: Equatable {
    var rect: CGRect
    var label: String = ""
    var sub: String = ""
}

struct MediaItem: Equatable, Identifiable {
    let id = UUID()
    var image: NSImage?
    var caption: String = ""
    /// Shown until `image` arrives, so a slow fetch never leaves a hole in the carousel.
    var gradient: [NSColor] = [NSColor(hex: "#1c2333"), NSColor(hex: "#0e1420")]
}

struct MediaSet: Equatable {
    enum Kind: String { case images, video }
    var kind: Kind
    var items: [MediaItem] = []
    var index: Int = 0
    var zoomed: Bool = false
    /// Advances on its own until the user touches it or opens the lightbox.
    var autoAdvance = true

    var current: MediaItem? { items.indices.contains(index) ? items[index] : nil }

    static let advanceInterval: TimeInterval = 2.4
}

/// A notification Junior surfaced for you, rather than one you went looking for.
struct Notice: Equatable, Identifiable {
    let id = UUID()
    var app: String = ""
    var title: String = ""
    var body: String = ""
    var life: TimeInterval? = 5
}

/// One line of the conversation log.
struct Utterance: Equatable, Identifiable {
    let id = UUID()
    var heard: String
    var said: String
    var at: Date
}

/// Something Junior remembers you doing, offered back when you ask.
struct Memory: Equatable, Identifiable {
    let id = UUID()
    var title: String
    var sub: String = ""
    var when: String = ""
}

// MARK: - Layers
//
// Every draggable surface. The user moves one and Junior remembers where they put it, per layer,
// across launches — so the layout becomes theirs rather than ours.

enum LayerKey: String, CaseIterable, Codable {
    case caption, card, answer, tasks, media, recall, transcript, trace, notice

    /// Order in the column beside the orb, top to bottom.
    static let stack: [LayerKey] = [.notice, .card, .answer, .recall, .transcript, .trace, .tasks]
}

enum LayoutStore {
    static let key = "junior.layout"

    static func load() -> [LayerKey: CGPoint] {
        guard let raw = UserDefaults.standard.dictionary(forKey: key) as? [String: [CGFloat]] else { return [:] }
        return raw.reduce(into: [:]) { out, pair in
            guard let k = LayerKey(rawValue: pair.key), pair.value.count == 2 else { return }
            out[k] = CGPoint(x: pair.value[0], y: pair.value[1])
        }
    }

    static func save(_ layout: [LayerKey: CGPoint]) {
        let raw = layout.reduce(into: [String: [CGFloat]]()) { out, pair in
            out[pair.key.rawValue] = [pair.value.x, pair.value.y]
        }
        UserDefaults.standard.set(raw, forKey: key)
    }
}

// MARK: - Appearance
//
// The only settings that are the user's. Everything else is the brain's.

struct Appearance: Codable, Equatable {
    var boxed = false
    var glass = true
    var rings = true
    /// 0…100
    var motion: Double = 40
    var orbScale: Double = 1
    /// "auto" | "light" | "dark"
    var ink = "auto"
    /// "sheet" | "solid"
    var material = "sheet"

    static let storageKey = "junior.appearance"

    static func load() -> Appearance {
        guard let data = UserDefaults.standard.data(forKey: storageKey),
              let a = try? JSONDecoder().decode(Appearance.self, from: data) else { return Appearance() }
        return a
    }

    func save() {
        if let data = try? JSONEncoder().encode(self) {
            UserDefaults.standard.set(data, forKey: Appearance.storageKey)
        }
    }
}

// MARK: - Model

/// Everything on screen, and the ephemerality rule that governs it.
///
/// Junior is not a dock icon. The orb exists while something is live and goes away 1.6s after the
/// last thing clears — and "goes away" means *off*: the render loop stops, the backdrop probe stops,
/// every pending timer is cut. The native wake word keeps listening; this layer costs nothing.
@MainActor
final class PresenceModel: ObservableObject {

    @Published var mode: Mode = .idle
    @Published var awake = false
    @Published var progress: Double = 0

    @Published var caption: Caption?
    @Published var card: Card?
    @Published var answer: Answer?
    @Published var tasks: [TaskRow] = []
    @Published var ax: AXTarget?
    @Published var ghost: CGPoint?
    @Published var media: MediaSet?

    @Published var notice: Notice?
    @Published var recall = false
    @Published var memories: [Memory] = []
    @Published var transcript = false
    @Published var log: [Utterance] = []
    /// Junior answers quietly — no voice, caption only. Survives a turn ending.
    @Published var whisper = false
    /// A pinned answer outlives its life timer and its turn.
    @Published var pinned = false
    @Published var compose: String?
    /// Trace chips, shown only when `dev` is on.
    @Published var dev = false
    @Published var trace: [String: String] = [:]

    /// Where the user dragged each layer. Empty means "use the stack".
    @Published var layout: [LayerKey: CGPoint] = LayoutStore.load()

    @Published var appearance = Appearance.load()

    /// Live mic level while listening, TTS level while speaking. Drives the heart's breath.
    @Published var level: Double = 0

    /// Fires when the layer should go fully dormant (stop the render loop, stop probing).
    var onSleep: (() -> Void)?
    /// Fires when the layer should spin back up.
    var onWaken: (() -> Void)?
    /// Everything the layer emits back out to the brain.
    var onEvent: ((String, [String: Any]) -> Void)?

    private var recedeTask: Task<Void, Never>?
    private var scheduled: [Task<Void, Never>] = []

    static let recedeDelay: TimeInterval = 1.6

    // MARK: Ephemerality

    var isBusy: Bool {
        mode != .idle || caption != nil || card != nil || answer != nil || media != nil
            || notice != nil || ax != nil || ghost != nil || recall || transcript || whisper
            || compose != nil || !tasks.isEmpty || pinned
    }

    // MARK: Layout

    /// Remember where the user put a layer.
    func place(_ key: LayerKey, at point: CGPoint) {
        layout[key] = point
        LayoutStore.save(layout)
    }

    /// Back to the stack beside the orb.
    func resetLayout() {
        layout = [:]
        LayoutStore.save(layout)
    }

    /// Call after every mutation. Keeps the orb up while anything is live, schedules the recede when
    /// nothing is.
    func settle() {
        if isBusy {
            recedeTask?.cancel(); recedeTask = nil
            if !awake { waken() }
            return
        }
        guard awake, recedeTask == nil else { return }
        recedeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Self.recedeDelay * 1_000_000_000))
            guard !Task.isCancelled, let self, !self.isBusy else { return }
            self.recedeTask = nil
            self.awake = false
            self.pinned = false
            self.sleep()
        }
    }

    /// Any brain call or user gesture rouses the layer first.
    func rouse() {
        recedeTask?.cancel(); recedeTask = nil
        if !awake { waken() }
    }

    func waken() {
        awake = true
        onWaken?()
        emit("awake")
    }

    func sleep() {
        cancelScheduled()
        recedeTask?.cancel(); recedeTask = nil
        level = 0
        onSleep?()
        emit("dormant")
    }

    // MARK: Scheduling

    /// Deferred work that dies the moment Junior does — no orphaned timers firing into a dormant layer.
    func at(_ delay: TimeInterval, _ work: @escaping () -> Void) {
        let t = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            work()
            self?.settle()
        }
        scheduled.append(t)
    }

    func cancelScheduled() {
        scheduled.forEach { $0.cancel() }
        scheduled.removeAll()
    }

    /// Wipe every surface but keep the orb up — used between turns.
    /// A pinned answer and whisper mode both survive on purpose: the user asked for them to persist.
    func clearSurfaces() {
        cancelScheduled()
        caption = nil; card = nil; media = nil; notice = nil
        ax = nil; ghost = nil
        recall = false; compose = nil
        progress = 0
        if !pinned { answer = nil }
    }

    func emit(_ name: String, _ detail: [String: Any] = [:]) {
        onEvent?(name, detail)
    }
}

// MARK: - Hex

extension NSColor {
    convenience init(hex: String) {
        var s = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        let n = UInt32(s, radix: 16) ?? 0
        self.init(srgbRed: CGFloat((n >> 16) & 255) / 255,
                  green:   CGFloat((n >> 8) & 255) / 255,
                  blue:    CGFloat(n & 255) / 255,
                  alpha: 1)
    }

    /// 0…255 components, the form the renderer and contrast solver work in.
    var rgb255: [CGFloat] {
        let c = usingColorSpace(.sRGB) ?? self
        return [c.redComponent * 255, c.greenComponent * 255, c.blueComponent * 255]
    }
}
