MOTION LANGUAGE PROPOSAL — "BREATH" — Junior Presence Layer
Source audited: /Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/ (all 13 files read). Design reference audited: ~/Downloads/junior-presence-layer-design/project/design_handoff_junior_presence_layer/ (v2 dc.html keyframes + curves extracted).

THE DIAGNOSIS IN MOTION TERMS
The layer has one global spring smeared over everything: `JuniorPresence.perform()` wraps every mutation in `.spring(response:0.38, dampingFraction:0.86)` (JuniorPresence.swift:33), while eight other ad-hoc springs live in Panels.swift:456-463, LayerColumn.swift:55/144, Surfaces.swift:299/596, PresenceState.swift:438. Every transition is `.opacity + .scale(anchor: .center)` — surfaces materialize about their own centers at three unrelated screen positions, so nothing reads as coming FROM the assistant. The orb has anticipation machinery already built (`burst`, `impact`, `matT`, and a dormant `pointer` parallax input, OrbRenderer.swift:32-33/69-73) that nothing drives. `Caption.shown` supports partial reveal (PresenceState.swift:56-68) but `say()` sets `shown = words.count` — the one word-streaming feature the model supports is unused. The design reference's whole identity is one curve — `cubic-bezier(.2,.9,.25,1)`, 240-340ms, `translateY(6px) scale(.94)`, staggered 26-80ms — and none of it survived the port.

────────────────────────────────────────
0. THE CURVE FAMILY (foundation for everything below) — Effort S
────────────────────────────────────────
Junior already breathes: the heart pulses at `sin(t * 0.9)` (OrbRenderer.swift:215). Make respiration the unifying metaphor: content is EXHALED from the star and INHALED back. Four curves, total, forever:

```swift
// Motion.swift (new file)
enum JMotion {
    /// Exhale — every arrival. One visible ~3% overshoot, no second bounce.
    /// Swift-native equivalent of the design's cubic-bezier(.2,.9,.25,1) .3s bloom.
    static let arrive  = Animation.spring(response: 0.42, dampingFraction: 0.80)
    /// Settle — re-stacks, drag release, carousel index, zoom. No overshoot.
    static let settle  = Animation.spring(response: 0.32, dampingFraction: 0.92)
    /// Inhale — every departure. Departures are HALF the duration of arrivals and
    /// never spring: things leave with intent, arrive with life.
    static let exhale  = Animation.timingCurve(0.4, 0.0, 0.7, 0.2, duration: 0.20)
    /// Micro — hover, press, focus. Below the threshold of "an animation."
    static let micro   = Animation.easeOut(duration: 0.12)
    /// Quanta: stagger 30ms, anticipation 80ms.
    static let stagger: Double = 0.03
    static let anticipation: Double = 0.08
}
```

Replace the nine scattered springs. `PresenceModel.at()` hardcodes its own spring (PresenceState.swift:438) — give it a curve parameter defaulting to `JMotion.settle`.

WHERE NOT TO ANIMATE (the discipline that makes the rest read):
- Drags — 1:1 with the hand, zero animation while `onChanged` (already correct in LayerColumn.swift:60-68; keep it sacred).
- The AX pointer's POSITION (Panels.swift `AXPointerView`) — it points at real pixels in another app; a spring on its rect is a lie about coordinates. Only its draw-on animates (proposal 8).
- Figure/text updates inside a live panel — use `.contentTransition(.numericText())` on `AnswerView`'s 34pt figure, never a layout spring.
- The caption pill's frame — words move (proposal 4), the container must not pump per word.
- `AVPlayerView` bounds mid-playback — animate the chrome pill, not the player surface.
- Blur in transitions on the 620pt media cards / 820pt video — scale+opacity only there; blur-in is for text panels ≤340pt wide (GPU discipline).

────────────────────────────────────────
1. CONJURE: EVERY SURFACE IS BORN AT THE STAR — Effort M (the signature move)
────────────────────────────────────────
Idea: a surface does not fade in at its slot; it leaves the orb — scale 0.18, blurred, AT the orb's centre — and travels to its resting position with the arrive overshoot. One `Animatable` modifier gives birth and (reversed) the inhale for free.

