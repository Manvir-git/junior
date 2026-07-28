# Junior — Knowledge Architecture

**What Junior knows, where it's stored, and how it's retrieved.** A map so that adding or finding a
piece of knowledge is "which store owns this?", not a hunt. Generated from a full inventory of the
codebase (2026-07-28): **138 persistent stores across 8 domains.**

Status legend: **shipped** = read+written by live code · **partial** = wired but thin/incomplete ·
**proposed** = a gap where a store *should* exist but doesn't yet.
Paths: `~/.junior/…` are runtime state on the user's machine; `src/…` are code/seed files.

---

## The model: two kinds of knowledge

Junior's intelligence is **not** in one place:

1. **Parametric (baked) knowledge** — the LLM's frozen weights (gemma-4B). Reasoning, language,
   general world-model. Never changes at runtime. Not listed here — it's the *brain*, not a store.
2. **System (non-parametric) knowledge** — everything below. It grows with use, is inspectable,
   updatable, and deletable. This is where Junior "learns" without retraining.

**Design rule that follows from this:** anything *volatile or personal* (facts, prices, news, your
data) lives in a store and is **retrieved**, never baked — so it can be kept fresh, corrected, and
erased. The model reasons and formats; the stores are the source of truth. (See the shop deck reading
real prices, the news deck reading real headlines: the model never *recalls* a volatile fact it can
fetch.)

**How a store reaches the brain (retrieval paths):**
- `loadContext([categories])` (`src/agent/memory.js`) → curated facts injected into the system prompt.
- `systemPrompt.js` blocks — identity, relationships, kinship, "now" context, assembled per turn.
- **Embedding recall** — `semantic.jsonl` (utterances/facts) + `knowledge/index.json` (your docs) via
  local `nomic-embed-text` cosine search; `tool_embeddings.json` for tool selection.
- **Direct reads** — a handler opens the exact store it needs (money, health, music, routes…).
- **The larder** — pre-computed deck-ready cards served instantly by `(category|command)` key.

---

## 1 · Identity, people & relationships

Who owns this Junior, and everyone in their life.

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Owner identity | `~/.junior/profile.json` | name, email, phone, city, tz, country, reg-no, pronouns — the one source of "who owns this" | none | shipped |
| Deep identity model | `~/.junior/memory/core.json` | psychological model: thinking/decision/learning style, values, self-image, worldview, autonomy mode | nightly rewrite | shipped |
| Identity facts | `~/.junior/memory/facts/personal.json` | flat stated facts — age (22), CSE @ LPU, hometown, DOB | 365d TTL | shipped |
| Family & kinship model | `~/.junior/memory/facts/relationships.json` | confirmed family: relation (English + Punjabi honorific), phone, DOB, lives-with, health, face-enrolled (92 entries) | durable once confirmed | shipped |
| Rich per-person profiles | `~/.junior/memory/people.json` | per person: facts, dated memories, interests, expertise, **open loops**, recent topics, deep summary (268KB) | nightly reconcile | shipped |
| Saved-contact facts | `~/.junior/memory/facts/people.json` | thin name→phone for "save X's number" (checked first on send) | 365d TTL | shipped |
| Person-key dedup | `~/.junior/memory/person_aliases.json` | collapses split-brain keys (`karam_chd`→`karam`) | none | shipped |
| Talk-recency ledger | `~/.junior/contact_recency.json` | who pinged you & when: lastInbound, direction, preview, msgCount24h | rolling window | shipped |
| Face enrollment | `~/.junior/faces/index.json` | on-device Vision face prints per family key; never guesses below threshold | none | shipped |
| Kinship glossary | `src/family/kinship.js` | generic Punjabi/Hindi→English relation meanings (~40 terms, side/by-marriage) | static | shipped |
| Own contact card | `~/.junior/contact.json` | the owner's own card, to autofill web checkout/login | none | shipped |
| Contacts snapshot | `~/.junior/memory/contacts.json` | full macOS Contacts import (name/phone/email + inJunior flag) | re-import | partial |
| Number→name resolver | `~/.junior/contacts_cache.json` | raw `<number>@c.us` → human name for message channels | manual | shipped |
| AddressBook (ground truth) | `~/Library/…/AddressBook-v22.abcddb` | real name↔number pairs — seed source, read-only | in-proc cache | shipped |
| Family-nudge dedup | `~/.junior/family_care_state.json` | lastNudgeDay + per-event keys (birthday/health/milestone) | per-period | shipped |
| Legacy identity snapshots | `src/memory/{relationships,people}.json`, `~/.junior/memory/identity/*` | older seed/snapshot files still partly read | manual | partial |

