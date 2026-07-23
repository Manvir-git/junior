# Junior — Web-Task Architecture (detailed reference)

> Written 2026-07-23 from a full read of the web-task stack. Purpose: so we build on what exists and stop
> rebuilding it. Every load-bearing claim is cited `file:line`. This is a map, not a tutorial.

## 0. The mental model (Manvir's frame) — and where the code actually stands

Manvir's model for how web tasks *should* work:

1. **Deterministic AND reasoning, together.** Fast learned routes for known ground; reasoning for new ground.
2. **Reason once → note it down → replay deterministically** next time.
3. **A deterministic step that changed → re-explore just that step**, then re-save it.
4. **No hardcoding** — discover by reading the page; general principles are fine, per-site URLs/selectors are not.

**Status: all four are implemented — but fragmented and, in places, half-wired.**

| Model piece | Where it lives | State |
|---|---|---|
| Deterministic replay | `webPilot` playbooks + screen `routeReplay` + `siteMap` direct-URLs | ✅ live |
| Reasoning fallback | `webPilot.exploreLoop` (Stack A) + `computerUse.runComputerTask` (Stack B) | ✅ live |
| Reason once → record | Playwright **teach mode** (`webPilot` `TEACH_INIT`) → `playbooks.json` | ✅ live (manual "watch me") |
| — auto-record a *reasoned* run | screen `watchRecorder.startRecording/saveRoute` | ❌ **UNWIRED (0 callers)** — routes are hand-seeded |
| Re-explore changed step | `routeReplay` label/vision/gemma re-ground; `sectionMemory` good/wrong/opener; `siteMemory` UI-sim gate | ✅ live (section layer self-heals) |
| — re-save the corrected step | `sectionMemory`, `siteMemory`, `planMemory` yes; **recorded route steps no** | ⚠️ partial |
| No-hardcode grounding | DOM enumerate, AX enumerate, vision `box_2d`, `smartClick` hybrid | ✅ live (per-site selector tables remain as first-guesses, superseded by learning) |

**The core problem isn't capability — it's duplication.** See §12 for the debt inventory and §13 for the unifications that make the model whole.

---

## 1. The big picture — two stacks, many engines

There are **two fundamentally different web stacks**, and multiple engines within each. They were built in this order (git): `webPilot` (Jul 5) → `webAgent` (Jul 13) → `planner`+`ground` reliable engine (Jul 17) → `stepPlanner` (Jul 19). Each newer engine superseded *parts* of the older; the old code stayed.

### The two stacks
| | **Stack A — Playwright (DOM/CDP)** | **Stack B — real screen (AX + vision)** |
|---|---|---|
| Perceives via | in-page `querySelectorAll` (DOM) + Set-of-Mark screenshot | macOS Accessibility tree (`AXWebArea`) + screenshot vision |
| Acts via | Playwright `locator`/`getByRole` inside a browser context | **real CGEvent cursor + keyboard** on the frontmost app |
| Coordinates | not needed for clicks (targets DOM nodes) | **everything** is (x,y) from AX frame or vision `box_2d` |
| Anti-bot | detectable (`--disable-blink-features=AutomationControlled` only) | indistinguishable from a human |
| Browser | bundled/real Chrome via `launchPersistentContext` (can be headless) | the user's **real running Chrome**, driven like a person |
| Core files | `ground.js`, `actionLayer.js`, `planner.js`, `webPilot.js`, `webAgent.js`, `webPrimitives.js` | `tools/screen/computerUse.js`, `macControl.js`, `mac_control.swift` |