Why: this is the single highest-leverage change. It converts three unrelated landing zones (caption bottom-centre, column top-right, media centre — Panels.swift:382/419/402) from fragmentation into proof of a single author: everything visibly originates from the same being. It is Disney "staging" + Apple's "content follows the touch," where the touch is Junior.

Sketch:
```swift
struct Conjure: ViewModifier, Animatable {
    var progress: CGFloat        // 0 = inside the star, 1 = at rest
    var orb: CGPoint             // orb centre, window coords
    var rest: CGPoint            // surface's resting centre
    var soft: Bool = true        // false for media/video: no blur
    var animatableData: CGFloat { get { progress } set { progress = newValue } }
    func body(content: Content) -> some View {
        let k = 1 - progress
        content
            .scaleEffect(0.18 + 0.82 * progress,
                         anchor: UnitPoint(x: orb.x > rest.x ? 1 : 0, y: 0.5)) // grows away from the star
            .offset(x: (orb.x - rest.x) * k * 0.85, y: (orb.y - rest.y) * k * 0.85)
            .opacity(min(1, progress * 1.6))
            .blur(radius: soft ? 9 * k : 0)
    }
}
extension AnyTransition {
    static func conjure(orb: CGPoint, rest: CGPoint, soft: Bool = true) -> AnyTransition {
        .modifier(active: Conjure(progress: 0, orb: orb, rest: rest, soft: soft),
                  identity: Conjure(progress: 1, orb: orb, rest: rest, soft: soft))
    }
}
```
Wiring is cheap because the geometry already flows to the right places: `LayerColumn` receives `orbCentre` and computes each layer's origin+size (LayerColumn.swift:109-129) — replace the insertion transition at line 56-58. `PresenceView` has `centre` in scope for caption/media/video/compose (Panels.swift:341) — replace the four `.transition(.opacity.combined(with: .scale(scale: 0.94)))` sites. Symmetric removal = the inhale (proposal 5). The arrival curve comes from the `withAnimation` in `perform()` → `JMotion.arrive`.

────────────────────────────────────────
2. ORB ANTICIPATION: THE STAR LEANS AND FLARES BEFORE IT CONJURES — Effort M
────────────────────────────────────────
Idea: 80ms before a surface appears, the particle sphere leans toward the slot and its heart flares; as the surface departs the star's body, it recoils ~2px with overshoot (follow-through). Disney principle #1 wired into a real particle field.

Why: anticipation is what makes conjuring feel WILLED rather than scheduled. The audience's eye is led to where the content will land before it exists — no more surfaces "appearing behind your back."

Sketch — the renderer already has the pipeline: `pointer`/`pgx`/`pgy` parallax is computed every frame and currently fed zero (OrbRenderer.swift:33, 172-173). Add:
```swift
// OrbRenderer
var leanTarget: CGVector = .zero    // unit direction toward the slot
private var leanV: CGFloat = 0      // underdamped spring state → follow-through for free
func conjure(toward dir: CGVector) { leanTarget = dir; impact = min(1, impact + 0.5) }
// in render(): pgx += ((pointer.x + leanTarget.dx) * 14 - pgx) * min(1, dt * 8)  (spring w/ leanV for recoil)
// decay leanTarget *= 0.90 per frame after 200ms
```
`impact` already drives heart brightness and breath (lines 215, 226) — the flare costs nothing. Sequence it in `JuniorPresence`: `card()`/`answer()`/`media()` compute `dir = normalize(slotCentre − orbCentre)`, call `renderer.conjure(toward: dir)` immediately, then run the surface mutation via `model.at(JMotion.anticipation) { … }`. Plumb one method through `PresenceOrb`/`OrbSurface` (OrbView.swift:148-180) — e.g. a `conjureSeq: (Int, CGVector)` value applied once in `updateNSView`, same pattern as `VideoCommand.seq`.

────────────────────────────────────────
3. STAGGERED CASCADE: ROWS ARE DEALT, NOT DUMPED — Effort S
────────────────────────────────────────
Idea: `AnswerView` rows, `RecallView` memories, `TaskListView` rows, and gallery tab pills land 30ms apart with a 6px rise; each `AnswerRow`'s percent bar then draws 0→value only AFTER its row has landed (payoff after anticipation). The design says exactly this: `transform .34s cubic-bezier(.2,.9,.25,1) ${i * 26}ms` in dc.html.