*Device-identity stores (`devices.json`, `device_profiles.json`, `device_roles.json`, `device_presence.json`) are catalogued in §8.*

---

## 2 · Preferences, taste & decisions

How you like things — so Junior doesn't ask twice.

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Music taste model | `~/.junior/music_profile.json` | synthesized artist affinity + recency-weighted top songs (the phone reads offline) | rebuilt (14d half-life) | shipped |
| Kept songs | `~/.junior/music_kept.json` | explicit strong-likes (revertible toggle) | manual | shipped |
| Skip ledger | `~/.junior/music_skips.json` | skip taps = weak situational signal (never a hard block) | LRU 1000 + windows | shipped |
| Mood-fit correlations | `~/.junior/music_correlations.json` | `mood__app__time__activity` → fit/skip counts | accumulates | shipped |
| Song→mood catalog | `~/.junior/mood_index.json` | romantic/upbeat/party/sad/chill/… tags (565KB) | rebuilt | shipped |
| Play history | `~/.junior/song_registry.json` | ground-truth plays with mood lane + completion% (1.3MB) | append | shipped |
| Real Spotify taste | `~/.junior/spotify_taste.json` | top/recent/saved artists from the account | resync | shipped |
| Music denylist | `~/.junior/music_denylist.json` | non-music leaks to exclude from taste | manual | shipped |
| Listening behavior | `~/.junior/memory/behavioral_model.json` (`.music`) | per-time-slot genre/mood/top-artists | nightly | shipped |
| Shopping prefs | `~/.junior/shop_prefs.json` | learned "don't re-ask" (only **shoeSize** wired today) | none | partial |
| Active persona | `~/.junior/persona.json` (+ `personas/*`) | global + per-device voice preference | manual | shipped |
| Decisions queue | `~/.junior/pending_decisions.json` | everything Junior needs you to decide, persisted (Decisions Center) | 7d hide | shipped |
| Learned "how he likes things" | `~/.junior/memory/facts/preferences.json` | interface pref (**theme** = dark), favourite colour, etc. | 180d TTL | shipped |
| Habits/tendencies | `~/.junior/memory/facts/behaviour.json` | music_habits (genre=punjabi…), taste-adjacent habits | TTL | shipped |
| Behavior switchboard | `~/.junior/controls.json` | your toggles for how Junior behaves (proactivity, news topics…) | manual | shipped |

---

## 3 · World & ambient knowledge

The outside world — what Junior gathers on its own and keeps fresh. **Newest & thinnest layer.**

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Knowledge Larder | `~/.junior/larder/<sha1>.json` (`src/api/larder.js`) | pre-computed deck cards by `(category\|command)`: news, explainer, shop | per-type TTL + LRU 200 | shipped |
| News cache | `_newsCache` in `src/api/cards.js` | last Bing/Google-News fetch with real article ledes | 10m fresh | shipped |
| World feed | `~/.junior/world_feed.json` | per-topic validated monitoring: summary, stories, corroboration | cap 30, ~3d decay | shipped |
| World watchlist | `~/.junior/world_watchlist.json` | topics Junior monitors: world/tech/career + your projects/goals/purchases | refreshed | shipped |
| World knowledge (adapted) | `~/.junior/world_knowledge.json` | NEW things noticed in news + investigated (availability, reception) | LRU 200 | shipped |
| World-adapt dedup | `~/.junior/world_adapt_state.json` | notice→investigate dedup keys | LRU 500 | shipped |
| Platform catalog | `~/.junior/platform_catalog.json` | per-region domain→platforms (food/grocery/electronics/fashion…) | learned cap 100 | shipped |
| Item→domain cache | `~/.junior/item_domains.json` | item → delivery domain (milk→perishable), classified once | none | shipped |
| Topic knowledge index | `~/.junior/memory/topic_knowledge.json` | **what you've studied** per topic (depth tier, minutes, sources) | LRU 2000 | shipped |
| Your-documents RAG | `~/.junior/knowledge/index.json` | embedded chunks of YOUR docs (txt/md/csv/log) for cosine recall | manual | shipped |
| Wants (price watch) | `~/.junior/wants.json` | "I want to buy X" + baseline price; daily sweep for drops | resurface-once | shipped |
| Standing price watches | `~/.junior/price_watches.json` | auto-created buy watches: best price/site, sale alerts | 45d + cap 10 | shipped |

