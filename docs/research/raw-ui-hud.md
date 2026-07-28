I have enough to synthesize. Here's the research deliverable.

---

# JARVIS-style ambient HUD on macOS — repos, techniques, and code

## 1. Overlay / HUD / blur — repos + techniques

### Open-source repos to mine

| Repo | What to steal from it |
|---|---|
| [HelithaSri/GhostLayer](https://github.com/HelithaSri/GhostLayer) | Always-on-top overlay that stays hidden from screen-share/recording (`NSWindow.sharingType = .none`) and toggles `ignoresMouseEvents` for click-through. Good reference for a "privacy-safe" HUD. |
| [James-Biddlecombe/ir-mac-clock](https://github.com/James-Biddlecombe/ir-mac-clock) | Minimal transparent, always-on-top corner overlay — clean `NSWindow.Level.floating` + `ignoresMouseEvents` setup. |
| [itsabhishekolkha/AlwaysOnTop](https://github.com/itsabhishekolkha/AlwaysOnTop) | Menu-bar-driven window pinning + collectionBehavior patterns. |
| [metasidd/Orb](https://github.com/metasidd/Orb) | MIT SwiftUI orb (macOS 14+) — glow, particles, wavy blobs, 8 presets. Basically a drop-in "thinking" core. See §3. |
| [tauri-apps/window-vibrancy](https://github.com/tauri-apps/window-vibrancy) | Rust, but the definitive cross-version reference for how to attach an `NSVisualEffectView` behind a window and which material/blend combos actually work. |
| [Fidetro/CapturingScreenContentInMacOS](https://github.com/Fidetro/CapturingScreenContentInMacOS) | Apple's ScreenCaptureKit sample — enumerate → `SCContentFilter` → `SCStreamConfiguration` → frames. Use it if you want to *capture-and-blur* other apps' windows behind the orb, not just the desktop. |
| [twostraws/Inferno](https://github.com/twostraws/Inferno) & [krispuckett/SwiftUIShaders](https://github.com/krispuckett/SwiftUIShaders) | Metal HUD effects (scanlines, neon edges, glitch, holographic) — §2. |
| [overlay-window topic](https://github.com/topics/overlay-window) | Browse for more. |

### The key technique for "adaptive blur that changes with the desktop behind it"

You do **not** need a capture-blur sheet for the common case. An `NSVisualEffectView` with **`blendingMode = .behindWindow`** live-samples the desktop wallpaper *and other windows* behind your overlay, on the GPU, for free, and updates as things move. This is the native adaptive glass. ([Apple docs: .behindWindow](https://developer.apple.com/documentation/appkit/nsvisualeffectview/blendingmode/behindwindow) · [material/vibrancy overview](https://developer.apple.com/documentation/appkit/nsvisualeffectview))

Your existing `CIGaussianBlur`-of-a-screenshot sheet is the right tool only when you need something the system material can't give you: a **custom blur radius / tint / animated blur**, blurring content that `.behindWindow` won't pick up, or a frozen "glass reflection." Keep it as the fallback tier; make `.behindWindow` the default tier.

Common gotchas ([source](https://github.com/onmyway133/blog/issues/1025), [NameThatUI vibrancy](https://namethatui.com/macos/vibrancy)): set `state = .active` (stays live when unfocused); pick the right material (`.hudWindow`, `.sidebar`, `.menu`, `.popover`, `.underWindowBackground` are visually distinct); and vibrant text/controls only render vibrant if they are **descendants** of the effect view.

### Transparent, always-on-top, click-through NSWindow (baseline)

Based on the [translucent-overlay walkthrough](https://gaitatzis.medium.com/create-a-translucent-overlay-window-on-macos-in-swift-67d5e000ce90):

```swift
class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!

    func applicationDidFinishLaunching(_ n: Notification) {
        window = NSWindow(contentRect: NSScreen.main!.frame,
                          styleMask: [.borderless],
                          backing: .buffered, defer: false)

        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false

        // Above normal windows AND fullscreen apps:
        window.level = .statusBar                       // or .screenSaver for higher
        window.collectionBehavior = [.canJoinAllSpaces,
                                     .fullScreenAuxiliary,
                                     .stationary]

        window.ignoresMouseEvents = true                // whole-window click-through
        window.sharingType = .none                      // hide from screen recording (optional)

        window.contentView = NSHostingView(rootView: HUDRootView())
        window.orderFrontRegardless()
    }
}
```

**Partial interactivity (the JARVIS problem):** `ignoresMouseEvents = true` makes the *entire* window pass clicks through. For a HUD where only the orb/panel is clickable but the rest is inert, don't leave it fully on — flip it per-region. The clean pattern is a tracking-area / hover monitor that sets `window.ignoresMouseEvents = false` while the cursor is over an interactive rect and `true` otherwise, so the desktop stays usable everywhere else. (Sonoma made this stricter — see the [Apple forum thread on click-through regressions](https://developer.apple.com/forums/thread/737584).)

---

## 2. JARVIS / sci-fi HUD design references + component libraries

### Design references (what makes it *read* as JARVIS)

- **[Jayse Hansen — jayse.tv](https://jayse.tv/v2/?portfolio=hud-2-2)** — the actual designer of the Iron Man / Avengers movie HUDs. Best primary source for the visual language.
- **[Sci-fi Interfaces — Iron Man HUD teardown](https://scifiinterfaces.com/2015/07/13/iron-man-hud-just-the-functions/)** and the [Iron HUD tag](https://scifiinterfaces.com/tag/iron-hud/). Concrete takeaways for your HUD:
  - **Progressive disclosure** — persistent tiny glanceable gauges along an edge that expand to full readouts on demand/voice.
  - **Concentric / spherical layout** — elements arc around a focal point (the orb), always facing the user.
  - **Redundant encoding** — icon + numeric label together; segmented dark-glass panels with thin **glowing rim lines** (red/gold in the films).
  - **Peripheral vs. central hierarchy** — critical data center/near focus, ambient data at the edges; minimap lower-left.
  - **Contextual reveal** — panels animate in only when relevant, not persistent clutter.
- **[Iron Man HUD dashboard UI kit](https://blink.new/p/iron-man-hud-dashboard-ui-kit-h5yfin6r)** — a ready-made visual kit to lift layouts/colors from.

### Component libraries adaptable to SwiftUI

- **[Arwes](https://github.com/arwes/arwes)** ([arwes.dev](https://arwes.dev/docs)) — the reference futuristic/cyberpunk UI system (frames with animated corners, glowing borders, scanline bg, assembling text, sound). It's React/web, so use it as a **design spec** to port: its frame-SVG borders and "reveal/assemble" animations map cleanly onto SwiftUI `Shape` + `.trim` + `Canvas`.
- **[twostraws/Inferno](https://github.com/twostraws/Inferno)** — Metal shaders for SwiftUI. HUD-relevant: **Interlace** (scanlines), **Shimmer**, **Light Grid** (twisting cycling lines), **White/Rainbow Noise** (CRT static), **Animated Gradient Fill**, **Infrared** (thermal). Applied via `.colorEffect()` / `.distortionEffect()` / `.layerEffect()`.
- **[krispuckett/SwiftUIShaders](https://github.com/krispuckett/SwiftUIShaders)** — 41 typed drop-in shader modifiers. HUD-relevant: `bcsNeonEdge`, `bcsHolographic`, `bcsGlitch`, `bcsChromaticSplit`, `bcsPlasma`. SPM install, self-animating via `TimelineView`.
- **[metasidd/Orb](https://github.com/metasidd/Orb)** — the animated core/assistant orb (see §3).

> Note on "Metal HUD": Apple's built-in *Metal HUD* (`MTL_HUD_ENABLED`) is a perf-stats overlay, not a design tool. For a JARVIS look you want **Metal *shaders*** (Inferno/SwiftUIShaders above) driven by `TimelineView(.animation)` — that's what gives you scanlines, glow, and glitch cheaply on the GPU.

---

## 3. Concrete SwiftUI/AppKit snippets

### A) Adaptive glass panel (live-blurs the desktop behind it)

Configurable `NSVisualEffectView` bridge (extends the minimal [Zach Waugh version](https://zachwaugh.com/posts/swiftui-blurred-window-background-macos) with material + blend mode, per [Alan Quatermain](https://alanquatermain.me/programming/swiftui/2019-11-18-VisualEffectView/)):

```swift
import SwiftUI

struct VisualEffectView: NSViewRepresentable {
    var material: NSVisualEffectView.Material = .hudWindow      // JARVIS-ish dark glass
    var blending: NSVisualEffectView.BlendingMode = .behindWindow  // <-- adaptive to desktop
    var emphasized: Bool = false

    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.state = .active                 // stay live even when unfocused
        v.material = material
        v.blendingMode = blending
        v.isEmphasized = emphasized
        return v
    }
    func updateNSView(_ v: NSVisualEffectView, context: Context) {
        v.material = material
        v.blendingMode = blending
    }
}

struct GlassPanel<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        content
            .padding(16)
            .background(VisualEffectView(material: .hudWindow, blending: .behindWindow))
            // rim-light: bright top edge fading to subtle — sells the glass more than the surface
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(
                        LinearGradient(colors: [.cyan.opacity(0.9), .cyan.opacity(0.15), .clear],
                                       startPoint: .top, endPoint: .bottom),
                        lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            .shadow(color: .cyan.opacity(0.25), radius: 8, y: 2) // small radius, low opacity
    }
}
```

Design tip that matters more than the blur ([Klarity](https://www.klaritydisk.com/blog/building-liquid-glass-ui-macos)): **invest in the border, not the surface** — a gradient rim stroke (bright→subtle) reads as "light catching glass." Keep shadow blur small and opacity low; animate cheap properties (opacity/scale), not shadow params.

### B) Animated glowing border (Apple-Intelligence / arc-reactor rim)

Reusable `glow` on any `Shape` ([uvolchyk](https://uvolchyk.me/blog/making-things-glow-and-shine-with-swiftui)) + a rotating angular-gradient border:

```swift
extension View where Self: Shape {
    func glow(fill: some ShapeStyle, lineWidth: Double, blurRadius: Double = 8) -> some View {
        stroke(style: .init(lineWidth: lineWidth / 2, lineCap: .round)).fill(fill)
            .overlay { self.stroke(style: .init(lineWidth: lineWidth, lineCap: .round))
                           .fill(fill).blur(radius: blurRadius) }
            .overlay { self.stroke(style: .init(lineWidth: lineWidth, lineCap: .round))
                           .fill(fill).blur(radius: blurRadius / 2) }
    }
}

struct GlowingBorder: View {
    @State private var angle = 0.0
    var body: some View {
        let grad = AngularGradient(
            colors: [.cyan, .blue, .purple, .cyan],
            center: .center,
            angle: .degrees(angle))
        RoundedRectangle(cornerRadius: 18, style: .continuous)
            .glow(fill: grad, lineWidth: 3, blurRadius: 10)
            .onAppear {
                withAnimation(.linear(duration: 4).repeatForever(autoreverses: false)) {
                    angle = 360
                }
            }
    }
}
```

For the richer, breathing multi-layer halo (Siri/Apple-Intelligence look), stack several `strokeBorder`s with increasing `lineWidth`/`blur` and reshuffle gradient stop locations on a timer ([Livsy full code](https://livsycode.com/swiftui/an-apple-intelligence-style-glow-effect-in-swiftui/)):

```swift
struct IntelligenceBorder<S: InsettableShape>: View {
    let shape: S
    let lineWidths: [CGFloat] = [6, 9, 11, 15]
    let blurs: [CGFloat] = [0, 4, 12, 15]
    @State private var stops = Self.stops()

    var body: some View {
        let grad = AngularGradient(gradient: Gradient(stops: stops), center: .center)
        ZStack {
            ForEach(0..<lineWidths.count, id: \.self) { i in
                shape.strokeBorder(grad, lineWidth: lineWidths[i])
                    .blur(radius: blurs[i])
                    .animation(.easeInOut(duration: 0.8), value: stops)
            }
        }
        .allowsHitTesting(false)
        .task {
            while !Task.isCancelled {
                stops = Self.stops()
                try? await Task.sleep(for: .seconds(0.4))
            }
        }
    }
    static func stops() -> [Gradient.Stop] {
        [ .cyan, .blue, .purple, .init(red: 1, green: 0.4, blue: 0.47), .cyan ]
            .map { .init(color: $0, location: .random(in: 0...1)) }
            .sorted { $0.location < $1.location }
    }
}
```

### C) Subtle sci-fi "thinking" animation

**Option 1 — drop-in orb** ([metasidd/Orb](https://github.com/metasidd/Orb), SPM, macOS 14+):

```swift
import Orb
OrbView(configuration: OrbConfiguration(
    backgroundColors: [.cyan, .blue, .purple],
    glowColor: .cyan,
    coreGlowIntensity: 1.1,
    showParticles: true,
    showWavyBlobs: true,
    speed: 60))
.frame(width: 120, height: 120)
```

**Option 2 — hand-rolled breathing pulse + rotating scan ring** (no deps; the "listening/thinking" idle state, per the [breathing-animation pattern](https://medium.com/@iamvishal16/building-a-breathing-animation-in-swiftui-f7b6b506a01e)):

```swift
struct ThinkingOrb: View {
    @State private var breathe = false
    @State private var spin = 0.0
    var body: some View {
        ZStack {
            // soft breathing core
            Circle()
                .fill(RadialGradient(colors: [.cyan, .blue.opacity(0.4), .clear],
                                     center: .center, startRadius: 2, endRadius: 60))
                .scaleEffect(breathe ? 1.12 : 0.9)
                .opacity(breathe ? 1.0 : 0.65)
                .blur(radius: 4)
            // sweeping scan arc (the "processing" tell)
            Circle()
                .trim(from: 0, to: 0.15)
                .stroke(AngularGradient(colors: [.clear, .cyan], center: .center),
                        style: .init(lineWidth: 3, lineCap: .round))
                .rotationEffect(.degrees(spin))
                .frame(width: 110, height: 110)
        }
        .onAppear {
            withAnimation(.easeInOut(duration: 1.6).repeatForever(autoreverses: true)) { breathe = true }
            withAnimation(.linear(duration: 1.4).repeatForever(autoreverses: false)) { spin = 360 }
        }
    }
}
```

**Option 3 — add CRT/scanline texture** over any panel for the JARVIS-screen feel, via Inferno's Interlace shader ([Inferno](https://github.com/twostraws/Inferno)):

```swift
TimelineView(.animation) { tl in
    let t = tl.date.timeIntervalSinceReferenceDate
    HUDPanel()
        .visualEffect { c, proxy in
            c.colorEffect(ShaderLibrary.interlace(
                .float2(proxy.size), .float(t),
                .color(.cyan.opacity(0.06))))   // faint scanlines
        }
}
```
…or `krispuckett/SwiftUIShaders`' `myView.bcsNeonEdge(edgeStrength: 5, glowAmount: 1)` for glowing edges and `.bcsGlitch(...)` for a momentary "reboot" flicker on state changes.

---

### Suggested tier plan for your existing stack
1. **Default glass = `NSVisualEffectView` + `.behindWindow` + `.hudWindow`** (adaptive, free, GPU). Reserve your `CIGaussianBlur` capture-sheet for custom-radius/tint or frozen-reflection cases.
2. **Rim > surface**: gradient border stroke (§A/§B) does most of the "glass + JARVIS" work.
3. **One shared orb** (metasidd/Orb or §C) for idle/listening/thinking states; drive the border palette from assistant state (idle cyan → thinking multi-hue → alert amber/red per the film's color logic).
4. **Metal shaders (Inferno / SwiftUIShaders) as an optional texture layer** — scanlines idle, glitch on transitions, neon-edge on active panels — all self-driven by `TimelineView`, negligible cost.

## Sources
- https://github.com/HelithaSri/GhostLayer
- https://github.com/James-Biddlecombe/ir-mac-clock
- https://github.com/itsabhishekolkha/AlwaysOnTop
- https://github.com/topics/overlay-window
- https://gaitatzis.medium.com/create-a-translucent-overlay-window-on-macos-in-swift-67d5e000ce90
- https://developer.apple.com/documentation/appkit/nsvisualeffectview/blendingmode/behindwindow
- https://developer.apple.com/documentation/appkit/nsvisualeffectview
- https://namethatui.com/macos/vibrancy
- https://zachwaugh.com/posts/swiftui-blurred-window-background-macos
- https://alanquatermain.me/programming/swiftui/2019-11-18-VisualEffectView/
- https://github.com/tauri-apps/window-vibrancy
- https://github.com/Fidetro/CapturingScreenContentInMacOS
- https://developer.apple.com/documentation/ScreenCaptureKit/capturing-screen-content-in-macos
- https://developer.apple.com/forums/thread/737584
- https://jayse.tv/v2/?portfolio=hud-2-2
- https://scifiinterfaces.com/2015/07/13/iron-man-hud-just-the-functions/
- https://scifiinterfaces.com/tag/iron-hud/
- https://blink.new/p/iron-man-hud-dashboard-ui-kit-h5yfin6r
- https://github.com/arwes/arwes
- https://arwes.dev/docs
- https://github.com/twostraws/Inferno
- https://github.com/krispuckett/SwiftUIShaders
- https://github.com/metasidd/Orb
- https://livsycode.com/swiftui/an-apple-intelligence-style-glow-effect-in-swiftui/
- https://uvolchyk.me/blog/making-things-glow-and-shine-with-swiftui
- https://www.klaritydisk.com/blog/building-liquid-glass-ui-macos
- https://medium.com/@iamvishal16/building-a-breathing-animation-in-swiftui-f7b6b506a01e
- https://github.com/onmyway133/blog/issues/1025