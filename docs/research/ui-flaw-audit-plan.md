# Presence Layer — Execution Plan
*Source audit: 71 findings → deduped to 24 workstreams. Verified anchors against source (5,036 LOC across 13 files in `/Users/manvirsingh/Documents/JuniorApp/JuniorApp/Presence`). Duplicate clusters merged: the "dead transitions" flaw was reported 3× (motion/lifecycle/performance), carousel snap 2×, orb click latency 2×, Esc handling 3× — each is one fix below.*

---

## Wave 1 — "It's alive" (highest feel-impact, each ≤ half a day)

The whole audit collapses into one root cause plus six visible symptoms. Ship Wave 1 and 80% of the perceived roughness disappears.

### 1.1 Animate at the source — unlocks every dead `.transition` (THE root-cause fix)
**`JuniorPresence.swift:28-32`** — `perform()` is verified bare (no `withAnimation`), and the only implicit animation in the tree is keyed to `model.awake` (`Panels.swift:434`). Every declared transition on caption/video/media/compose (`Panels.swift:371-420`) is dead code mid-session.

```swift
private func perform(_ body: () -> Void) {
    model.rouse()
    withAnimation(.spring(response: 0.32, dampingFraction: 0.85)) { body() }
    model.settle()
}
```

And in `PresenceState.swift` (`at(_:)`, ~line 401-409) so timer-driven expiry animates too:

```swift
func at(_ delay: TimeInterval, _ work: @escaping () -> Void) {
    Task { @MainActor in
        try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
        withAnimation(.spring(response: 0.32, dampingFraction: 0.85)) { work() }
    }
}
```

Then add surface-keyed animations after line 434 so replacements (not just insert/remove) tween — all types are already `Equatable`:

```swift
.animation(.spring(response: 0.34, dampingFraction: 0.82), value: model.awake)
.animation(.spring(response: 0.38, dampingFraction: 0.86), value: model.caption)
.animation(.spring(response: 0.38, dampingFraction: 0.86), value: model.video)
.animation(.spring(response: 0.38, dampingFraction: 0.86), value: model.media)
.animation(.spring(response: 0.38, dampingFraction: 0.86), value: model.compose)
.animation(.easeOut(duration: 0.20), value: model.whisper)
```

### 1.2 Column choreography — entrance, exit, re-stack
**`LayerColumn.swift:130-138, 54, 112`.** Card/answer/notice/transcript/tasks (the most-used surfaces) have zero transitions, snap when siblings expire, and lurch on first frame from the guessed `300×96` placeholder.

- ZStack: `.animation(.spring(response: 0.40, dampingFraction: 0.85), value: live)`
- Layer content: `.transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: -10)).combined(with: .scale(scale: 0.97, anchor: .top)), removal: .opacity.combined(with: .scale(scale: 0.98))))`
- After `.offset` at :54 — `.animation(.spring(response: 0.32, dampingFraction: 0.86), value: origin)` (make origin drive an `Equatable` value)
- First-frame gate: pass `measured: sizes[key] != nil` and render `.opacity(measured ? (overlapsOrb ? 0.22 : 1) : 0)` so the first visible frame is already placed.
- Give card content `.id(card.title)` so a *replacement* card crossfades instead of morphing text in place.

### 1.3 The recede — leave like a presence, not a crash
**`PresenceState.swift:347-349` + `PresenceController.swift:60-63`.** `orderOut(nil)` fires in the same tick as `awake = false`; the exit spring never renders one frame. Two-phase sleep:

```swift
// in the recede path:
withAnimation(.easeOut(duration: 0.26)) { self.awake = false }
Task { @MainActor in
    try? await Task.sleep(nanoseconds: 450_000_000)
    guard !self.awake else { return }   // rouse during fade cancels the orderOut
    self.sleep()                        // -> onSleep -> spinDown -> orderOut
}
```
Same guard in `dismiss()` (`JuniorPresence.swift:375-376`). Cascade: panels exit at `.delay(0)`, orb transition gets `.delay(0.18)` — surfaces first, star last.

### 1.4 Stop destroying live playback and mid-typed compose
**`JuniorPresence.swift:75` (wake → `clearSurfaces()`), `PresenceState.swift:~421`, `JuniorPresence.swift:87` (hear → `compose = nil`)** — verified in source. Saying "Junior, volume down" tears down the video before the command is heard; any ASR partial kills the compose bar under the user's fingers.