---

## 4 · Digital life & observation

What crosses your screen, inbox, and messages — Junior watching (credential-scrubbed).

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Screen memory | `~/.junior/screen_memory.jsonl` | every distinct thing on the Mac screen {app,title,text} | 30d + 40MB cap | shipped |
| Studied topics | `~/.junior/memory/topic_knowledge.json` | durable "what he read/studied" (depth tier) — outlives raw capture | LRU 2000 | shipped |
| App/browser sessions | `~/.junior/mac_activity.json` | per-window app + URL + time-spent | LRU 2000 (~24h) | shipped |
| Focus events | `~/.junior/focus_events.jsonl` | raw window/app focus-change stream (AX) | 7d | shipped |
| Live screen snapshot | `~/.junior/screen_context.json` | current front app/tab/text + detected errors | overwrite | shipped |
| Notifications | `~/.junior/notifications.jsonl` | captured phone/Mac notifications {app,title,body} | append | shipped |
| Mail signals | `~/.junior/mail_signals.json` | inbox metadata only: subscriptions, orders, income signals (bodies never read) | rebuilt | shipped |
| Incoming messages | `~/.junior/x_messages.jsonl` | raw WhatsApp + SMS relayed from iPhone | append | shipped |
| Message summaries | `~/.junior/message_summaries.jsonl` (+ `summaries/`) | per-chat LLM summaries: tags, entities, **open loops**, mood | append | shipped |
| Instagram DMs | `~/.junior/ig_messages.jsonl` | every IG DM read | append | shipped |
| DM memory (decaying) | `~/.junior/dm_memory/<person>.json` | post-conversation gist + ≤3 facts (no transcript) | 45d half-life | shipped |
| Your writing style | `~/.junior/dm_style/*` | your own word spellings + signature from sent messages | sharpens | shipped |
| Call log | `~/.junior/call_log.jsonl` | iPhone calls via Continuity {number,name,direction,seconds} | append | shipped |
| Life log | `~/.junior/life_log.jsonl` | timeline of mode/context transitions | append | shipped |
| Current activity | `~/.junior/current_activity.json` | derived "what he's doing now / today" | overwrite | shipped |
| Phone/watch events | `~/.junior/mobile_events.jsonl` | location pings + health dumps (~6MB) | append | shipped |
| In-app transcript | `~/.junior/mobile_chat.jsonl` | Junior↔Manvir chat, mined for durable facts | append | partial |

---

## 5 · Money, health, habits & sensors

