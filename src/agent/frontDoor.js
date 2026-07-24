// frontDoor.js — THE router-first front door (promotion of the semantic intent router, #3/#2).
//
// The disease (Manvir: "mind boggled with routes"): ~40 regex/session gates race to grab each message
// BEFORE the accurate semantic router ever runs, and the fuzzy ones win. The cure is to let the router
// decide FIRST. This is that layer — but done SAFELY and INCREMENTALLY:
//   • Flag-guarded (JUNIOR_ROUTER_FRONTDOOR=1) — OFF by default, so production is untouched until flipped.
//   • Migrates ONE capability at a time (MIGRATED set). Only a migrated capability, classified with high
//     confidence, routes straight to its handler; EVERYTHING else returns null → the existing gate
//     pipeline runs UNCHANGED. Worst case therefore equals today; the upside is the long tail stops
//     racing. Grow MIGRATED one entry at a time, measuring no-regression before each.
//   • Session-aware — a live shop/purchase/confirm session owns the next message, so the front door
//     defers to it (the session arbiter already releases unrelated messages).
//   • Read-only first — the initial migrated capability (news) has no side effects, so a misroute at
//     worst shows news instead of falling through. No destructive path is ever fronted.
//
// The router is validated: ~98% on 277 varied commands, independently audited (see routing_universal_fixes).

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { classifyIntent } from './intentRouter.js'

const LOG = path.join(homedir(), '.junior', 'frontdoor.jsonl')
const FLAG_FILE = path.join(homedir(), '.junior', 'frontdoor.on')
// Toggle via a FILE (not env) so it flips without a pm2 --update-env restart: `touch ~/.junior/frontdoor.on`
// enables, `rm` disables — takes effect on the next request (checked per-call). Env var also works for tests.
const ENABLED = () => { try { return process.env.JUNIOR_ROUTER_FRONTDOOR === '1' || fs.existsSync(FLAG_FILE) } catch { return false } }
const MIN_CONF = 0.7

// capability id → handler(params) → reply string, or null to FALL THROUGH to the legacy gates.
// Start with `news` only (read-only, clean 1:1 handler, and it fixes the "summary of X" phrasing the
// regex news gate misses). Each handler mirrors what the corresponding legacy gate already does.
const HANDLERS = {
  news: async (params) => {
    const { fetchNews, newsReplyText } = await import('../api/cards.js')
    const topic = String(params?.topic || params?.subject || params?.query || '').trim()
    const rows = await fetchNews(topic)
    if (!rows?.length) return null            // no results → let the legacy path try a web search
    return newsReplyText(rows)
  },
}

// A pending/active session owns the next message — never let the front door bypass it.
async function sessionActive() {
  try { const m = await import('./conversationalShop.js'); if (m.hasActiveShopSession?.()) return true } catch {}
  try { const m = await import('../tools/confirmAction.js'); if (m.getPendingConfirm?.()) return true } catch {}
  try { const m = await import('../intelligence/imagePurchase.js'); if (m.getPending?.()) return true } catch {}
  return false
}

function logFrontDoor(rec) {
  try { fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n') } catch {}
}

// Returns a reply string if the front door HANDLED the message, else null (fall through to legacy gates).
export async function frontDoorRoute(message, { userId = 'owner' } = {}) {
  if (!ENABLED() || !message || userId === 'taskbrain') return null
  if (await sessionActive()) return null

  // LATENCY GUARD (measured: cheap regex classifier ~3ms vs semantic router ~960ms). The router is a
  // BACKSTOP for the TAIL, never a tax on the 0ms fast-paths: if the cheap deterministic classifier gives
  // a confident T1 hit, the legacy fast-paths own this command — bail before spending the router. So the
  // common commands ("pause", "battery", "play music") stay ~3ms; only commands the cheap paths can't pin
  // down pay for the router — and those were headed for the slow model path anyway.
  try {
    const { classifyIntent: cheapClassify } = await import('../intentClassifier.js')
    const c = await cheapClassify(message)
    if (c && c.tier === 'T1') return null
  } catch {}

  let r
  try { r = await classifyIntent(message) } catch { return null }
  if (!r || r.capability === 'error') return null

  const handler = HANDLERS[r.capability]
  const conf = r.confidence ?? 0
  if (!handler || conf < MIN_CONF) {
    // Not a migrated capability (or low confidence): the legacy pipeline handles it. Log the decision
    // so we can measure how often the front door WOULD have routed once more capabilities are migrated.
    logFrontDoor({ msg: message.slice(0, 120), capability: r.capability, conf, action: 'defer' })
    return null
  }
  try {
    const reply = await handler(r.params || {})
    logFrontDoor({ msg: message.slice(0, 120), capability: r.capability, conf, action: reply != null ? 'handled' : 'handler-null' })
    return reply   // may be null → falls through
  } catch (e) {
    console.warn('[frontdoor] handler error:', e.message)
    logFrontDoor({ msg: message.slice(0, 120), capability: r.capability, conf, action: 'error', error: e.message })
    return null
  }
}

// For tests/dashboards: which capabilities are live at the front door right now.
export function migratedCapabilities() { return Object.keys(HANDLERS) }