### The engine inventory (know these names)
| Engine | File | Role | Live? |
|---|---|---|---|
| `webPilot` | `agent/webPilot.js` (2054) | **Primary web orchestrator** — playbooks, teach mode, OTT streaming rail, credential parking, `exploreLoop` for info goals; delegates action goals to `planner.runPlan` | ✅ primary |
| `webPrimitives` | `agent/webPrimitives.js` (377) | Layer-1 site-agnostic mechanics: `searchOnSite`, `openBestResult`, `settleMediaPage`, OTP, plan cards, `fillCardOnGateway`, `verifyOutcome` | ✅ |
| `planner` + `ground` | `agent/planner.js` (237), `agent/ground.js` (948) | **The "reliable engine"** — plan-once-then-walk; `groundedStep` grounds one instruction to one DOM element, verifies effect, CDP→DOM-click fallback | ✅ (execution core for action goals) |
| `webAgent` | `agent/webAgent.js` (1571) | Newer general perceive→decide→act loop **+ the entire shopping stack** (`rankList`, `collectPlatformParallel`, `buyWithApproval`, variants, `smartStep`, `gemmaLogin`, browser launch) | ✅ (shopping + atomic executor) |
| `actionLayer` | `agent/actionLayer.js` (610) | Older deterministic checkout engine (site adapters + hard pay gate) for trusted retailers | ✅ (voice/API buy path) |
| `computerUse` | `tools/screen/computerUse.js` (990) | **Stack B** OS-level agent — real-screen perceive→decide→act, vision-first, AX coordinates | ✅ (buy-from-site, real-Chrome tasks) |
| `taskRunner` | `agent/taskRunner.js` (843) | Research/shopping **DAG** ("Do" tab): scope→clarify→parallel steps→synthesize cards | ✅ (HTTP `/task`, voice) |
| `taskEngine` | `agent/taskEngine.js` (380) | Life/scheduling spine: reminders, routines, research→action, message drafts | ✅ (agentLoop gates) |
| `stepPlanner` | `agent/stepPlanner.js` (519) | Mac-primitive planner (writeFile/shell/openURL…), validate-and-repair | ✅ (first agentLoop gate) |
| `dispatcher` | `agent/dispatcher.js` (155) | Multi-command splitter + orchestration guard | ✅ |
| screen replay | `tools/screen/{routeRouter,routeReplay,siteMap,sectionMemory}.js` | Learn-by-watching REPLAY on the real screen (AX re-ground, self-heal) | ✅ replay; ❌ record unwired |
| `ottPlay` | `agent/ottPlay.js` + `ottResolveChild.mjs` | DRM hand-off: resolve watch URL headless (no hardcode) → play in real Chrome; profile-picker dismissal | ✅ (new, 2026-07-23) |

---

## 2. The front door — command routing gates (`agentLoop.js`)

There is **no single dispatcher**. `agentLoop.js` is an ordered `if`/`return` chain; the first gate that matches wins and short-circuits the LLM brain. Precedence = source order.

Order that matters for web tasks:
1. **Mac-primitive planner (earliest):** `detectPlannerTask()` (`agentLoop.js:705`) → `stepPlanner.runPlannedTask` (`:1779`). File/compute/send/multi-verb tasks. Short-circuits everything.
2. **Life/scheduling gates:** `runRoutineTask` (`:2512`), `runMessageTask` (`:2529`), `runScheduleTask` (`:2537`), `runResearchAction` (`:2601`).
3. **Research DAG gate:** `RESEARCH_RE`/`SIMPLE_FACT_RE` → `aspectResearch` (simple facts use `maxAspects:1` since 2026-07-23).
4. **Shop-session intake (before web-action):** `hasActiveShopSession()` short-circuit (`:3952`); behaviour-question guard (`:3961`, "should I order…" is NOT a buy); food guard (`:3969`); `startConversationalShop` on `buy|order|find best` (`:3982`).
5. **Web-action cluster (`:4433–4738`)**, guarded by `!looksLikeFileTask`, in order:
   - grant-cookies / password-import / profile-choose / LeetCode rail / Mac-app-open (`:4340–4417`)
   - **converse/autopilot/DM-meta** (`classifyPageAction`) (`:4456`)
   - **in-page action** (Chrome frontmost + scroll/toggle/comment) → `runPageAction(authorized:true)` (`:4549`)
   - **learned web task** → `tryLearnedTask` → `startLearnedTask` (`:4572`)
   - repo-fetch (`:4594`), price-watch-stop (`:4624`)
   - **OTT play (primary)**: `STREAM_SITE_RE` + play verb (incl. "put on") → `ottPlay.playOnOtt` (`:4638`)
   - OTT open (unknown site) → `startWebTask` (`:4670`)
   - **universal site login/info** → `startWebTask` (`:4687`)
   - plain open-site → `openURL` (`:4721`)
