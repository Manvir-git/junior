import AppKit

/// The brain's entire surface onto the presence layer — the Swift equivalent of `window.junior.*`.
///
/// Nothing here is user chrome. This is the *only* way the layer is told what to do: the brain calls
/// in, the layer renders, and user gestures come straight back out through `on(_:)`. There is
/// deliberately no scene or state picker — Junior decides what is on screen, not the user.
///
/// Every call rouses the layer first, so the brain never has to think about whether the orb is up.
@MainActor
final class Junior {

    static let version = "2.0"

    private let model: PresenceModel
    private var listeners: [String: [([String: Any]) -> Void]] = [:]
    private var advanceTask: Task<Void, Never>?

    init(model: PresenceModel) {
        self.model = model
        model.onEvent = { [weak self] name, detail in self?.deliver(name, detail) }
        deliver("ready", ["version": Junior.version])
    }

    // MARK: Plumbing

    /// Rouse, mutate, then let the ephemerality rule re-evaluate.
    private func perform(_ body: () -> Void) {
        model.rouse()
        body()
        model.settle()
    }

    private func deliver(_ name: String, _ detail: [String: Any]) {
        listeners[name]?.forEach { $0(detail) }
        listeners["*"]?.forEach { $0(detail.merging(["event": name]) { a, _ in a }) }
    }

    /// Subscribe to a layer event. Returns a cancel closure.
    /// Events: `ready`, `awake`, `dormant`, `dismissed`, `choice`, `tap`, `moved`, `compose`.
    @discardableResult
    func on(_ name: String, _ fn: @escaping ([String: Any]) -> Void) -> () -> Void {
        listeners[name, default: []].append(fn)
        let index = listeners[name]!.count - 1
        return { [weak self] in
            guard let self, var l = self.listeners[name], l.indices.contains(index) else { return }
            l.remove(at: index)
            self.listeners[name] = l
        }
    }

    /// Called by the layer's own views when the user does something.
    func emit(_ name: String, _ detail: [String: Any] = [:]) { deliver(name, detail) }

    // MARK: Voice turn

    /// Wake word fired. `confidence` lands in the trace panel when dev mode is on.
    func wake(confidence: Double? = nil) {
        perform {
            model.clearSurfaces()
            model.mode = .wake
            if let c = confidence { model.trace["wake"] = String(format: "%.2f", c) }
        }
    }

    func listen() { perform { model.mode = .listening } }

    /// Partial or final transcript. Call repeatedly as ASR streams; `final: true` on the last one.
    func hear(_ text: String, final: Bool = false) {
        perform {
            model.mode = .listening
            model.compose = nil
            model.caption = Caption(text, final: final)
        }
    }

    func think() { perform { model.mode = .thinking } }

    /// Long-running work. `progress` 0…1, or nil for indeterminate.
    func work(progress: Double? = nil) {
        perform {
            model.mode = .working
            if let p = progress { model.progress = p }
        }
    }

    /// Junior speaks. Drive `level` alongside this so the heart breathes with the voice.
    ///
    /// In whisper mode the caption still appears but the `say` event carries `silent: true` — the host
    /// should skip TTS rather than the layer pretending it spoke.
    func say(_ text: String, log: Bool = true, heard: String = "") {
        perform {
            model.mode = .speaking
            model.caption = text.isEmpty ? nil : Caption(text, final: true)
            if log, !text.isEmpty {
                model.log.append(Utterance(heard: heard, said: text, at: Date()))
            }
        }
        deliver("say", ["text": text, "silent": model.whisper])
    }

    /// Mic level while listening, TTS level while speaking. 0…1, push it every ~30ms.
    func level(_ v: Double) { model.level = max(0, min(1, v)) }

    // MARK: Surfaces

    /// Receipt — what Junior just did. Clears itself after `life` seconds.
    func card(_ c: Card) {
        perform {
            model.mode = c.mode
            model.caption = nil
            model.card = c
        }
        if let life = c.life {
            model.at(life) { [weak self] in
                guard let self, self.model.card == c else { return }
                self.model.card = nil
            }
        }
    }

    /// A real answer with figures. Clears after `life` unless the user pinned it.
    func answer(_ a: Answer) {
        perform {
            model.mode = .speaking
            model.caption = nil
            model.answer = a
        }
        if let life = a.life {
            model.at(life) { [weak self] in
                guard let self, self.model.answer == a, !self.model.pinned else { return }
                self.model.answer = nil
            }
        }
    }

    /// A question that needs the user's call. Stays until answered — no life.
    func ask(_ c: Card) {
        var q = c
        q.life = nil
        q.mode = .asking
        if q.choices.isEmpty { q.choices = ["Yes", "No"] }
        perform {
            model.mode = .asking
            model.caption = nil
            model.card = q
        }
    }

    func media(_ kind: MediaSet.Kind, items: [MediaItem]) {
        perform {
            model.clearSurfaces()
            model.media = MediaSet(kind: kind, items: items)
        }
        model.at(0.9) { [weak self] in self?.model.mode = .idle }
        startAutoAdvance()
    }

