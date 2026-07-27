import SwiftUI

// MARK: - Notice
//
// A notification Junior chose to surface. Reads as his voice, not the system's.

struct NoticeView: View {
    let notice: Notice
    var palette: Palette = .dark
    var onDismiss: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Eyebrow(text: notice.app, palette: palette)
                Spacer(minLength: 12)
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(palette.muted2)
                }
                .buttonStyle(.plain)
            }
            Text(notice.title)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(palette.ink)
            if !notice.body.isEmpty {
                Text(notice.body)
                    .font(.system(size: 12))
                    .foregroundStyle(palette.muted)
                    .lineSpacing(2)
            }
        }
        .frame(maxWidth: 300, alignment: .leading)
        .panelSheet()
    }
}

// MARK: - Recall
//
// What Junior remembers, offered back. Picking one is a command, not navigation.

struct RecallView: View {
    let memories: [Memory]
    var palette: Palette = .dark
    var onPick: (Memory) -> Void = { _ in }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Eyebrow(text: "Recall", palette: palette)
                .padding(.bottom, 6)

            if memories.isEmpty {
                Text("Nothing yet")
                    .font(.system(size: 12))
                    .foregroundStyle(palette.muted2)
                    .padding(.vertical, 4)
            }

            ForEach(memories) { memory in
                Button { onPick(memory) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(memory.title)
                                .font(.system(size: 12.5))
                                .foregroundStyle(palette.ink)
                            if !memory.sub.isEmpty {
                                Text(memory.sub)
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundStyle(palette.muted2)
                            }
                        }
                        Spacer(minLength: 12)
                        Text(memory.when)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(palette.muted2)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(HoverRow(palette: palette))
            }
        }
        .frame(maxWidth: 320, alignment: .leading)
        .panelSheet()
    }
}

struct HoverRow: ButtonStyle {
    var palette: Palette
    @State private var hover = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(palette.accent.opacity(hover ? 0.10 : 0))
                    .padding(.horizontal, -8))
            .onHover { hover = $0 }
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

// MARK: - Transcript
//
// The turn history, on demand. Monospace because it is a record, not prose.

struct TranscriptView: View {
    let log: [Utterance]
    var palette: Palette = .dark
    var onClose: () -> Void = {}

    private static let clock: DateFormatter = {
        let f = DateFormatter(); f.dateFormat = "HH:mm"; return f
    }()

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Eyebrow(text: "Transcript", palette: palette)
                Spacer(minLength: 16)
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(palette.muted2)
                }
                .buttonStyle(.plain)
            }
            .padding(.bottom, 8)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(log) { line in
                        VStack(alignment: .leading, spacing: 3) {
                            if !line.heard.isEmpty {
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text(Self.clock.string(from: line.at))
                                        .font(.system(size: 9.5, design: .monospaced))
                                        .foregroundStyle(palette.muted2)
                                    Text(line.heard)
                                        .font(.system(size: 12))
                                        .foregroundStyle(palette.muted)
                                }
                            }
                            Text(line.said)
                                .font(.system(size: 12.5))
                                .foregroundStyle(palette.ink)
                                .padding(.leading, line.heard.isEmpty ? 0 : 38)
                        }
                    }
                }
            }
            .frame(maxHeight: 260)
        }
        .frame(width: 330, alignment: .leading)
        .panelSheet()
    }
}

// MARK: - Trace
//
// Timings, when dev mode is on. Never shipped to a normal user.

struct TraceView: View {
    let values: [String: String]
    var palette: Palette = .dark

    var body: some View {
        HStack(spacing: 6) {
            ForEach(values.sorted(by: { $0.key < $1.key }), id: \.key) { k, v in
                HStack(spacing: 5) {
                    Text(k).foregroundStyle(palette.muted2)
                    Text(v).foregroundStyle(palette.accent)
                }
                .font(.system(size: 9.5, design: .monospaced))
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .overlay(Capsule().stroke(palette.hair, lineWidth: 0.5))
            }
        }
        .panelSheet()
    }
}

// MARK: - Whisper

/// Junior is answering quietly — caption only, no voice.
struct WhisperBadge: View {
    var palette: Palette = .dark

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "speaker.slash")
                .font(.system(size: 9))
            Text("whisper")
                .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                .tracking(0.8)
        }
        .foregroundStyle(palette.muted)
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .overlay(Capsule().stroke(palette.hair, lineWidth: 0.5))
    }
}

// MARK: - Compose