```swift
func clearSurfaces(keepPlayback: Bool = true) {
    caption = nil; card = nil; notice = nil; ax = nil; ghost = nil
    recall = false; progress = 0
    if !pinned { answer = nil }
    if composeDraftEmpty { compose = nil }            // never rug-pull a non-empty draft
    if !keepPlayback {
        if video != nil { JuniorPresence.uiEvent("video_closed") }  // keep brain in sync
        video = nil; videoCmd = nil; media = nil
    }
}
```
`wake()` calls `clearSurfaces(keepPlayback: true)`. In `hear()`, delete the unconditional `model.compose = nil`; compose closes only from `submitCompose`/cancel. Clear `composeText` on explicit cancel (`Panels.swift:417`: `onCancel: { composeText = ""; junior.compose(false) }`).

### 1.5 Orb: instant click + hover response + cursor
**`Panels.swift:459-460`.** Verified: `.onTapGesture(count: 2)` is attached before the single tap — every compose open eats the ~250-500ms disambiguation delay, and impatient double-clicks nuke the session.

```swift
@State private var lastTap = Date.distantPast
// replace both gestures:
.onTapGesture {
    if Date().timeIntervalSince(lastTap) < 0.3 { junior.dismiss() }
    else { junior.compose(model.compose == nil) }
    lastTap = Date()
}
.onHover { inside in
    inside ? NSCursor.pointingHand.push() : NSCursor.pop()
    hovering = inside   // feed into renderer as a small bloom: renderer.hoverBoost = 0.25
}
```
Single fires instantly; a fast second click still dismisses (dismiss clears the just-opened compose anyway).

### 1.6 Escape that actually works
**`Panels.swift:435` (EscapeCatcher local-only), `PresenceController.swift:37-42` (key only for compose/lightbox), `JuniorPresence.swift:341-345`.** Esc is dead ~90% of the time and, when alive on zoomed video, skips straight to nuking the session.

- Global monitor while awake: `NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { if $0.keyCode == 53 { onEscape() } }` — install in `onWaken`, remove in `onSleep`. Accessibility trust is already requested. **Caveat the audit missed:** a global monitor observes, it cannot consume — Esc will *also* reach the front app (may cancel a dialog in Chrome). Acceptable trade; keep the local monitor to consume it in key-window cases.
- New first rung in `escape()`: `if model.video?.zoomed == true { videoControl("exitFullscreen"); return }`, plus a third key observer on `model.$video.map { $0?.zoomed == true }`.
- Generalize `EscapeCatcher` → `KeyCatcher(onKey: (UInt16) -> Bool)`: 123/124 → `mediaStep(∓1)`, 49 (space) → close lightbox — claimed only while `media?.zoomed == true`.
- Mouse parity: header zoom-toggle button on VideoPanel + double-click player toggles fullscreen (video zoom is currently voice-only).

### 1.7 Carousel: tween, respect the cursor, flip on swipe
**`Surfaces.swift:265-274`, `JuniorPresence.swift:215-227`, `Panels.swift:395`.**
- One line for the motion: `.animation(.spring(response: 0.45, dampingFraction: 0.85), value: media.index)` on the carousel container (covers dots too).
- Pause under the cursor: in the advance loop, `if self.model.engaged { continue }` — `engaged` is already maintained by the 50ms cursor poll; expiry timers already extend this courtesy, the carousel must too.
- Swipe flips, not moves: `.highPriorityGesture(DragGesture(minimumDistance: 12).onEnded { g in if abs(g.translation.width) > max(abs(g.translation.height), 40) { onGo(media.index + (g.translation.width < 0 ? 1 : -1)) } })` on the card ZStack; panel-drag stays on header/dots. Add scrollWheel via a small NSViewRepresentable.

### 1.8 Two tiny fixes with outsized feel returns
- **Task spinner restart every 1.5s** (`PresenceState.swift:94` `id = UUID()` + poll rebuild): `var id: String { name }` + `guard next != model.tasks else { return }` in `tasks()`.
- **Video black hole** (`Surfaces.swift:456-477`): observe `item.status == .readyToPlay`, render a placeholder (`ProgressView` + title on black) until then, fade the first frame in with `withAnimation { ready = true }`. "Play X" is the flagship demo; this is the perceived speed of the whole system.

### 1.9 LevelBus — stop the 45Hz whole-tree re-render (prerequisite for 1.1-1.7 feeling smooth)
**`PresenceState.swift:293` `@Published var level` + `Panels.swift` root `@ObservedObject`.** Mic pushes ~45×/sec and re-evaluates the entire overlay body during exactly the moments everything animates.

