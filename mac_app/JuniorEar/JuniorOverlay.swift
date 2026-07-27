// JuniorOverlay.swift — a Siri-like floating orb that hovers over ANY app.
//
// MANVIR'S SPEC (2026-07-25): "UI like Siri which can hover over any app… whole screen for Junior to
// hover/overlap, move around, with a hide feature." Also the missing feedback: "no way to know if
// Junior heard me until he speaks." The orb IS that feedback — it lights up the instant the wake word
// (or a tap / hold-to-talk) is heard, spins while thinking, pulses while speaking, and rests when idle.
//
// It's a borderless, NON-ACTIVATING NSPanel at status-bar level with all-spaces + fullscreen-aux
// collection behavior, so it floats above every app (including fullscreen video) WITHOUT stealing
// focus from what you're doing. Drag it anywhere; tap it to talk; hide it from the menu or the hotkey.
// Its position is remembered across launches.

import Cocoa
import SwiftUI

// Shared state the orb observes. Mirrors Ear.Activity so the view animates per state.
final class OrbModel: ObservableObject {
    @Published var activity: Ear.Activity = .idle
    @Published var earOn: Bool = true
}

final class JuniorOverlay {
    static let shared = JuniorOverlay()

    let model = OrbModel()
    private var panel: NSPanel?
    private var dragStartOrigin: CGPoint?
    private let size = NSSize(width: 100, height: 100)
    private let margin: CGFloat = 28

    private var isVisible: Bool {
        get { UserDefaults.standard.object(forKey: "juniorOrbVisible") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "juniorOrbVisible") }
    }

    // MARK: - Lifecycle
    func install() {
        guard panel == nil else { return }
        let p = NSPanel(contentRect: NSRect(origin: .zero, size: size),
                        styleMask: [.nonactivatingPanel, .borderless],
                        backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = .statusBar                 // above normal + floating windows
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.isMovableByWindowBackground = false      // we move it ourselves (drag vs tap disambiguation)
        p.becomesKeyOnlyIfNeeded = true
        p.ignoresMouseEvents = false

        let root = LegacyOrbView(
            model: model,
            onTap: { Ear.shared.tapToTalk() },
            onDragChanged: { [weak self] t in self?.dragChanged(t) },
            onDragEnded:   { [weak self] in self?.dragEnded() }
        )
        p.contentView = NSHostingView(rootView: root)
        panel = p
        positionAtSavedOrDefault()
        if isVisible { p.orderFrontRegardless() }
    }

    private func positionAtSavedOrDefault() {
        guard let panel else { return }
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let defaultX = screen.maxX - size.width - margin
        let defaultY = screen.minY + margin
        let x = UserDefaults.standard.object(forKey: "juniorOrbX") as? Double ?? Double(defaultX)
        let y = UserDefaults.standard.object(forKey: "juniorOrbY") as? Double ?? Double(defaultY)
        // Clamp onto a visible screen (a saved spot can go off-screen if displays change).
        let clampedX = min(max(CGFloat(x), screen.minX), screen.maxX - size.width)
        let clampedY = min(max(CGFloat(y), screen.minY), screen.maxY - size.height)
        panel.setFrameOrigin(NSPoint(x: clampedX, y: clampedY))
    }

    // MARK: - Drag (SwiftUI DragGesture drives this; translation is cumulative from gesture start)
    private func dragChanged(_ translation: CGSize) {
        guard let panel else { return }
        if dragStartOrigin == nil { dragStartOrigin = panel.frame.origin }
        let start = dragStartOrigin!
        // SwiftUI y grows downward; AppKit y grows upward → subtract dy.
        panel.setFrameOrigin(NSPoint(x: start.x + translation.width, y: start.y - translation.height))
    }
    private func dragEnded() {
        dragStartOrigin = nil
        guard let o = panel?.frame.origin else { return }
        UserDefaults.standard.set(Double(o.x), forKey: "juniorOrbX")
        UserDefaults.standard.set(Double(o.y), forKey: "juniorOrbY")
    }

    // MARK: - Show / hide (menu item + hotkey)
    var visible: Bool { isVisible }
    func show() { isVisible = true;  panel?.orderFrontRegardless() }
    func hide() { isVisible = false; panel?.orderOut(nil) }
    func toggle() { isVisible ? hide() : show() }

    // MARK: - State from the ear
    func setActivity(_ a: Ear.Activity) { DispatchQueue.main.async { self.model.activity = a } }
    func setEarOn(_ on: Bool) { DispatchQueue.main.async { self.model.earOn = on } }
}

