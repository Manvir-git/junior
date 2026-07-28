SPATIAL ARCHITECT — 9 proposals for the Junior presence layer
(Source read: all 13 files in /Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/. Line refs are current as of this read.)

The core diagnosis, spatially: the layer has no coordinate philosophy. The orb is the assistant's body, but nothing else knows it. Caption is hardcoded to `(w/2, h-96)` (Panels.swift:382), compose to the same point (Panels.swift:441), videos to `(w/2 + vi*52, h*0.44 + vi*44)` — a cascade (Panels.swift:402-403), the carousel to `(w/2, h*0.42)` — directly under the videos (Panels.swift:419), and the column stacks top-down from the orb (LayerColumn.swift:109-129). Five placement systems, zero shared law. Every proposal below builds ONE spatial system with the orb as its origin.

---

**1. THE STAGE — a declarative placement engine replacing all five hardcoded position systems** (flagship)

Idea: One pure function per frame: `StagePlan.solve(live surfaces, screen, orbCentre, userHeld, occlusions) → [SurfaceID: CGRect]`. It partitions the screen into three named regions derived from the orb's position, not constants: the **Rail** (status: tasks/trace/notice — hugs the orb), the **Stage** (content: videos/galleries/lightbox — the largest rectangle NOT containing the orb or the ribbon), and the **Ribbon** (conversation: caption/compose/ask — bottom lane, see #4). Surfaces declare a class; the plan assigns frames; `PresenceView` just applies `plan.frame(for:)` with the springs already in place.

Why: This is the difference between "panels appear places" and "the assistant has a spatial mind." Every other proposal (arrangement grammar, collision law, emanation) needs one authority to write into. It also fixes the literal collisions today: caption vs compose vs carousel pill all bottom-center, video stack sitting on the carousel.

Implementation: New `Stage.swift`. Input geometry already exists: `geo.size`, `orbCentre` (Panels.swift:341), measured sizes via the `LayerSizes` preference (LayerColumn.swift:9-24 — generalize the key from `LayerKey` to a `SurfaceID`), `model.layout`/`userHeld` (PresenceState.swift:342-356). `LayerColumn.origins()` becomes one branch of the solver; the ad-hoc `.position()` calls in `PresenceView` (Panels.swift:382, 402, 419, 441) all delete. Because every mutation already runs inside `withAnimation` (JuniorPresence.swift:33), reflows animate for free. Effort: L — but it's the keystone; do it first and #3/#4/#6/#8 become S each.

**2. EMANATION LIFECYCLE — every surface is born from the orb and dies into it**

Idea: A single `emanate(from: orbCentre)` transition used by every surface: insertion scales from 0.25 at an anchor pointed at the orb, travels the last 15% of the orb→destination vector, with a 60ms head start where the star fires a *directional* burst toward the destination (the renderer already has the vocabulary: `burst` and `matT` re-form the star from a point, OrbRenderer.swift:20). Removal reverses — surface shrinks back along its vector into the star, and the star does a tiny swallow pulse (`impact`, OrbRenderer.swift:70). On `dismiss()`, stagger removals ~40ms by distance, furthest first: the layer visibly *returns to the body* before the orb recedes.

Why: This is THE identity move. Today insertion is generic `.opacity + .scale(0.94)` everywhere (Panels.swift:404, 420; LayerColumn.swift:56-58) — surfaces materialize from nowhere, which is exactly why the layer feels fragmented. If everything is provably born from and dies into one point, the screen reads as a single organism no matter how many surfaces are up.

Implementation: `AnyTransition` can't see geometry, so use `.modifier(active:identity:)` with a `GeometryEffect` that lerps translation along `(orbCentre − surfaceCentre)` and scale, with orbCentre injected via `.environment`. Add `OrbRenderer.cast(toward: CGVector)` — bias the existing wake-burst particle velocities along a vector for ~300ms (the burst code path is already there; this is a weighting term). For the staggered dismiss, `PresenceModel.settle()` already runs a two-phase exit with a 450ms grace (PresenceState.swift:366-379) — extend the grace to cover the stagger. Effort: M.

**3. STAGE GRAMMAR — auto-arrangement for multi-content (2 videos + gallery + answer)**

Idea: Content surfaces are *tenants* of the Stage region; the solver assigns cells by count, not by cascade: 1 tenant → centred at ~62% Stage width (golden-section, breathing room all around); 2 → side-by-side, equal heights, 24pt gutter; 3 → 2-up + 1 below or 2+1 column depending on Stage aspect. A tenant closing makes the survivors *heal* into the bigger cells with the spring. Newest tenant (the one voice steers, Panels.swift:395) always takes the cell nearest the orb — the assistant's attention has a geography.