/// Typing to Junior when speaking aloud isn't an option.
struct ComposeBar: View {
    @Binding var text: String
    var palette: Palette = .dark
    var onSubmit: (String) -> Void = { _ in }
    var onCancel: () -> Void = {}

    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "chevron.right")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(palette.accent)

            TextField("Ask Junior", text: $text)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .foregroundStyle(palette.ink)
                .focused($focused)
                .onSubmit {
                    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !t.isEmpty else { return }
                    onSubmit(t)
                    text = ""
                }

            Button(action: onCancel) {
                Text("esc")
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundStyle(palette.muted2)
            }
            .buttonStyle(.plain)
        }
        .frame(width: 460)
        .panelSheet()
        .onAppear { focused = true }
    }
}

// MARK: - Media carousel
//
// Centre plus two neighbours, the rest folded behind. Scales with the set length — a ten-image album
// just makes the fold deeper.

struct MediaCarousel: View {
    let media: MediaSet
    var palette: Palette = .dark
    var onGo: (Int) -> Void = { _ in }
    var onZoom: () -> Void = {}
    var onClose: () -> Void = {}

    private let cardSize = CGSize(width: 268, height: 178)

    var body: some View {
        VStack(spacing: 14) {
            ZStack {
                ForEach(Array(media.items.enumerated()), id: \.element.id) { i, item in
                    let d = i - media.index
                    let depth = min(abs(d), 3)
                    MediaCard(item: item, size: cardSize, palette: palette)
                        .scaleEffect(1 - CGFloat(depth) * 0.08)
                        .offset(x: CGFloat(d) * 76, y: CGFloat(depth) * 8)
                        .opacity(depth >= 3 ? 0 : 1 - Double(depth) * 0.34)
                        .zIndex(Double(10 - depth))
                        .onTapGesture { d == 0 ? onZoom() : onGo(i) }
                }
            }
            .frame(width: cardSize.width + 152, height: cardSize.height + 24)

            HStack(spacing: 12) {
                HStack(spacing: 5) {
                    ForEach(media.items.indices, id: \.self) { i in
                        Circle()
                            .fill(i == media.index ? palette.accent : palette.muted2.opacity(0.4))
                            .frame(width: 4, height: 4)
                            .onTapGesture { onGo(i) }
                    }
                }
                Text("\(media.index + 1) / \(media.items.count)")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.muted2)
                Spacer(minLength: 8)
                Button("Close", action: onClose)
                    .buttonStyle(ChoiceButton(primary: false, palette: palette))
            }
            .frame(width: cardSize.width + 120)
        }
        .panelSheet()
    }
}

private struct MediaCard: View {
    let item: MediaItem
    let size: CGSize
    let palette: Palette

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            if let image = item.image {
                Image(nsImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fill)
            } else {
                LinearGradient(colors: item.gradient.map { Color(nsColor: $0) },
                               startPoint: .topLeading, endPoint: .bottomTrailing)
            }
            if !item.caption.isEmpty {
                Text(item.caption)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.92))
                    .shadow(color: .black.opacity(0.5), radius: 4, y: 1)
                    .padding(12)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(.white.opacity(0.10), lineWidth: 0.5))
        .shadow(color: .black.opacity(0.4), radius: 18, y: 8)
    }
}

// MARK: - Lightbox

/// One image, big. Escape or a click anywhere outside closes it.
struct MediaLightbox: View {
    let item: MediaItem
    var onClose: () -> Void = {}
    var onStep: (Int) -> Void = { _ in }

    var body: some View {
        ZStack {
            Rectangle()
                .fill(Color(nsColor: NSColor(srgbRed: 4/255, green: 3/255, blue: 10/255, alpha: 0.6)))
                .background(.ultraThinMaterial)
                .onTapGesture(perform: onClose)

            ZStack(alignment: .bottomLeading) {
                if let image = item.image {
                    Image(nsImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                } else {
                    LinearGradient(colors: item.gradient.map { Color(nsColor: $0) },
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                }
                if !item.caption.isEmpty {
                    Text(item.caption)
                        .font(.system(size: 11, design: .monospaced))
                        .tracking(0.5)
                        .foregroundStyle(.white.opacity(0.92))
                        .shadow(color: .black.opacity(0.5), radius: 5, y: 1)
                        .padding(18)
                }
            }
            .frame(maxWidth: 1040, maxHeight: .infinity)
            .padding(.vertical, 80)
            .clipShape(RoundedRectangle(cornerRadius: 18))
            .shadow(color: .black.opacity(0.5), radius: 40, y: 16)

            HStack {
                LightboxArrow(system: "chevron.left") { onStep(-1) }
                Spacer()
                LightboxArrow(system: "chevron.right") { onStep(1) }
            }
            .padding(.horizontal, 34)
        }
        .transition(.opacity)
    }
}

private struct LightboxArrow: View {
    let system: String
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Image(systemName: system)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white.opacity(hover ? 1 : 0.6))
                .frame(width: 38, height: 38)
                .background(Circle().fill(.black.opacity(hover ? 0.4 : 0.22)))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}
