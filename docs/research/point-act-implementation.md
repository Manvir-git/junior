I have everything I need. The codebase confirms the exact contracts: `AXReader.frame(of:)`/`label(of:)` return CG top-left rects, `ScreenGeometry.fromAX` flips at draw-time (Panels.swift:363), `junior.point(at:)`/`act(on:)` consume raw CG rects, backend gates return a reply string and push onto `rich.blocks`, and `renderPresence` switches on `b["type"]`. Here is the implementation.

---

# Point / Act — implementation plan + ready-to-paste code

## What already exists (verified in your tree)

| Piece | Where | Status |
|---|---|---|
| `junior.point(at: CGRect, label:sub:)` / `junior.act(on: CGRect?)` | `presence/JuniorAPI.swift:211-227` | ✅ overlay pointer + ghost ripple |
| `AXReader.frame(of:)` / `label(of:)` / `focusedElementFrame()` | `presence/PresenceController.swift:179-224` | ✅ returns **CG top-left** rects |
| `ScreenGeometry.fromAX` (CG→AppKit flip) | `presence/PresenceController.swift:157` | ✅ applied **at draw time** in `Panels.swift:363` |
| Block loop `switch b["type"]` | `AppDelegate.swift:367` | ✅ add `point`/`act` cases here |
| Result transport `{reply, blocks, card, category}` | `Ear.swift:49,1157-1177` | ✅ blocks arrive as `[[String:Any]]` |
| Deterministic gate zone (`mm` normalized msg, `rich.blocks`) | `agentLoop.js:2284+`, core sig `:1617` | ✅ add gate here |

**Two real gaps to close:** (1) there is **no subtree search** — `AXReader` only reads the *already-focused* element; (2) `junior.act` only draws a ghost, it **never actually clicks**. Both are filled below.

Key contract confirmed from `JuniorAPI.swift:209-211` + `Panels.swift:362-364`: **`point(at:)` and `act(on:)` want a raw CG top-left rect** — the `fromAX` flip is done by the renderer, so wiring code must **not** pre-flip.

---

## 1. Swift AX subtree search — `AXReader.findElement`

Paste into `presence/PresenceController.swift`, inside `enum AXReader` (after `label(of:)`, before the closing brace). It reuses `frame(of:)` and `label(of:)` you already have.