Your body, your money, your routines.

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Money ledger | `~/.junior/money_ledger.jsonl` | one line/txn from bank/UPI SMS + Gmail {amount,dir,merchant} | append | shipped |
| Offers | `~/.junior/offers.json` | promo coupons from SMS, surfaced contextually | expired-pruned | shipped |
| Subscriptions | `~/.junior/subscriptions.json` | recurring merchants, cycle, last charge (subscription butler) | last 12 charges | shipped |
| Money scan cursor | `~/.junior/money_state.json` | ingestion cursor + dedup set | last 3000 | shipped |
| Unparsed bank msgs | `~/.junior/money_unparsed.jsonl` | bank-shaped SMS the parser couldn't read → LLM queue | drained | shipped |
| Merchant categories | `~/.junior/merchants.json` | merchant → category cache | permanent | shipped |
| Daily health | `~/.junior/health_history.json` | per-day HR/HRV/steps/calories/SpO2/sleep | grows | shipped |
| Live sensor snapshot | `~/.junior/health_snapshot.json` | latest sensor push | overwrite | shipped |
| Health rollups | `~/.junior/health_summary.json` | all-time/30d/7d aggregates + patterns | **stale** (manual import) | partial |
| Phone webhook stream | `~/.junior/mobile_events.jsonl` | location + periodic sleep/steps/health dumps | append | shipped |
| Sleep/workout events | `~/.junior/events/YYYY-MM-DD.jsonl` | domain events with time+weather context | per-day | shipped |
| Habit goals | `~/.junior/memory/habit_goals.json` | declared self-improvement (his words, domain, target, status) | last 20 notes | shipped |
| Habit trends | `~/.junior/habit_trends.json` | 7/14/30d windows + trend/direction for focus/hrv/steps/sleep | recomputed | shipped |
| Habit insights (why) | `~/.junior/habit_insights.json` | why a metric changed + suggestion | recomputed | shipped |
| Behavioral model (health) | `~/.junior/memory/behavioral_model.json` | resting HR, HRV, steps, workout frequency, preferred workout | running | shipped |
| Learned routine | `~/.junior/memory/facts/schedule.json` | typical wake/sleep, daily coding mins, place patterns | 21d window | shipped |
| Mac wake/sleep + coding | `~/.junior/mac_activity.json` | app sessions = fallback wake/sleep + coding sensor | grows | shipped |
| **Budget / spend limits** | *(none)* | GAP — no user-set budgets/category limits; spend is computed, not bounded | — | **proposed** |

---

## 6 · Conversation, episodic & working memory

The thread of talking to Junior, and its working state across turns.

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Live conversation | `~/.junior/state.json` | rolling last-60-turn array + volatile fields | 60 turns, per-field TTL | shipped |
| Chat history | `~/.junior/mobile_chat.jsonl` | append-only transcript of every message (~950KB) | none | shipped |
| Junior's outbound | `~/.junior/junior_messages.jsonl` | Junior's own proactive messages/alerts | none | shipped |
| Parked threads | `~/.junior/threads.json` | park/resume topic snapshots + priority | cap 50, LRU | shipped |
| Working context | `~/.junior/working_context.json` | **open loops** (promises), results delivered, current focus | loops 3d, results 30d | shipped |
| Task ledger | `~/.junior/task_ledger.jsonl` | "what has he ever asked me" (task/delivered) | soft cap 10k | shipped |
| Task brain pool | `~/.junior/task_pool.json` | juggled tasks with blocker/state (queued→done) | pruned 10min | shipped |
| Voice window | `~/.junior/conversation_window.json` | "did Junior just speak, awaiting reply" (wake gate) | 25s/90s | shipped |
| Semantic/episodic recall | `~/.junior/memory/semantic.jsonl` | every remembered utterance + facts, embedded for cosine recall | none | shipped |
| Miner watermark | `~/.junior/memory/miner_state.json` | chat-log fact-miner idempotency cursor | overwrite | shipped |
| Day scratchpad | `src/memory/working.json` | per-day focus/plan/pending/decisions | daily reset | partial |
| **Agent (coding) memory** | `~/.claude/…/memory/` (MEMORY.md + ~138 `*.md`) | engineering lessons for the *coding* agent — not Junior's runtime | manual | shipped |

---

## 7 · Procedural / web skills

How-to that gets more capable each run — "learn once → replay."

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Learned AX routes | `src/tools/screen/routes/<host>/<name>.json` | learn-by-watching deterministic routes (goal, steps, targets); re-grounds each run | manual | shipped |
| Section memory | `src/tools/screen/routes/_memory.json` | per host\|target: good/wrong navigation labels (self-correcting) | drops stale | shipped |
| Site handles | `~/.junior/site_handles.json` | your handle per site (`instagram.com`→`manvir_sxngh_`) for direct nav | manual | shipped |
| Playbooks (DOM) | `~/.junior/playbooks.json` | replayable Playwright selector paths; info goals re-explored fresh | manual | shipped |
| Ground cache | `~/.junior/ground_cache.json` | `uiSig × instruction` → grounded element; UI change invalidates | self-healing | shipped |
| Tool embeddings | `~/.junior/tool_embeddings.json` | tool-description vectors for shortlisting (~90 tools, 2.75MB) | grow-only | shipped |
| Tool feedback | `~/.junior/tool_feedback.json` | learned phrasing→tool vocabulary (small nudge) | monotonic | shipped |
| Tool trajectory | `~/.junior/tool_trajectory.jsonl` | every tool call {tool,args,result,ms} (237KB) | grows | shipped |
| Reused browser session | `~/.junior/browser/` | persistent Chromium profile: cookies, localStorage (logged-in reuse) | site expiry | shipped |
| Real-Chrome pointer + key | `~/.junior/chrome_profile.json` + Keychain | which real Chrome profile + Safe-Storage key for cookie reuse | manual | shipped |