// MARK: - The orb view (SwiftUI, TimelineView-driven so animation is smooth and glitch-free)
struct LegacyOrbView: View {
    @ObservedObject var model: OrbModel
    var onTap: () -> Void
    var onDragChanged: (CGSize) -> Void
    var onDragEnded: () -> Void

    private let core = AngularGradient(
        colors: [Color(red: 0.36, green: 0.42, blue: 0.98),
                 Color(red: 0.55, green: 0.36, blue: 0.98),
                 Color(red: 0.24, green: 0.78, blue: 0.98),
                 Color(red: 0.36, green: 0.42, blue: 0.98)],
        center: .center)

    var body: some View {
        TimelineView(.animation) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let v = visuals(t)
            ZStack {
                // Expanding pulse ring — the "I'm listening / speaking" tell.
                Circle()
                    .stroke(Color(red: 0.4, green: 0.7, blue: 1.0), lineWidth: 2)
                    .scaleEffect(v.ringScale)
                    .opacity(v.ringOpacity)

                // Soft outer glow.
                Circle()
                    .fill(core)
                    .frame(width: 58, height: 58)
                    .blur(radius: 16)
                    .opacity(v.glow)

                // Core orb.
                Circle()
                    .fill(core)
                    .frame(width: 58, height: 58)
                    .rotationEffect(.degrees(v.rotation))
                    .overlay(
                        Circle()
                            .fill(RadialGradient(colors: [.white.opacity(0.55), .clear],
                                                 center: UnitPoint(x: 0.34, y: 0.30),
                                                 startRadius: 1, endRadius: 26))
                            .frame(width: 58, height: 58)
                            .blendMode(.screen)
                    )
                    .overlay(Circle().stroke(.white.opacity(0.22), lineWidth: 0.6).frame(width: 58, height: 58))
                    .scaleEffect(v.scale)
                    .shadow(color: Color(red: 0.3, green: 0.5, blue: 1.0).opacity(v.glow * 0.6), radius: 8)
                    .saturation(model.earOn ? 1.0 : 0.0)      // greyed out when the ear is off
                    .opacity(model.earOn ? 1.0 : 0.45)
            }
            .frame(width: 100, height: 100)
            .contentShape(Circle())
        }
        // Tap = talk; a real drag (≥4pt) moves the window instead of firing the tap.
        .onTapGesture { onTap() }
        .gesture(
            DragGesture(minimumDistance: 4, coordinateSpace: .global)
                .onChanged { onDragChanged($0.translation) }
                .onEnded { _ in onDragEnded() }
        )
        .help("Junior — tap to talk, drag to move")
    }

    private struct V { var scale: CGFloat; var rotation: Double; var glow: Double; var ringScale: CGFloat; var ringOpacity: Double }
    private func visuals(_ t: TimeInterval) -> V {
        switch model.activity {
        case .idle:
            let breath = 0.97 + 0.03 * sin(t * 1.5)
            return V(scale: breath, rotation: t * 8, glow: 0.5, ringScale: 1, ringOpacity: 0)
        case .listening:
            let ring = (t.truncatingRemainder(dividingBy: 1.1)) / 1.1     // 0→1 loop
            return V(scale: 1.10 + 0.02 * sin(t * 6), rotation: t * 14, glow: 0.95,
                     ringScale: 0.85 + 0.85 * ring, ringOpacity: 0.75 * (1 - ring))
        case .thinking:
            return V(scale: 1.0, rotation: t * 150, glow: 0.8, ringScale: 1, ringOpacity: 0)
        case .speaking:
            let p = sin(t * 10)
            return V(scale: 1.03 + 0.06 * p, rotation: t * 26, glow: 0.85,
                     ringScale: 1.0 + 0.12 * abs(p), ringOpacity: 0.25)
        }
    }
}