```swift
final class LevelBus: ObservableObject { @Published var level: Double = 0 }
// PresenceModel: let levels = LevelBus() (not @Published)
struct OrbWithLevel: View {           // the ONLY observer of LevelBus
    @ObservedObject var levels: LevelBus
    var body: some View { PresenceOrb(..., level: levels.level, ...) }
}
```
While here, fix the shield/star clock split (`OrbView.swift:132,140` vs `OrbRenderer.swift:171`): low-pass once in `level(_:)`, drop the 5-bucket quantisation, shorten the sheet ease to 0.12s.

---

## Wave 2 — Structural smoothness (the system underneath)

### 2.1 Card lifecycle arbitration (trust-critical — buttons must do what they say)
**`PresenceBridge.swift:80-86, 499-502, 553, 576-609`.** A receipt can stomp a pending ask while `pendingAnswerRoute` dangles — tapping "Pause" on a music card can fire `respondTask("deny")`.
1. Tag route to card: `pendingAnswerCard: PresenceCard?`; choice handler `guard model.card == pendingAnswerCard else { pendingAnswerRoute = nil; ... }`.
2. `card(_:)` refuses to stomp a live ask: queue and drain in `idleIfQuiet()`.
3. Guard the receipt write at :553 with `model.mode != .asking`.
4. No immortal surfaces: action-cards get `life: 45` (not nil) + `card_expired` uiEvent; CardView and RecallView get the shared close button; recall gets a 30s life.
5. Choice acknowledgment: fill the chosen chip + fade the others, emit, then clear after 450ms via `model.at(0.45)` — never click → blank → silence.

### 2.2 Identity for expiry timers
**`PresenceState.swift:56-91`, guards at `JuniorPresence.swift:120,140,155`.** Value-equality guards mean a second "Done" card inherits the first one's timer and dies early — the classic "sometimes it flickers away" flake. Add `let uid = UUID()` excluded from `==`, and guard `card?.uid == c.uid` (same for Answer, Caption).

### 2.3 Pacing: one thought at a time
**`PresenceBridge.swift:216-223` (burst loop), `:476-482` (feed machine-gun).** Sequence chat surfaces through a `surfaceQueue` drained with ~2.5s min-dwell (0 for `videoControl`/`point` — transport verbs apply immediately). `consumeFeed`: `guard model.notice == nil else { return }` and mark read on expiry/dismiss, not on surface.

