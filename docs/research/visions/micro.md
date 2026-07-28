Audit complete — read all 13 files in `/Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/`. Report follows.

---

# MICRO-INTERACTION AUDIT + PROPOSALS — Junior Presence Layer

## A. Hand-response audit (from code, not vibes)

**Alive (has real feedback):**
- `ChoiceButton` (Panels.swift:110-136) — hover fill + stroke brighten, press scale 0.96, pointing hand. The best interaction in the codebase; nothing else reaches this bar.
- `HoverRow` recall rows (Surfaces.swift:89-102) — hover wash, press opacity. No cursor change.
- `LightboxArrow` (Surfaces.swift:422-438) — hover opacity/disc. No scale, no cursor.
- Orb handle (Panels.swift:488-514) — hover shows a halo, but the halo is a **static 1px stroke circle** (Panels.swift:360-367): it appears, then does nothing. Dead-alive.

**Dead (tappable but gives nothing back):**
- Carousel dots (Surfaces.swift:305-311) — tappable with 3x hit area, zero hover growth, no cursor.
- Side carousel cards (Surfaces.swift:287-296) — clickable (`onGo`) but no hover lift, no cursor; nothing says "click me to bring me forward."
- Gallery tabs (Surfaces.swift:272-284) — cursor change only; active state is a **static fill swap**, no sliding indicator.
- Every close button: Notice (Surfaces.swift:17-22), Transcript (122-127), carousel pill (316-324), video header (566-574) — four hand-rolled xmarks, three visual styles, zero hover/press states (video header buttons change only the cursor).
- Pin button (Panels.swift:157-163) — state flips with no animation.
- **All dragging** — `Layer` (LayerColumn.swift:60-68), `DraggableSurface` (Panels.swift:561-585), orb drag (Panels.swift:502-514): pure offset. No pickup scale, no shadow change, no closed-hand cursor, no settle. Surfaces are weightless — the single biggest reason the layer feels less physical than it is.
- `ScrollFlip` (Surfaces.swift:602-623) — hard 24pt threshold, no partial follow, no rubber-band at ends; overscroll dies silently.
- Compose bar (Surfaces.swift:209-246) — "esc" text button dead; no submit feedback.

**Keyboard:** Escape only (EscapeCatcher Panels.swift:620-653, global monitor PresenceController.swift:49-53). No arrows, no space, anywhere — including the lightbox, where the window IS key (PresenceController.swift:38-45) and consuming keys would be free.

**Platform note that shapes everything below:** the window is a non-activating panel that is key only during compose/lightbox/zoomed-video. Local monitors can consume keys only then; elsewhere, hover-gated *global observe* is the honest tool — precedent already set by the Esc monitor's "acceptable trade" comment (PresenceController.swift:48-53).

---

## B. Proposals

