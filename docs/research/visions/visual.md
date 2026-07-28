# Visual Systems Designer — "One Language" Proposals for the Junior Presence Layer

Source audited: `/Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/*.swift` (all 13 files read). Reference: `~/Downloads/junior-presence-layer-design/project/design_handoff_junior_presence_layer/Junior Presence Layer v2.dc.html` (token block at lines 1329–1381: `fill rgba(10,9,15,.80)`, `hair rgba(255,255,255,.10)`, `hairSoft .07`, wash `inset:-20px -26px; blur(34px) saturate(.86)`, 34px/−.02em figures, mono eyebrows `.12–.16em`).

---

## A. The current-state inconsistency table (from code, not vibes)

**Container/pill recipes — 8 distinct treatments where the design has 2:**

| Surface | Recipe | Where |
|---|---|---|
| THE tile (correct) | R16 continuous, `rgba(10,9,15)×tileOpacity(.8)`, gradient hairline white .16→.07 @1pt, shadow .45/r34/y22, pad 14h/12v, wash bleed −26/−20 | `PresenceSheet.swift:170–200` |
| Media control pill | Capsule `.black.opacity(0.45)`, stroke white .10 @0.5, pad 14/7 | `Surfaces.swift:326–328` |
| Video header pill | same recipe **re-typed inline** (duplicated, will drift) | `Surfaces.swift:576–579` |
| Gallery tab tray | Capsule `.black.opacity(0.3)`; chips: active `white .12`, inactive `black .35` | `Surfaces.swift:278,283` |
| Trace chip | Capsule stroke-only `hair @0.5`, no fill, pad 8/4 | `Surfaces.swift:176–178` |
| Whisper badge | Capsule stroke-only `hair @0.5`, pad 9/5 | `Surfaces.swift:200–202` |
| Choice button | Capsule hover-fill `white .07`, stroke accent .4/.7 @0.5, pad 12/6 | `Panels.swift:119–125` |
| Lightbox arrow | Circle `black .22/.4` | `Surfaces.swift:433` |

Four different raw-black alphas (.22/.3/.35/.45) against a design whose dark body is never pure black — it is `rgba(10,9,15,…)` on `#08070c`. Three hairline recipes (flat .10@0.5, `hair`@0.5, gradient .16→.07@1.0).

