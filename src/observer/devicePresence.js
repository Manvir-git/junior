// Device presence — the truth about where Manvir actually IS, reported BY each device (not guessed
// from an SSE connection, which the keep-alive makes meaningless). Each phone POSTs /device/presence
// with { deviceId, locked, foregroundApp, lastInteractionMs }. The daemon on the jailbroken X can
// report lock + frontmost app; the 13 (no daemon) reports what it can (screen-on while it has
// background time) and otherwise just gets a push.
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const FILE = join(homedir(), '.junior', 'device_presence.json')
const STALE_MS = 6 * 60 * 1000   // a report older than 6 min = we don't actually know; treat as away

const load = () => { try { return JSON.parse(readFileSync(FILE, 'utf8')) } catch { return {} } }
function save(o) { try { writeFileSync(FILE, JSON.stringify(o)) } catch {} }

// Apps where Junior should NOT speak even if unlocked — he'd interrupt. (Heuristic; extend freely.)
const BUSY_APPS = /phone|facetime|whatsapp.*call|zoom|meet|camera|youtube|netflix|prime|game/i

export function reportPresence(deviceId, { locked, foregroundApp = null, lastInteractionMs = Date.now(), onCall = null } = {}) {
  if (!deviceId) return
  const all = load()
  // onCall is the AUTHORITATIVE call signal from the phone's CallKit observer (a real cellular/FaceTime/
  // VoIP call, even when a DIFFERENT app is foregrounded). Preserve the last value when a report omits it.
  const prev = all[deviceId] || {}
  all[deviceId] = { locked: !!locked, foregroundApp, lastInteractionMs, ts: Date.now(), onCall: onCall != null ? !!onCall : (prev.onCall || false) }
  save(all)
}

// Fresh, self-reported presence for each device (drops stale reports).
function fresh() {
  const all = load(); const now = Date.now(); const out = {}
  for (const [id, p] of Object.entries(all)) if (now - (p.ts || 0) < STALE_MS) out[id] = p
  return out
}

// The phone Manvir is actively on: UNLOCKED, most-recent interaction. null if none qualifies.
export function activePhone() {
  const phones = Object.entries(fresh())
    .filter(([id, p]) => /iphone|phone/i.test(id) && p.locked === false)
    .sort((a, b) => (b[1].lastInteractionMs || 0) - (a[1].lastInteractionMs || 0))
  if (!phones.length) return null
  const [id, p] = phones[0]
  // busy = a REAL call (CallKit onCall — authoritative, survives app-switching) OR a heuristic busy app.
  return { deviceId: id, busy: !!p.onCall || BUSY_APPS.test(p.foregroundApp || ''), onCall: !!p.onCall, foregroundApp: p.foregroundApp }
}

// Last phone we heard from at all (for a push when no phone is actively in-use).
export function lastSeenPhone() {
  const phones = Object.entries(load())
    .filter(([id]) => /iphone|phone/i.test(id))
    .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
  return phones[0]?.[0] || null
}
