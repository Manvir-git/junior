# Junior — App Design Brief

*A prompt for designing Junior's two apps (iPhone + Mac). Product-grade, native SwiftUI apps.*

---

## 1. WHAT JUNIOR IS

Junior is a **local-first, privacy-first personal AI — a real-life JARVIS.** It does not live in the cloud. It runs on the owner's own **Mac (the "brain")** and is controlled from his **iPhones** (and soon a stationary home device). It sees his world and acts in it.

What separates it from a chatbot:
- **Local & private** — health, location, messages, screen, memory all stay on his own machines. No cloud dependency for the core.
- **Deeply integrated** — controls the Mac; plays and *learns* his music taste; drives *any* website (logs in, reads OTP from his messages, fills forms, buys things, reads his stats); reads/sends his WhatsApp/iMessage/email; runs reminders and calendar; can be *taught* a web route by watching him do it once.
- **Proactive & aware** — it anticipates: "you're going out this evening — charge your phone"; turns a text ("meet at 5") into a reminder; tells him to get ready at T-minus-30 with a **real, route-verified travel ETA**; surfaces validated news and price drops.
- **A fleet** — a daily-driver phone, a portable node, a stationary home node, and the Mac brain, that hand off voice and commands between each other, even with the Mac asleep.
- **A personality** — speaks like JARVIS (composed, respectful, "sir", dry wit), in his language (English / Hindi / Punjabi / mixed) with the correct **respectful register**, and says numbers like a human (a phone number digit-by-digit, money as "one hundred thousand rupees"). The personality is **swappable, customizable, and downloadable.**