6. After the cluster: deep-research, task-ledger, control commands, **buy-from-site → real Chrome** (`computerUse.runWebTask`, `:4778`), web-pilot generic (`:4832`).

**Routing overlaps to know:** "buy X" (shop gate) vs "buy X from flipkart" (buy-from-site gate) can land in *different* engines by implicit precedence; `classifyPageAction` is called twice.

---

## 3. Stack A — the Playwright engine

### 3.1 `webPilot.runWebTask` (`webPilot.js:707`) — the loop
`OBSERVE → UNDERSTAND → DECIDE → ACT → VERIFY` in `exploreLoop` (`:980`, `MAX_STEPS=14`, budget 4min). Philosophy (`:1-19`): **LOOK with vision, ACT through the DOM** — the model never guesses coordinates; it picks an index from an enumerated element list.
- **Enumerate** (`enumerate`, `:210`): DOM query for real controls + a `clicky` pass for React "div buttons"; each gets a stable `sel()` selector + derived label.
- **Decide** (`decideNext`, `:323`): `rankElements` (`:298`) dedupes + scores by goal-word overlap, caps at 40; gemma returns one JSON action. Vision fallback (`decideNextVision`, `:361`) when text-decide is stuck.
- **Act** (`:1101`): `NEVER_FILL` guard (OTP/CVV/PIN/card) + identity guard (real phone/email, never a model-invented one); `robustClick` (selector→role→text→forced).
- **Verify** (`:1157`): effect-signature repeat guards bail to `stuck` rather than spin.
- **INFO goals** run `probeAnswer` every step (`:113`, DOM text → gemma extract → vision only if text thin); **ACTION goals** terminate on a *state* (playing/paywall), never text.

### 3.2 Playbooks — deterministic replay (`~/.junior/playbooks.json`)
- Key `goalKey(goal)` (`:52`, order-independent stopword-stripped token join). Shape `{goal,startUrl,steps[],runs,taught?}`.
- **Replay path fires** when `(!isActionGoal || book.taught) && book.steps.length` (`:782`) — INFO goals + taught routes only; action goals always explore fresh (a stale action playbook returns a *fake* answer, `:719`).
- **`replay()` (`:672`) + step-level re-explore:** exact selector not visible in 2.5s → **fuzzy `:has-text(label)` re-anchor** (`:685`, "selector rotted — matched by label"); if that also fails → `return false` → caller logs "playbook stale — exploring fresh" (`:804`) and re-derives + re-saves the whole route.

### 3.3 `planner.runPlan` + `ground.groundedStep` — the reliable engine
- `runPlan` (`planner.js:113`) plans 2–8 atomic steps (adapting a `planMemory` template), walks them; each executed by `groundedStep` (`ground.js:548`).
- `groundedStep`: settle → clear cookie/consent modals → **cache-first replay** (per-UI `uiSignature` cache, poisoned/deleted if no effect) → OTP sub-flow → content-list detection ("first result") → GROUND→ACT→VERIFY (canonPick deterministic → text observe → Set-of-Mark vision) → on no-effect **exclude the wrong pick and re-ground** → LEARN to cache.
- **CDP→DOM-click fallback** (`ground.js:610,808,817`): headful clicks that produce no effect escalate to a synthetic `el.click()` — the reliability backbone.
- **Money gate** (`ground.js:756`): `stopBeforePay:true` (default) hard-stops one click before pay → `needs_approval`. Learns to `planMemory` **only on verified success** (`:233`).