Why: cascade is how the eye is told "this is a structured answer, read top-down" — and it makes a data panel feel dealt by a croupier instead of pasted. It is the cheapest astonishment per line of code in this list.

Sketch:
```swift
struct CascadeIn: ViewModifier {
    let index: Int
    @State private var on = false
    func body(content: Content) -> some View {
        content.opacity(on ? 1 : 0).offset(y: on ? 0 : 6).blur(radius: on ? 0 : 3)
            .onAppear { withAnimation(JMotion.arrive.delay(Double(index) * JMotion.stagger)) { on = true } }
    }
}
```
Apply in Panels.swift: rows ForEach (lines 179-183), TaskListView rows (228-243), Surfaces.swift RecallView (60-82). For `AnswerRow`'s capsule (lines 206-214): animate `width` from 0 with `JMotion.settle.delay(0.24 + Double(i) * JMotion.stagger)`. Guard: cascade fires only on surface INSERTION, not on `tasks()` refreshes — the identity-churn fix at JuniorPresence.swift:260-263 already ensures rows aren't recreated per poll.

────────────────────────────────────────
4. WORD-BY-WORD CAPTION MATERIALIZATION — Effort M
────────────────────────────────────────
Idea: `say()` streams the caption word by word at speech cadence (~45ms/word, clamped to finish inside the TTS duration): each word blurs+rises in over 180ms. Junior's speech becomes typography condensing out of air, in sync with his voice.

Why: the caption is currently a poster that pops complete before he finishes the first syllable — it decouples voice from face. Materializing words is the strongest "he is speaking, these are HIS words" cue there is, and the model already supports it: `Caption.shown` (PresenceState.swift:56-68) exists precisely for this and is bypassed at JuniorPresence.swift:120.

Sketch: in `say()`, build `Caption` with `shown = 0`, then a cancellable reveal task advancing `model.caption?.shown` (store it beside `advanceTask`). In `hear()` streaming partials, preserve reveal position when the new word array extends the old prefix (word-diff in `Caption` init). CaptionView becomes a wrapping `Layout` of per-word `Text`:
```swift
WrapLayout(spacing: 4) {   // ~40-line Layout impl, macOS 13+
    ForEach(caption.words.indices, id: \.self) { i in
        Text(caption.words[i])
            .opacity(i < caption.shown ? 1 : 0)
            .blur(radius: i < caption.shown ? 0 : 5)
            .offset(y: i < caption.shown ? 0 : 5)
            .animation(JMotion.micro, value: caption.shown)
    }
}
```
Container stays fixed (`.frame(maxWidth: 620)`, Panels.swift:58) so the pill never pumps. On macOS 15+ upgrade the effect to a `TextRenderer` for per-glyph rise, but the per-word tier ships everywhere. Bonus: drive reveal rate from `model.level` — words land faster when he's emphatic.

