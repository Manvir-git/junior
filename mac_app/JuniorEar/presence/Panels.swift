import SwiftUI

// MARK: - Palette
//
// The two inks, mirroring the `K` map in the reference layer. Gold on dark, amber on light — the
// contrast solver decides which one a given surface uses.

struct Palette {
    var ink: Color
    var muted: Color
    var muted2: Color
    var accent: Color
    var hair: Color

    static let dark = Palette(
        ink: Color(nsColor: NSColor(hex: "#f5f4f9")),
        muted: Color(nsColor: NSColor(hex: "#adacb8")),
        muted2: Color(nsColor: NSColor(hex: "#878794")),
        accent: Color(nsColor: NSColor(hex: "#e4b45a")),
        hair: Color.white.opacity(0.10))

    static let light = Palette(
        ink: Color(nsColor: NSColor(hex: "#171922")),
        muted: Color(nsColor: NSColor(hex: "#3d414c")),
        muted2: Color(nsColor: NSColor(hex: "#5c5f6b")),
        accent: Color(nsColor: NSColor(hex: "#a16207")),
        hair: Color.black.opacity(0.10))
}

/// Monospace all-caps label above every panel.
struct Eyebrow: View {
    let text: String
    var palette: Palette = .dark

    var body: some View {
        Text(text.uppercased())
            .font(.system(size: 9, weight: .medium, design: .monospaced))
            .tracking(1.4)
            .foregroundStyle(palette.accent)
    }
}

// MARK: - Caption
//
// What was heard, or what Junior is saying. No container of its own — the sheet is the container.

struct CaptionView: View {
    let caption: Caption
    var palette: Palette = .dark

    var body: some View {
        Text(caption.text)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(palette.ink)
            .opacity(caption.done ? 1 : 0.72)
            .multilineTextAlignment(.center)
            .lineSpacing(3)
            .frame(maxWidth: 620)
            .panelSheet()
    }
}

// MARK: - Card
//
// The receipt: what Junior just did, or a question with choices.

struct CardView: View {
    let card: Card
    var palette: Palette = .dark
    var onChoice: (String) -> Void = { _ in }
    var onDismiss: () -> Void = { }

    private var dismissable: Bool { card.choices.isEmpty }   // a question waits for a choice, not a dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Eyebrow(text: card.eyebrow, palette: palette)
                Spacer(minLength: 12)
                if !card.meta.isEmpty {
                    Text(card.meta)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(palette.muted2)
                }
                if dismissable {
                    Button(action: onDismiss) {
                        Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
                            .foregroundStyle(palette.muted2)
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss")
                }
            }

            Text(card.title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(palette.ink)

            if !card.sub.isEmpty {
                Text(card.sub)
                    .font(.system(size: 12.5))
                    .foregroundStyle(palette.muted)
                    .lineSpacing(2)
            }

            if !card.choices.isEmpty {
                HStack(spacing: 8) {
                    ForEach(Array(card.choices.enumerated()), id: \.offset) { i, choice in
                        Button(choice) { onChoice(choice) }
                            .buttonStyle(ChoiceButton(primary: i == 0, palette: palette))
                    }
                }
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: 320, alignment: .leading)
        .panelSheet()
        .contentShape(Rectangle())
        .onTapGesture { if dismissable { onDismiss() } }   // tap anywhere to dismiss a display card
    }
}

struct ChoiceButton: ButtonStyle {
    var primary: Bool
    var palette: Palette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(primary ? palette.accent : palette.muted)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(
                Capsule().stroke(primary ? palette.accent.opacity(0.4) : palette.hair, lineWidth: 0.5))
            .opacity(configuration.isPressed ? 0.6 : 1)
            .contentShape(Capsule())
    }
}

// MARK: - Answer
//
// A real answer with a figure and a breakdown. Stays put; drag to move, Junior remembers.

