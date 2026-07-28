# ONE STAR — The Junior Presence Design Language
*Design Director synthesis of the Spatial, Motion, Visual, and Micro visions. One law, one build plan.*

---

## 1. THE DESIGN LANGUAGE (one page)

### The Law
**Everything derives from the star.** The orb is the body; every other pixel is either born from it, arranged around it, lit by it, or colored by its state. Any element that cannot answer "how do I relate to the orb?" does not ship. Four derivations:

**SPACE — the orb is the origin.**
- One pure solver per frame: `StagePlan.solve(surfaces, screen, orbCentre, userHeld, occupancy) → [SurfaceID: CGRect]`. No view ever calls `.position()` with a constant again.
- Three regions, computed from the orb's position, never from constants:
  - **RAIL** — status satellites (tasks, trace, notice, receipt cards) hugging the orb, fanned on a *shallow* arc away from the nearest corner (arc bow ≤ 6pt per slot; degrades to a straight column when angular room is tight).
  - **STAGE** — content tenants (video, gallery, answer, lightbox): the largest rectangle containing neither orb nor Ribbon. Tenant grammar by count: 1 → centred at 62% Stage width; 2 → side-by-side, equal height, 24pt gutter; 3 → 2-up + 1, by Stage aspect. Newest tenant (the one voice steers) takes the cell nearest the orb. Survivors *heal* into vacated cells.
  - **RIBBON** — the mouth: caption, compose, and ask-chips are one morphing object with a fixed bottom-centre home.
- **Z-Constitution:** 0–9 AX pointer/ghost · 10–19 Rail · 20–39 Stage · 40–49 Ribbon · 50+ lightbox. Hover = +5 z within band.
- **Keep-outs:** disc around the orb of radius `orbSize × 0.62 + 12`; the Ribbon band. No solver placement may enter either. Gutters: 24pt between surfaces, 20pt to screen edges. Spacing grid: 4 / 8 / 12 / 16 / 24.
- User-held surfaces are **exclusion zones**; the solver reflows the world around the user's hand, live.

**MOTION — the star breathes; content is exhaled and inhaled.**
Four curves, total, forever (`Motion.swift`):
```swift
arrive = .spring(response: 0.42, dampingFraction: 0.80)   // every arrival; ONE ~3% overshoot
settle = .spring(response: 0.32, dampingFraction: 0.92)   // re-stacks, heals, drag release; no overshoot
exhale = .timingCurve(0.4, 0, 0.7, 0.2, duration: 0.20)   // every departure; never springs
micro  = .easeOut(duration: 0.12)                          // hover/press/focus
stagger = 0.03s · anticipation = 0.08s · swapBeat = 0.16s
```
- **Conjure/Inhale:** every surface is born at the star (scale 0.18, blurred, at orbCentre) and travels its vector to rest; removal reverses along the birth path. Departures are half the duration of arrivals.
- **Anticipation:** 80ms before a conjure, the star leans toward the destination and its heart flares; on swallow, it contracts one frame and brightens.
- **The swap beat:** replacement is never a cross-fade. Old inhales (0.20s) → star flares (0.16s hold) → new conjures (0.42s). The star is the visible courier.
- **Where motion is forbidden:** drags are 1:1 with the hand; the AX pointer's *position* never animates (it points at real pixels); live figures use `.contentTransition(.numericText())`, never layout springs; the caption container never pumps; `AVPlayerView` bounds never animate mid-playback; blur-in only on text panels ≤ 340pt wide.
- **One clock:** everything that waits pulses at the heart's frequency, `sin(t × 0.9)`, from one shared epoch — placeholders, ProgressDot, the orb itself, in phase.