### 1. Surfaces have mass — pickup/settle drag physics (signature move)
**Idea:** Every draggable surface lifts when grabbed: scale 1.02, an *additional* altitude shadow on top of the tile's seated shadow, ±2.4° velocity tilt while moving, closed-hand cursor; on release it settles with a bounce (dampingFraction ~0.62). Bonus: **snap-home** — drop within 28pt of the panel's natural column slot and it clicks back into the auto-stack (clears `model.layout[key]`, hairline flashes once).
**Why:** Drag is the most-touched interaction in the layer and currently the deadest. Pickup physics is the Family-school move that makes a UI feel like objects, and snap-home makes "Reset positions" a gesture instead of a context-menu item.
**Sketch:** One shared modifier replacing the twin gesture blocks in `Layer` (LayerColumn.swift:60-68) and `DraggableSurface` (Panels.swift:574-582):
```swift
@State private var dragging = false
@State private var tilt: CGFloat = 0

content()
    .scaleEffect(dragging ? 1.02 : 1)
    .rotationEffect(.degrees(tilt), anchor: .top)
    .shadow(color: .black.opacity(dragging ? 0.28 : 0), radius: 44, y: 30)  // adds to panelSheet's seat shadow (PresenceSheet.swift:197)
    .gesture(DragGesture(minimumDistance: 3)
        .onChanged { g in
            if !dragging { dragging = true; NSCursor.closedHand.push() }
            tilt = max(-2.4, min(2.4, (g.translation.width - drag.width) * 0.35))
            drag = g.translation
        }
        .onEnded { g in
            NSCursor.pop()
            let drop = CGPoint(x: origin.x + g.translation.width, y: origin.y + g.translation.height)
            if hypot(drop.x - stackOrigin.x, drop.y - stackOrigin.y) < 28 {
                model.layout[key] = nil; model.userHeld.remove(key)   // snap home
            } else { model.place(key, at: drop) }
            withAnimation(.spring(response: 0.34, dampingFraction: 0.62)) {
                dragging = false; tilt = 0; drag = .zero
            }
        })
    .animation(.spring(response: 0.22, dampingFraction: 0.75), value: dragging)
```
`stackOrigin` is what `origins()` (LayerColumn.swift:109-129) computes when `layout[key] == nil` — pass it into `Layer` alongside `origin`. Orb drag (Panels.swift:502-514) gets the same cursor + a 1.04 scale pulse on the star via a short `burst` (see #4). **Effort: M**

### 2. The orb notices your hand — pointer lean + breathing halo + hold-to-talk
**Idea:** (a) Wire the renderer's already-built-but-never-fed parallax input (`OrbRenderer.pointer`, OrbRenderer.swift:33 — comment literally says "wire to the cursor") so the star leans a few px toward the cursor as it approaches; (b) replace the static hover ring with a breathing one (opacity/scale oscillate at the heart's rhythm, tightening as the cursor closes in — anticipation, not decoration); (c) press-and-hold the orb = push-to-talk: particles contract like an inhale (`contract` path already exists), a ring fills clockwise, release starts listening.
**Why:** This is the identity moment. A creature that turns toward your hand before you touch it is the difference between an overlay and a presence — and 80% of the machinery is already in the renderer, dormant.
**Sketch:** The controller's 50ms poll already has the cursor in overlay coords (`p`, PresenceController.swift:187). Add a throttled `@Published var pointerNorm: CGPoint` on `PresenceModel` (dedup on >2px change — same plumbing pattern as `level`), set it from `updateClickThrough` as the clamped, normalized offset from the orb centre within a 3-orb-radii falloff. Pass through `PresenceOrb` → `OrbSurface.updateNSView` (OrbView.swift:164-177): `v.renderer.pointer = ...`. The renderer's existing `pgx/pgy` smoothing (OrbRenderer.swift:172-173) does the rest. Halo: swap the static Circle (Panels.swift:360-367) for a `TimelineView(.animation)`-driven stroke whose radius = `orbSize * (0.72 + 0.03 * sin(t * 1.8))` and opacity scales with proximity. Hold: `.simultaneousGesture(LongPressGesture(minimumDuration: 0.4))` on the orb handle, driving `junior.listen()` on success; ring = `Circle().trim(from: 0, to: holdProgress)`. **Effort: S** for the lean (it is one wire), **M** with halo + hold.

### 3. One `GlyphButton` — close-button micro-rotation, pin pop, unified control feel
**Idea:** A single component for every glyph control: hover → ink to full white + disc wash fades in + **xmark twists 90°**; press → scale 0.85 with a stiff spring; pointing hand built in. Pin gets its own beat: fills with an overshoot spring from -15° tilt.
**Why:** Eight dead spots become alive with one file, and the layer's controls stop being four dialects. The 90° twist is a Family-school signature — small, cheap, instantly "us."
**Sketch:**
```swift
struct GlyphButton: View {
    let system: String
    var twist = false                    // xmarks pass true
    var action: () -> Void
    @State private var hover = false, down = false
    var body: some View {
        Image(systemName: system)
            .font(.system(size: 9.5, weight: .bold))
            .foregroundStyle(.white.opacity(hover ? 1 : 0.7))
            .rotationEffect(.degrees(twist && hover ? 90 : 0))
            .frame(width: 22, height: 22)
            .background(Circle().fill(.white.opacity(hover ? 0.10 : 0)))
            .scaleEffect(down ? 0.85 : 1)
            .contentShape(Circle())
            .onHover { hover = $0; $0 ? NSCursor.pointingHand.push() : NSCursor.pop() }
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { _ in down = true }
                .onEnded { _ in down = false; action() })
            .animation(.spring(response: 0.25, dampingFraction: 0.7), value: hover)
            .animation(.spring(response: 0.16, dampingFraction: 0.55), value: down)
    }
}
```
Drop into Surfaces.swift:17-22, 122-127, 316-324, 555-574; pin at Panels.swift:157-163 with `pin.fill` + `.symbolEffect`/rotation spring. **Effort: S**