struct AnswerView: View {
    let answer: Answer
    var palette: Palette = .dark
    var pinned: Bool = false
    var onPin: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Eyebrow(text: answer.eyebrow, palette: palette)
                Spacer(minLength: 12)
                Text(answer.meta)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(palette.muted2)
                // Pinning is how an answer outlives its turn — the one surface the user keeps.
                Button(action: onPin) {
                    Image(systemName: pinned ? "pin.fill" : "pin")
                        .font(.system(size: 9))
                        .foregroundStyle(pinned ? palette.accent : palette.muted2)
                }
                .buttonStyle(.plain)
                .help(pinned ? "Unpin" : "Keep this on screen")
            }

            Text(answer.figure)
                .font(.system(size: 34, weight: .semibold))
                .tracking(-0.8)
                .foregroundStyle(palette.ink)

            if !answer.body.isEmpty {
                Text(answer.body)
                    .font(.system(size: 12.5))
                    .foregroundStyle(palette.muted)
            }

            if !answer.rows.isEmpty {
                VStack(spacing: 7) {
                    ForEach(Array(answer.rows.enumerated()), id: \.offset) { _, row in
                        AnswerRow(row: row, palette: palette)
                    }
                }
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: 340, alignment: .leading)
        .panelSheet()
    }
}

private struct AnswerRow: View {
    let row: Answer.Row
    let palette: Palette

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(row.name)
                    .font(.system(size: 12))
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 10)
                Text(row.amount)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(palette.muted)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(palette.hair)
                    Capsule().fill(palette.accent.opacity(0.75))
                        .frame(width: geo.size.width * max(0, min(1, row.percent / 100)))
                }
            }
            .frame(height: 2)
        }
    }
}

// MARK: - Tasks
//
// What Junior is doing in the background. Rides beside the orb.

struct TaskListView: View {
    let tasks: [TaskRow]
    var palette: Palette = .dark

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(tasks) { task in
                HStack(spacing: 9) {
                    ProgressDot(percent: task.percent, color: Color(nsColor: task.color))
                    Text(task.name)
                        .font(.system(size: 11.5))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    if let p = task.percent {
                        Text("\(Int(p))%")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(palette.muted2)
                    }
                }
                .frame(height: 24)
            }
        }
        .frame(maxWidth: 260, alignment: .leading)
        .panelSheet()
    }
}

private struct ProgressDot: View {
    let percent: Double?
    let color: Color
    @State private var spin = false

    var body: some View {
        ZStack {
            Circle().stroke(color.opacity(0.22), lineWidth: 2)
            if let p = percent {
                Circle()
                    .trim(from: 0, to: max(0.02, min(1, p / 100)))
                    .stroke(color, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            } else {
                // Indeterminate: a short arc turning forever.
                Circle()
                    .trim(from: 0, to: 0.24)
                    .stroke(color, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(spin ? 360 : 0))
                    .animation(.linear(duration: 1.1).repeatForever(autoreverses: false), value: spin)
                    .onAppear { spin = true }
            }
        }
        .frame(width: 12, height: 12)
    }
}

// MARK: - Pointer
//
// Junior indicating a real UI element in another app: a hairline box and a label.

struct AXPointerView: View {
    let target: AXTarget
    var palette: Palette = .dark

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            RoundedRectangle(cornerRadius: 4)
                .stroke(palette.accent, lineWidth: 1)
                .background(RoundedRectangle(cornerRadius: 4).fill(palette.accent.opacity(0.08)))
                .frame(width: target.rect.width, height: target.rect.height)

            if !target.label.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text(target.label)
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(palette.ink)
                    if !target.sub.isEmpty {
                        Text(target.sub)
                            .font(.system(size: 9.5, design: .monospaced))
                            .foregroundStyle(palette.muted2)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .panelSheet()
            }
        }
        .allowsHitTesting(false)
    }
}

// MARK: - Composition
//
// The whole layer. Nothing here is chrome the user summons — every surface is present because the
// brain put it there, and the orb is on screen because something is live.

struct PresenceView: View {
    @ObservedObject var model: PresenceModel
    let junior: Junior

    @State private var composeText = ""

    private var palette: Palette {
        model.appearance.ink == "light" ? .light : .dark
    }

    private var orbSize: CGFloat { 96 * model.appearance.orbScale }