### 3.4 `webPrimitives` (Layer-1, site-agnostic)
`searchOnSite` (find/reveal search box, type, Enter — improved 2026-07-23 to wait for nav after a search-nav click), `openBestResult` (title-word-overlap scoring, **refuses to open a random title**), `settleMediaPage` (playing/trailer/viewPlans/loginish/watchCta), OTP helpers (fresh-code-only, multi-box), plan-card read/select, `fillCardOnGateway` (Juspay/Razorpay/Stripe field maps; CVV passed in, never stored), `verifyOutcome` (never claim success unseen).

---

## 4. Stack B — the real-screen engine

### 4.1 `computerUse.runComputerTask` (`computerUse.js:426`)
Drives the **real screen** (no headless browser), max 24 steps. Perceive→decide→act→verify:
- **Perceive:** `eyes:'ax'` → `mac_control enumerate` (AX interactive list **with coordinates**); `eyes:'omni'` → OmniParser Set-of-Mark (wired, off by default); both return `{elements, som, text}`.
- **Decide:** deterministic-first for known checkout verbs (`canonPick`), **vision-first** for web (`gemmaVisionDecide` reads a numbered screenshot, picks by number — AX supplies the exact coordinates), AX-list for native apps. Guardrail flags a low-confidence "random guess" click.
- **Act:** `mac.click(x,y)` etc. Coordinates from the **AX frame midpoint** (vision only *identifies* which element; AX gives the pixels — gemma "reads well but points imprecisely", `:74`).
- **Verify:** state-signature before/after → `navigated/mutated/no_change`; `[NO EFFECT]` annotation stops hammering; loop guard; reset-rail; collaborative escalation (help card) when stuck; `verifyDone` fails **closed**.
- `runWebTask` (`:892`) is the real-Chrome entry: navigate via Chrome's AppleScript API, bring frontmost, run with `visionFirst`, exclude the URL bar — "the anti-bot-proof path."

### 4.2 `mac_control.swift` — the AX/act helper (NOT `ax_helper.swift`)
- `bestWebArea` (`:203`) finds the largest on-screen `AXWebArea` (drops browser chrome). `axFrame` (`:178`) reads `AXPosition`+`AXSize` → **this is where screen coordinates come from** (midpoint, logical points).
- `enumerate`/`enumerateSmart` (`:249`,`:324`): web-only interactive controls clipped to the web area + readable text + address bar; each `{role,label,x,y,field,path}`.
- `findclick` (`:604`): press a control by AX label via `kAXPressAction` (deep search, depth 45 — the shallow depth-12 `findByLabel` silently failed on web content). Returns coords too.
- `clickAt`/`warpTo`/`typeString`/`pressCombo`: real CGEvents; cursor **moved** (not warped — warp snapped back and clicks missed).
- **`ax_helper.swift` (`observer/`) is a PASSIVE ambient observer only** — app-switch events, chat/clipboard capture; no findclick, no coordinates, not part of the act path. Don't confuse them.

