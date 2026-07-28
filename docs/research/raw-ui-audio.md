# Audio-Reactive Orb on macOS — Techniques, Working Code, and Idle-Cost Strategy

## TL;DR recommendation for your case

Your current orb is a per-pixel CPU raster in `CGContext` via a display link — the worst case for a 24/7 app because it burns CPU every frame it's visible. **Move the pixels to the GPU and gate the frame clock on audio presence.** For a small menu-bar/overlay orb the sweet spot is:

> **A SwiftUI `Shader` (`.colorEffect` / `.layerEffect`) drawn over a small `Rectangle`, driven by `TimelineView(.animation(paused:))`, fed a smoothed mic amplitude from `AVAudioEngine` + `vDSP_rmsqv`.**

This is a drop-in for your existing "one small cached overlay rendered via slots" architecture: it's one small view, the shader runs only over the orb's bounds (~140×140 px = trivial for Apple Silicon), and when the room is quiet the `TimelineView` is **paused → zero redraws → ~0% GPU/CPU**. Metal fragment shaders in SwiftUI need iOS 17 / **macOS 14+**; if you must support older macOS, use the `Canvas` fallback below (also gated by the same paused clock).

Avoid **SceneKit** for an always-on ambient element — there are long-standing reports of it pinning CPU even when nominally idle. **CAEmitterLayer** is genuinely cheap (GPU, doesn't track particles individually) but it's a *particle* primitive, not an orb — use it only if you want sparks/embers layered on top.

---

## 1. Techniques and tradeoffs (weighted for a 24/7 always-on app)

| Technique | What it's good for | Idle cost when dormant | Active cost | Verdict for your orb |
|---|---|---|---|---|
| **SwiftUI `Shader` (`.colorEffect`/`.layerEffect`) + `TimelineView`** | Raymarched blob, metaballs, fresnel rim, bloom — all in one MSL fragment function; pass floats/`floatArray` as uniforms | **~0%** if you pass `paused: true` to the timeline (SwiftUI stops scheduling) | Tiny — GPU rasterizes only the orb's bounds; use `half` precision | **Primary choice.** Best power/quality ratio, least code, matches your overlay model |
| **`MTKView` / `CAMetalLayer` (MetalKit)** | Same shader power + full control of the drawable/present loop | **~0%** with `isPaused = true` + `enableSetNeedsDisplay = true`, drawing only on demand | Tiny–low | Use if you outgrow SwiftUI's shader API (multi-pass bloom, feedback buffers, ping-pong FFT texture) |
| **SwiftUI `Canvas` + `TimelineView`** | Gradient/stroke orb, sine-lobe rim wobble, `.blur` bloom — no `.metal` file needed | ~0% when timeline paused | Moderate (CPU rasterized; `.blur` filter is the pricey part) | **Fallback** for pre-macOS-14 or if you can't add a Metal target |
| **SceneKit (`SCNParticleSystem` / geometry)** | True 3D orb, lights, physics | **Poor** — reports of ~90% CPU even on trivial scenes | High | **Avoid** for always-on |
| **`CAEmitterLayer`** | Sparks, embers, dust, halos | Very low (GPU, no per-particle tracking) | Low | Great as an *accent layer* over the shader orb, not the orb itself |

Key principle for 24/7: **the expensive thing is not the shader, it's the frame clock.** Whatever you pick, the win is stopping redraws when there's no sound. Everything below is built around that.

---

## 2. Feed the mic in — `AVAudioEngine` + Accelerate RMS (the amplitude source)

This one class is shared by *all* the render approaches below. It taps the mic, computes RMS per buffer with `vDSP_rmsqv`, converts to a normalized 0…1 level (dBFS mapped from −60…0 dB), applies attack/release smoothing, and exposes an `isActive` flag that drives the idle gate.

```swift
import AVFoundation
import Accelerate
import Combine

@MainActor
final class MicLevel: ObservableObject {
    @Published var level: Float = 0        // smoothed 0...1 amplitude → shader uniform
    @Published var isActive = false        // false after ~1s of silence → pause the clock

    private let engine = AVAudioEngine()
    private var smoothed: Float = 0
    private var silenceBuffers = 0

    func start() {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)          // hardware format; don't force one
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self, let ch = buffer.floatChannelData?[0] else { return }
            let n = vDSP_Length(buffer.frameLength)

            var rms: Float = 0
            vDSP_rmsqv(ch, 1, &rms, n)                        // Accelerate RMS in one call

            let db   = 20 * log10(max(rms, 1e-7))             // dBFS
            let norm = max(0, min(1, (db + 60) / 60))         // -60..0 dB → 0..1

            Task { @MainActor in
                // fast attack, slow release — looks alive, not twitchy
                let a: Float = norm > self.smoothed ? 0.5 : 0.12
                self.smoothed += (norm - self.smoothed) * a
                self.level = self.smoothed

                if norm < 0.02 { self.silenceBuffers += 1 } else { self.silenceBuffers = 0 }
                self.isActive = self.silenceBuffers < 40      // ~1s at ~43 buffers/s (44.1k/1024)
            }
        }
        try? engine.start()
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}
```

**macOS gotchas:** add `NSMicrophoneUsageDescription` to Info.plist, and if sandboxed enable the **Audio Input** entitlement (`com.apple.security.device.audio-input`). One known trap: with some Bluetooth input devices the tap callback never fires — test with the built-in mic. If you later want *frequency bands* instead of a single level, replace the RMS line with a `vDSP` FFT (`vDSP_DFT_Execute` → `vDSP_zvabs`) and hand the shader a `floatArray` (see §3b) — the `createwithswift` and Better Programming articles below walk through exactly that.

---

## 3. Concrete render code

### 3a. Metal fragment shader — glowing audio-reactive orb (primary)

Put this in an `Orb.metal` file. It's a self-contained `[[stitchable]]` `colorEffect`: value-noise fbm turbulence on the rim, an inverse-distance **bloom**, a **fresnel-like rim** brighten, and **amplitude driving both scale (`pulse`) and turbulence**. Uses `half4` for cheap precision.

```metal
#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

static float hash(float2 p) {
    p = fract(p * float2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}
static float vnoise(float2 p) {
    float2 i = floor(p), f = fract(p);
    float2 u = f * f * (3.0 - 2.0 * f);
    float a = hash(i), b = hash(i + float2(1,0));
    float c = hash(i + float2(0,1)), d = hash(i + float2(1,1));
    return mix(mix(a,b,u.x), mix(c,d,u.x), u.y);
}
static float fbm(float2 p) {
    float v = 0.0, amp = 0.5;
    for (int i = 0; i < 5; i++) { v += amp * vnoise(p); p *= 2.0; amp *= 0.5; }
    return v;
}

// args from Swift: size (px), time (s), level (0..1 mic amplitude)
[[ stitchable ]]
half4 audioOrb(float2 pos, half4 color, float2 size, float time, float level) {
    float2 uv   = (pos - 0.5 * size) / min(size.x, size.y);   // centered, aspect-correct
    float  dist = length(uv);
    float  ang  = atan2(uv.y, uv.x);

    // amplitude → scale (pulse) + turbulent boundary
    float base   = 0.30;
    float pulse  = level * 0.12;
    float turb   = fbm(float2(ang * 2.0, time * 0.6)) - 0.5;
    float radius = base + pulse + turb * (0.04 + level * 0.10);

    // soft core
    float edge = 0.02 + level * 0.03;
    float core = smoothstep(radius + edge, radius - edge, dist);

    // outer glow / bloom (inverse-distance falloff, brighter when loud)
    float glow = pow(clamp(radius / (dist + 1e-3), 0.0, 1.0), 2.2) * (0.5 + level);

    // fresnel-style rim: bright thin band at the boundary
    float rim = smoothstep(radius - 0.06, radius, dist) *
                smoothstep(radius + 0.06, radius, dist);

    half3 inner = half3(0.35, 0.65, 1.0);
    half3 outer = half3(0.55, 0.30, 1.0);
    half3 col   = mix(outer, inner, half(core));
    col += half3(rim)  * half3(0.80, 0.90, 1.00) * half(1.0 + level);
    col += half3(glow) * outer * 0.6h;

    float alpha = clamp(core + glow * 0.8 + rim, 0.0, 1.0);
    return half4(col * half(alpha), half(alpha));             // premultiplied
}
```

SwiftUI wiring — note `colorEffect` runs over **every pixel of the modified view's bounds**, so paint it onto a solid `Rectangle` sized to the orb. `visualEffect` gives the shader the view size; `TimelineView(.animation(paused:))` is the idle gate:

```swift
import SwiftUI

struct AudioOrbView: View {
    @StateObject private var mic = MicLevel()
    private let start = Date()

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0/60.0,
                                paused: !mic.isActive)) { timeline in   // ← stops when silent
            let t     = Float(timeline.date.timeIntervalSince(start))
            let level = mic.level
            Rectangle()
                .fill(.black)
                .visualEffect { content, proxy in
                    content.colorEffect(
                        ShaderLibrary.audioOrb(
                            .float2(proxy.size),
                            .float(t),
                            .float(level)          // amplitude in
                        )
                    )
                }
        }
        .frame(width: 140, height: 140)
        .background(.clear)
        .onAppear  { mic.start() }
        .onDisappear { mic.stop() }
    }
}
```

For a raymarched-blob look (true 3D sphere + fresnel via SDF normals instead of the 2D approximation above), port this GLSL `calcNormal`/fresnel core into the same MSL function — it's the canonical rim-glow recipe `pow(clamp(1 - dot(normal, -rd), 0, 1), 5)`:

```glsl
vec3 calcNormal(vec3 p) {                      // central differences
  vec2 e = vec2(1.0, -1.0) * 0.0005;
  return normalize(e.xyy*sdScene(p+e.xyy) + e.yyx*sdScene(p+e.yyx)
                 + e.yxy*sdScene(p+e.yxy) + e.xxx*sdScene(p+e.xxx));
}
float fresnel = pow(clamp(1. - dot(normal, -rd), 0., 1.), 5.);
col = diffuse * diffuseColor + fresnel * rimColor;   // rim / force-field glow
```
(from inspirnathan's Shadertoy fresnel tutorial, cited below — MSL is nearly identical, just swap `vec`→`float` types and `iResolution` for your `size` uniform.)

### 3b. Feeding an FFT spectrum instead of one level

If you want the rim to ripple per frequency band, SwiftUI's `Shader.Argument` accepts a **`.floatArray`** — this is exactly how the **iShader** library feeds audio into its Metal visualizers. Its resolve step is the pattern to copy verbatim:

```swift
// iShader's SineSoundWaves — the floatArray audio-uniform pattern
AudioVisualizerLibrary.sineSoundWaves(
    .boundingRect,
    .float(time),
    .floatArray(fft),          // ← [Float] spectrum straight into the shader
    .float(Float(waveCount))
)
```
On the MSL side you receive it as `device const float *fft, int count`. Keep the array small (e.g. 32–64 bands); `floatArray` packs into a fixed uniform buffer.

### 3c. `Canvas` fallback (no `.metal` file, pre-macOS-14)

Same idle gate, pure SwiftUI. Cheaper than your per-pixel `CGContext` because `Canvas` batches into Core Graphics/Metal drawing ops rather than you writing pixels — but the `.blur` bloom is the costly part, so keep the view small.

```swift
struct CanvasOrb: View {
    @StateObject private var mic = MicLevel()

    var body: some View {
        TimelineView(.animation(paused: !mic.isActive)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            Canvas { ctx, size in
                let c = CGPoint(x: size.width/2, y: size.height/2)
                let level = CGFloat(mic.level)
                let r = size.width * (0.22 + 0.10 * level)        // amplitude → scale

                ctx.addFilter(.blur(radius: r * 0.8))             // bloom
                ctx.drawLayer { layer in
                    var path = Path(); let lobes = 6.0
                    for i in 0...120 {
                        let a = Double(i)/120 * 2 * .pi
                        let wob = 1 + (0.06 + 0.18*Double(level)) * sin(lobes*a + t*2) // rim wobble
                        let p = CGPoint(x: c.x + cos(a)*r*wob, y: c.y + sin(a)*r*wob)
                        i == 0 ? path.move(to: p) : path.addLine(to: p)
                    }
                    path.closeSubpath()
                    let g = Gradient(colors: [
                        Color(red:0.4, green:0.7, blue:1.0).opacity(0.9),
                        Color(red:0.5, green:0.3, blue:1.0).opacity(0.0)])
                    layer.fill(path, with: .radialGradient(g, center: c, startRadius: 0, endRadius: r*1.6))
                }
            }
        }
        .frame(width: 140, height: 140)
        .onAppear { mic.start() }.onDisappear { mic.stop() }
    }
}
```

---

## 4. Performance — near-zero when dormant, 30–60 fps when active

1. **The idle gate does the heavy lifting.** `TimelineView(.animation(paused: !mic.isActive))` → when `MicLevel` sees ~1s of silence, SwiftUI stops scheduling redraws entirely. GPU/CPU render cost drops to **0**; only the mic tap runs (one `vDSP_rmsqv` per ~23 ms — negligible). This is the single biggest win over your current always-drawing display link.

2. **Active cost is dominated by area, not math.** A 140×140 orb is ~20k pixels. Even at 5000 flops/pixel/frame that's a rounding error on any Apple Silicon GPU (an A17-class GPU sustains ~2 TFLOPS). Keep the view small and never run the shader full-screen. Use `half` precision (done above).

3. **If you need finer control, use `MTKView` in demand-driven mode:** `isPaused = true`, `enableSetNeedsDisplay = true`, and call `setNeedsDisplay()` *only* from the (throttled) audio callback. `framebufferOnly = true`, low `maximumDrawableCount`. Zero drawables acquired while silent. `MetalViewUI` / `metalviewui` (SwiftUI `MTKView` wrappers, cited below) expose exactly these `isPaused` / `enableSetNeedsDisplay` knobs.

4. **Cap the frame rate deliberately.** `TimelineView(.animation(minimumInterval: 1.0/30.0, paused:))` locks active rendering to 30 fps — usually indistinguishable for an ambient orb and half the energy of 60. Respect Low Power Mode: `if ProcessInfo.processInfo.isLowPowerModeEnabled { fps = 30 }` and consider amplitude-only (skip turbulence octaves).

5. **Stop rendering when not visible.** In a menu-bar app the orb is only on screen while the popover/overlay is open — pause the timeline (and optionally `mic.stop()`) on `.onDisappear` / when the `NSWindow` `occlusionState` isn't `.visible`. Don't animate behind a closed popover.

6. **Don't reach for SceneKit** for the ambient element (idle-CPU reports), and treat **CAEmitterLayer** as an optional GPU-cheap *accent* layer (sparks/halo) over the shader orb rather than the orb itself.

---

## Repos & citations

**SwiftUI Metal shaders (how to feed uniforms in)**
- Jacob Bartlett — *Metal in SwiftUI: How to Write Shaders* (colorEffect/distortionEffect/layerEffect signatures, `.float`/`.float2` args, `visualEffect` + `TimelineView` wiring, perf model): https://blog.jacobstechtavern.com/p/metal-in-swiftui-how-to-write-shaders
- **Inferno** — open-source SwiftUI fragment-shader collection, each line explained in plain English (incl. a glass-orb `layerEffect`): https://github.com/twostraws/Inferno
- **iShader** — Metal fragment shaders for SwiftUI incl. an **AudioVisualizer** module; source of the `.floatArray(fft)` audio-uniform pattern: https://github.com/Treata11/iShader
- **SwiftUIShaders** — 41 drop-in typed shader modifiers (neon edges, magnetic fields, glow): https://github.com/krispuckett/SwiftUIShaders
- **swift-render** — SwiftUI + Metal incl. metaballs (raymarched chrome) and audio-reactive scenes: https://github.com/skyblanket/swift-render
- Beginner's guide to Metal shaders in SwiftUI: https://medium.com/@garejakirit/a-beginners-guide-to-metal-shaders-in-swiftui-5e98ef3cb222

**Orb / fresnel / raymarch shader references**
- inspirnathan — *Shadertoy Tutorial Part 12: Fresnel and Rim Lighting* (the raymarched-sphere + fresnel/rim code above): https://inspirnathan.com/posts/58-shadertoy-tutorial-part-12/
- Shadertoy — *Glowing Spheres*: https://www.shadertoy.com/view/Msc3zf · *Ray tracing spheres w/ fresnel*: https://www.shadertoy.com/view/3sK3Rh
- Maxime Heckel — *Painting with Math: A Gentle Study of Raymarching* (glow via `intensity/(dist+eps)`): https://blog.maximeheckel.com/posts/painting-with-math-a-gentle-study-of-raymarching/
- Metaball rendering: https://matiaslavik.wordpress.com/computer-graphics/metaball-rendering/

**Mic capture / amplitude / FFT (Swift)**
- createwithswift — *Creating a Live Audio Waveform in SwiftUI* (`installTap` buffer→float array, FFT path): https://www.createwithswift.com/creating-a-live-audio-waveform-in-swiftui/
- Alex Barbulescu — *Audio Visualization in Swift Using Metal and Accelerate* (installTap + vDSP FFT → Metal): https://betterprogramming.pub/audio-visualization-in-swift-using-metal-accelerate-part-1-390965c095d7
- DEV — *Mastering Real-Time Audio Visualization … Swift 6* (`installTap`, RMS/dBFS metering): https://dev.to/programmingcentral/mastering-real-time-audio-visualization-building-a-pro-grade-waveform-for-ai-apps-in-swift-6-1ngp
- Ashish Patil — *Digital Signal Processing in Swift* (vDSP RMS/peak): https://medium.com/@sheeshnator4000/digital-signal-processing-in-swift-2d91270ef17a

**MTKView idle control / particles**
- `MetalViewUI` (SwiftUI `MTKView` wrapper exposing `isPaused` / `enableSetNeedsDisplay` / `presentWithTransaction`): https://github.com/AlessandroToschi/MetalViewUI · fork: https://github.com/LitRitt/metalviewui
- Apple forum — *Correctly acquire/release Drawables for paused MTKView*: https://developer.apple.com/forums/thread/689320
- NSHipster — *CAEmitterLayer* (cheap GPU particles, no per-particle tracking): https://nshipster.com/caemitterlayer/
- Apple forum — *SceneKit 90% CPU usage* (why to avoid it for always-on): https://developer.apple.com/forums/thread/9320

**One caveat to verify in-repo:** I could not extract iShader's exact `AudioVisualizers.swift` mic-ingest code (the raw file didn't render through fetch) beyond the confirmed `.floatArray(fft)` resolve pattern — worth reading `Sources/AudioVisualizer/` directly if you adopt the spectrum path.