    var body: some View {
        GeometryReader { geo in
            let centre = orbCentre(in: geo.size)

            ZStack(alignment: .topLeading) {
                Color.clear

                if model.awake {
                    JuniorOrb(size: orbSize,
                              mode: model.mode,
                              level: model.level,
                              running: model.awake,
                              ink: inkSetting)
                        .position(centre)
                        .transition(.opacity.combined(with: .scale(scale: 0.86)))

                    // The orb visual is non-interactive by design; THIS transparent disc over it is the
                    // tap target → tap to talk (the "beta" behaviour). Without it, clicking the orb did
                    // nothing because nothing ever emitted "tap".
                    Circle()
                        .fill(Color.white.opacity(0.001))
                        .frame(width: orbSize * 1.1, height: orbSize * 1.1)
                        .contentShape(Circle())
                        .position(centre)
                        .onTapGesture { junior.emit("tap") }

                    // Everything that stacks and can be dragged.
                    LayerColumn(model: model, junior: junior,
                                bounds: geo.size, orbCentre: centre,
                                orbSize: orbSize, palette: palette)

                    // The caption rides bottom-centre, on its own: it is the voice, not a panel.
                    if let caption = model.caption, model.compose == nil {
                        CaptionView(caption: caption, palette: palette)
                            .position(x: geo.size.width / 2, y: geo.size.height - 96)
                            .transition(.opacity)
                    }

                    if model.whisper {
                        WhisperBadge(palette: palette)
                            .position(x: centre.x, y: centre.y + orbSize * 0.72)
                            .transition(.opacity)
                    }

                    if let media = model.media, !media.items.isEmpty, !media.zoomed {
                        MediaCarousel(media: media, palette: palette,
                                      onGo: { junior.mediaGo(to: $0) },
                                      onZoom: { junior.mediaZoom(true) },
                                      onClose: { junior.closeMedia() })
                            .position(x: geo.size.width / 2, y: geo.size.height * 0.42)
                            .transition(.opacity.combined(with: .scale(scale: 0.94)))
                    }

                    // Junior indicating a real element in another app.
                    if let ax = model.ax {
                        let local = ScreenGeometry.fromAX(ax.rect)
                        AXPointerView(target: AXTarget(rect: local, label: ax.label, sub: ax.sub),
                                      palette: palette)
                            .position(x: local.midX, y: geo.size.height - local.midY)
                    }

                    if let ghost = model.ghost {
                        GhostCursor()
                            .position(x: ghost.x, y: geo.size.height - ghost.y)
                    }

                    if model.compose != nil {
                        ComposeBar(text: $composeText, palette: palette,
                                   onSubmit: { junior.submitCompose($0) },
                                   onCancel: { junior.compose(false) })
                            .position(x: geo.size.width / 2, y: geo.size.height - 96)
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                }

                // Above everything, including the orb.
                if let media = model.media, media.zoomed, let item = media.current {
                    MediaLightbox(item: item,
                                  onClose: { junior.mediaZoom(false) },
                                  onStep: { junior.mediaStep($0) })
                        .frame(width: geo.size.width, height: geo.size.height)
                        .zIndex(50)
                }
            }
            .animation(.spring(response: 0.34, dampingFraction: 0.82), value: model.awake)
            .background(EscapeCatcher { junior.escape() })
        }
        .ignoresSafeArea()
    }

    private var inkSetting: SheetAdaptor.Ink {
        switch model.appearance.ink {
        case "light": return .light
        case "dark":  return .dark
        default:      return .auto
        }
    }

    private func orbCentre(in size: CGSize) -> CGPoint {
        let half = orbSize / 2
        return CGPoint(x: min(max(half, size.width - 132), size.width - half),
                       y: min(max(half, 96), size.height - half))
    }
}

/// Escape steps back one level — lightbox, then compose, then everything. A borderless overlay window
/// is never key, so this listens locally rather than relying on a first responder.
struct EscapeCatcher: NSViewRepresentable {
    let onEscape: () -> Void

    func makeNSView(context: Context) -> NSView {
        let v = NSView()
        context.coordinator.start(onEscape)
        return v
    }

    func updateNSView(_ v: NSView, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        private var monitor: Any?

        func start(_ onEscape: @escaping () -> Void) {
            guard monitor == nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                if event.keyCode == 53 { onEscape(); return nil }
                return event
            }
        }

        deinit { if let m = monitor { NSEvent.removeMonitor(m) } }
    }
}

/// The cursor Junior moves when he acts for you — clearly his, not yours.
struct GhostCursor: View {
    @State private var pulse = false

    var body: some View {
        ZStack {
            Circle()
                .stroke(Color(nsColor: NSColor(hex: "#e4b45a")).opacity(0.55), lineWidth: 1.5)
                .frame(width: pulse ? 30 : 12, height: pulse ? 30 : 12)
                .opacity(pulse ? 0 : 1)
            Circle()
                .fill(Color(nsColor: NSColor(hex: "#e4b45a")))
                .frame(width: 7, height: 7)
        }
        .allowsHitTesting(false)
        .onAppear {
            withAnimation(.easeOut(duration: 0.62).repeatForever(autoreverses: false)) { pulse = true }
        }
    }
}