**Type — 14 distinct sizes** (census via grep across Presence/*.swift): 8, 9, 9.5, 10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 15, 34. Mono tracking is 1.4 on the eyebrow (`Panels.swift:36–38`), 0.8 on whisper (`Surfaces.swift:196–197`), 0.5 on the lightbox caption (`Surfaces.swift:400`). All `.system` default — no `.monospacedDigit` on the 34pt figure (`Panels.swift:167–168`).

**Radius — 6 values:** 4 (`Panels.swift:291`), 7 (`Surfaces.swift:96`), 12 (`Surfaces.swift:367,582`), 16 (`PresenceSheet.swift:186`), 18 (`Surfaces.swift:408`), Capsule.

**Shadows — 4 recipes:** .45/r34/y22 (tile), .4/r18/y8 (media card `Surfaces.swift:369`), .5/r40/y16 (lightbox `:409`), .5/r40/y26 (video `:593`).

**Motion — 7 spring variants:** (0.34,0.82), (0.38,0.86), (0.42,0.84), (0.45,0.85), (0.32,0.86), (0.35,0.85), (0.40,0.85) across `Panels.swift:456–463`, `JuniorPresence.swift:33,232,254`, `Surfaces.swift:299`, `LayerColumn.swift:55,144`. Four different arrival transitions: caption `.opacity`, media/video `.opacity+scale(.94)`, column layers asymmetric offset/scale (`LayerColumn.swift:56–58`), orb `.opacity+scale(.86)`.

**Mood — the map exists, nothing reads it:** `PresenceMode.accent(onLight:)` defines 8 mode accents (`PresenceState.swift:26–50`) and **zero surfaces consume it**. Surfaces use one static `#e4b45a` (`Panels.swift:19`). GhostCursor hardcodes the hex twice (`Panels.swift:662,666`); tasks hardcode a 4-hex palette (`PresenceState.swift:100`).

**Off-palette loading:** navy-blue gradients `#1c2333→#0e1420` (`PresenceState.swift:115`) and `#141322→#0b0a12` + system `ProgressView` (`Surfaces.swift:583–586`) — cold blue in a solar-gold universe.

**Light-ink breakage:** pills/labels hardcode `.white`/`.black` (`Surfaces.swift:278,283,327,551–552,578`) so `ink=light` produces white text on white-ish pills.

---

## B. The system (the spec the proposals implement)

**Type scale — 5 named sizes** (14 → 5):
- `figure` 34 semibold, tracking −0.8, `.monospacedDigit()`
- `title` 15 semibold (card titles, caption text)
- `body` 12.5 regular, lineSpacing 3 (subs, transcript, answer body)
- `label` 11 medium (buttons, task names, media captions, video titles)
- `mono` 10 monospaced (meta, timestamps, counters) — with variant `eyebrow`: mono 10 medium, uppercase, tracking 1.4, mood ink. Glyph-only buttons ride `mono` size.

**Spacing:** 4pt grid — 4 / 8 / 12 / 16 / 24. Tile pad 16h/12v, pill pad 12h/6v, column gap 12, wash bleed −26/−20 (unchanged).

**Radius:** `chip` 6 · `content` 12 (images/video) · `tile` 16 · `hero` 20 (lightbox) · Capsule for pills. Kill 4/7/18.

**Materials — exactly three:**
- **THE TILE** = the existing `.panelSheet()` recipe (`PresenceSheet.swift:170–200`). It is already the reference-correct one; it becomes the *only* seated surface.
- **THE PILL** = Capsule, fill `Color(red:10/255,9/255,15/255).opacity(0.62)` (never raw black), hairline white .10 @0.5 (light ink: black .10), shadow `float` (.35/r12/y4). For micro-chrome that floats over content.
- **THE SCRIM** = clear→`rgba(4,3,10,.72)` gradient for on-image text; full-screen `rgba(4,3,10,.6)` + ultraThin for the lightbox (already at `Surfaces.swift:384` — canonize).

**Shadows:** 2 elevations — `float` .35/r12/y4 (pills), `seated` .45/r34/y22 (tiles, media, video, lightbox).

**Motion:** 2 springs — `arrive` (0.38, 0.86), `settle` (0.32, 0.86) — plus `hover` easeOut 0.12.

---

## C. Proposals

### 1. `PresenceDesign.swift` — the token sheet as code, with a lint gate — **M**
**Idea:** One new file: `JType`, `JSpace`, `JRadius`, `JShadow`, `JMotion`, `JMaterial` enums carrying the spec above; mechanical sweep replacing every inline literal in `Panels.swift`, `Surfaces.swift`, `LayerColumn.swift`, `PresenceSheet.swift`. Then a build-phase grep gate: the Xcode target fails if `Color.white.opacity|Color.black.opacity|NSColor(hex:|\.system\(size:` appears in Presence/*.swift outside `PresenceDesign.swift` (a 6-line `Run Script` phase). 
**Why:** Fragmentation is regression-by-default; a token file without enforcement decays in a week. The gate is what makes "one language" permanent — Linear ships this way. It also fixes light-ink for free: when fills come from palette tokens, `ink=light` stops producing white-on-white (`Surfaces.swift:278,551–552`). 
**Sketch:** `extension Font { static let jFigure = Font.system(size: 34, weight: .semibold).monospacedDigit() … }`; `extension View { func jPill(_ palette: PresencePalette) -> some View }`. `PresencePalette` (`Panels.swift:8–28`) grows `tileInk`, `pillFill`, `scrim` members so *all* color flows through it.

### 2. One pill, one component: `HandleBar` — **S/M**
**Idea:** The media control pill, video header, gallery tab tray, whisper badge, trace chips, and compose bar collapse into a single `HandleBar { leading | content | controls }` component wearing THE PILL. Compose stops being a full tile (`Surfaces.swift:242–243`) and becomes the pill grown wide — it sits in the caption's slot, so they should be siblings, not different species. Whisper stops being a lone badge under the orb (`Panels.swift:386–389`) and becomes a `speaker.slash` glyph inside the caption bar. 
**Why:** These six surfaces are the layer's "hands" — when they're all one object, the user's motor memory transfers (close is always the rightmost 22×22 hit target, title is always `label`, counters always `mono`). Also deletes the literal duplicated code at `Surfaces.swift:303–328` vs `547–579`. 
**Sketch:** `struct HandleBar<Leading:View, Trailing:View>: View` with fixed pad 12/6, `JShadow.float`; `MediaCarousel` and `VideoPanel` pass slots. Tab chips become `HandleChip` (active: `white .12` fill + mood hairline; inactive: transparent + `hover` fill).

### 3. The mood thread — surfaces whisper the orb's state — **M**
**Idea:** `accent(onLight:)` finally gets consumed, under three hard rules that prevent christmas lights: (a) exactly **two sanctioned carriers** per surface — the eyebrow ink and the tile hairline's *top stop* (mood at .22 replacing white .16); (b) the mood color is **blended 65% toward standing gold** before use (`working` cyan arrives as a cool-gold shift, `result` green as a leaf-gold), except `error`, which passes through pure — alarm must read; (c) mood changes **lag** ~600ms easeOut so surfaces breathe into the new state instead of flicking. Progress inks (task `ProgressDot`, `AnswerRow` bar fill) also take the blended mood — killing the arbitrary 4-hex task palette (`PresenceState.swift:100`) and the hardcoded GhostCursor gold (`Panels.swift:662,666`). 
**Why:** This is the signature nobody else has: the whole desktop faintly *knows* what Junior is doing. A card born during `working` carries a cool top-light; the moment the result lands, the hairline warms. Sub-perceptual until you look for it — then addictive. 
**Sketch:** `PresencePalette` gains `mood: Color`; computed once in `PresenceView.palette` (`Panels.swift:332–334`) as `mix(accent(onLight:), #e4b45a, 0.65)` (lift the private `mix` from `OrbRenderer.swift:383` into `PresenceDesign`). `PresenceEyebrow` (`Panels.swift:31–41`) takes `palette.mood`. `panelSheet()` gains `mood: Color?` param for the stroke gradient top stop (`PresenceSheet.swift:190–195`) — every call site already holds a palette. Mode mutations already run inside `perform()`'s animation (`JuniorPresence.swift:33`); Color interpolates natively.

### 4. The caption becomes "the voice line" — the most-seen surface, rebuilt — **L**
**Idea:** Three moves on `CaptionView` (`Panels.swift:47–60`): 
(a) **Word materialization.** The streaming plumbing already exists and is unused — `Caption.words/shown` (`PresenceState.swift:56–68`) is always fully shown because `say()` builds it final (`JuniorPresence.swift:120`). Render words as individual `Text`s in a wrapping `Layout`, each arriving with 90ms staggered opacity+2pt-blur-in; for `say()`, drive `shown` on a ~240ms cadence via `model.at` (or TTS word timings when the host has them) so the caption *types itself as Junior speaks*. 
(b) **The breath tick.** A 2×14pt rounded gold bar at the leading edge whose height rides `model.level` (already published, `PresenceState.swift:311`) — the caption visibly breathes with the voice; in whisper mode the tick is replaced by `speaker.slash` in `mono` ink. 
(c) **The progress hairline.** A 1pt mood-gold underline growing `shown/words.count` across the tile's bottom edge — you can *see* how much of the sentence remains, which quietly justifies the caption's expiry (`JuniorPresence.swift:128–135`). Unfinished ASR partials drop the current whole-block `.opacity(0.72)` for a trailing-word shimmer only. 
**Why:** The caption is on screen more than everything else combined; today it is a plain 15pt system string on a tile. This makes it the product's face — the thing screenshots get taken of. 
**Sketch:** macOS 13+ `Layout` protocol `FlowLayout` (~40 lines); word views `.transition(.opacity.combined(with: .blur))` keyed by index; `.animation(JMotion.arrive, value: caption.shown)`. Tick is a `Capsule().fill(palette.mood)` with `.animation(.easeOut(0.12), value: model.level)` bucketed like the orb sheet already buckets breath (`OrbView.swift:132`).

### 5. Genesis — one arrival grammar, and surfaces born from the orb — **M**
**Idea:** Replace the four unrelated transitions with a single `.genesis(from: orbCentre)` token: insertion = opacity + scale 0.90 **anchored on the orb-facing edge** + 10pt offset along the orb→home vector + 3pt blur-in; removal = the inverse at 0.8× speed. Plus the conjure cue: a 3pt gold spark that leaves the orb and traces a 240ms quadratic path to the surface's landing point a beat before it materializes. Caption is exempt (it rises from the bottom — it is the mouth, not a conjured object). 
**Why:** "Surfaces don't feel BORN from the orb" is the exact gap. When everything enters along the vector from the star, the layer stops being six windows and becomes one organism with a center of gravity. One grammar also collapses the transition census into a token. 
**Sketch:** `AnyTransition.modifier(active: GenesisModifier(progress: 0, vector: v), identity: …)`. `LayerColumn` already computes both `orbCentre` and every origin (`LayerColumn.swift:109–129`) — pass the unit vector into `Layer` (`:49–58`, replacing the asymmetric transition); `PresenceView` knows `centre` for media/video (`Panels.swift:392–421`). Spark: a `SparkLayer` `Canvas` + `TimelineView` sibling in `PresenceView`; `JuniorPresence.perform()` appends `(from, to, at)` to a small published array when a surface key goes nil→non-nil; hit-testing untouched (spark is `allowsHitTesting(false)`).

### 6. Gilding, not gradients — loading and empty states in-palette — **S**
**Idea:** Kill the navy placeholders. `JMaterial.pending` = `#16131f → #0a090f` (the ink family) with a slow 8%-alpha gold diagonal shimmer band drifting across (TimelineView-driven offset, 2.6s period) — loading reads as "gold being poured", not a generic skeleton. Gallery items awaiting images additionally get faint orb-dust: a static scatter of the renderer's own 64pt soft sprites at ~6% (reuse `OrbRenderer.sprite`, `OrbRenderer.swift:354–369` — lift to a shared helper). Video placeholder drops the system `ProgressView` (`Surfaces.swift:586`) for the existing indeterminate `ProgressDot` (`Panels.swift:250–275`) in mood ink. Recall's "Nothing yet" (`Surfaces.swift:54–57`) becomes an eyebrow-style mono line + dim 11pt orb glyph. 
**Why:** Loading is where cheapness shows first; in-palette waiting states are the difference between "webview" and "material". Reusing the orb's own sprite makes even placeholders genetically Junior. 
**Sketch:** Replace defaults at `PresenceState.swift:115` and `Surfaces.swift:583–586`; shimmer is a masked `LinearGradient` offset by `timeline.date` — zero timers, pauses when dormant since the view unmounts.

### 7. Figures that count — the 34pt moment — **S**
**Idea:** The `figure` becomes the layer's showpiece: `.monospacedDigit()` (no reflow as values change), `.contentTransition(.numericText())` so an updated answer *rolls* to the new number, digits arriving with the same genesis stagger as caption words; `AnswerRow` bars animate from 0 to their percent on arrival (currently static, `Panels.swift:206–213`) in blended mood ink with the amount in `mono`. 
**Why:** The design's screenshots sell 34pt figures as the hero; a figure that rolls into place reads as *measured, live* rather than pasted. Cheapest astonishment-per-line in this list. 
**Sketch:** `Panels.swift:166–169` — add the two modifiers (macOS 13+); bar animation via `@State appear` + `.animation(JMotion.arrive.delay(0.12), value: appear)` in `AnswerRow`.

### 8. One hover voice — the interaction-state token — **S**
**Idea:** A single `.jHover()` modifier: 0.12s easeOut, fill `white .06` (light ink: `black .05`), pressed scale 0.96 @ 0.10s, `pointingHand` push/pop, and — for draggable surfaces — a "lift": shadow deepens float→seated and scale 1.01 while `DragGesture` is active. Applied to `ChoiceButton` (`Panels.swift:110–136`), `HoverRow` (`Surfaces.swift:89–102`), `LightboxArrow` (`:422–438`), tab chips (`:272–284`, currently no hover), close glyphs, and the `Layer`/`DraggableSurface` drag paths (`LayerColumn.swift:60–68`, `Panels.swift:561–585`). 
**Why:** Today hover behavior is four dialects (accent fill vs white fill vs opacity vs nothing). One reflex everywhere is precisely what makes an OS-level surface feel engineered; the drag-lift makes "everything is draggable" *discoverable*, which it currently isn't. 
**Sketch:** ButtonStyle + ViewModifier pair in `PresenceDesign.swift`; drag-lift reads a `@GestureState` bool already available at both drag sites.

### 9. The eyebrow chyron — one header line on every surface — **S**
**Idea:** Every surface opens with the same 22pt-tall header row: mood-ink `PresenceEyebrow` left, `mono` meta right, optional 22×22 glyph controls — cards/answers/notices already comply (`Panels.swift:74–82,150–163`); extend to the carousel (currently headerless — tabs float unlabeled), compose (`ASK JUNIOR` eyebrow instead of the bare chevron, `Surfaces.swift:218–221`), and the lightbox caption (`:397–404`). 
**Why:** The mono-gold eyebrow is the design language's wordmark. When *every* conjured object carries it, any screenshot of any surface is instantly identifiable as Junior — that is what a visual identity is for. 
**Sketch:** `SurfaceHeader(eyebrow:meta:controls:)` in `PresenceDesign.swift`; six call sites, deletes three hand-rolled header HStacks.

---

**Sequencing:** 1 → 2/8/9 (they're the sweep's component layer) → 3 → 6/7 → 4 → 5. Proposals 3, 4, 5 are the identity moves; 1, 2, 8, 9 are the substrate that stops them from decaying. Total estimate: ~2 focused days for the substrate, ~2 for the identity moves.