### 4.3 `macControl.js` — Node bridge + the NEW hybrid grounding (added 2026-07-23)
- `mac.*` (move/click/type/key/findClick/activate/screenshot/screeninfo), `screenRead` (local gemma vision, Retina-resized so coords map 1:1 — fixed from the broken claude-CLI path).
- **`visionLocate(target)` (`:85`)** — screenshot → gemma returns Gemini `box_2d [ymin,xmin,ymax,xmax]` (0–1000 normalized) → maps center to click coords. No hardcoded coordinates.
- **`visionClick(target)` (`:116`)** — locate → teleport real cursor → **real CGEvent click** (fires web handlers an AX "press" won't; no CDP so Chrome 150's block doesn't apply).
- **`smartClick(target,{axLabel,verify})` (`:131`)** — Manvir's HYBRID: get coords from **both** AX (`findClick`) and vision (`visionLocate`); if centers agree (&lt;45px) average → high confidence; else vision-first for web, AX fallback; real-click; if `verify()` says no effect, **retry the other source**. First real caller: `ottPlay` profile-picker click.
- ⚠️ 45px agreement tolerance is fixed (not target-size-relative) — weak for small buttons.

---

## 5. Grounding — DOM vs AX vs vision (how "which element" is decided)

Grounding = turn a page into an enumerated list of real targets, then bind one instruction to exactly one. Separated from *deciding what to do* (the planner already decided) because a 4B model is unreliable doing both at once.

- **DOM (Stack A):** `COLLECT_FN` (`ground.js:115`) walks real controls across all frames, stamps `data-gidx`, computes accessible name + role. No coordinates (Playwright targets the node). Escalates to **Set-of-Mark vision** (red boxes + **letters**, not numbers — numbers hallucinate) for big pages.
- **AX (Stack B):** `mac_control enumerate` returns interactive elements **with midpoint coordinates**.
- **Vision (both):** gemma reads a labelled screenshot and picks; on Stack B the click coords come from the AX element, not the model's pixel guess. `smartClick` adds the AX↔vision cross-check.

**Coordinate mapping:** Stack A never needs click pixels. Stack B: AX frame midpoint → logical points directly; vision `box_2d` 0–1000 → point dims (Retina resize via `sips`).

---

## 6. Learn-once → replay → re-explore (BOTH systems)

There are **two independent learn-and-replay systems that do not share routes.**

### 6.1 Screen-control system (`tools/screen/route*`)
- **Store:** `routes/<host>/<name>.json` (hand-seeded fixtures; `recordedAt:null`).
- **Match:** `routeRouter.matchAnyCommand` (`:197`) — regex-first (free, slot capture), gemma only if a distinctive keyword hits (none-biased). Parameterizes recorded values → the words in the command (`buildSubs`/`applySubs`, host never rewritten).
- **Replay:** `routeReplay.replayRoute` — re-grounds every step live: structural AX path → exact label → contains → token-overlap; source order AX enumerate → OmniParser → gemma; missing → scroll → **ask the user** (answer can be saved).
- **The reasoned leaf `open_section`** is the core "re-explore just this step": backbone fixed, leaf re-reasoned every run (`findSection` escalation ladder + act→check→correct), verified by `leafMatchesSection`.
- **Self-heal ledger `sectionMemory` → `routes/_memory.json`:** per site records `good` (tried first next time), `wrong` (pre-excluded — never repeat a mistake), `opener` (which menu it hid in). **Live and learning now.**
- ❌ **Recorder unwired:** `watchRecorder.startRecording/saveRoute` have **zero callers**. Junior *replays* learned routes and self-heals the section layer, but does **not auto-record a whole reasoned run**.
- ⚠️ `setHandle` never called → `/{handle}/` sections only work for pre-seeded handles.

### 6.2 Playwright system (`webPilot` teach mode)
- **Record:** `TEACH_INIT` (`:1865`) injected in-page, capture-phase `isTrusted`-only listeners, stable selectors, secrets firewalled to a flag. `"watch me <goal>"` → `startTeachSession`; `"done"` → save to `playbooks.json` as `{taught:true}`. **This is the live recorder.**
- **Replay:** `replay()` — CSS selector + label-fuzzy `:has-text()` fallback (weaker than screen-stack AX+vision re-ground).
- **Selector cache `siteMemory` → `site_memory.json`:** per-domain per-step `{sel, ui-signature}`; trusted only if `uiSimilarity ≥ 0.6` (a redesign drops it → re-explore). Consumed by `webAgent.smartStep`.
- **Plan cache `planMemory` → `plan_memory.json`:** plan templates keyed by task-type (login/buy/checkout…); saved only on verified success.

### 6.3 Platform knowledge
- `platforms.js`: hardcoded per-store search-URL/selectors (first guesses, superseded by `siteMemory` learning) + GENERIC fallback.
- `platformIntel.js`: item→domain→platform brain; region-aware seed catalog + **self-refreshing** (`refreshPlatformCatalog` web-searches new platforms monthly, merges with provenance — "a platform that launches in 2028 gets discovered, not coded").

---

## 7. Planning & decomposition (the five subsystems)

Common theme: **code owns the hard structure; the model only writes one narrow language step.**

- **`taskRunner`** (research DAG): scope (one discovery query → live web → clarify) → plan (3–7 steps, `dependsOn`) → each step writes to a file, later steps read only their deps (RAG) → synthesize cards/verdict. Resumable under `~/.junior/tasks/<id>/`. Two-phase clarify.
- **`stepPlanner`** (Mac primitives): `planSteps` over a fixed palette (writeFile/shell/openURL…); `validateAndRepair` (strip fantasy tools, force writeFile content, deterministic `PRIMITIVE_SIGNALS`, ≤3 re-plans); threads `lastWritePath`/`lastResult` between steps.
- **`planner`** (web): plan-once-then-walk, adapts a `planMemory` template, `replanFrom` re-plans only the failed tail.
- **`taskEngine`** (life spine): one decompose call + deterministic tool registry; `runResearchAction` splits `{research, action}` — safe actions run, outward (message) stage for approval.
- **`dispatcher`** (multi-command): mostly deterministic split; **orchestration guard** (`:51`) keeps an artifact-sharing chain whole (planner-authority rule + create-then-use rule).

Orchestration: `taskRunner` runs DAG waves via `Promise.all` (only web I/O truly parallelizes — Ollama serializes generation); `dispatcher.executeUnits` waves with `MAX_PARALLEL=4`, each unit re-enters the full agentLoop.

---

## 8. Sessions, credentials, login

**Three login strategies, in preference order** (they're complementary — A dies on modern Chrome, B is the replacement):

| | Strategy | When | Notes |
|---|---|---|---|
| A | **CDP into real Chrome** (`realChrome.js`) | only if the debug port is already up (`relaunch:false`) | **Dead on Chrome 136+ default profile** — the port won't bind (anti-cookie-theft). |
| B | **Cookie injection** (`chromePasswords.injectChromeSession`) | grant cached + session cookie exists | Decrypts the user's own Chrome session cookies (AES-128-CBC, macOS scheme) → inject → signed-in, no form/OTP; real cookies defeat anti-bot. **The general fix for the Chrome-136 wall.** |
| C | **On-form login** (`maybeLogin`/`gemmaLogin`; `screenLogin.js` is DEAD) | no session → fill the form, OTP auto-read, else park-and-ask | Stores the login for next time. |

- **Vault** (`keychain.js`): `junior-login:<domain>` / `junior-pay:default` / `junior-addr:default`, all `-A` (silent read — the hands-free tradeoff). `getLogin` source chain: Junior → Safari/iCloud → Chrome → 1Password. **CVV/UPI-PIN never stored.**
- **Credential firewall:** the model **never sees a secret** — sensitive fields masked out of the snapshot (`••••`), and `{{PLACEHOLDER}}` tokens (`{{PASSWORD}}`, `{{PHONE}}`) are substituted only inside `act()` (`webAgent.js:379`). CVV/OTP/PIN never auto-filled.
- **OTP:** read from the user's own Messages/Gmail via `otpReader` (fresh-code-only), typed + submitted; unread → hand to the user.
- **Grant:** `grantChromeCookieAccess()` caches Chrome's Safe-Storage key into Junior's own `-A` Keychain item so future reads are silent. ⚠️ security note: this caches the key that decrypts *all* Chrome passwords/cookies, silently readable by any local process.

---

## 9. Shopping, payment, safety

### Shopping (`conversationalShop.js` + `shopSession.js`)
One durable interruptible loop; state persisted to `shop_session.json` (survives restarts). Phases `searching→chose_product→awaiting_variant→in_cart→awaiting_order_ok→awaiting_pay_ok→ordered`. Parallel multi-store scrape (`collectPlatformParallel`), rank, present as tappable cards; sub-loop (perception requests) never advances main state. `ensureOnProduct` rebuilds the browser + re-applies variants after any restart.
⚠️ **Dead bug:** the `specUnconfirmed` "open PDPs to confirm specs" branch (`conversationalShop.js:156`) references an undefined `c` → `ReferenceError`, swallowed → the whole feature is dead.

### Payment — **three parallel stop-before-pay engines** (real overlap):
1. `conversationalShop → payFlow.payGeneric` — **auto-pays** with the saved card after a CVV approval (fills card across iframes, submits, auto-enters 3DS OTP). Hard gate = the in-app approval for *this amount + this merchant*; amount re-checked on page (abort if off by &gt;max(₹2,2%)).
2. `ground.js` money gate + `webPilot`/`webAgent` `stopBeforePay` — **stops one click before** pay → `awaiting_payment`.
3. `computerUse` `authorizedPurchase` gate (buy-from-site path) — **Cash on Delivery**, stops at place-order.

Different statuses (`awaiting_pay_ok` vs `awaiting_payment` vs `needs_approval`), different semantics. **Consolidate to one.**

### Safety (`actionSafety.js` + `approvalGate.js`) — solid and consistent
- Classify by **consequence**: **safe** (reversible → do) / **commit** (pay/send/submit/delete/social → STOP, ask) / **forbidden** (password/CVV/OTP/PIN → never autonomous, even on a generic yes). `SOCIAL_RE` checked before `SAFE_HINT_RE` so "Follow" can't slip to safe.
- One `approvalGate.requestApproval` — writes a pending record, mirrors to the live-task card, APNs Approve/Deny buttons + in-app block (**never command-speak**), polls the JSON every 1.5s; resolves from APNs / `/screen/approve` / chat. `park:true` (6h) for background tasks. `KIND_EXPLAIN` gives plain-language what/why/impact.

### In-page actions (`inPageAction.js`)
`classifyPageAction` (0ms regex) → scroll/media/toggle/click/type/comment/DM/converse. `runPageAction`: reversible → always; media → drive the `<video>` element directly; toggle/click → AX enumerate, nearest-in-view among duplicates, **strict boundary** (forbidden never auto; non-safe needs approval unless `authorized:true` from a direct command), real `mac.click`, verify by reading the label back (Like→Unlike). DM stops at SEND unless the open thread header confirms the recipient.

---

## 10. OTT hand-off (`ottPlay.js` + `ottResolveChild.mjs`, 2026-07-23)

Two hard facts: **(1)** DRM won't play in an automated browser → never play video in automation; **(2)** no hardcoding.
Flow: `playOnOtt(title, site)` → dedicated **child process** (`ottResolveChild.mjs`, own event loop) on an **isolated profile dir `~/.junior/ott_browser`** (so other features' `pkill` of the shared `.junior/browser` can't kill it mid-resolve — a real bug that was "Target closed") → inject real Chrome cookies → read the page: dismiss "Who's watching?" (find first real profile tile by geometry, exclude logo/top-bar, **real mouse click**), `searchOnSite` → `openBestResult` → follow Watch CTA → capture the `/watch` URL → `open -a "Google Chrome"` in real Chrome → if it bounces to the picker there, `smartClick` the same profile (vision+AX, real cursor, verified). Degrades honestly (region/plan block, or open the site to pick). **Verified: Oppenheimer player loaded in real Chrome.** ~43s (slow).

---

## 11. Data stores (`~/.junior/*.json`)
`playbooks.json` (taught routes + info caches), `site_memory.json` (per-step selectors + UI sig), `plan_memory.json` (task-type templates — lazy), `site_handles.json`, `platform_catalog.json`, `item_domains.json` (lazy), `shop_session.json`, `shop_prefs.json`, `tasks/<id>/` (DAG state), `chrome_profile.json`, `contact.json`; screen routes at `tools/screen/routes/<host>/*.json` + `_memory.json` (section self-heal).

---

## 12. The debt inventory (overlaps, dead code, bugs)

**Duplication (the core problem):**
- **3 `runWebTask`**: `webAgent.js:628` (DOM), `webPilot.js:707` (vision+DOM+playbooks), `computerUse.js:892` (OS cursor). Known consolidation debt.
- **2 `runTask`** (`taskRunner` vs `taskEngine`), **2 `uiSignature`** (`webAgent.js:1081`, `ground.js:361`) + a 3rd in `siteMemory`.
- **2 learn-by-watching systems** that can't read each other's routes (screen vs Playwright).
- **2 learned-selector systems** (`siteMemory`+`smartStep` vs `planMemory`+`runPlan`).
- **3 stop-before-pay engines** (§9).
- **`gemmaJSON` boilerplate duplicated in 5 files with different timeouts** (15s–150s) → inconsistent failure behavior.

**Dead / unwired:**
- `screenLogin.js` — 0 callers. `watchRecorder.startRecording/saveRoute` — 0 callers (recorder unwired). `webAgent.runReliableTask` — 0 callers. `setHandle` — never called. `_pendingAsk` ask-channel + unused imports in `webPilot`. `runWebGoal` legacy.

**Real bugs:**
- `conversationalShop.js:156` `specUnconfirmed` → `ReferenceError` (dead feature).
- Silent DAG deadlock (`taskRunner.js:304` `break` on unmet deps → partial results, no error).
- `confirmDone` defaults true (`webAgent.js:161`) — accepts hallucinated completion if URL changed.

**Fragile:** vision precision for small targets (45px agree tolerance); Chrome-frontmost dependency for in-page gates; `amountOnPage` coarse regex; OTT profile-picker geometry heuristics; `autopilotResolve` hardcodes Manvir-specific defaults (won't generalize).

---

## 13. Forward plan — the unifications that make Manvir's model real

Not "build it" — **wire and unify what exists.** In rough priority:

1. **Wire the reason→record loop (highest value, matches the model directly).** Make a reasoned success on either stack **auto-save a route** — connect `watchRecorder` (or an equivalent recorder inside `computerUse`/`webPilot`) so a run figured out by reasoning is noted down, then replayed deterministically next time. Today only manual "watch me" records.
2. **One route store.** Unify screen routes (`routes/*.json`) and Playwright playbooks so both stacks read the same learned routes (today they can't).
3. **One web engine of record.** Pick the primary per surface and delete/alias the rest: keep `webPilot` (orchestrator) → `planner`/`ground` (DOM action) and `computerUse` (real-screen/anti-bot); collapse `webAgent.runWebTask`/`runReliableTask` overlap; remove the 3rd `runWebTask` confusion.
4. **One pay gate.** Collapse the three stop-before-pay engines into a single approval-gated pay module (one status enum, one CVV flow).
5. **Grounding = `smartClick` everywhere on Stack B.** Route all real-screen clicks through the hybrid (vision+AX cross-check, verify+fallback) instead of ad-hoc AX-press or raw vision. Add target-size-relative tolerance for small controls.
6. **Speed:** the OTT resolve is ~43s; cut fixed sleeps, and once a site's route is learned (step 1), replay is instant.
7. **Clean the dead code** (§12) so the map stays true.

**Bottom line:** Junior can already reason, ground (DOM+AX+vision), learn-once-and-replay, self-heal changed steps, and stop before pay — the work is to **unify the duplicated engines and finish wiring reason→record**, not to invent any of it.
