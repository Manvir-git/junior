I have everything I need — the repo already implements most of this, plus I have the key external references. Here is the deliverable.

---

# JARVIS point-at / act-on any on-screen element on macOS — reference code + technique

## TL;DR for this codebase

You already have ~80% of this shipped. The building blocks live in two files:

- **`/Users/manvirsingh/Documents/junior/src/tools/screen/mac_control.swift`** — the hands. Already has: `axFrame()` (position+size → `CGRect`), `axLabel()` (title/desc/value/help/placeholder), `findByLabelDeep()` (fuzzy-ish deep search), `enumerate()`/`enumerateSmart()` (interactive elements with screen coords + `AXWebArea` scoping), `AXUIElementPerformAction(kAXPressAction)` with a coordinate fallback (`findclick`), and a full CGEvent click/type/scroll engine with the hard-won timing fixes.
- **`/Users/manvirsingh/Documents/junior/src/observer/ax_helper.swift`** — the eyes. `collectAllText()`, `getUIElements()`, role filters, depth caps, menu-bar pruning.

What's missing for a true "point at the *send button*" flow is: (1) a **scored** fuzzy matcher that returns the single best element + rect (not first-hit `contains`), (2) an explicit **CG→AppKit coordinate flip** for the overlay pointer, and (3) a principled **AXPress-vs-CGEvent** decision. All three below are drop-in for `mac_control.swift` and reuse its existing `attr()`, `axFrame()`, `axLabel()` helpers.

---

## 1. Recursive traversal + natural-language fuzzy find → best element + screen rect

### Technique