Why: The cascade (`+52, +44` per index) plus the carousel at the same y is the single most amateur spatial tell in the current build; simultaneous media is also the most demoable "astonishing" moment — two videos snapping into a considered split-screen on a voice command is a thing Apple's own UI does not do.

Implementation: In `Stage.swift` (#1). The blocker is that `VideoPanel` hardcodes `playerW/playerH = 820/461 or 1280/720` (Surfaces.swift:541-542) and `MediaCarousel` hardcodes `cardSize = 620×414` (Surfaces.swift:265) — both must accept an assigned cell size and keep 16:9 / fit within it. Cap tenant count is already 3 videos + galleries-as-tabs (JuniorPresence.swift:196, 326), so the grammar needs exactly four layouts. Effort: M (L if you also make cells resizable by drag-on-edges).

**4. THE RIBBON — one mouth: caption, compose, and ask are the same physical object**

Idea: A single bottom-centre lane object that *morphs* between its three states instead of swapping views: the caption tile becomes the compose field via `matchedGeometryEffect` when the user clicks the orb (text he was reading slides up, input cursor lands where the voice was); an `ask()` with choices docks its chips into the ribbon's trailing edge rather than spawning a column card; the carousel's control pill (Surfaces.swift:303-329) docks into the ribbon when a gallery is the only tenant. The ribbon is the one surface with a fixed home — it's the conversation, and conversation deserves an address.

Why: Speech-in, speech-out, and typed-in are one channel in reality; making them one continuous object on screen is a legibility and identity win ("Junior speaks from one place"). And it removes the standing conflict where caption and compose fight for the exact same point (Panels.swift:382 vs 441, currently resolved by mutual exclusion `model.compose == nil`).

Implementation: New `RibbonView` hosting `CaptionView`/`ComposeBar` in one `@Namespace`; state driven by `model.caption`/`model.compose`/`model.card?.choices` (an asking card routes here when `mode == .asking`, stays in the column when it's a receipt). The window already takes key status for compose via the `model.$compose` observer (PresenceController.swift:38-45) — unchanged. Effort: M.

**5. THE ORBIT RAIL — status surfaces arc around the body instead of stacking in a straight column**

Idea: Replace the column's linear y-accumulation with polar slots on a shallow arc centred on the orb: radius `orbSize/2 + 22` growing per slot, angles fanning away from the nearest screen corner (orb top-right → arc opens down-left, ~200°→290°). Tasks and trace sit closest (glanceable status), notice/card/answer next. When the orb is dragged, the whole constellation glides to re-fan around its new home — the surfaces are visibly *satellites*.

Why: A straight top-down stack of tiles is a notification tray — that's Apple's grammar. An arc holding formation around the star is Junior's, instantly recognizable in every screenshot, and it makes the orb-as-body idea true even at rest. It also naturally consumes the orb-overlap fade hack (LayerColumn.swift:42-47): satellites can't sit on the star by construction.

Implementation: All in `LayerColumn.origins()` (LayerColumn.swift:109-129): compute slot angle+radius per live key, convert to top-left origin using the measured sizes, keep the existing screen-edge clamps and the `model.layout[key]` user-override branch. Degenerate gracefully to today's column when angular room < needed (orb dragged into a tight corner or mid-screen edge). Effort: S/M — self-contained, shippable before #1, folds into it later.

**6. DRAG AS CURATION — per-instance identity, slot ghosts, reciprocal reflow**

Idea: Three fixes to make user placement feel intended. (a) Per-instance layout identity: today all videos share the single `LayerKey.video` (PresenceState.swift:179-184), so `DraggableSurface` applies one saved offset to *every* player (Panels.swift:396-400 + 561-591) — drag one video and its sibling teleports too. Key layout by surface UUID. (b) Slot ghosts: while dragging, the Stage solver shows a gold hairline rounded-rect at the nearest legal slot (corners, halves, Stage cells) — the visionOS placement-preview move — and the surface springs into it on release. (c) Reciprocal reflow: a user-held rect becomes an *exclusion zone* in the solver; auto-placed tenants re-solve around it live during the drag, not after.

Why: Dragging is the only physical dialogue the user has with the layer; today it's raw-offset with silent global side effects. Snap-with-preview + the world rearranging around your hand is the "addictive" tactile feel the owner is asking for.

Implementation: (a) change `model.layout`/`userHeld` keys from `LayerKey` to a `SurfaceID` enum-with-UUID; `LayoutStore` (PresenceState.swift:186-203) persists stable keys for singletons, session-only for videos. (b+c) in the solver (#1); ghost is a 2-line overlay in `PresenceView`. The stale-position sweep on display change (PresenceController.swift:123-136) carries over unchanged. Effort: M.

**7. THE ORB IS THE LIGHT SOURCE — shadows and micro-parallax obey the star** (cheapest signature move here)

Idea: Two physics lies that unify everything. (a) Every `panelSheet` shadow currently drops straight down `(x:0, y:22)` (PresenceSheet.swift:197). Instead, cast it *away from the orb*: `offset = normalize(surfaceCentre − orbCentre) × 10`, subtle gold-warmed rim on the orb-facing hairline edge. Surfaces near the star are lit by it; the whole composition points home. (b) Wire the renderer's dormant parallax input — `OrbRenderer.pointer` exists and is documented "wire to the cursor for a full-screen one" but is never fed (OrbRenderer.swift:32-33) — from the cursor position the controller already polls every 50ms (PresenceController.swift:156-159). The star's shell leans a degree toward your hand; add ±1.5° `rotation3DEffect` on Stage tenants along the same vector.

Why: Nobody will name it, everyone will feel it: the layer stops being flat stickers and becomes a lit space with one sun. It's also the only proposal that reinforces orb-as-origin in *every static screenshot*, not just during motion.

Implementation: `panelSheet()` takes an optional `lightFrom: CGPoint` (threaded via environment from `PresenceView`); one normalize + two shadow params. Parallax: pass the polled cursor point into `model`, `OrbSurface.updateNSView` (OrbView.swift:164-177) already pushes renderer fields per frame. Respect `appearance.motion` for the rotation. Effort: S.

**8. CONSIDERATE LANDING — the layer places content over the user's *empty* screen, not his work**

Idea: The Stage solver weights candidate cells by what's actually under them: prefer desktop/empty regions, avoid the frontmost app's window and especially the focused element Junior may be pointing at. An answer card lands *beside* the document you're reading; a video opens over the empty half of the screen. When nothing is free, fall back to today's centre-stage.

Why: This is the "employee, not popup" thesis (the owner's north star) made spatial: a colleague doesn't put a card on top of the paragraph you're reading. No commercial overlay does this; it is a genuine astonishment feature and a pure superpower of the full-screen-overlay architecture.

Implementation: The infra is largely present: `WallpaperProbe` proves the rect-sampling pattern (BackdropProbe.swift:46-210), and `CGWindowListCopyWindowInfo(.optionOnScreenOnly…)` returns window *bounds* without any permission (names need screen-recording; we don't need names) — build a coarse occupancy grid per solve, cached 0.5s, same throttle discipline as `SheetAdaptor.minimumInterval` (PresenceSheet.swift:16). The AX focused-element rect is already available via `AXReader.focusedElementFrame()` (PresenceController.swift:272-283) for the "don't cover what he's reading" term. Feed the grid into #1's scoring. Effort: M.

**9. THE Z-CONSTITUTION + SACRED RING — codified depth bands and keep-outs**

Idea: A written, enforced spatial law: z-bands (0-9 AX pointer/ghost, 10-19 rail, 20-39 stage tenants, 40-49 ribbon, 50+ modal lightbox — today only videos `20+vi` and lightbox `50` are deliberate, Panels.swift:405, 453); a keep-out disc around the orb (radius `orbSize × 0.62 + 12`) and a keep-out band for the Ribbon that *no* solver placement may enter — replacing the current one-off fade hack that only protects column layers while videos/carousel/caption can still sit on the star (LayerColumn.swift:42-47); minimum 24pt gutters between any two surfaces and 20pt to screen edges (today scattered as magic numbers: 20/24 in LayerColumn.swift:123-126, 96 in Panels.swift). Hover-raise: a hovered tenant gets +5 z within its band and +2% scale — Stage Manager's "the one you're touching comes forward."

Why: Grammar is what makes many simultaneous surfaces read as *arranged* rather than *piled*. Codifying it as one `SpatialLaw` struct consumed by the solver is also what keeps the next six features (and the next contributor) from re-fragmenting the layer.

Implementation: `SpatialLaw` constants + a debug overlay (dev mode already exists: `model.dev`, trace chips) that draws the bands, keep-outs, and hotRects — the click-through system (Panels.swift:599-616, PresenceController.swift:172-199) already computes every rect needed to visualize it. Effort: S, and it's the correct PR #1 of this whole program: law first, then the engine (#1), then the choreography (#2/#3), then the astonishments (#7/#8).

---

Suggested build order: 9 → 5 → 7 (three small, immediately visible wins) → 1 → 3 → 2 → 4 → 6 → 8.
Key files: /Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/Panels.swift (PresenceView composition — all hardcoded positions), LayerColumn.swift (column solver to replace), Surfaces.swift (fixed tenant sizes to parameterize), PresenceState.swift (layout store/LayerKey identity), PresenceController.swift (cursor poll, screen changes), OrbRenderer.swift (burst/pointer hooks), PresenceSheet.swift (panelSheet shadow/light).