**LIGHT — the orb is the sun.**
Every shadow is cast *away from the orb*: `offset = normalize(surfaceCentre − orbCentre) × 10`, with a warm rim on the orb-facing hairline edge. Two elevations only: `float` (.35 / r12 / y4 — pills) and `seated` (.45 / r34 / y22 — tiles, media, lightbox). The star leans toward the cursor (renderer's dormant `pointer` input, finally fed).

**MATERIAL — three recipes, no raw black, ever.**
- **TILE** (the only seated surface): R16 continuous · fill `rgba(10,9,15) × 0.80` · gradient hairline 1pt, white .16 → .07 (top stop = mood at .22) · shadow `seated` (light-vector offset) · pad 16h/12v · wash bleed −26h/−20v, `blur(34) saturate(.86)`.
- **PILL** (floating chrome): Capsule · fill `rgb(10,9,15) @ 0.62` · hairline white .10 @ 0.5 (light ink: black .10) · shadow `float` · pad 12h/6v.
- **SCRIM:** clear → `rgba(4,3,10,.72)` for on-image text; lightbox = `rgba(4,3,10,.6)` + ultraThin.
- **Radius:** chip 6 · content 12 · tile 16 · hero 20 · Capsule. Kill 4/7/18.

**TYPE — five sizes, one wordmark.**
`figure` 34 semibold, tracking −0.8, `.monospacedDigit()` · `title` 15 semibold · `body` 12.5, lineSpacing 3 · `label` 11 medium · `mono` 10 monospaced — with the **eyebrow** variant (mono 10 medium, uppercase, tracking 1.4, mood ink) opening *every* surface as a 22pt header row. The eyebrow is the wordmark.

**MOOD — the room knows what he's doing, quietly.**
`mood = mix(mode.accent, #e4b45a, 0.65 toward gold)` — working arrives as cool-gold, result as leaf-gold. **Error passes through pure** (alarm must read). Exactly **two carriers** per surface: eyebrow ink + tile hairline top stop (plus progress fills: task dots, answer bars, drain hairline, ghost cursor). Mood changes lag 600ms easeOut and re-key only on field/result/error/asking buckets — never per wake→listen→think flicker. Nothing else may take mood ink. No navy anywhere: waiting states are the ember wash (near-black ink tile + 6–8% gold sweep on the shared clock).

---

## 2. RANKED BUILD LIST (by identity-impact; signature moves first)

**#1 · CONJURE / INHALE — every surface born from the star, dying into it** — **M** *(Motion 1+5 ∪ Spatial 2 ∪ Visual 5, unified)*
The single highest-leverage change: converts three unrelated landing zones into proof of one author.
Files: new `Motion.swift`; `Panels.swift` (4 transition sites: 382, 402, 419, 441), `LayerColumn.swift:56-58`, `JuniorPresence.swift` (route every clear through `exhale`; extend `settle()` grace at PresenceState.swift:376 to cover the 30ms-staggered, nearest-first dismissal), `OrbRenderer.swift` (`swallow()`: impact bump + `contract *= 1.04` ~8 frames).
```swift
struct Conjure: ViewModifier, Animatable {
    var progress: CGFloat; var orb: CGPoint; var rest: CGPoint; var soft = true
    var animatableData: CGFloat { get { progress } set { progress = newValue } }
    func body(content: Content) -> some View {
        let k = 1 - progress
        content
            .scaleEffect(0.18 + 0.82 * progress,
                         anchor: UnitPoint(x: orb.x > rest.x ? 1 : 0, y: 0.5))
            .offset(x: (orb.x - rest.x) * k * 0.85, y: (orb.y - rest.y) * k * 0.85)
            .opacity(min(1, progress * 1.6))
            .blur(radius: soft ? 9 * k : 0)          // soft=false for media/video (GPU rule)
    }
}
extension AnyTransition {
    static func conjure(orb: CGPoint, rest: CGPoint, soft: Bool = true) -> AnyTransition {
        .modifier(active: Conjure(progress: 0, orb: orb, rest: rest, soft: soft),
                  identity: Conjure(progress: 1, orb: orb, rest: rest, soft: soft))
    }
}
```
Removal side *is* the inhale — same modifier, `exhale` curve. Caption is exempt (it rises from the Ribbon: it is the mouth, not a conjured object).

**#2 · THE STAGE — one placement solver; Rail / Stage / Ribbon; tenant grammar** — **L** *(Spatial 1+3+9)*
Deletes all five hardcoded position systems and the literal collisions (caption vs compose vs carousel pill; video cascade on the carousel). Law struct first, engine second.
Files: new `Stage.swift` (`SpatialLaw` + `StagePlan.solve`); `Panels.swift` (delete `.position()` at 382, 402, 419, 441; apply `plan.frame(for:)`), `LayerColumn.swift:109-129` (origins() becomes the Rail branch, with the shallow-arc bow), `Surfaces.swift:265, 541-542` (VideoPanel/MediaCarousel accept an assigned cell, keep 16:9-fit), `PresenceState.swift:179-203` (layout keys → `SurfaceID` with per-instance UUID).
```swift
struct SpatialLaw {
    static let gutter: CGFloat = 24, edge: CGFloat = 20
    static func orbKeepOut(_ c: CGPoint, orbSize: CGFloat) -> CGPath { /* disc r = orbSize*0.62+12 */ }
    enum ZBand: Int { case pointer = 0, rail = 10, stage = 20, ribbon = 40, modal = 50 }
}
struct StagePlan {
    let frames: [SurfaceID: CGRect]
    static func solve(surfaces: [Surface], screen: CGRect, orb: CGPoint,
                      held: [SurfaceID: CGRect], occupancy: OccupancyGrid?) -> StagePlan {
        // 1. Ribbon band (fixed).  2. Rail slots: arc fan from orb, clamp to edges.
        // 3. Stage = largest rect ∌ orb ∌ ribbon; assign tenant cells by count (1/2/2+1),
        //    newest tenant nearest orb; held rects are exclusion zones; score cells by occupancy.
    }
}
```
Every mutation already runs in `withAnimation` (JuniorPresence.swift:33) → reflows and heals animate free under `settle`. Dev overlay draws bands/keep-outs/hotRects (click-through system already computes every rect).

**#3 · THE STAR NOTICES — pointer lean, anticipation flare, breathing halo** — **S/M** *(Motion 2 ∪ Micro 2 ∪ Spatial 7b)*
Biggest identity-per-line ratio in the codebase: the parallax input exists and is fed zero.
Files: `OrbRenderer.swift` (feed `pointer` at :33; add `conjure(toward:)` lean w/ underdamped recoil on the existing `pgx/pgy` smoothing :172-173; `impact` flare), `PresenceController.swift:156-159` (cursor poll → throttled `pointerNorm`, dedup >2px), `OrbView.swift:164-177` (plumb, same pattern as `VideoCommand.seq`), `Panels.swift:360-367` (static halo → `TimelineView` breathing ring, radius `orbSize*(0.72 + 0.03·sin(t·1.8))`, opacity ∝ proximity), `JuniorPresence.swift` (`card()/answer()/media()` fire `renderer.conjure(toward: dir)` then mutate via `model.at(0.08)`).
```swift
// OrbRenderer
var leanTarget: CGVector = .zero
func conjure(toward dir: CGVector) { leanTarget = dir; impact = min(1, impact + 0.5) }
// render(): pgx += ((pointer.x + leanTarget.dx) * 14 - pgx) * min(1, dt * 8)
// decay leanTarget *= 0.90/frame after 200ms → recoil = follow-through for free
```

**#4 · THE VOICE LINE — Ribbon morph + word-by-word caption + breath tick** — **L** *(Spatial 4 ∪ Motion 4 ∪ Visual 4)*
The most-seen surface becomes the product's face. One bottom lane that *morphs* caption ↔ compose ↔ ask-chips via `matchedGeometryEffect`; words condense out of air in sync with TTS.
Files: new `RibbonView` (hosts CaptionView/ComposeBar in one `@Namespace`); `JuniorPresence.swift:120` (`say()` sets `shown = 0` + cancellable reveal task, ~45ms/word clamped to TTS duration; `hear()` preserves reveal on prefix-extension), `PresenceState.swift:56-68` (word-diff in Caption init), `Panels.swift:47-60` (CaptionView → `WrapLayout` of per-word `Text`s), `PresenceController.swift:38-45` (key-status observer unchanged).
```swift
WrapLayout(spacing: 4) {
    ForEach(caption.words.indices, id: \.self) { i in
        Text(caption.words[i])
            .opacity(i < caption.shown ? 1 : 0)
            .blur(radius: i < caption.shown ? 0 : 5)
            .offset(y: i < caption.shown ? 0 : 5)
            .animation(JMotion.micro, value: caption.shown)
    }
}
.frame(maxWidth: 620)   // container NEVER pumps
```
Plus: 2×14pt leading breath tick riding `model.level` (bucketed like OrbView:132); 1pt mood underline growing `shown/words.count` (justifies expiry). Asking-card choices dock into the Ribbon's trailing edge when `mode == .asking`; receipts stay in the Rail.

**#5 · MOOD THREAD — the desktop faintly knows what he's doing** — **M** *(Visual 3, superseding Motion 7's full bleed)*
Files: `PresenceDesign.swift` (lift `mix` from OrbRenderer.swift:383), `Panels.swift:332-334` (`palette.mood` computed once), `Panels.swift:31-41` (eyebrow ink), `PresenceSheet.swift:190-195` (`panelSheet(mood:)` top hairline stop @ .22), `PresenceState.swift:100` (kill 4-hex task palette), `Panels.swift:662,666` (ghost cursor gold → mood).
```swift
// PresenceView
var palette: PresencePalette {
    var p: PresencePalette = dark ? .dark : .light
    p.mood = mix(model.mode.accent(onLight: !dark), .jGold, 0.65)   // error bypasses the blend
    return p
}
// root: .animation(.easeOut(duration: 0.6), value: model.modeBucket)  // field/result/error/asking only
```

**#6 · SURFACES HAVE MASS — pickup/settle drag, hover lift, snap-home, slot ghosts** — **M** *(Micro 1+8 ∪ Spatial 6)*
Drag is the most-touched, deadest interaction. Requires #2's `SurfaceID` (fixes the all-videos-share-one-key teleport bug, PresenceState.swift:179-184).
Files: one shared modifier replacing both gesture blocks (`LayerColumn.swift:60-68`, `Panels.swift:561-585`); ghost = 2-line gold hairline overlay in `PresenceView` at the solver's nearest legal slot.
```swift
content()
    .scaleEffect(dragging ? 1.02 : hover ? 1.008 : 1)
    .brightness(hover ? 0.02 : 0)
    .shadow(color: .black.opacity(dragging ? 0.28 : 0), radius: 44, y: 30)  // altitude atop seated
    .gesture(DragGesture(minimumDistance: 3)
        .onChanged { g in
            if !dragging { dragging = true; NSCursor.closedHand.push() }
            drag = g.translation                       // 1:1, zero animation — sacred
        }
        .onEnded { g in
            NSCursor.pop()
            let drop = origin + g.translation
            if drop.distance(to: stackOrigin) < 28 { model.release(id) }   // snap-home click
            else { model.place(id, at: nearestLegalSlot(drop) ?? drop) }
            withAnimation(.spring(response: 0.34, dampingFraction: 0.62)) {
                dragging = false; drag = .zero          // the settle bounce = the weight
            }
        })
    .animation(.spring(response: 0.22, dampingFraction: 0.75), value: dragging)
```
Held rects feed the solver as exclusion zones → the world reflows around your hand, live.

**#7 · THE LIGHT SOURCE — shadows cast away from the orb** — **S** *(Spatial 7a)*
Cheapest signature move; reinforces orb-as-origin in every *static* screenshot.
Files: `PresenceSheet.swift:197` (replace `(x:0, y:22)`), light point threaded via environment from `PresenceView`.
```swift
func panelSheet(_ palette: PresencePalette, lightFrom orb: CGPoint? = nil) -> some View {
    let v = orb.map { normalize(centre - $0) } ?? CGVector(dx: 0, dy: 1)
    return self.shadow(color: .black.opacity(0.45), radius: 34,
                       x: v.dx * 10, y: max(6, v.dy * 10 + 12))
    // + warm rim: hairline gradient start biased toward the orb-facing edge
}
```

**#8 · THE SWAP BEAT — interruption choreography** — **S/M** *(Motion 6)*
Fixed in-beat-out rhythm; buys 160ms of latency disguised as intent.
Files: `JuniorPresence.swift` (`card()`, `answer()`, `notify()` route through `swap`; multi-session video/gallery deliberately exempt — only the evicted oldest inhales).
```swift
private func swap(replacing live: Bool, exhale out: @escaping () -> Void,
                  arrive in_: @escaping () -> Void) {
    guard live else { perform(in_); return }
    model.rouse()
    withAnimation(JMotion.exhale) { out() }
    model.at(JMotion.swapBeat, curve: JMotion.arrive) {  // renderer.conjure() fires here too
        in_()
    }
}
```

---

*(Items below: no sketch required — spec + files.)*

**#9 · PresenceDesign.swift — tokens + lint gate + light-ink fix** — **M** *(Visual 1)*. `JType/JSpace/JRadius/JShadow/JMaterial` + `PresencePalette.{tileInk,pillFill,scrim,mood}`; mechanical sweep of 14 type sizes → 5, 6 radii → 4, 4 shadows → 2, 8 container recipes → 3; build-phase grep gate failing on `Color.white.opacity|Color.black.opacity|NSColor(hex:|\.system\(size:` outside the token file. *This is PR #1 chronologically — the substrate that stops everything above from decaying.*

**#10 · HandleBar + GlyphButton — one pill, one control** — **M** *(Visual 2+9 ∪ Micro 3)*. Media pill, video header (deletes the duplicated recipe Surfaces.swift:303-328 vs 547-579), gallery tray, whisper badge, trace chips, compose → one `HandleBar` wearing THE PILL; every glyph control → `GlyphButton` (hover disc + ink-to-white + 90° xmark twist, press 0.85 @ spring(0.16, 0.55), pointing hand). Eyebrow chyron (`SurfaceHeader`) extended to carousel, compose, lightbox. Eight dead spots come alive in one file.

**#11 · DEALT, NOT DUMPED — cascade rows + rolling figures** — **S** *(Motion 3 ∪ Visual 7)*. `CascadeIn(index:)` (30ms stagger, 6px rise, 3pt blur) on Answer/Recall/Task rows and tab pills — insertion only, never on `tasks()` refresh; `AnswerRow` bars draw 0→value after landing (`settle.delay(0.24 + i·0.03)`); the 34pt figure gets `.monospacedDigit()` + `.contentTransition(.numericText())`. Files: `Panels.swift:166-169, 179-183, 206-243`, `Surfaces.swift:60-82`.

**#12 · THE DRAIN HAIRLINE — telegraphed expiry with the charming refill** — **S** *(Motion 10)*. 2pt mood hairline draining along the tile's bottom edge; refills with `settle` when cursor-near re-arms life (JuniorPresence.swift:39-52) — makes the invisible cursor-empathy system visible. Files: `PresenceState.swift` (`expiresAt/lifeTotal`), `PresenceSheet.swift:170-200` (TimelineView overlay; zero cost when nil).

**#13 · ONE CLOCK — ember-wash waiting states** — **S** *(Motion 9 ∪ Visual 6, minus orb-dust)*. Kill the navy gradients (PresenceState.swift:115, Surfaces.swift:583-586) and the system ProgressView; shared-epoch `Pulse.phase = sin(t·0.9)` gold sweep so every placeholder breathes in phase with the star; ProgressDot joins the clock; seed renderer `t` from the same epoch.

**#14 · THE CAROUSEL SHOWPIECE — rubber-band scrub, magnetic dots, sliding tabs** — **M** *(Micro 4+5+6)*. `ScrollFlip` → `ScrollCatcher` streaming deltas+phase: cards track fractionally (`d = (i − index) − scrub/148`), tanh-resistance stretch ~40pt at the ends, spring-snap past half-step; dots get gaussian Dock magnification + active-capsule slide + press-drag scrub; tabs get one `matchedGeometryEffect` capsule + hover brighten. Files: `Surfaces.swift:270-311, 602-623`.

**#15 · KEYBOARD TIER 1 + weighted dismissal** — **S/M** *(Micro 7-tier1 + 9)*. Where the window is *already key* (lightbox/zoomed-video/compose — PresenceController.swift:38-45): ←/→ step, space play-pause/slideshow, ↑ recalls last compose line — generalize `EscapeCatcher` → `KeyCatcher(keys:)`, local monitor, consume. Hold-to-commit ring (0.45s, `Circle().trim` in mood ink, spring-decay on early release) on the one costly misclick: closing a playing video.

**#16 · CONSIDERATE LANDING — place over his empty screen, not his work** — **M** *(Spatial 8)*. Coarse occupancy grid from `CGWindowListCopyWindowInfo` bounds (no permission needed) + `AXReader.focusedElementFrame()` as a hard avoid; cached 0.5s, `SheetAdaptor.minimumInterval` throttle discipline; feeds #2's cell scoring; falls back to centre-stage when nothing is free. The "employee, not popup" thesis made spatial. Ships last: it needs the solver mature.

**Dependency-aware build sequence:** 9 → 1 → 7 → 3 → 11 → 5 → 2 → 6 → 4 → 8 → 10 → 12 → 13 → 14 → 15 → 16.
(9+1+7+3+11 ≈ two focused days and the layer already reads as one choreographed body; 2/6/4 are the architecture week; the rest are polish sprints.)

---

## 3. KILL LIST — rejected ideas, with reasons

1. **Full polar Orbit Rail (Spatial #5).** Satellites on a true arc re-fanning around a dragged orb is screenshot-bait that fights readability: text tiles at varying angles/radii break scan order, the degenerate cases (orb in a corner, mid-edge, 4+ layers) all collapse back to a column anyway, and it competes with the Stage solver as a second placement authority. **Kept:** a ≤6pt arc *bow* inside the Rail branch — the flavor without the physics homework.
2. **Ghost-comet with 0.4s delayed real click (Motion #8).** Never let theatre delay actuation: a CGEvent that fires 400ms after the user saw "Junior clicked" is a race against the real screen (menus close, pages scroll) and breaks the system's truthfulness. **Kept:** the self-drawing AX pointer (`trim` 0→1, 0.28s) and a comet capped at ≤180ms *with the click on comet-launch, not landing*, may return later as a flagged experiment.
3. **Spark trail on surface birth (Visual #5's spark layer).** Two birth metaphors compete: if the surface itself visibly leaves the star (Conjure, #1), a separate particle courier arriving first is redundant ornament and a second Canvas to keep at 60fps. One metaphor, executed perfectly.
4. **±2.4° velocity tilt while dragging (Micro #1).** Rotation on rectangles full of 10-12pt text reads as glitch, not weight, and it violates our own sacred rule (drag is 1:1 — the hand defines truth). Pickup scale + altitude shadow + settle bounce carry the mass story alone.
5. **±1.5° rotation3DEffect parallax on Stage tenants (Spatial #7b, second half).** 3D-tilting an `AVPlayerView` and 820pt media surfaces per cursor move is a GPU tax and a motion-sickness risk for a sub-perceptual payoff. The orb leans (#3), shadows point home (#7) — the space already feels lit and alive.
6. **Tier-2 hover-armed *global* keyboard observe (Micro #7).** A global monitor can't consume: the space bar that play-pauses Junior's video *also types a space into the frontmost document*. Double-delivery of keystrokes into other apps is a correctness bug wearing a delight costume. Keyboard only where the window is key (Tier 1, #15).
7. **Drag-resizable Stage cells (Spatial #3 L-option).** Resize handles, min-size negotiation, persistence, and solver conflicts — a week of chrome for a power feature nobody asked for. The 1/2/3 tenant grammar makes resizing unnecessary; revisit only if real usage shows fights with the solver.
8. **Orb-dust sprite scatter in placeholders (Visual #6).** Sprinkling the renderer's particle sprites onto static loading tiles dilutes the one hard rule that particles = the living body. The shared-clock ember wash (#13) already makes waiting genetically Junior.
9. **Word-reveal rate driven by `model.level` ("emphatic = faster words", Motion #4 bonus).** Couples typography cadence to mic amplitude — noisy input would make the caption stutter and jitter. Reveal is clamped to TTS duration, period. The breath tick is where `level` belongs.
10. **Full mood bleed into every stroke/fill (Motion #7 as written).** Eight mode accents across all surfaces = christmas lights and strobing during wake→listen→think chatter. Superseded by the two-carrier / 65%-gold-blend / 600ms-lag / bucketed re-key rule (#5). Same idea, disciplined into a signature.
11. **Per-glyph `TextRenderer` caption effects (macOS 15 tier).** Gold-plating an unshipped feature for one OS version while the per-word tier ships everywhere. Revisit after #4 has lived on screen for a month.
12. **Nine scattered springs and four arrival transitions (status quo).** The incumbent design is also on the kill list: (0.34,0.82), (0.38,0.86), (0.42,0.84), (0.45,0.85), (0.35,0.85), (0.40,0.85), asymmetric column offsets, `.scale(0.94)` center-pops — all deleted by the four-curve family, enforced by #9's lint gate.

---

**Canonical paths:** `/Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/` — `Panels.swift`, `JuniorPresence.swift`, `LayerColumn.swift`, `Surfaces.swift`, `PresenceState.swift`, `PresenceController.swift`, `PresenceSheet.swift`, `OrbRenderer.swift`, `OrbView.swift`. New files: `PresenceDesign.swift`, `Motion.swift`, `Stage.swift`, `RibbonView.swift`.