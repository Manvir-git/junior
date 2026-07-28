import SwiftUI

// MARK: - Measurement
//
// The column beside the orb stacks layers by their MEASURED height, so a tall answer and a one-line
// caption can never collide. SwiftUI won't tell you a child's size directly, so each layer reports it
// up through a preference.

private struct LayerSizes: PreferenceKey {
    static var defaultValue: [LayerKey: CGSize] = [:]
    static func reduce(value: inout [LayerKey: CGSize], nextValue: () -> [LayerKey: CGSize]) {
        value.merge(nextValue()) { _, new in new }
    }
}

private extension View {
    func measure(_ key: LayerKey) -> some View {
        background(
            GeometryReader { geo in
                Color.clear.preference(key: LayerSizes.self, value: [key: geo.size])
            }
        )
    }
}

// MARK: - Layer

/// One draggable surface in the column. Knows how to be picked up, and fades out of the orb's way.
private struct Layer<Content: View>: View {
    let key: LayerKey
    let origin: CGPoint
    let size: CGSize
    let orbCentre: CGPoint
    let orbSize: CGFloat
    @ObservedObject var model: PresenceModel
    @ViewBuilder var content: () -> Content

    @State private var drag: CGSize = .zero

    /// A panel sitting on top of the star hides it. Rather than push it away mid-turn, fade it —
    /// the star is what the user is looking at.
    private var overlapsOrb: Bool {
        let rect = CGRect(origin: CGPoint(x: origin.x + drag.width, y: origin.y + drag.height), size: size)
        let orb = CGRect(x: orbCentre.x - orbSize * 0.62, y: orbCentre.y - orbSize * 0.62,
                         width: orbSize * 1.24, height: orbSize * 1.24)
        return rect.intersects(orb)
    }

    var body: some View {
        content()
            .measure(key)
            .opacity(overlapsOrb ? 0.22 : 1)
            .animation(.easeOut(duration: 0.18), value: overlapsOrb)
            .offset(x: origin.x + drag.width, y: origin.y + drag.height)
            .gesture(
                DragGesture(minimumDistance: 3)
                    .onChanged { drag = $0.translation }
                    .onEnded { g in
                        model.place(key, at: CGPoint(x: origin.x + g.translation.width,
                                                     y: origin.y + g.translation.height))
                        drag = .zero
                    }
            )
            .help("Drag to move — Junior remembers")
    }
}

// MARK: - Column

/// The stack of surfaces beside the orb.
///
/// It flips to whichever side of the screen has room, stacks by measured height, clamps so nothing
/// runs off the bottom, and honours any layer the user has dragged somewhere else.
struct LayerColumn: View {

    @ObservedObject var model: PresenceModel
    let junior: Junior
    let bounds: CGSize
    let orbCentre: CGPoint
    let orbSize: CGFloat
    var palette: Palette = .dark

    @State private var sizes: [LayerKey: CGSize] = [:]

    private let gap: CGFloat = 12

    /// Layers that currently have something to show, in stack order.
    private var live: [LayerKey] {
        LayerKey.stack.filter { key in
            switch key {
            case .notice:     return model.notice != nil
            case .card:       return model.card != nil
            case .answer:     return model.answer != nil
            case .recall:     return model.recall
            case .transcript: return model.transcript
            case .trace:      return model.dev && !model.trace.isEmpty
            case .tasks:      return !model.tasks.isEmpty
            default:          return false
            }
        }
    }

    /// Top-left origin for each live layer.
    private func origins() -> [LayerKey: CGPoint] {
        let toLeft = orbCentre.x > bounds.width / 2
        let edge = orbSize / 2 + 22
        var y = orbCentre.y - orbSize / 2
        var out: [LayerKey: CGPoint] = [:]

        for key in live {
            let size = sizes[key] ?? CGSize(width: 300, height: 96)
            if let saved = model.layout[key] {
                out[key] = saved
                continue
            }
            let x = toLeft ? orbCentre.x - edge - size.width : orbCentre.x + edge
            // Clamp so a tall stack rides up instead of falling off the bottom.
            let maxY = bounds.height - size.height - 24
            out[key] = CGPoint(x: min(max(20, x), bounds.width - size.width - 20),
                               y: min(max(24, y), max(24, maxY)))
            y += size.height + gap
        }
        return out
    }

    var body: some View {
        let places = origins()

        ZStack(alignment: .topLeading) {
            ForEach(live, id: \.self) { key in
                let origin = places[key] ?? .zero
                let size = sizes[key] ?? .zero
                Layer(key: key, origin: origin, size: size,
                      orbCentre: orbCentre, orbSize: orbSize, model: model) {
                    content(for: key)
                }
            }
        }
        .onPreferenceChange(LayerSizes.self) { sizes = $0 }
    }

    @ViewBuilder
    private func content(for key: LayerKey) -> some View {
        switch key {
        case .notice:
            if let n = model.notice {
                NoticeView(notice: n, palette: palette) {
                    model.notice = nil
                    model.settle()
                }
            }
        case .card:
            if let c = model.card {
                CardView(card: c, palette: palette, onChoice: { choice in
                    junior.emit("choice", ["choice": choice])
                    model.card = nil
                    model.settle()
                }, onDismiss: {
                    junior.emit("dismissed")
                    model.card = nil
                    model.settle()
                })
            }
        case .answer:
            if let a = model.answer {
                AnswerView(answer: a, palette: palette,
                           pinned: model.pinned,
                           onPin: {
                               model.pinned.toggle()
                               junior.emit("pin", ["pinned": model.pinned])
                               model.settle()
                           })
            }
        case .recall:
            RecallView(memories: model.memories, palette: palette) { memory in
                junior.emit("recall", ["title": memory.title])
                model.recall = false
                model.settle()
            }
        case .transcript:
            TranscriptView(log: model.log, palette: palette) {
                model.transcript = false
                model.settle()
            }
        case .trace:
            TraceView(values: model.trace, palette: palette)
        case .tasks:
            TaskListView(tasks: model.tasks, palette: palette)
        default:
            EmptyView()
        }
    }
}