────────────────────────────────────────
5. RECEDE AS INHALE: SURFACES DRAW BACK INTO THE STAR — Effort M (rides on #1)
────────────────────────────────────────
Idea: expiry and dismissal reverse the conjure: the surface accelerates back along its birth path into the orb (0.20s, `JMotion.exhale`), and the star visibly SWALLOWS it — one-frame contraction then a brightness bump. Full dormancy (`settle()`'s two-phase exit, PresenceState.swift:359-380) becomes: all live surfaces inhale (staggered 30ms, nearest first), the star holds one breath (200ms), then collapses to a point by running its own `matT` materialization in reverse.

Why: "goes away" is currently an opacity apology (`easeOut 0.28` at PresenceState.swift:372). Inhale closes the loop of the metaphor — information came from him and returns to him, so dismissal reads as REMEMBERING rather than deleting. This is the exit that makes people show the app to friends twice.

Sketch: the `Conjure` modifier's removal side already animates progress 1→0 = travel to orb + shrink + blur; the curve comes from whatever `withAnimation` wraps the clear — so route every clear through `JMotion.exhale`: `expire()`'s clear closure (JuniorPresence.swift:39-52), `closeMedia`/`closeVideo` (231/346), `escape()`, and `model.at`'s parameterized curve. Add `OrbRenderer.swallow()`: `impact bump + contract *= 1.04 for ~8 frames` — both hooks exist (lines 155-159, 191). For dormancy add a `dematerialize` flag that runs `matScale` back down (`matT` reversal, line 158) before `sleep()` fires; extend the existing 450ms grace at PresenceState.swift:376 to cover it.

────────────────────────────────────────
6. INTERRUPTION CHOREOGRAPHY: THE SWAP BEAT — Effort M
────────────────────────────────────────
Idea: when a new surface replaces a live one (new card over old card, answer over card), never cross-fade in place. Grammar: old INHALES (0.20s) → star flares one beat (160ms hold) → new CONJURES out (0.42s). The star is the visible courier between the two.

Why: interruptions are where layered UIs fall apart — two unrelated springs overlapping reads as glitch. A fixed swap rhythm (in-beat-out, roughly a quaver at 120bpm) is the kind of signature people FEEL rather than see; it also buys the brain 160ms of latency for free, disguised as intent.

Sketch, in JuniorPresence.swift:
```swift
private func swap(replacing live: Bool, exhale: @escaping () -> Void, arrive: @escaping () -> Void) {
    guard live else { perform(arrive); return }
    model.rouse()
    withAnimation(JMotion.exhale) { exhale() }
    model.at(0.16, curve: JMotion.arrive) { arrive() }   // renderer.conjure() fires here too
}
```
`card()` becomes `swap(replacing: model.card != nil, exhale: { model.card = nil }, arrive: { model.card = c })`; same for `answer()` and `notify()`. Multi-session surfaces (video ≤3, gallery tabs ≤4) deliberately DON'T swap — coexistence is their point; only the evicted oldest (JuniorPresence.swift:196/327) inhales while the newcomer conjures, which the symmetric transition already choreographs.

────────────────────────────────────────
7. MOOD INK: THE ROOM CHANGES COLOR WITH HIS STATE — Effort S
────────────────────────────────────────
Idea: `PresencePalette.accent` stops being static gold and becomes the live mode accent — the full per-mode palette ALREADY EXISTS at PresenceState.swift:26-50 (working teal `#6bd6f2`, result green `#66de8f`, error red `#f7554e`, asking parchment) and is used only by the particle field. Bleed it into every eyebrow, choice-button stroke, progress capsule, drain bar, and the orb hover ring via a slow 0.6s ease crossfade. Motion framing: a lighting change, not a layout change — nothing moves, the whole layer shifts key like a stage wash.

Why: this is the listed "no mood color in surfaces" gap, and color-over-time IS motion design. When the answer card's gold turns green as the result lands, the surfaces stop being furniture and become tissue of the same organism as the star.

Sketch: in `PresenceView` (Panels.swift:332): `var palette: PresencePalette { var p: PresencePalette = dark ? .dark : .light; p.accent = Color(nsColor: model.mode.accent(onLight: !dark)); return p }` plus `.animation(.easeInOut(duration: 0.6), value: model.mode)` at the ZStack root — SwiftUI interpolates `foregroundStyle` colors under animation. Rate-limit: only re-key on `mode.field` + result/error/asking buckets so the wake→listen→think chatter doesn't strobe.

────────────────────────────────────────
8. THE HAND LEAVES THE BODY: GHOST COMET + SELF-DRAWING POINTER — Effort M
────────────────────────────────────────
Idea: `act()` currently teleports the ghost cursor to the target (JuniorPresence.swift:282-289; GhostCursor pulses in place, Panels.swift:656-674). Instead: a gold comet detaches from the orb, pulls back 6% toward the star (anticipation), then arcs along a quadratic bezier to the target in 0.38s, landing as the existing ripple — and the real CGEvent click (`AXActuator`) fires ON landing, not before. The `AXPointerView` hairline box draws itself with `.trim(from: 0, to: p)` over 0.28s, label following 80ms later, instead of `scale(1.12)` fading.

Why: when Junior acts on the user's screen, the motion must argue "I went there and did it." A cursor that materializes at the destination is surveillance; one that travels from his body is agency. This is the demo moment of the whole product.

Sketch: `KeyframeAnimator` (macOS 14) driving `t: 0→1` with a `CubicKeyframe(-0.06, duration: 0.09)` prelude, position = quad-bezier(orbCentre, control lifted 60pt off the chord, target); below macOS 14, an `Animatable` modifier with `progress` on the same path. `model.ghost` gains `from: CGPoint` (set to orb centre at emit). Coordinate with the actuator: callers of `act()` (PresenceBridge.swift) delay `AXActuator.act` by 0.4s so screen truth and theatre agree.

────────────────────────────────────────
9. ONE CLOCK: SHARED-PHASE SHIMMER FOR EVERYTHING THAT WAITS — Effort S
────────────────────────────────────────
Idea: kill the generic navy loading gradients (`PresenceMediaItem.gradient`, PresenceState.swift:115; MediaCard placeholder, Surfaces.swift:349; VideoPanel's spinner-on-gradient, Surfaces.swift:582-586). Replace with the "ember wash": near-black tile `rgba(10,9,15,.80)` with a 6%-opacity gold sweep breathing at exactly the heart's frequency — `sin(now * 0.9)`, computed from a single shared epoch so every waiting surface on screen pulses IN PHASE with each other and with the star's own breath (`sin(t * 0.9)`, OrbRenderer.swift:215; seed `t` from the same epoch in `OrbView.setRunning`).

Why: synchronized micro-motion is subliminal but decisive — the moment two placeholders and the orb breathe together, the layer reads as one organism with one pulse. Asynchronous idle loops are exactly what makes current loading feel "generic."

Sketch: `enum Pulse { static let epoch = Date(); static func phase(_ d: Date) -> Double { sin(d.timeIntervalSince(epoch) * 0.9) } }`; placeholder view = `TimelineView(.animation(minimumInterval: 1/30))` drawing the tile + a `LinearGradient` gold band whose offset/opacity follow `phase`. Also use it for the indeterminate `ProgressDot` glow (Panels.swift:263-270) instead of its private 1.1s loop.

────────────────────────────────────────
10. TELEGRAPHED EXPIRY: THE DRAIN HAIRLINE — Effort S
────────────────────────────────────────
Idea: any surface with a `life` shows a 2pt accent hairline along the tile's bottom edge draining linearly (the design's `jv-drain: scaleX(1→0) linear` — shipped in dc.html, lost in the port). When the engagement re-arm extends life (`expire()`'s 3s extension on cursor-near, JuniorPresence.swift:39-52), the bar refills with a soft `JMotion.settle` — the surface visibly says "I noticed you reading, I'll stay."

Why: Disney's "telegraphing." Right now expiry is a surprise softened only by a spring (PresenceState.swift:436-439 comment admits it). A draining hairline makes ephemerality legible — and the REFILL on engagement is a genuinely charming beat that shows off the existing cursor-empathy system, which today is invisible intelligence.

Sketch: store `expiresAt: Date?` + `lifeTotal` per layer on `PresenceModel` (set inside `expire()`); in `panelSheet()` (PresenceSheet.swift:170-200) overlay `TimelineView(.animation(minimumInterval: 0.1))` → `Rectangle().fill(palette.accent).frame(height: 2).scaleEffect(x: remaining/total, anchor: .leading)` clipped to the tile's bottom corner radius. Zero cost when `expiresAt == nil` (pinned, asks, user-held).

────────────────────────────────────────
BUILD ORDER (dependency-aware): 0 → 1 → 5 → 3 → 7 → 4 → 2 → 6 → 10 → 9 → 8. Items 0+1+3+7 alone (~2 focused days) convert the layer from "fragmented pills" to a single choreographed body; 2, 5 and 8 are the astonishment tier.

Key files: /Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/Panels.swift (PresenceView composition, transitions, palette), JuniorPresence.swift (perform/expire/swap sequencing), LayerColumn.swift (column transitions), OrbRenderer.swift (lean/flare/swallow hooks: pointer, burst, impact, matT), PresenceState.swift (Caption.shown, model.at curve param, expiresAt), OrbView.swift (conjure plumbing into the renderer), Surfaces.swift + PresenceSheet.swift (cascade, shimmer, drain hairline). New file: Motion.swift (JMotion + Conjure + CascadeIn + Pulse + WrapLayout).