### 4. Dock-magnetic dots that morph into a pill + scrub
**Idea:** Carousel dots grow under the approaching cursor with a gaussian falloff (true Dock magnification — neighbours swell too, before you're on them); the active dot is a 16pt capsule, not a dot, and the capsule *slides* between positions; press-drag across the strip scrubs the gallery.
**Why:** Dots are the smallest target in the layer and currently give nothing. Magnetic growth makes a 5px target feel 20px; scrubbing turns ten clicks into one gesture. This is precisely the "addictive" texture the bar demands.
**Sketch:** Replace Surfaces.swift:304-311:
```swift
HStack(spacing: 5) {
    ForEach(media.items.indices, id: \.self) { i in
        Capsule().fill(i == media.index ? palette.accent : palette.muted2.opacity(0.4))
            .frame(width: i == media.index ? 16 : 5, height: 5)
            .scaleEffect(magnify(i))          // 1 + 0.9 * exp(-((centerX(i)-cursorX)/18)^2)
    }
}
.contentShape(Rectangle().inset(by: -10))
.onContinuousHover { phase in                  // macOS 13+
    if case .active(let p) = phase { cursorX = p.x } else { cursorX = nil }
}
.gesture(DragGesture(minimumDistance: 0)
    .onChanged { onGo(nearestIndex(to: $0.location.x)) })
.animation(.spring(response: 0.28, dampingFraction: 0.7), value: media.index)
```
`centerX(i)` is trivial from the fixed 5pt/5px metrics. **Effort: S**

### 5. Tabs that slide — matchedGeometryEffect capsule + hover preview
**Idea:** The active-tab capsule becomes one shared shape that *slides* between tabs; inactive tabs brighten on hover with a ghost wash; a scroll gesture over the tab bar cycles galleries (reuse the existing `ScrollFlip`).
**Why:** Tab switches are currently a binary repaint — the one place multi-gallery (the layer's flagship trick) should feel continuous. A sliding indicator reads as *the same object moving*, which is the whole design language of "conjured by the orb."
**Sketch:** In `MediaCarousel` (Surfaces.swift:270-284): add `@Namespace private var tabNS`; delete the per-tab fill and put behind each label:
```swift
.background {
    if i == activeTab {
        Capsule().fill(Color.white.opacity(0.12))
            .matchedGeometryEffect(id: "activeTab", in: tabNS)
    }
}
```
with `.animation(.spring(response: 0.30, dampingFraction: 0.80), value: activeTab)` on the HStack, per-tab `@State hover` for ink brighten (needs a tiny `TabChip` subview), and `.background(ScrollFlip { onTab(clamp(activeTab + $0)) })` on the bar. **Effort: S**

### 6. Rubber-band carousel — cards follow the finger, ends push back
**Idea:** Rework `ScrollFlip` to stream deltas + gesture phase instead of a hard threshold. Cards track the scroll fractionally between indices, snap with a spring on release past half a step, and at either end the whole fan stretches ~40pt with tanh resistance and springs back.
**Why:** Currently nothing moves until 24pt of scroll, then the deck teleports one slot; overscroll at the end is silently swallowed. Elastic ends are how the hand *feels* "that's all of them" without reading the counter.
**Sketch:** Surfaces.swift:602-623:
```swift
final class ScrollCatcher: NSView {
    var onPan: ((CGFloat, NSEvent.Phase) -> Void)?
    override func scrollWheel(with e: NSEvent) {
        onPan?(e.scrollingDeltaX + e.scrollingDeltaY,
               e.phase != [] ? e.phase : e.momentumPhase)
    }
}
```
`MediaCarousel` gains `@State private var scrub: CGFloat = 0`; the card transform (Surfaces.swift:289-293) uses `let d = CGFloat(i - media.index) - scrub / 148` so offset/scale/opacity all interpolate for free. At the ends: `scrub = 40 * tanh(raw / 120)`. On `.ended`: commit `onGo(±1)` if `|scrub| > 74`, else spring to 0 with `dampingFraction: 0.6`. **Effort: M**

### 7. A keyboard grammar per surface (consume where key, observe where hovered)
**Idea:** Two-tier keyboard:
- **Tier 1 — window is key (consume):** Lightbox: ←/→ step, space toggles `autoAdvance` slideshow, Esc closes (exists). Zoomed video: space play/pause, ←/→ seek ±10, f exits fullscreen. Compose: ↑ recalls the last submitted line.
- **Tier 2 — hover-armed global observe (cannot consume; same trade as the Esc monitor):** cursor over the carousel → ←/→ flip images; cursor over a video → space play/pause via `junior.videoControl`; cursor over a choice card → Enter fires the primary choice, 1..9 fire by index.
**Why:** The lightbox is a slideshow you can only drive with the mouse today, while the window is *already key* there — arrows are free delight. Hover-as-consent for tier 2 matches the existing engagement model (`model.mediaHovered`, `lastEngagedAt`) exactly: pointing at a thing is addressing it.
**Sketch:** Generalize `EscapeCatcher` (Panels.swift:620-653) into `KeyCatcher(keys: [UInt16: () -> Void])` mounted by the lightbox/compose (local monitor, `return nil` to consume — legal because those states force `acceptsKeys` on, PresenceController.swift:38-45). Tier 2 lives beside the Esc global monitor in `PresenceController.install()`:
```swift
NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] e in
    guard let self, self.model.awake else { return }
    Task { @MainActor in
        switch e.keyCode {
        case 123 where self.model.mediaHovered: self.junior.mediaStep(-1)
        case 124 where self.model.mediaHovered: self.junior.mediaStep(1)
        case 49  where self.model.videoHovered: self.junior.videoControl("toggle")
        default: break
        }
    }
}
```
(`videoHovered` = a one-line `onHover` on `VideoPanel`, mirroring `mediaHovered` at Panels.swift:416.) **Effort: M**

### 8. Hover lift for every floating surface — "you could pick me up"
**Idea:** Non-drag hover on any panel: scale 1.008, hairline brightens, +0.02 brightness — a lift measured in *just perceptible*; open-hand cursor after a 150ms dwell (buttons inside still push pointing-hand on top of it via the NSCursor stack). Side carousel cards get a stronger version: hover pulls a background card toward the front (scale +0.03, opacity +0.1) previewing "click to focus."
**Why:** Hover is how a Mac UI says "I'm real" before commitment. Today panels and side cards are inert until clicked; the affordance for the layer's best feature (drag anywhere) is a tooltip. The lift *is* the affordance.
**Sketch:** In `Layer` (LayerColumn.swift:49-70), fold into proposal 1's modifier: `@State hover`; `.scaleEffect(dragging ? 1.02 : hover ? 1.008 : 1).brightness(hover ? 0.02 : 0).onHover { ... dwell-timer → NSCursor.openHand.push() }`. `MediaCard` (Surfaces.swift:334-371) gains `@State hover` applied in the parent's transform chain: `.scaleEffect(baseScale + (hover && d != 0 ? 0.03 : 0))` + pointing hand. **Effort: S/M**

### 9. Hold-to-commit for destructive acts — the ring that fills
**Idea:** Anything that destroys real state gets press-and-hold with a radial progress ring: closing a playing video (a click today kills playback instantly, adjacent to the zoom button), and the orb's "dismiss everything" double-click gets a hold alternative with the halo filling as the ring. Quick-click still works where loss is trivial (notices, cards).
**Why:** The layer's dismissals are all instant and identical, so the hand learns nothing about weight. Differentiating cost through *time under the finger* is micro-interaction craft that also prevents the one genuinely annoying misclick (killing a video you were watching).
**Sketch:** `HoldGlyph` wraps proposal 3's `GlyphButton`: `DragGesture(minimumDistance: 0)` starts a `TimelineView`-driven `progress` (0→1 over 0.45s); overlay `Circle().trim(from: 0, to: progress).stroke(palette.accent, lineWidth: 1.5).rotationEffect(.degrees(-90))`; fire on completion, spring-decay progress on early release (the decay itself teaches "hold longer"). Mount on `VideoPanel`'s close (Surfaces.swift:566-574). **Effort: S** (after #3 lands)

---

## Suggested order
#3 (S, unifies 8 dead spots) → #2-lean wire (S, biggest identity-per-line ratio in the codebase — the input already exists at OrbRenderer.swift:33) → #1 (M, the physicality backbone; #8 folds in) → #4/#5 (S each, carousel becomes the showpiece) → #6 (M) → #7 (M) → #9 (S).

All paths cited are absolute under `/Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence/` — key files: `Panels.swift` (composition, orb handle, ChoiceButton, DraggableSurface), `LayerColumn.swift` (Layer drag), `Surfaces.swift` (carousel, dots, tabs, ScrollFlip, video chrome, EscapeCatcher), `OrbRenderer.swift` (dormant `pointer` input), `OrbView.swift` (renderer wiring), `PresenceController.swift` (cursor poll, key monitors, acceptsKeys), `PresenceState.swift` (model, engagement signals), `PresenceSheet.swift` (panelSheet tile + shadow).