---

## 8 · Devices, routing & self-reliability

The device mesh, how commands route, and Junior watching its own health.

| Store | Where | What it knows | Decay | Status |
|---|---|---|---|---|
| Device profiles | `~/.junior/device_profiles.json` | per-device kind (portable/stationary) + primary phone | manual | shipped |
| Media device registry | `~/.junior/devices.json` | playback devices: reachMethod, reachable, services | seed-merged | shipped |
| Node roles | `~/.junior/device_roles.json` | role→device (playback/portable/stationary) | manual | partial |
| Device presence | `~/.junior/device_presence.json` | per-device locked/foregroundApp/onCall | 6-min stale | shipped |
| Command queue | `~/.junior/device_commands.json` | Mac→phone play/pause/skip queue | ring 500 | shipped |
| Command acks | `~/.junior/command_acks.json` | phone-reported command results | ring 50 | shipped |
| Peer-link telemetry | `~/.junior/peer_status.json` | LAN/Multipeer/relay transport status per device | overwrite | shipped |
| Last-active device | `~/.junior/last_active_device.json` | which device you used last (target proactive speech) | overwrite | shipped |
| APNs tokens | `~/.junior/apns_token.json` | push tokens per phone (routing table) | accumulates | shipped |
| APNs path | `~/.junior/apns_path.json` | sticky direct-vs-relay delivery path | overwrite | shipped |
| Mac push token | `~/.junior/mac_push_token.json` | the Mac's own push token (reconnect-after-wake) | overwrite | shipped |
| Channel watermarks | `~/.junior/phone_channels_state.json` | Mac↔iPhone ingestion cursors (notif rowid, call date) | monotonic | shipped |
| Network switch state | `~/.junior/network_watcher_state.json` | Wi-Fi auto-switch cooldown | 30-min | shipped |
| Intent decision cache | `~/.junior/intent_cache.json` | command→{capability,confidence,params} — the router's memoized calls | 30d + LRU 600 | shipped |
| Intent shadow log | `~/.junior/intent_shadow.jsonl` | every classification (drives the warmer's interest mining) | append | shipped |
| Self-heal cooldowns | `~/.junior/selfheal_state.json` | per-issue nag cooldowns | 12h/weekly | shipped |
| Error-scan offsets | `~/.junior/behavior_monitor_state.json` | where the log-burst scanner last read | overwrite | shipped |
| Capability heartbeats | `~/.junior/capability_heartbeats.json` | per-capability liveness ("silently-unwired" detector) | overwrite | shipped |
| Data-source health | `~/.junior/data_health.json` | freshness of ~22 pipelines (healthy/stale/missing) | per-run | shipped |
| Health alert dedup | `~/.junior/data_health_alert.json` | don't re-nag the same stale pipeline | 24h | shipped |
| Repair log | `~/.junior/repair_log.jsonl` | every remediation Junior ran | append | shipped |
| Repair proposals | `~/.junior/repair_proposals.jsonl` | Claude-escalation diagnoses/fixes | append | shipped |
| Repair budget | `~/.junior/repair_budget.json` | daily Claude-call cap (5/day) | daily reset | shipped |
| Restart backoff | `~/.junior/remediation_attempts.json` | per-file restart backoff (anti-storm) | 12h | shipped |
| Unrepaired issues | `~/.junior/unrepaired_issues.jsonl` | issues detected but can't fix (shipped user, no dev agent) | append | partial |
| Reliability outcomes | `~/.junior/reliability.jsonl` | per-command ok/errored/ms | append | shipped |
| Reliability history | `~/.junior/reliability_history.jsonl` | nightly 16-gate harness trend | append | shipped |
| Reliability reports | `~/.junior/reliability/` | per-run e2e/multi test results | accumulate | shipped |
| MCP connectors | `~/.junior/mcp_servers.json` | installed external connectors (GitHub, Gmail…) | manual | shipped |
| Feature toggles | `~/.junior/features.json` | Junior's own capabilities as on/off connectors | manual | shipped |

---

## Retrieval quick-reference — "which store answers this?"

| The question / need | Read from |
|---|---|
| Who is the user? | `profile.json` + `core.json` + `facts/personal.json` |
| Who is <person>, how related? | `facts/relationships.json` → `people.json` → `contact_recency.json` |
| What did they say / recall a past fact | `semantic.jsonl` (cosine) + `people.json` memories |
| What have they been studying? | `topic_knowledge.json` |
| What's in their documents? | `knowledge/index.json` (RAG) |
| What's the latest on <topic>? | Larder → `world_feed.json` → live fetch |
| What music do they like? | `music_profile.json` (+ skips/kept/mood/spotify) |
| How do they like Junior to behave? | `controls.json` + `facts/preferences.json` |
| How much did they spend / owe? | `money_ledger.jsonl` + `subscriptions.json` |
| How did they sleep / move? | `health_history.json` + `health_snapshot.json` |
| Their routine / when they wake? | `facts/schedule.json` + `mac_activity.json` |
| How to do <web task> on <site>? | `routes/…` + `playbooks.json` + `ground_cache.json` |
| What's Junior owe them (open loops)? | `working_context.json` + per-person open loops |
| Which device to reach them on? | `last_active_device.json` + `device_presence.json` + `apns_*` |
| Is a pipeline stale/broken? | `data_health.json` + `capability_heartbeats.json` |

---

## Gaps & proposed extensions (toward "everything")

Honest holes in a complete personal-AI knowledge model — where a store *should* exist but doesn't (or is thin):

- **Calendar / commitments** — `calendar_query` capability exists but no persistent store of events,
  deadlines, or commitments. *Propose:* `~/.junior/calendar.json` (events + derived free/busy).
- **Budgets & financial goals** — spend is *computed*, never *bounded*. *Propose:* `~/.junior/budgets.json`
  (category limits, savings goals) so the money watchdog can warn *before* overspend.
- **Possessions / wardrobe / inventory** — Junior recommends products with no memory of what you already
  own. *Propose:* `~/.junior/owned.json` so it stops re-suggesting and can suggest *complements*.
- **Media taste beyond music** — no model of movies/shows/videos/reading taste (only `topic_knowledge`
  for *studied* material). *Propose:* extend `behavioral_model` with a watch/read taste slice.
- ~~**Projects & goals**~~ — **SHIPPED 2026-07-28**: `~/.junior/memory/projects.json` (`src/memory/projects.js`) —
  lifecycle-aware (status/lastTouched/staleness review), people-linked, prompt-surfaced, with
  `trackProject`/`listProjects`/`updateProject` tools.
- **Places gazetteer** — location exists as raw pings (`mobile_events`) + `schedule.json` place patterns,
  but no rich "places you go" model (home/college/gym with hours). *Propose:* `~/.junior/places.json`.
- **Preferences depth** — `shop_prefs.json` only wires **shoeSize**; food/brand/style/fit prefs are
  unlearned. *Extend* it (and prompt the shop deck from it).
- ~~**Entity graph**~~ — **first slice SHIPPED 2026-07-28**: `src/memory/entityIndex.js` — a unified
  entity index (people + projects, alias-aware) with deterministic mention detection and cross-store
  card assembly, pre-fetched into context in agentLoop. Plus `src/memory/lifecycleSweep.js` (nightly) —
  the staleness killer: ages out dead open loops (backdated to last real contact), turns stale projects
  into Decisions-Center check-ins. Remaining: extend the index to places/things/events.
- **Health rollups are stale** — `health_summary.json` is a one-time manual import (last written May 12);
  make it live off `health_history.json`.

---

*This document is generated from a codebase inventory; regenerate after adding a store. The point is
the invariant: **volatile & personal knowledge is retrieved from these stores, never baked into the
model** — so it stays fresh, correctable, and yours.*