### 2.4 Design tokens — one hand drew this
Single sweep, all mechanical:
- **`PType`** scale (figure 34 / title 14.5 / body 12.5 / meta 10 mono / micro 9.5 mono) replacing the current 12 sizes and three title treatments.
- **`PanelMetrics.columnWidth = 320`** for card/answer/notice/recall/transcript/tasks (kills the 260/300/320/330/340 ragged edge).
- **`PanelClose`** (9pt glyph in a 22×22 `contentShape(Circle())` target, hover fill) replacing all four close variants; add to RecallView.
- **`PanelHeader`** (eyebrow + trailing, fixed 8pt gap) in all seven panels; Tasks gets "Working", carousel gets "Media".
- **One shadow**: shape-level `.fill(tile.shadow(.drop(color: .black.opacity(0.45), radius: 34, y: 22)))` — this is also the perf fix (2.7); delete MediaCard's second shadow.
- **Radii by hand**: tile 16, inner surfaces (player/media card) 10, chips 8, lightbox 16. *(Do NOT adopt the audit's `nested(inset:)` formula — see rejects.)*
- **ChoiceButton primary gets a fill** (`accent.opacity(0.14)` capsule + 1pt stroke); carousel "Close" becomes `PanelClose`.
- **Dots**: active 14×5 accent pill, inactive 5pt at 0.55, each inside an 18×18 `contentShape` target.

### 2.5 Light-ink is currently unusable + hardcoded dark colors
**`PresenceSheet.swift:181-191`.** Flipping ink to light renders `#171922` text on the hardcoded near-black tile. Make the tile/hairlines follow the same ink decision the palette uses (light tile `#F6F5FA`, black hairlines), call `.panelSheet(ink: inkSetting)`. Thread palette into `GhostCursor` (`Panels.swift:610,614`), MediaCard hairline, lightbox scrim, and `PresenceTask.palette(onLight:)` (`PresenceState.swift:100`). Give WhisperBadge a filled tile capsule (it's the only text with no surface — the exact bug the code's own comment warns about).

### 2.6 Caption: anchor the baseline, stop the strobe
**`Panels.swift:368-372` (verified: centred `.position` at `height - 96`), `PresenceBridge.swift:149-153` (120ms token stream).** Bottom-anchor with `frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom).padding(.bottom, 72)` so wraps grow *upward*; grow one Caption (append words) instead of replacing; `.contentTransition(.interpolate)` + `.animation(.easeOut(0.16), value: caption.text)`. Use `frame(maxWidth: 560, alignment: .leading)` — **not** the audit's fixed `width: 620` (see rejects) — and give ComposeBar the same width token so the swap doesn't jump. Add a `warmRect()` (engagement-only, still click-through) so a caption being read doesn't expire mid-read — every other surface gets that courtesy.

### 2.7 Performance floor (batch, one PR)
- **Image pipeline** (`PresenceBridge.swift:456-470`): `Task.detached` + `CGImageSourceCreateThumbnailAtIndex` (max 800px) — decode and downsample off-main; main thread only assigns.
- **Orb renderer** (`OrbRenderer.swift:154-176, 329-337`): dt-based decay — `burst *= exp(-dt * 4.35)`, `impact *= exp(-dt * 3.7)`, `k = 1 - exp(-dt * 4.7)` for mood weights, `1 - exp(-dt * 2.4)` for pointer lag (constants match current 60Hz feel; fixes 120Hz-double-speed personality). Pre-render the rim sprite like the glow already is (kills ~24k CGGradient allocs/sec); cap the display link 30-60; half-rate when idle.
- **Sheet mask** (`SheetView.swift:129-146`): cache feather mask by 16pt-quantised size (`contentsGravity = .resize` already makes stretch fine mid-animation).
- **Wallpaper frost** (`BackdropProbe.swift`): keep grid sample sync, move the CIGaussianBlur to `Task.detached`; hoist a shared `static let` CIContext.
- **Poll** (`PresenceBridge.swift:516-570`): `async let` the four calls; decode off-main; since-timestamp chat query.
- **Click-through** (`PresenceController.swift:134-183`): early-out on unmoved cursor, fold the two rect scans into one pass, timer to 0.15s, `#if DEBUG` the NSLog.

### 2.8 Zoomed video geometry + layout store
- Size from container: `playerW = zoomed ? min(bounds.width - 80, (bounds.height - 120) * 16/9) : 640`; bypass saved drag offset when zoomed; hide caption/compose under zoomed video (`Surfaces.swift:497-498`, `Panels.swift:386`).
- Z-order: orb + handle above video/media (`.zIndex(40)`), lightbox stays at 50 — never bury the panic button.
- Layout store v2: normalise both families to `pos / bounds` (like orbX/orbY already is), delete the `-40` prune, bump key to `junior.layout.v2`.

---

## Wave 3 — Delight details

| Item | Where | Change |
|---|---|---|
| Lightbox hero hand-off | `Panels.swift`, `JuniorPresence.swift:201-206` | `@Namespace` + `matchedGeometryEffect(id: "media")` between front MediaCard and lightbox image; animate `mediaZoom` mutation |
| Answer entrance | `Panels.swift:166-213` | Staggered bar fills: `@State reveal`, width `0 → geo.width * pct` with `.delay(0.10 + i * 0.06)`; flip in `onAppear`. **Skip the count-up as specced** (see rejects) |
| Ghost cursor travels | `JuniorPresence.swift:248-255` | Seed at orb centre, `withAnimation(.easeInOut(0.35))` to target, `.transition(.opacity)`; bridge's existing 0.30s actuator delay ≈ covers travel |
| Hover everywhere | chips, media cards, dots, glyph buttons | HoverRow pattern + `NSCursor.pointingHand`; centre-card hover lift 1.02 + magnifier badge |
| Drag physics | `LayerColumn.swift:42-66`, `Panels.swift:509-542` | `dragging` flag: suppress the 22%-opacity orb-fade *while held*, lift scale 1.02 + shadow, closed-hand cursor; clamp before saving on release; `withAnimation` around Reset positions |
| Content depth | `PresenceBridge.swift:296-304`, `Surfaces.swift:12-36` | `link: String?` on PresenceMediaItem → centre-tap opens article (`media_opened` uiEvent); notices become tappable (`notice_open`) — panels are handles, not posters |
| Transcript follows | `Surfaces.swift:131-153` | `ScrollViewReader` + scroll-to-last on appear and on `log.count` change |
| Task rows earn their hotRect | `Panels.swift:211-237` | Hover-revealed stop button emitting `task_stop` (their hotRects currently eat clicks and do nothing) |
| Compose transition | `Panels.swift:420` | `.transition(.offset(y: 24).combined(with: .opacity))` — the `.move(edge: .bottom)` above `.position` would slide the full screen height once 1.1 lands, so this must ship *with* Wave 1 |
| Transcript grid indent | `Surfaces.swift:148` | Replace magic `38` with a `Grid` so the clock column owns the alignment |
| Whisper badge clamp | `Panels.swift:374-378` | Bottom-edge flip only — see rejects for what's stale |
| AX label compact tile | `Panels.swift` | `.panelSheet(compact: true)` variant (9/6 insets, r10, small shadow); also the right home for the whisper tile |
| Carousel cull | `Surfaces.swift:265-276` | `if abs(d) <= 4` inside the ForEach so a 10-image album isn't 10 live layers |

---

## Findings that are WRONG, stale, or not worth doing

1. **Whisper badge "detaches at large scales / `orbSize * 0.72`" — STALE.** Verified source (`Panels.swift:376`) now reads `centre.y + orbSize * 0.42 + 16 // hugs the star at every scale`. The scale-detach half is already fixed. What *survives*: an orb parked at the bottom edge still pushes the badge offscreen (`height − 0.5·orb + 0.42·orb + 16 > height`) — keep only the clamp-and-flip.
2. **Answer count-up via `.contentTransition(.numericText())` — fix sketch doesn't work.** `numericText` animates *when the text changes*; the figure is set once and never mutates, so the modifier is a no-op as specced. A real count-up needs an animatable value driving the string (custom `AnimatableModifier` or `TimelineView`) — more machinery than the moment is worth. Ship the staggered bars, drop the count-up.
3. **`PRadius.nested(inset:)` formula — reject the fix, keep the flaw.** The audit's own math yields 4pt for the player (16 − 12), which it immediately doubts. Don't encode a formula that produces wrong answers; hand-pick the pairs (tile 16 / inner 10 / chips 8).
4. **Preference-system removal for hotRects (last perf finding) — not now.** `onGeometryChange` is macOS 15; the GeometryReader fallback is a high-risk rewrite of the one mechanism keeping the overlay's click-through correct (the file's own comments document two past full-screen-dead-click regressions here). Impact is rated low by the audit itself. Do the cheap `updateClickThrough` fixes (2.7) and revisit only if Instruments shows the reduce on the frame path.
5. **Caption fixed `frame(width: 620)` — reject as written.** It stops the per-word breathing but makes a one-word "Okay." sit in a 620pt slab. `frame(maxWidth: 560, alignment: .leading)` + bottom-anchored position + text-keyed animation solves the strobe without the billboard.
6. **TraceView hotRect — skip.** Dev-only surface; the finding itself concedes it's acceptable.
7. **`mediaGo` "prefer clamping over modulo" — half-right.** Clamp the *auto-advance* (stop at the end rather than looping the fly-back), but keep wrap for explicit user navigation (arrows/dots) — losing last→first on click is a functionality regression, and with 1.7's animation the wrap reads as a crossfade anyway.
8. **Global Esc monitor — right fix, undisclosed side effect.** `addGlobalMonitorForEvents` cannot consume; Esc will still reach the frontmost app. Fine for the dismiss gesture, but only act when a surface is actually up (`isBusy`), so a stray Esc in Chrome with a dormant layer doesn't rouse anything.
9. **The `hear()` compose-guard sketch is self-garbled** ("is wrong-way") — the intent (only compose-originated hears close compose; never clear a non-empty draft) is correct and is what 1.4 implements.

---

## Feel direction

Everything above serves one sentence: **Junior is a single living thing that breathes with you — never a HUD that flickers at you.** One spring family (response 0.32-0.45, damping ~0.85) applied *at the mutation site* so no surface can ever pop; one tile, one type scale, one shadow, one close button, so the stacked column reads as one voice; time-based physics so the orb's personality is identical on every display; and manners as motion — the carousel waits while you aim, cards wait while you read, the compose bar never vanishes under your fingers, buttons visibly receive your choice, and the layer leaves the way a presence leaves: surfaces first, star last, gone before you wanted it gone (Esc, always). Wave 1 makes it alive, Wave 2 makes it one body, Wave 3 makes it charming — and the addictive part is precisely that order.