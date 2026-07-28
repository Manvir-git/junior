I have everything needed. Here's the compiled research.

---

# JARVIS/Siri Ambient Orb — Best Open-Source Implementations (Ranked)

Ranked for an engineer building a **native macOS menu-bar SwiftUI + CoreGraphics orb** with idle/listening/thinking/speaking states and mic-level bloom. Star counts verified via GitHub API on 2026-07-27.

---

## Tier 1 — Adopt directly (closest to our exact use case)

### 1. `ethanplusai/jarvis` — 679★ ⭐ TOP PICK
The single closest match to our product. A voice-first macOS AI assistant with an "MCU-inspired" audio-reactive orb, and it already solves the two hard parts we care about: **(a) a native macOS desktop overlay in Swift** and **(b) an orb with the exact four states we want (idle / listening / thinking / speaking)**.
- **What makes it look good:** three.js `BufferGeometry` particle system (2,000 points) + `PointsMaterial` with `AdditiveBlending` → glowing ethereal bloom. Particle motion = organic drift (phase-based sine/cosine) + centripetal pull to center + heavy damping (0.992). Each state has its own radius/speed/brightness/line-density; on state change a "transition energy" spike makes it tumble/spin then settle. Audio via Web Audio `AnalyserNode` — bass bins drive particle opacity + outward expansion, overall intensity drives "Z-breathing" depth.
- **macOS overlay technique (important for us):** transparent `NSWindow` at `desktopWindow + 1` level (above wallpaper, below all app windows), hosting a `WKWebView`, synced to backend over WebSocket. If we stay native-SwiftUI we won't reuse the WKWebView bridge, but the **window-level/transparency recipe and the state→parameter tables are directly liftable.**
- **Key files:** [`frontend/src/orb.ts`](https://github.com/ethanplusai/jarvis/blob/main/frontend/src/orb.ts) (all particle + state + audio logic), [`desktop-overlay/JarvisOverlay.swift`](https://github.com/ethanplusai/jarvis/blob/main/desktop-overlay/JarvisOverlay.swift) (macOS wrapper).
- ⚠️ **License caveat:** free for personal/non-commercial only; commercial use needs a license from ethanplus.ai. Study the technique; don't copy verbatim into a shipping product.

### 2. `metasidd/Orb` — 430★, MIT ⭐ BEST PURE-SWIFTUI DROP-IN
A mesmerizing orb built **entirely in SwiftUI** (no Metal, no WebGL) — the cleanest reference for our CoreGraphics/SwiftUI path, and MIT-licensed so we can lift code.
- **What makes it look good:** layered composition — multiple **rotating gradient-mesh glow layers** + **blurred "wavy blob"** shapes for the organic living surface + optional **particles** + a core glow with configurable intensity + realistic shadows for depth. Everything is driven by a single `OrbConfiguration` struct (colors, glow intensity, speed 30–90, toggles), so **wiring mic level → config is a one-liner** even though it ships with no audio reactivity.
- **Key files (each subview is one technique):**
  - [`Sources/OrbView/OrbView.swift`](https://github.com/metasidd/Orb/blob/main/Sources/OrbView/OrbView.swift) — composition root
  - [`Sources/OrbView/Subviews/RotatingGlowView.swift`](https://github.com/metasidd/Orb/blob/main/Sources/OrbView/Subviews/RotatingGlowView.swift) — gradient glow
  - [`Sources/OrbView/Subviews/WavyBlobView.swift`](https://github.com/metasidd/Orb/blob/main/Sources/OrbView/Subviews/WavyBlobView.swift) — organic blob surface
  - [`Sources/OrbView/Subviews/ParticlesView.swift`](https://github.com/metasidd/Orb/blob/main/Sources/OrbView/Subviews/ParticlesView.swift)
  - [`Sources/Config/OrbConfiguration.swift`](https://github.com/metasidd/Orb/blob/main/Sources/Config/OrbConfiguration.swift) — the mic-reactivity hook point
  - [`Sources/Extensions/RealisticShadows.swift`](https://github.com/metasidd/Orb/blob/main/Sources/Extensions/RealisticShadows.swift)
- Note: `MaTriXy/Orb-SwiftUI` is a mirror/fork of this — same code, use the original.

### 3. `metasidd/Prototype-Siri-Screen-Animation` — 382★ (repo formerly "PrototypeSiriAnimation")
The iOS-18 "Siri glow blooms around the screen edge" effect — perfect reference for our **"blooms on voice"** moment / a listening border-glow.
- **What makes it look good:** SwiftUI `MeshGradient` (iOS 18+) with **animated control points** + heavy blur, masked to a rounded edge → the flowing multi-color Siri bloom. Pure SwiftUI, GPU-cheap.
- **Repo:** https://github.com/metasidd/Prototype-Siri-Screen-Animation (source under `SiriAnimationPrototype/`). Author warns it's a standalone prototype — test perf before pasting.

---

## Tier 2 — Port the technique (WebGL/Metal)

### 4. `twostraws/Inferno` — 2.9k★, MIT ⭐ BEST METAL TOOLBOX
Not an orb, but **the** library of drop-in SwiftUI **Metal fragment shaders** — this is how you'd upgrade a SwiftUI orb from CoreGraphics blur to real GPU noise/fresnel/bloom at 60fps. Applied via SwiftUI's `.colorEffect()` / `.distortionEffect()` / `.layerEffect()`.
- **Most relevant `.metal` files for an orb** (all under `Sources/Inferno/Shaders/`):
  - [`Transformation/Water.metal`](https://github.com/twostraws/Inferno/blob/main/Sources/Inferno/Shaders/Transformation/Water.metal) & `Wave.metal`, `RelativeWave.metal`, `CircleWaveTransformation.metal` — living-surface distortion
  - `Transformation/AnimatedGradientFill.metal` / `GradientFill.metal` — cycling color core
  - `Generation/Sinebow.metal`, `Generation/LightGrid.metal` — flowing color lines
  - `Transformation/RainbowNoise.metal` / `WhiteNoise.metal` — noise fields
  - `Transformation/Shimmer.metal` — highlight sweep
  - `Blur/VariableGaussianBlur.metal` — bloom pass
- Repo: https://github.com/twostraws/Inferno

### 5. `elevenlabs/ui` (ElevenLabs UI) — 2,327★, open source ⭐ BEST PRODUCTION WEBGL ORB
Polished, production-grade voice-agent orb (shadcn-style component). React Three Fiber + three.js, perlin/simplex noise displacement, **built-in agent-state visualization** (listening/speaking) and audio reactivity — the most refined "commercial-quality" look in this list.
- **Key file:** [`apps/www/registry/elevenlabs-ui/ui/orb.tsx`](https://github.com/elevenlabs/ui/blob/main/apps/www/registry/elevenlabs-ui/ui/orb.tsx) (docs: `apps/www/content/docs/components/orb.mdx`; reference clips in `apps/www/public/orbs/`).
- Technique to steal: how they map discrete agent states to noise amplitude/color and keep transitions smooth. React-only, but the shader/uniform math ports to Metal.

### 6. `aguscruiz/voiceorb` — 19★ ⭐ CLEANEST FRESNEL+NOISE REFERENCE
Tiny, readable, self-contained — the best compact teaching example of the classic "glowing voice orb" GLSL recipe.
- **What makes it look good:** vertex shader = **simplex-noise vertex displacement scaled by audio level** (the orb physically wobbles louder as you speak); fragment shader = **fresnel rim glow** (edges brighten with voice) + dynamic color gradient. Web Audio FFT 256, focuses voice on bins 10–40, smooth-interpolated to avoid jitter.
- **Key file:** [`app.js`](https://github.com/aguscruiz/voiceorb/blob/main/app.js) — GLSL is inlined here. Copy the vertex-displacement + fresnel snippets almost verbatim into a Metal shader.

---

## Tier 3 — Supporting references & state-machine patterns

- **`krispuckett/SwiftUIShaders` — 279★** — 41 drop-in SwiftUI Metal shader View modifiers (holographic foil, magnetic fields, neon edges, glitch, kaleidoscope). Adjacent toolbox to Inferno with typed modifiers + agent-friendly docs. https://github.com/krispuckett/SwiftUIShaders
- **`alexanderqchen/orb-ui` — 24★** — React voice-AI orb with adapters for Vapi / ElevenLabs / LiveKit / Pipecat / OpenAI Realtime / Gemini Live. Even though it's React, it's a good **state-machine wiring reference** for idle→listening→thinking→speaking transitions. https://github.com/alexanderqchen/orb-ui
- **Codrops "3D Audio Visualizer" (2025-06-18)** — full tutorial: glowing orb that pulses/spikes to the beat via custom shaders + Web Audio + GSAP. Article: https://tympanus.net/codrops/2025/06/18/coding-a-3d-audio-visualizer-with-three-js-gsap-web-audio-api/ · companion repo: https://github.com/J0SUKE/gsap-threejs-codrops
- **Siri-waveform (listening-state) visuals, SwiftUI:** `GetStream/purposeful-ios-animations` ([`ListeningSiriAnimation.swift`](https://github.com/GetStream/purposeful-ios-animations/blob/main/PurposefulSwiftUIAnimations/MeaningAndPurpose/RepresentActivity/ListeningSiriAnimation.swift)) · `nilotic/SiriWave` (33★) · `mvolpato/SpeechWaveAnimation` · amosgyamfi's [Siri animation gist](https://gist.github.com/amosgyamfi/b611c216604fd40a5aad2673fc5cf0b4) and cookbook `amosgyamfi/open-swiftui-animations`.
- **WebGL metaball/particle references:** `sayankundu009/three-js-shader-orb` (R3F particle orb + GLSL), `OrbitingBucket/voice-orb-visualizer`, `sjpt/metaballsWebgl` (GPU marching-cubes metaballs) — for if we want true metaball fusion rather than a particle cloud.

---

## Bottom line for our build

- **If we stay native SwiftUI/CoreGraphics:** start from **`metasidd/Orb`** (MIT, layered gradient-glow + wavy-blob + particles, config-driven), drive its `OrbConfiguration` from mic RMS, and add the **`metasidd/Siri-Screen-Animation`** MeshGradient edge-bloom for the "wake" moment. When CoreGraphics blur isn't enough, drop in **Inferno** Metal shaders (`Water`/`AnimatedGradientFill`/`VariableGaussianBlur`) via `.layerEffect()`.
- **For state design + the macOS overlay window recipe:** mine **`ethanplusai/jarvis`** (`orb.ts` state/parameter tables + `JarvisOverlay.swift` window-level trick) — technique only, given its non-commercial license.
- **For the GLSL fresnel + noise-displacement math** (portable to Metal): **`aguscruiz/voiceorb`** `app.js`, with **ElevenLabs `orb.tsx`** as the polished target look.

Sources: [ethanplusai/jarvis](https://github.com/ethanplusai/jarvis), [metasidd/Orb](https://github.com/metasidd/Orb), [metasidd/Prototype-Siri-Screen-Animation](https://github.com/metasidd/Prototype-Siri-Screen-Animation), [twostraws/Inferno](https://github.com/twostraws/Inferno), [elevenlabs/ui](https://github.com/elevenlabs/ui), [aguscruiz/voiceorb](https://github.com/aguscruiz/voiceorb), [krispuckett/SwiftUIShaders](https://github.com/krispuckett/SwiftUIShaders), [alexanderqchen/orb-ui](https://github.com/alexanderqchen/orb-ui), [Codrops audio visualizer](https://tympanus.net/codrops/2025/06/18/coding-a-3d-audio-visualizer-with-three-js-gsap-web-audio-api/).