**Primary user:** Manvir — 22, Punjabi, night owl, builds late. Design for him first: dark, fast, dense-but-calm, gesture/keyboard fluent. But it must read as a **real product** (it's meant to be sellable to a privacy/dev tribe), not a personal hack.

---

## 2. THE FLEET & THE TWO APPS

Junior has **two separate apps** — they are different products, not one app reflowed.

### A. The iPhone app — *interactive node* (one app; iPhone X + iPhone 13; later 6s Plus)
The phone is an **interactive node**, not a remote. Same app everywhere; behavior is set by the **role** you give each device:
- **iPhone 13** — daily driver: full chat, voice, feed, everything.
- **iPhone X** — portable node: push-to-talk / wake word, works fully offline, hands commands to the 13 or Mac.
- **iPhone 6s Plus (future)** — stationary home node: always-on, plugged in, a **display surface** Junior shows things on, a room presence.

The phone: **talks** (voice in/out), **chats** (text), **shows** what Junior wants to display, **streams sensors** (health, battery, location), and **controls the fleet**.

### B. The Mac app — *the brain's control center* (a different app)
A **menu-bar presence + a main window**. This is where you *see everything Junior knows* and run the whole system. Think command-center (Linear/Raycast), not a phone-in-a-window.

---

## 3. DESIGN DIRECTION

Bar to hit: **Linear / Raycast / Arc / Things** — fast, precise, quietly beautiful, zero jank.

- **Dark-first**, with a refined light mode. (Night-owl user.)
- **Instant & smooth** — optimistic UI over spinners, 60fps transitions, no layout jank, no lag. Perceived speed is a feature.
- **A living identity** — Junior has a personality; the UI should feel *alive and intelligent* — a subtle **presence/orb** motif, tasteful motion — without being gimmicky or noisy.
- **Voice-first on phone, keyboard-first on Mac** (command palette, ⌘K, shortcuts).
- **Calm density** — it holds a life's worth of data but never clutters: strong hierarchy, generous whitespace, one clear focus per screen.
- **Trustworthy** — Junior touches private data and takes real-world actions (payments, messages, web orders). The UI must always make **state, permissions, and "what Junior is about to do"** legible, and confirm irreversible/outward actions.

*(Both are native SwiftUI apps — iOS and macOS. Design native-feeling, not web-in-a-shell.)*

---

## 4. PHONE APP — SECTIONS & FUNCTIONALITY

1. **Home / Talk** *(hero)* — voice + chat fused. A living Junior **presence** (animated orb / waveform) you talk to (wake word or push-to-talk) or type to. Shows the last exchange, what Junior's doing now, quick actions. The heart of the app.
2. **Feed** — the proactive stream: what Junior surfaced (validated news, price drops, "charge your phone before you go out", commitments it caught from your messages). Each card is **discussable** (tap to talk about it) and **actionable** (do / dismiss / snooze).
3. **Timeline / Today** — your day as Junior saw it: focus sessions, music, movement, health, what you did — a calm daily story, not a data dump.
4. **Memory** — what Junior knows about you: facts, people, preferences, goals — browsable, **editable, correctable**. Trust through transparency.
5. **Do / Tasks** — what Junior is doing or has done for you (web tasks, orders, research) with live status and results you can talk about.
6. **Music** — now-playing + taste/queue control; it learns what you like *per context* (mood, time, who you're with).
7. **Jobs** — live listings + job profile (his job-search feature).
8. **Devices & Roles** — the fleet: which device has which role, who's connected to whom, link health (LAN / peer / relay), **one-tap role swap**. Make the mesh legible.
9. **Persona** — pick Junior's personality (JARVIS / Mate / Professional / Adaptive / custom); a **custom-builder** (honorific, formality, wit, verbosity, language register); **download/share** personas. **Per-device** — this phone's Junior can differ from the others.
10. **Voice & Tuning** — wake sensitivity, push-to-talk, speaker verification, and the per-device **auto-tuning** (self-calibrating to this phone's mic/room).
11. **Settings / Setup** — first-run pairing (pass-code), connectors, permissions, the **"keep alive in background"** battery toggle.

---

## 5. MAC APP — SECTIONS & FUNCTIONALITY

1. **Menu-bar** — always-there Junior: status, a quick **command bar** (⌘-space style), now-playing, quick toggles. The fast path.
2. **Overview / Dashboard** *(hero)* — the brain at a glance: what Junior's doing now, today's shape, alerts, **fleet status**, and **system health** (models loaded, connectors, readiness).
3. **Chat** — full conversation, **rich** (tables, web-task results, cards), keyboard-driven, searchable history.
4. **Feed** — the proactive stream, desktop-scale.
5. **Timeline** — the day, richer than phone (focus log, app usage, music, movement).
6. **Health** — sensor data, baselines, trends.
7. **Memory Browser** — full memory editing; the knowledge-graph of you.
8. **Jobs** — listings + profile management.
9. **Controls** — *every* switch as toggles: what Junior reads, proactivity, news filters, personas, connectors.
10. **Command palette (⌘K)** — run any command, jump anywhere, drive Junior entirely by keyboard.

---

## 6. CROSS-CUTTING SYSTEMS THE UI MUST EXPRESS

- **Personas** — swappable personality, **per-device**, custom-buildable, downloadable. First-class picker + builder in both apps.
- **Voice** — Junior speaks (JARVIS voice, human number reads), listens (wake / PTT), and **hands off between devices** — the UI should show *who's listening* and *who's speaking*.
- **Proactivity** — Junior initiates. The feed + notifications are how; they must feel *helpful, never spammy*, always dismissible and tunable.
- **Actions & trust** — Junior does real things (buys, texts, drives sites). Always show what it's about to do; confirm irreversible/outward actions; never hide state. OTP/CVV never shown or stored.
- **The fleet** — multiple devices, roles, live links; make it legible and controllable.

---

## 7. DELIVERABLES WANTED

- A cohesive **visual identity** for Junior (palette, type, the **presence/orb** motif, motion language) shared across both apps.
- **Phone**: the full section set redesigned, with **Home/Talk** as the hero.
- **Mac**: the **menu-bar + window**, with **Overview** as the hero.
- A **component system**: cards, the chat surface, the feed card, toggles, the **persona picker + builder**, the **devices/roles** view, and the **voice presence**.
- **Dark + light.** Product-grade polish. No lag, no jank.