    /// Jump to an image. Any manual pick stops the carousel advancing on its own.
    func mediaGo(to index: Int) {
        guard var m = model.media, !m.items.isEmpty else { return }
        m.index = ((index % m.items.count) + m.items.count) % m.items.count
        m.autoAdvance = false
        perform { model.media = m }
        advanceTask?.cancel(); advanceTask = nil
    }

    func mediaStep(_ delta: Int) {
        guard let m = model.media else { return }
        mediaGo(to: m.index + delta)
    }

    func mediaZoom(_ on: Bool) {
        guard var m = model.media else { return }
        m.zoomed = on
        perform { model.media = m }
        if on { advanceTask?.cancel(); advanceTask = nil }
    }

    func closeMedia() {
        advanceTask?.cancel(); advanceTask = nil
        model.media = nil
        model.settle()
    }

    private func startAutoAdvance() {
        advanceTask?.cancel()
        advanceTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(MediaSet.advanceInterval * 1_000_000_000))
                guard !Task.isCancelled, let self,
                      var m = self.model.media, m.kind == .images, m.autoAdvance, !m.zoomed,
                      !m.items.isEmpty else { return }
                m.index = (m.index + 1) % m.items.count
                self.model.media = m
            }
        }
    }

    func tasks(_ list: [(name: String, percent: Double?)]) {
        perform {
            model.tasks = list.enumerated().map { i, t in
                TaskRow(name: t.name, percent: t.percent,
                        color: TaskRow.palette[i % TaskRow.palette.count])
            }
        }
    }

    /// Point at something on screen. `rect` is in screen coordinates — feed it straight from
    /// `AXUIElementCopyAttributeValue(… kAXPositionAttribute / kAXSizeAttribute)`.
    func point(at rect: CGRect, label: String = "", sub: String = "") {
        perform {
            model.mode = .speaking
            model.ax = AXTarget(rect: rect, label: label, sub: sub)
        }
    }

    /// Junior takes the action he was pointing at — ghost cursor, then a ripple at the target.
    func act(on target: CGRect? = nil) {
        let r = target ?? model.ax?.rect
        perform {
            guard let r else { return }
            model.ghost = CGPoint(x: r.midX, y: r.midY)
        }
        model.at(0.72) { [weak self] in self?.model.ghost = nil }
    }

    /// Offer back what Junior remembers.
    func recall(_ memories: [Memory]) {
        perform {
            model.memories = memories
            model.recall = true
        }
    }

    func closeRecall() { model.recall = false; model.settle() }

    func transcript(_ on: Bool = true) { perform { model.transcript = on } }

    /// Answer quietly — caption only, no voice. Persists across turns until turned off.
    func whisper(_ on: Bool = true) { perform { model.whisper = on } }

    /// A notification Junior chose to surface. Clears itself after `life`.
    func notify(_ n: Notice) {
        perform { model.notice = n }
        if let life = n.life {
            model.at(life) { [weak self] in
                guard let self, self.model.notice == n else { return }
                self.model.notice = nil
            }
        }
    }

    /// Keep the current answer on screen past its life.
    func pin(_ on: Bool = true) { perform { model.pinned = on } }

    /// Open the type-to-Junior bar, for when speaking aloud isn't an option.
    func compose(_ on: Bool = true) {
        perform { model.compose = on ? "" : nil }
    }

    /// The user submitted typed input. Treated exactly like a final ASR result.
    func submitCompose(_ text: String) {
        model.compose = nil
        deliver("compose", ["text": text])
        hear(text, final: true)
    }

    /// Escape steps back one level rather than nuking everything: lightbox → compose → dismiss.
    func escape() {
        if let m = model.media, m.zoomed { mediaZoom(false); return }
        if model.compose != nil { compose(false); return }
        dismiss()
    }

    /// Dev trace. Free-form key/value pairs, shown only when `model.dev` is on.
    func trace(_ values: [String: String]?) {
        guard let values else { model.trace = [:]; return }
        model.trace.merge(values) { _, new in new }
    }

    // MARK: Lifecycle

    func state(_ m: Mode) { perform { model.mode = m } }

    /// Back to resting — the orb stays up until the recede timer expires.
    func idle() {
        model.mode = .idle
        model.settle()
    }

    /// Everything off, now. The orb recedes immediately rather than after 1.6s.
    func dismiss() {
        advanceTask?.cancel(); advanceTask = nil
        model.pinned = false
        model.clearSurfaces()
        model.mode = .idle
        model.tasks = []
        model.transcript = false
        model.whisper = false
        model.recall = false
        model.media = nil
        model.trace = [:]
        model.awake = false
        model.sleep()
        deliver("dismissed", [:])
    }

    // MARK: Appearance
    //
    // The one part of the API that is *not* the brain's business — it mirrors the user's own
    // Appearance settings so the brain can honour a system-wide change (theme switch, reduce motion).

    func appearance(_ change: (inout Appearance) -> Void) {
        var a = model.appearance
        change(&a)
        a.save()
        model.appearance = a
    }
}
