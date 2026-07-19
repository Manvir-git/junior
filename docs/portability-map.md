# Junior portability map — Raspberry Pi & Windows (2026-07-20)

The architecture already splits three layers, and portability follows the split:
- **BRAIN** (Node.js: agent loop, memory, money, decisions, proactive engine, world-adapt,
  connectors, task brain, threads) — OS-agnostic. Runs anywhere Node runs.
- **SENSES** (what Junior watches) — OS-specific by nature; each OS gets its own adapter.
- **HANDS** (what Junior touches) — web hands are portable (headless Chromium); screen hands
  are per-OS.

The universality law (structure → behavior → model-fallback → config) is what makes the ports
mechanical rather than rewrites: nothing user-facing assumes an origin, so only the sense/hand
adapters change.

## Raspberry Pi (headless Linux ARM) — "without a screen, can it do the same things?"
**Yes for the brain and web-hands; senses move to the devices that have them.** A Pi is a fine
BRAIN NODE — the Mac/phones stay senses+hands reporting to it (the existing node vision).

| Capability | On the Pi | Notes |
|---|---|---|
| Agent loop, memory, threads, decisions, money ledger logic | ✅ as-is | pure Node |
| MCP connectors (GitHub, Notion, …) | ✅ as-is | npx servers run on ARM Linux |
| Web agent / shopping (headless) | ✅ | Playwright Chromium ships ARM64 Linux builds |
| Web agent (headful anti-bot checkout) | ✅ virtual display | CORRECTED (Manvir's point): a browser needs a *display*, not a *monitor*. Xvfb/labwc gives a virtual screen in memory — "headful" Chrome runs identically on a screenless box (and looks more human to anti-bot than headless flags). When the user wants to WATCH or must act (CVV, captcha), Junior streams a screenshot/VNC view of the virtual display to the phone app — the approval card carries the picture. No monitor ever required |
| News + world-adapt + platform intel | ✅ as-is | pure HTTP + model |
| Local model (gemma-4B) | ⚠️ sized-down | Ollama runs on Pi 5; 4B quantized ≈ 2–4 tok/s CPU — fine for classify/extract jobs, slow for chat. Use a smaller model or an accelerator; the model name is already config |
| Bank SMS ingestion | 🔁 adapter | chat.db is macOS-only. Pi path: Gmail ingestion (planned money v2) or an Android SMS-forwarder node |
| iMessage / WhatsApp senses | 🔁 adapter | WhatsApp-web client is portable; iMessage stays a Mac-node sense |
| Screen observer / screen copilot / screen hands | ❌ on Pi itself | no screen — these senses live on the Mac/phone nodes and feed the Pi brain |
| AppleScript tools (Calendar, Reminders, Mac music) | 🔁 adapter | CalDAV/Google Calendar APIs replace AppleScript; music control moves to the device playing |
| Push to phone (APNs), relay, SSE | ✅ as-is | plain HTTPS from any host |
| TTS/STT | 🔁 adapter | phone-side STT already Mac-independent by design; server TTS → piper/espeak on Pi |

**Verdict:** the same Junior, with the Pi as the always-on brain and the Mac/phones as its eyes
and hands. Nothing conceptual blocks it; the work is the 🔁 adapters + model sizing.

### The dedicated "Junior box" (Manvir, 2026-07-20)
Not a Pi specifically — purpose-built hardware: CPU + GPU/NPU, no monitor, only Junior. Fully
buildable and cheaper than a Mac. The box runs: Node brain + Ollama (GPU/NPU-served local model)
+ headless/virtual-display Chromium + the connectors. The phone app is the face; the Mac (when
present) is just another sense/hand node. Sizing comes from live hardware research (see the
hardware-research notes) — the constraint is LLM tok/s per ₹, not anything architectural. This is
also a product shape: a pre-configured Junior appliance (plug in, scan QR from the phone app,
own your assistant).

## Windows — "each tool can be shifted, right?"
**Right — brain unchanged; every Mac-specific sense/hand has a first-class Windows equivalent:**

| macOS piece | Windows equivalent |
|---|---|
| ax_helper (AX screen reading) | UI Automation (UIA) — same event-driven pattern |
| mac_control.swift (CGEvent click/type) | SendInput + UIA invoke patterns |
| chat.db (iMessage/SMS) | Phone Link APIs / Android companion for SMS |
| nowplaying-cli | SMTC (System Media Transport Controls) |
| AppleScript Calendar/Reminders | Outlook / Microsoft Graph API |
| macOS notification DB | UserNotificationListener API |
| `open "url"` | `start "url"` (one-line shim) |
| TCC permission model | Windows privacy settings (same one-reader-many-files pattern applies) |
| pm2 + Ollama + Playwright + Node | ✅ identical on Windows |

**Port shape:** an `os-adapters/` layer with `darwin/`, `win32/`, `linux-headless/` implementing
one interface: `screenObserver`, `screenHands`, `messagesSource`, `calendarSource`, `nowPlaying`,
`notifier`, `opener`. The brain imports the interface, never the platform. (This is also the
Sage/Seer Android+Mac product path — same split.)

## The flow-protection rules (implemented 2026-07-20)
1. Autonomous investigation is **pure HTTP** — it can never open a window or steal focus.
2. A **visible** browser may only open for user-initiated flows; `launchBrowser({autonomous:true})`
   is refused while the user is active (`src/utils/presence.js`).
3. Autonomous work **scales with presence**: light while the user is on the machine (budget 1),
   deeper when Junior has the device to itself (budget 3).