```swift
    // MARK: - Subtree search (point / act target resolution)

    /// A scored match: the element, its CG top-left rect (feed straight to junior.point/act),
    /// its best-matching label, and the raw AXUIElement (for AXPress in the actuator).
    struct Hit {
        let element: AXUIElement
        let rect: CGRect        // CG top-left, points — NO flip (renderer does fromAX)
        let label: String
        let role: String
        let score: Double
    }

    /// Roles worth boosting — the things a "click/point at" almost always means.
    private static let pressableRoles: Set<String> = [
        "AXButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXPopUpButton",
        "AXCheckBox", "AXRadioButton", "AXTab", "AXTextField", "AXSearchField",
        "AXComboBox", "AXTextArea", "AXCell", "AXRow", "AXStaticText", "AXImage"
    ]

    private static func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
        var v: CFTypeRef?
        return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
    }

    /// Cheap relevance score in [0,1]: exact > prefix > substring > token-overlap.
    private static func fuzzyScore(_ query: String, _ candidate: String) -> Double {
        let a = query.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        let b = candidate.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !a.isEmpty, !b.isEmpty else { return 0 }
        if a == b { return 1.0 }
        if b.hasPrefix(a) || a.hasPrefix(b) { return 0.92 }
        if b.contains(a) { return 0.80 * Double(a.count) / Double(b.count) }  // tighter when b is short
        if a.contains(b) { return 0.60 }
        let tok: (String) -> Set<Substring> = {
            Set($0.split { !$0.isLetter && !$0.isNumber })
        }
        let ta = tok(a), tb = tok(b)
        guard !ta.isEmpty, !tb.isEmpty else { return 0 }
        let inter = ta.intersection(tb).count
        guard inter > 0 else { return 0 }
        return 0.5 * Double(inter) / Double(ta.union(tb).count)
    }

    /// The AX element for a running app by (fuzzy) name, else the frontmost app.
    /// `appHint` comes from the backend block ("chrome", "messages", …); nil → frontmost.
    static func appElement(named appHint: String?) -> AXUIElement? {
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        if let hint = appHint?.lowercased(), !hint.isEmpty {
            if let app = running.first(where: {
                ($0.localizedName?.lowercased().contains(hint) ?? false) ||
                ($0.bundleIdentifier?.lowercased().contains(hint) ?? false)
            }) {
                return AXUIElementCreateApplication(app.processIdentifier)
            }
        }
        guard let front = NSWorkspace.shared.frontmostApplication else { return nil }
        return AXUIElementCreateApplication(front.processIdentifier)
    }

    /// Descend into the largest on-screen AXWebArea (Chrome/Electron/Safari) to drop browser chrome.
    private static func largestWebArea(_ root: AXUIElement, maxDepth: Int = 8) -> AXUIElement? {
        var best: (AXUIElement, CGFloat)? = nil
        func walk(_ el: AXUIElement, _ d: Int) {
            if d > maxDepth { return }
            if (attr(el, kAXRoleAttribute as String) as? String) == "AXWebArea",
               let f = frame(of: el) {
                let area = f.width * f.height
                if area > (best?.1 ?? 0) { best = (el, area) }
            }
            for c in (attr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? [] { walk(c, d + 1) }
        }
        walk(root, 0)
        return best?.0
    }

    /// Recursive, fuzzy, role-aware, depth/breadth-capped best-element search.
    /// Returns the single highest-scoring on-screen element for `query`, or nil.
    static func findElement(matching query: String,
                            inApp appHint: String? = nil,
                            maxDepth: Int = 40,
                            nodeBudget: Int = 8000) -> Hit? {
        guard trusted, let app = appElement(named: appHint) else { return nil }
        let root = largestWebArea(app) ?? app

        let screenArea: CGFloat = {
            let b = CGDisplayBounds(CGMainDisplayID()); return max(1, b.width * b.height)
        }()
        // Union of all displays, so off-canvas subtrees can be pruned.
        let screenUnion = NSScreen.screens.reduce(CGRect.null) { $0.union($1.frame) }

        var best: Hit? = nil
        var visited = 0

        func walk(_ el: AXUIElement, _ depth: Int) {
            if depth > maxDepth || visited >= nodeBudget { return }
            if let b = best, b.score >= 0.99 { return }   // exact hit — stop
            visited += 1

            let role  = attr(el, kAXRoleAttribute as String) as? String ?? ""
            let frame = frame(of: el)

            // Score this node against title / desc / value / help / placeholder.
            let cands: [String] = [
                attr(el, kAXTitleAttribute as String) as? String,
                attr(el, kAXDescriptionAttribute as String) as? String,
                attr(el, kAXValueAttribute as String) as? String,
                attr(el, "AXHelp") as? String,
                attr(el, "AXPlaceholderValue") as? String
            ].compactMap { $0 }.filter { !$0.isEmpty }

            if let f = frame, f.width >= 1, f.height >= 1 {
                var textScore = 0.0, bestLabel = ""
                for c in cands {
                    let s = fuzzyScore(query, c)
                    if s > textScore { textScore = s; bestLabel = c }
                }
                if textScore > 0 {
                    let roleBoost   = pressableRoles.contains(role) ? 1.0 : 0.55
                    let areaFrac    = min(1.0, (f.width * f.height) / screenArea)
                    let sizePenalty = areaFrac > 0.5 ? 0.5 : 1.0   // a "match" on a whole window is usually wrong
                    let final       = textScore * roleBoost * sizePenalty
                    if final > (best?.score ?? 0) {
                        best = Hit(element: el, rect: f, label: bestLabel.isEmpty ? label(of: el) : bestLabel,
                                   role: role, score: final)
                    }
                }
            }

            // Descend — visibleRows for big scrollers so we skip thousands of off-screen rows.
            let useVisibleRows = (role == "AXTable" || role == "AXOutline")
            let kids = (useVisibleRows ? attr(el, kAXVisibleRowsAttribute as String) as? [AXUIElement] : nil)
                     ?? attr(el, kAXChildrenAttribute as String) as? [AXUIElement]
            guard let children = kids else { return }
            for child in children {
                if visited >= nodeBudget { break }
                // Prune a subtree whose root sits entirely off every display.
                if let cf = frame(of: child), !screenUnion.isNull,
                   !screenUnion.intersects(cf), cf.width > 0, cf.height > 0 { continue }
                walk(child, depth + 1)
            }
        }
        walk(root, 0)

        // Only accept confident hits — below this we'd rather say "couldn't find it" than point wrong.
        guard let hit = best, hit.score >= 0.30 else { return nil }
        return hit
    }
```

Notes that matter:
- **CG rects, no flip** — `Hit.rect` goes straight to `junior.point/act`; the renderer flips.
- **Confidence floor 0.30** — below it, wiring should report "couldn't find it" rather than point at garbage.
- **Web-area scoping + visibleRows + off-screen prune + node budget** are the four perf levers; a dense Electron tree can't hang the tap.

---

## 2. Backend — block shape + deterministic intent gate

### Block shape

```jsonc
{ "type": "point", "app": "chrome", "query": "send button" }   // just show the pointer
{ "type": "act",   "app": "messages", "query": "send" }        // show, then actually click
```

