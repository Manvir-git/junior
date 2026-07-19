// decisions.js — the persistent PENDING-DECISIONS store behind the app's top-right badge and
// Decisions Center page. Manvir's design: decisions must never live only in chat ("user ignores
// it for some time and it vanishes") — anything Junior needs from the user sits HERE until
// answered: choices (buttons), approvals, and INPUT asks (a text box + button on the card —
// "paste your Notion key and press Connect"), with real-time verified results.
//
// A record: { id, ts, title, question, text, topic, answered,
//             options?: [{label, command|null}],          // choice card — tap = run command
//             input?: {placeholder, submitLabel, commandTemplate},  // input card — {value} substituted
//             verify?: {type:'connector', id} }           // how to PROVE the action worked (real-time
//                                                          // confirmation, not string-matching a reply)
// File-backed (all PM2 processes can record); the API serves/mutates it.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { writeJsonAtomic } from './atomicWrite.js'

const FILE = join(homedir(), '.junior', 'pending_decisions.json')
const load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } }
const save = (o) => { try { writeJsonAtomic(FILE, o) } catch {} }

export function recordDecision({ title = 'Junior', question, text = '', topic = 'general', options = null, input = null, verify = null } = {}) {
  if (!question) return null
  const all = load()
  // Dedup: an identical unanswered question shouldn't stack up (a 6h-rate-limited watchdog
  // re-firing must refresh the existing card, not mint a twin).
  const dupe = Object.values(all).find(d => !d.answered && d.question === question)
  if (dupe) { dupe.ts = Date.now(); save(all); return dupe.id }
  const id = `dec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  all[id] = { id, ts: Date.now(), title, question, text, topic, answered: false,
              ...(options ? { options } : {}), ...(input ? { input } : {}), ...(verify ? { verify } : {}) }
  save(all)
  // Nudge the app so the badge updates instantly (safe no-op outside junior-api).
  try { if (process.env.name === 'junior-api') import('../api/server.js').then(m => m.sendToPhone?.('task', { kind: 'decision' })).catch(() => {}) } catch {}
  return id
}

export function listDecisions() {
  const now = Date.now()
  return Object.values(load())
    .filter(d => !d.answered && now - d.ts < 7 * 86400_000)   // a week-old unanswered ask is stale
    .sort((a, b) => b.ts - a.ts)
}

export function getDecision(id) { return load()[id] || null }

export function markAnswered(id, result = null) {
  const all = load()
  if (!all[id]) return false
  all[id].answered = true
  all[id].result = result
  save(all)
  return true
}

// When a connector connects through ANY path (chat paste, settings page), clear its pending cards.
export function resolveVerifyDecisions(type, targetId) {
  const all = load()
  let n = 0
  for (const d of Object.values(all)) {
    if (!d.answered && d.verify?.type === type && d.verify?.id === targetId) { d.answered = true; n++ }
  }
  if (n) save(all)
  return n
}