- **Start at the focused app**, not system-wide: `AXUIElementCreateApplication(pid)` from `NSWorkspace.shared.frontmostApplication`. For browsers/Electron, descend into the largest on-screen `AXWebArea` first (your `bestWebArea()` already does this) — it drops all the browser-chrome noise.
- **Score, don't first-match.** Your current `findByLabel`/`findByLabelDeep` return the first substring hit (or exact-over-partial). "click the send button" needs a *ranked* search across `AXTitle`, `AXDescription`, `AXValue`, `AXHelp`, `AXPlaceholderValue`, weighted by role and penalized for giant/offscreen elements. This is the core upgrade.
- **Performance (the four levers):**
  1. **Depth cap** — web content sits 15–45 levels down; native apps rarely exceed 12. Use `maxDepth: 40` and a hard **node budget** (`~8000`) so a pathological Electron tree can't hang the tap. Your `enumerate()` already caps depth 16/45 and count 70–120.
  2. **Prune offscreen/zero-size subtrees** — skip elements whose `axFrame()` is `< 1pt` or lies entirely outside the display union. This is exactly what vimac's `TraverseGenericElementService` does with `clipBounds.intersects(element.frame)`.
  3. **`visibleRows` for tables/outlines** — for `AXTable`/`AXOutline`, read `kAXVisibleRowsAttribute` instead of `kAXChildrenAttribute` so you never walk thousands of scrolled-off rows (vimac's role-based child retrieval).
  4. **Batch attribute reads** — replace N `AXUIElementCopyAttributeValue` calls per node with one `AXUIElementCopyMultipleAttributeValues`. One IPC round-trip per node instead of per (node×attribute) → a measured **2–5× speedup on dense Electron/iWork trees** ([Apple docs](https://developer.apple.com/documentation/applicationservices/1462051-axuielementcopymultipleattribute), [crowecawcaw](https://crowecawcaw.github.io/general/2026/05/30/accessibility-for-computer-use.html)).

### Drop-in Swift (reuses your existing `attr`, `axFrame`, `axLabel`)

```swift
struct Match {
    let element: AXUIElement
    let rect: CGRect        // CG top-left, points, primary-display anchored
    let score: Double
    let role: String
    let label: String
}

// Cheap, dependency-free relevance score in [0,1]. Exact > prefix > substring > token-overlap.
func fuzzyScore(query q: String, candidate c: String) -> Double {
    let a = q.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    let b = c.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    guard !a.isEmpty, !b.isEmpty else { return 0 }
    if a == b { return 1.0 }
    if b.hasPrefix(a) || a.hasPrefix(b) { return 0.92 }
    if b.contains(a) { return 0.80 * Double(a.count) / Double(b.count) } // tighter when b is short
    if a.contains(b) { return 0.60 }
    // token Jaccard — "send message" vs "Send" etc.
    let split: (String) -> Set<Substring> = { $0.split { !$0.isLetter && !$0.isNumber } .map { $0 }.reduce(into: Set()) { $0.insert($1) } }
    let ta = split(a), tb = split(b)
    guard !ta.isEmpty, !tb.isEmpty else { return 0 }
    let inter = ta.intersection(tb).count
    guard inter > 0 else { return 0 }
    return 0.5 * Double(inter) / Double(ta.union(tb).count)
}

let PREFERRED_ROLES: Set<String> = [
    "AXButton","AXLink","AXMenuItem","AXMenuButton","AXCheckBox","AXRadioButton",
    "AXPopUpButton","AXTab","AXTextField","AXSearchField","AXComboBox"
]

func findBestElement(matching query: String, in root: AXUIElement,
                     maxDepth: Int = 40, nodeBudget: Int = 8000) -> Match? {
    var best: Match? = nil
    var visited = 0
    let screenArea = { () -> CGFloat in
        let b = CGDisplayBounds(CGMainDisplayID()); return b.width * b.height
    }()

    func walk(_ el: AXUIElement, _ depth: Int) {
        if depth > maxDepth || visited >= nodeBudget { return }
        if let b = best, b.score >= 0.99 { return }   // early-exit on an exact preferred-role hit
        visited += 1

        let role = attr(el, kAXRoleAttribute as String) as? String ?? ""
        let frame = axFrame(el)   // your existing helper: kAXPositionAttribute + kAXSizeAttribute → CGRect

        // Score this node's text (title / desc / value / help / placeholder)
        let cands = [
            attr(el, kAXTitleAttribute as String) as? String,
            attr(el, kAXDescriptionAttribute as String) as? String,
            attr(el, kAXValueAttribute as String) as? String,
            attr(el, "AXHelp") as? String,
            attr(el, "AXPlaceholderValue") as? String
        ].compactMap { $0 }.filter { !$0.isEmpty }

        if let f = frame, f.width >= 1, f.height >= 1 {   // only rank real, on-canvas elements
            var textScore = 0.0, bestLabel = ""
            for cand in cands {
                let s = fuzzyScore(query: query, candidate: cand)
                if s > textScore { textScore = s; bestLabel = cand }
            }
            if textScore > 0 {
                let roleBoost   = PREFERRED_ROLES.contains(role) ? 1.0 : 0.55
                let areaFrac    = min(1.0, (f.width * f.height) / max(1, screenArea))
                let sizePenalty = areaFrac > 0.5 ? 0.5 : 1.0   // a "match" on a full-window container is usually wrong
                let final = textScore * roleBoost * sizePenalty
                if final > (best?.score ?? 0) {
                    best = Match(element: el, rect: f, score: final, role: role, label: bestLabel)
                }
            }
        }

        // Descend — visibleRows for big scrollers so we skip thousands of offscreen rows
        let useVisibleRows = (role == "AXTable" || role == "AXOutline")
        let kids = (useVisibleRows ? attr(el, kAXVisibleRowsAttribute as String) as? [AXUIElement] : nil)
                 ?? attr(el, kAXChildrenAttribute as String) as? [AXUIElement]
        guard let children = kids else { return }
        for child in children {
            if visited >= nodeBudget { break }
            // Optional aggressive prune: skip a subtree whose root is far offscreen.
            if let cf = axFrame(child), (cf.maxY < -50 || cf.minY > 200000) { continue }
            walk(child, depth + 1)
        }
    }
    walk(root, 0)
    return best
}
```

Usage — "click the send button":

```swift
guard let (app, _) = frontAppElement() else { ... }
let root = bestWebArea(app) ?? app          // web page root if a browser, else the app
if let m = findBestElement(matching: "send", in: root) {
    // m.rect is a CG top-left rect; m.rect.midX / midY is the click point (see §2, §3)
}
```

### Batched-read variant for the hot path (2–5× on Electron)

```swift
// One IPC round-trip per node instead of one per attribute.
func batchAttrs(_ el: AXUIElement, _ names: [CFString]) -> [AnyObject?] {
    var out: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(
        el, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &out)
    guard err == .success, let arr = out as? [AnyObject] else {
        return Array(repeating: nil, count: names.count)
    }
    // Failed attrs come back as an AXValue of type kAXValueAXErrorType — treat those + NSNull as nil.
    return arr.map { v -> AnyObject? in
        if v is NSNull { return nil }
        if CFGetTypeID(v) == AXValueGetTypeID(),
           AXValueGetType(v as! AXValue) == .axError { return nil }
        return v
    }
}
// Read role, title, desc, value, position, size, children in ONE call:
let names: [CFString] = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                         kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute,
                         kAXChildrenAttribute] as [CFString]
let vals = batchAttrs(el, names)   // vals[0]=role, vals[4]=AXValue(position), vals[5]=AXValue(size)…
```

Sources: [vimac `TraverseGenericElementService`](https://github.com/nchudleigh/vimac/blob/master/ViMac-Swift/Accessibility/HintMode/TraverseGenericElementService.swift), [AXorcist](https://github.com/openclaw/AXorcist), [`AXUIElementCopyMultipleAttributeValues`](https://developer.apple.com/documentation/applicationservices/1462051-axuielementcopymultipleattribute), [vimac perf issue #178](https://github.com/nchudleigh/vimac/issues/178), [macos-use.dev AX-tree-for-agents](https://macos-use.dev/t/macos-accessibility-tree-agents).

---

## 2. Coordinate systems — the exact conversion

Three spaces are in play; two of them are secretly identical, which is the thing most people get wrong:

| Space | Origin | Y direction | Units |
|---|---|---|---|
| **AX** (`kAXPositionAttribute`) | Top-left of **primary** display | down | points |
| **CGEvent / Quartz** (`CGEvent` mouse coords, `CGDisplayBounds`) | Top-left of **primary** display | down | points |
| **AppKit** (`NSWindow`/`NSView`/`NSScreen.frame`) | Bottom-left of **primary** display | up | points |

**Key insight #1 — AX ⇄ CGEvent needs NO conversion.** `kAXPositionAttribute` and the coordinates you feed `CGEvent(...mouseCursorPosition:)` are *the same top-left, y-down, points space*. This is exactly why your `mac_control.swift` already clicks `axFrame().midX/midY` directly and it works. So to *act*, you don't convert at all.

**Key insight #2 — the flip is only needed to DRAW the overlay pointer**, because AppKit windows/views are bottom-left, y-up.

```swift
// AX/CG rect (top-left, y-down)  →  AppKit global rect (bottom-left, y-up) for the overlay window/view.
func cgRectToAppKit(_ r: CGRect) -> CGRect {
    // IMPORTANT: primary display, NOT NSScreen.main.
    // NSScreen.main = screen with keyboard focus (moves around); we need the ZERO-ORIGIN screen.
    let primaryH = NSScreen.screens.first!.frame.height
    return CGRect(x: r.origin.x,
                  y: primaryH - r.origin.y - r.height,   // flip top edge, account for height
                  width: r.width, height: r.height)
}

// Single point (e.g. element center) CG → AppKit:
func cgPointToAppKit(_ p: CGPoint) -> CGPoint {
    CGPoint(x: p.x, y: NSScreen.screens.first!.frame.height - p.y)
}
```

Why `NSScreen.screens.first` and not `NSScreen.main`: `screens[0]` is the display whose origin is `(0,0)` (the menu-bar screen). Both CG-global and AppKit-global share that anchor and the same x-axis; they differ only by a vertical reflection at `y = primaryH`, so **`appKitY = primaryH − cgY` holds globally, even for points on secondary monitors**. Using `NSScreen.main` (focus-follows) is the classic bug that makes the overlay jump to the wrong monitor.

**Shortcut:** if your overlay `NSView` sets `override var isFlipped { true }`, its local space becomes top-left/y-down — then you only subtract the window's origin and skip the height flip entirely.

**Retina gotcha:** AX/CG coords are in **points**; a screenshot for vision is in **pixels**. Divide vision coords by `NSScreen.main.backingScaleFactor` before clicking. Your `screeninfo` command already surfaces `pointsW/pointsH/scale` for exactly this.

Sources: [Apple Coordinate System guide](https://developer.apple.com/library/archive/documentation/General/Devpedia-CocoaApp-MOSX/CoordinateSystem.html), [How frames work on macOS (Winterkvist)](https://medium.com/@zenangst/how-frames-work-on-macos-f1cda1dfe0a5), [Apple's Origin Story (MetalToad)](https://www.metaltoad.com/blog/apples-origin-story-im-talking-coordinates), [`AXUIElementCopyElementAtPosition`](https://developer.apple.com/documentation/applicationservices/1462077-axuielementcopyelementatposition).

---

## 3. Acting — `AXPress` vs synthesized `CGEvent` click

### The decision

| Use **`AXUIElementPerformAction(kAXPressAction)`** when… | Use **CGEvent move+click** when… |
|---|---|
| The element exposes `kAXPressAction` (check `AXUIElementCopyActionNames`) | Element has **no** press action (custom canvas, video player, game, map, drawing surface) |
| You want it **silent** — no cursor hijack, works while another window is focused, works even if the target is scrolled off / occluded | AXPress **lies**: many Chrome/Electron web controls return `.success` but nothing happens |
| Native AppKit controls (buttons, menu items, checkboxes) — most reliable | The action is **hover/drag-dependent** (fly-out menus, sliders, drag-reorder) |
| You don't want to disturb the user's real mouse | **JARVIS demo mode** — Manvir wants to *see* the pointer move to the element and click (his "visible work" preference) |

Your `findclick` already encodes the right instinct: try `AXPress`, and return the element's `midX/midY` so the JS side can fall back to a real click. Formalize it into one function:

```swift
enum PressResult { case pressed, clicked, failed }

func actOn(_ el: AXUIElement, demonstrate: Bool = false) -> PressResult {
    // 0) Make sure it's on screen first (offscreen AXPress works, but a demo click needs it visible).
    _ = AXUIElementPerformAction(el, kAXScrollToVisibleAction as CFString)

    // 1) Prefer AXPress when supported AND we're not demonstrating.
    var actions: CFArray?
    let hasPress = AXUIElementCopyActionNames(el, &actions) == .success
        && ((actions as? [String])?.contains(kAXPressAction as String) ?? false)

    if hasPress && !demonstrate {
        if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
            return .pressed
            // NOTE: on Chrome/Electron this can be a false success — see §"verify" below.
        }
    }

    // 2) Fall back to (or, in demo mode, go straight to) a real synthesized click at the center.
    guard let f = axFrame(el) else { return .failed }
    let cx = f.midX, cy = f.midY          // CG top-left == click coords, NO flip needed (§2)
    warpTo(cx, cy); usleep(12000)         // your existing teleport-then-settle
    clickAt(cx, cy)                        // your existing ramped clickState engine
    return .clicked
}
```

### Handling elements without a press action

1. **Enumerate actions**, don't assume: `AXUIElementCopyActionNames`. Beyond `kAXPressAction`, elements expose `kAXShowMenuAction` (right-click/context menu), `kAXConfirmAction`, `kAXPickAction` (menu item selection), `kAXIncrementAction`/`kAXDecrementAction` (steppers/sliders), `kAXCancelAction`. Pick the semantically-right one.
2. **No actions at all** → compute center from `kAXPosition`+`kAXSize` and synthesize a CGEvent click (step 2 above). This is the universal fallback that works on *anything* drawn to screen.
3. **Focus/scroll first** when needed: `kAXScrollToVisibleAction`, or set `kAXFocusedAttribute = true`, or set `kAXSelectedAttribute` for list rows, before pressing/typing.
4. **Verify AXPress actually did something** (the Electron lie): snapshot a cheap signal before/after (focused element, window title, or the element's own `kAXValue`); if unchanged, redo as a CGEvent click. Cheaper heuristic already in your code: if the target lives inside an `AXWebArea`, skip straight to the coordinate click.

**Timing** — your `mac_control.swift` already has the non-obvious fixes that most implementations get wrong and should be kept: one shared `CGEventSource(.hidSystemState)` for the whole gesture; `mouseMoved` events (not `CGWarpMouseCursorPosition`) to place the cursor so it sticks; ramping `mouseEventClickState` 1,2,3… for multi-clicks; ~14 ms press duration; ~45 ms settle before the first keystroke into a freshly-focused field.

Sources: [`AXUIElementPerformAction`](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction), [`AXUIElementCopyActionNames`](https://developer.apple.com/documentation/applicationservices/), [DFAXUIElement (AXPress-then-CGEvent fallback pattern)](https://github.com/DevilFinger/DFAXUIElement), [cliclick `cliclick.m` (canonical CGEvent click)](https://github.com/BlueM/cliclick/blob/master/cliclick.m), [Apple forum: CGEventPost & TCC (kTCCServicePostEvent vs kTCCServiceAccessibility)](https://developer.apple.com/forums/thread/685618), [macOS AX automation failure modes](https://fazm.ai/t/macos-accessibility-automation).

---

## 4. Reference implementations + how assistants map "click the send button" → an element

**Cite these:**

- **vimac** — `nchudleigh/vimac` — the canonical macOS "act on any on-screen element" project (Vimium-style hint mode). Its `TraverseGenericElementService` is the reference for clip-bounds pruning, `visibleRows` for tables, and role-based descent. Perf issue #178 documents reverse-engineering HIServices for faster batch reads. [repo](https://github.com/nchudleigh/vimac) · [traversal file](https://github.com/nchudleigh/vimac/blob/master/ViMac-Swift/Accessibility/HintMode/TraverseGenericElementService.swift)
- **AXorcist** — `openclaw/AXorcist` — Swift AX wrapper with a `Locator` system: `path_from_root` guided descent + per-step criteria matching (`exact`/`contains`/`regex`/`prefix`/`suffix`/`containsAny`), per-step `depth` (default 3) and global `max_depth`, early-termination on first match, visitor-pattern traversal. Closest thing to a ready-made matching engine you can lift. [repo](https://github.com/openclaw/AXorcist)
- **Self-Operating Computer** — `OthersideAI/self-operating-computer` — the intent→coordinate mapping reference. Two modes: **OCR mode** builds a hash-map `{visible text → (x,y)}` and the model picks by text, then looks up coords; **Set-of-Mark (SoM)** overlays numbered marks on a screenshot and the model picks a number. This is the *vision* counterpart to your AX enumeration. [repo](https://github.com/OthersideAI/self-operating-computer)
- **cliclick** — `BlueM/cliclick` — the minimal, battle-tested `CGEventCreateMouseEvent` + `CGEventPost` click/type CLI. Good reference for the raw event plumbing. [repo](https://github.com/BlueM/cliclick)
- **Apple docs** — [`AXUIElementCopyAttributeValue`](https://developer.apple.com/documentation/applicationservices/1462085-axuielementcopyattributevalue) · [`AXUIElementCopyMultipleAttributeValues`](https://developer.apple.com/documentation/applicationservices/1462051-axuielementcopymultipleattribute) · [`AXUIElementPerformAction`](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction) · [`AXUIElementCopyElementAtPosition`](https://developer.apple.com/documentation/applicationservices/1462077-axuielementcopyelementatposition) · [Coordinate System](https://developer.apple.com/library/archive/documentation/General/Devpedia-CocoaApp-MOSX/CoordinateSystem.html)
- **Cross-platform AX for computer-use (crowecawcaw)** — good writeup on batching reads and building an agent-facing snapshot. [blog](https://crowecawcaw.github.io/general/2026/05/30/accessibility-for-computer-use.html)

**How the mapping actually works (the recommended pipeline for Junior):**

1. **Perceive** — enumerate the focused app's (or `AXWebArea`'s) interactive elements into a flat list of `{role, label, rect}` — you already emit exactly this from `enumerate()`/`enumerateSmart()`.
2. **Resolve intent → target text** — "click the send button" → target label `"send"`, expected role ∈ {Button, Link}. A small model (or regex) extracts the noun phrase; the *role hint* comes from the verb ("click"→pressable, "type…into"→field).
3. **Score & pick** — run `findBestElement()` (§1): fuzzy label score × role boost × size penalty, take the argmax. This is precisely how the OCR-hash-map and AXorcist-criteria approaches select — AX gives you exact rects for free, so no vision needed for labeled controls.
4. **Fallback to vision only when AX is blind** — custom-drawn/canvas UIs, or labels that don't survive to the AX tree. Then screenshot → SoM/OCR (Self-Operating Computer style) → coordinate. Your `mode_brain` memo already frames this as the DOM→AX→vision ladder; this is the AX rung with a vision escape hatch.
5. **Act** — `actOn()` (§3): AXPress if supported and silent is fine; CGEvent move+click (with the overlay pointer via the §2 flip) when you want it visible or when AXPress can't be trusted.

**Net for the caller:** the only genuinely new code to add to `mac_control.swift` is `findBestElement()` + `fuzzyScore()` (§1), the `cgRectToAppKit()` flip for the overlay (§2, ~3 lines), and the `actOn()` wrapper (§3) that unifies the AXPress/CGEvent choice you already fork on ad hoc. Everything else — traversal, frame extraction, web-area scoping, the CGEvent click engine with its timing fixes — is already present and correct in the repo.