`app` is a hint (may be `null` → Mac resolves frontmost). `query` is the target noun phrase.

### Gate — paste into `agentLoop.js` in the deterministic `mm` zone (near line 2284, alongside the mute/private gates), inside the same block where `mm` and `rich` are in scope

```js
    // ── POINT / ACT gate — "where is X", "point at X", "click/press/tap X".
    // Deterministic so it never depends on the model parsing a spatial command.
    // Emits a {type:'point'|'act', app, query} block the Mac app resolves via AX search.
    {
      // verb → intent. "where/show/point/find" = just point; "click/press/tap/hit/push" = act.
      const POINT = /^(?:junior[,: ]+)?(?:where(?:'?s| is)|show me|point (?:at|to)|find(?: me)?)\s+(?:the\s+|my\s+)?(.+?)(?:\s+button|\s+link|\s+field|\s+tab|\s+icon)?\??$/i
      const ACT   = /^(?:junior[,: ]+)?(?:click|press|tap|hit|push|select|toggle)\s+(?:on\s+)?(?:the\s+|my\s+)?(.+?)(?:\s+button|\s+link|\s+field|\s+tab|\s+icon)?\??$/i

      let m, intent = null
      if ((m = mm.match(ACT)))        intent = 'act'
      else if ((m = mm.match(POINT))) intent = 'point'

      if (intent && m && rich) {
        const query = m[1].trim().replace(/[.!?]+$/, '')
        // Only fire on short, target-like phrases — never hijack a sentence.
        if (query && query.split(/\s+/).length <= 5) {
          const app = (() => {
            try { return getLiveContext().activity?.now?.appName ?? null } catch { return null }
          })()
          rich.blocks.push({ type: intent, app, query })
          return intent === 'act'
            ? `Clicking ${query}.`
            : `Here — the ${query}.`
        }
      }
    }
```

Why here: this zone already returns a plain reply string and pushes onto `rich.blocks` (same pattern as the `question`/`cards` blocks at `:1458`, `:1086`). The `<= 5` word cap and anchored regex keep it from grabbing keywords out of a real task, per the planner-claim discipline in memory.

---

## 3. Mac wiring — resolve, convert, point/act with AXPress→CGEvent fallback

### 3a. The actuator (new) — AXPress first, real CGEvent click as fallback

Paste into `presence/PresenceController.swift` (top level, after `enum AXReader`). This is the missing "actually click" engine — `junior.act` only draws the ghost.

```swift
// MARK: - Actuator (the hands behind junior.act)

/// Performs the action for an "act" block: AXPress when the element supports it and we don't
/// need a visible cursor; otherwise a synthesized CGEvent click at the element center.
/// AX/CG mouse coords share the SAME top-left points space, so rect.mid* clicks with no flip.
enum AXActuator {

    @discardableResult
    static func act(_ hit: AXReader.Hit, demonstrate: Bool = true) -> Bool {
        // Bring it on screen first (offscreen AXPress works, but a demo click needs it visible).
        AXUIElementPerformAction(hit.element, kAXScrollToVisibleAction as CFString)

        // Does it expose a press action?
        var actionsRef: CFArray?
        let hasPress = AXUIElementCopyActionNames(hit.element, &actionsRef) == .success
            && ((actionsRef as? [String])?.contains(kAXPressAction as String) ?? false)

        // AXPress is silent + reliable for NATIVE controls. But inside an AXWebArea it often
        // returns .success while doing nothing (the Electron/Chrome lie) — so for web + demo we click.
        let inWeb = isInsideWebArea(hit.element)
        if hasPress && !demonstrate && !inWeb {
            if AXUIElementPerformAction(hit.element, kAXPressAction as CFString) == .success {
                return true
            }
        }

        // Real synthesized click at the center — works on anything drawn to screen.
        return clickAt(x: hit.rect.midX, y: hit.rect.midY)
    }

    private static func isInsideWebArea(_ el: AXUIElement, maxUp: Int = 30) -> Bool {
        var cur: AXUIElement? = el, up = 0
        while let c = cur, up < maxUp {
            var v: CFTypeRef?
            if AXUIElementCopyAttributeValue(c, kAXRoleAttribute as CFString, &v) == .success,
               (v as? String) == "AXWebArea" { return true }
            var p: CFTypeRef?
            cur = AXUIElementCopyAttributeValue(c, kAXParentAttribute as CFString, &p) == .success
                ? (p as! AXUIElement?) : nil
            up += 1
        }
        return false
    }

    /// One shared HID event source for the whole gesture; move-then-settle-then-click.
    @discardableResult
    static func clickAt(x: CGFloat, y: CGFloat) -> Bool {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return false }
        let p = CGPoint(x: x, y: y)   // CG top-left == AX == mouse coords — no conversion (§coords)

        // Place the cursor with a real mouseMoved so it sticks (not CGWarp, which snaps back).
        CGEvent(mouseEventSource: src, mouseType: .mouseMoved,
                mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(12_000)   // let focus/hover settle

        let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown,
                           mouseCursorPosition: p, mouseButton: .left)
        down?.setIntegerValueField(.mouseEventClickState, value: 1)
        down?.post(tap: .cghidEventTap)
        usleep(14_000)   // ~14ms press

        let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp,
                         mouseCursorPosition: p, mouseButton: .left)
        up?.setIntegerValueField(.mouseEventClickState, value: 1)
        up?.post(tap: .cghidEventTap)
        return true
    }
}
```

