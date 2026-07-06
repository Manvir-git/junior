# Junior — Architecture Map (reference for repair agents & humans)

Local-first AI assistant. Node.js ESM, pm2-managed, brain = gemma-4-E4B on Ollama (:11434).
All persistent data lives in `~/.junior/` (JSON/JSONL/SQLite). Secrets NEVER go in git
(.env, token.json, credentials.json, .wwebjs_auth/, cloudflare/, ecosystem.config.cjs).

## Services (pm2)
| name | entry | port | purpose |
|---|---|---|---|
| junior-api | src/api/server.js | 4521 | HTTP API: /command (chat), /auth/login (API-token→JWT), /stream SSE, /iphone/* (sensors/APNs), /connectors, /setup, device cmd queue |
| junior-bot | index.js | — | Telegram bot loop |
| junior-scheduler | src/scheduler.js | — | all cron: world brief (9/14/20 IST), reliability 3:47, digests, enrichment |
| junior-dashboard | src/dashboard/server.js | 3848 | notification panel + chat feed store |
| junior-hud | src/hud/server.js | 4630 | Jarvis wall UI; /setup wizard; /connectors manager; server-side JWT proxy to api |
| junior-events | src/observer/events.js | — | mac activity observer (ax capture) |
| junior-voice / voice-watcher | src/observer/voice*.{py,js} | — | mac mic + wake |
| junior-whatsapp | src/whatsapp/server.js | — | WhatsApp (wwebjs) |
| junior-webhook / tunnel | src/webhook + cloudflared | — | external ingress |

## Key flows
- **Chat**: /command → src/agent/agentLoop.js (deterministic gates FIRST: weather, streaming,
  universal-site, jobs, media control … then LLM loop w/ tools from src/tools/index.js +
  MCP connectors via src/mcp/mcpClient.js). History window is cache-anchored (HIST_STRIDE 8);
  system prompt = stable prefix + late "live" note (src/agent/systemPrompt.js). DON'T reorder.
- **Proactive**: every pipeline funnels through src/utils/deliver.js — the ONE chokepoint
  (value bar, dedup, wellbeing caps, APNs push unconditional, dashboard feed). Never bypass it.
- **Memory**: src/agent/memory.js + src/memory/* (canonical keys canonKey(), fuzzy match, upsert).
- **World news**: src/observer/worldMonitor.js scans validated lanes → ~/.junior/world_feed.json →
  scheduler world-brief compresses via callLLM and deliver()s at 9/14/20 IST.
- **Models**: src/constants.js — MODELS.GEMMA + OLLAMA_URL resolve from ~/.junior/models.json →
  env → default. Never hardcode model names or localhost:11434 elsewhere.
- **Config**: src/profile.js (owner), src/config/controls.js (feature gates, getControl()).
- **Phones**: JuniorApp repo (~/Documents/JuniorApp) — Mac app + JuniorPhone iOS. Phone hits
  the api directly (JWT); APNs via src/tools/apnsPush.js; device cmd queue consumed by the
  music device's 2s poller.

## Conventions & hard rules
- ESM imports; scheduler uses lazy `await import()` per job — keep that pattern.
- Every write tool result must be verified (readback) before claiming success.
- `/command` server-side drops `^latency report$` etc. — do not remove (stale-client guard).
- Reliability harness: scripts/reliability_test.mjs (16 gates) — run after risky changes:
  `node scripts/reliability_test.mjs`. Nightly cron already runs it at 3:47.
- pm2 restart AFTER edits: `pm2 restart <name>` — but check `pm2 jlist` restart counts first;
  a restart storm usually means the self-healer or max_memory_restart is flapping, not a crash.
- Repair safety: take `git add -A && git commit` BEFORE edits; revert = `git reset --hard <hash>`.