### 3b. The block handler (new) — paste into `AppDelegate.swift` inside the `for b in blocks` loop in `renderPresence` (line 367), as new cases before `default`

```swift
            case "point", "act":
                let query = (b["query"] as? String) ?? ""
                let appHint = b["app"] as? String
                guard !query.isEmpty else { break }
                let isAct = (b["type"] as? String) == "act"

                // AX search off the main actor (tree walks can take tens of ms), then hop back.
                DispatchQueue.global(qos: .userInitiated).async {
                    guard AXReader.trusted else {
                        DispatchQueue.main.async {
                            AXReader.requestTrust()
                            var c = Card(); c.eyebrow = "Junior"
                            c.title = "I need Accessibility permission to point at things."; c.life = 6
                            junior.card(c)
                        }
                        return
                    }
                    let hit = AXReader.findElement(matching: query, inApp: appHint)
                    DispatchQueue.main.async {
                        guard let hit = hit else {
                            var c = Card(); c.eyebrow = "Junior"
                            c.title = "Couldn't find \"\(query)\" on screen."; c.life = 5
                            junior.card(c)
                            return
                        }
                        // hit.rect is CG top-left — pass straight through; the overlay flips via fromAX.
                        junior.point(at: hit.rect,
                                     label: hit.label.isEmpty ? query : hit.label,
                                     sub: isAct ? "clicking…" : "")
                        if isAct {
                            junior.act(on: hit.rect)                         // ghost cursor ripple
                            // Let the pointer land visibly, then really click (demonstrate = seen cursor).
                            junior.model.at(0.28) { _ = AXActuator.act(hit, demonstrate: true) }
                        }
                    }
                }
                return
```

`junior.model.at(_:)` is your existing delayed-callback used all over `JuniorAPI.swift` (e.g. the ghost cleanup at `:227`); if its signature differs, substitute `DispatchQueue.main.asyncAfter(deadline: .now() + 0.28)`.

---

## Flow end to end

1. **"click the send button"** → `agentLoop.js` ACT-regex → block `{type:'act', app:'messages', query:'send'}`, reply `"Clicking send."`.
2. `Ear.swift` posts `{reply, blocks}` → `onResult` → `renderPresence`.
3. New case: `AXReader.findElement("send", inApp:"messages")` walks the Messages AX tree (or its `AXWebArea`), scores `AXButton "Send"` highest → CG rect.
4. `junior.point(at: rect)` draws the pointer (renderer applies `ScreenGeometry.fromAX`); `junior.act` ripples; `AXActuator.act` fires AXPress (or CGEvent click if web/no-press) at `rect.mid*` — **no coordinate conversion**, because AX == CG == mouse space.
5. **"where is the send button"** → POINT-regex → `{type:'point', …}` → same search, pointer only, no click.

## Coordinate rule (the one thing to not get wrong)
- **AX ⇄ CGEvent mouse coords: identical** (top-left, y-down, points) → `act`/click passes `rect.mid*` raw.
- **CG → AppKit flip: only for drawing** → done once, at draw time, in `Panels.swift:363` via `ScreenGeometry.fromAX` (uses `NSScreen.screens.first`, i.e. the zero-origin display — correct, not `.main`).
- **Retina:** AX is points; only divide by `backingScaleFactor` if a target ever comes from a *pixel* screenshot (vision path), never for AX hits.

## Adaptation checklist
- `agentLoop.js`: confirm `rich` and `mm` are in scope at your insertion point (they are, per `:1617` + `:2284`); gate must sit before the model-dispatch fallthrough.
- `AXReader.findElement`: reuses your `frame(of:)`/`label(of:)`; the local `attr` helper avoids touching them.
- `AXActuator`: the only genuinely new capability — your app had no click engine (only `PushToTalkHotKey`'s read-only `CGEventTap`). Requires the **Accessibility** TCC grant you already prompt for via `AXReader.requestTrust()`.
- Optional perf upgrade for dense Electron trees: swap the five per-node `attr()` reads for one `AXUIElementCopyMultipleAttributeValues` (batched-read variant from the research) — 2–5× on iWork/Electron.