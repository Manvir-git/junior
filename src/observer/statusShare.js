// statusShare.js — TRUST-GATED presence sharing for the butler. Manvir (2026-07-16): "to trusted people
// junior can share a bit more info — driving / eating / not home / sleeping". His two calls (locked in):
//   • WHO hears status = an EXPLICIT ALLOW-LIST only. Named people hear it; everyone else just gets "he's busy".
//   • LOCATION / "not at home" = VERY-CLOSE + FAMILY ONLY (a tighter 'inner' tier). Never anyone else.
// NO status is ever fabricated: an EXPLICIT status (set by Manvir or his phone) wins; otherwise it is derived
// ONLY from signals already tracked — place=home? (mobileEvents), logging mode (modeManager), deep-night — and
// stays vague when unsure. Consumed by the mask-OFF butler in igDmLoop.js (never leaks while masked as Manvir).

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const DIR = join(homedir(), '.junior')
const TRUST_FILE = join(DIR, 'status_trust.json')
const STATUS_FILE = join(DIR, 'status_now.json')
const norm = (s) => String(s || '').trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 40)
const rd = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }
const wr = (f, o) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)) } catch {} }

// ── TRUST REGISTRY ────────────────────────────────────────────────────────────
// level: 'inner' (very close / family — hears activity AND location) | 'allowed' (activity only, NEVER
// location) | 'none' (default — only ever "he's busy"). Keyed by FIRST NAME (normalised), matching the
// per-chat convention in [[dm-style]] so WhatsApp-Amrit and IG-Amrit resolve to the same trust level.
export function trustOf(person) { const a = (rd(TRUST_FILE) || {}).allow || {}; return a[norm(person)] || 'none' }
export function setTrust(person, level) {
  const o = rd(TRUST_FILE) || {}; o.allow = o.allow || {}
  const k = norm(person)
  if (!k) return 'none'
  if (level === 'none' || level === 'remove') delete o.allow[k]
  else o.allow[k] = /inner|family|close|closest/i.test(level) ? 'inner' : 'allowed'
  wr(TRUST_FILE, o); return o.allow[k] || 'none'
}
export function listTrust() { return (rd(TRUST_FILE) || {}).allow || {} }

// ── EXPLICIT STATUS ─────────────────────────────────────────────────────────────
// Manvir (or a phone shortcut) sets it: "i'm driving" / "set status eating". TTL'd so it can't go stale and
// keep telling people he's asleep at noon. Clearing / "free" removes it.
const STATUS_TTL_MIN = 240
export function setStatus(activity, { minutes = STATUS_TTL_MIN } = {}) {
  if (!activity || /^(free|clear|available|back|none|reset)$/i.test(activity)) { try { fs.unlinkSync(STATUS_FILE) } catch {}; return 'free' }
  const a = String(activity).toLowerCase().trim().replace(/^(asleep)$/, 'sleeping').replace(/^(in a meeting)$/, 'meeting').slice(0, 24)
  wr(STATUS_FILE, { activity: a, until: Date.now() + minutes * 60000 }); return a
}
export function getExplicitStatus() {
  const s = rd(STATUS_FILE); if (!s || !s.activity) return null
  if (s.until && Date.now() > s.until) { try { fs.unlinkSync(STATUS_FILE) } catch {}; return null }
  return s.activity
}

// ── CURRENT STATUS — explicit wins; else derive from already-tracked signals ────
// { busy, activity, away }. activity ∈ driving|eating|sleeping|meeting|out|busy|free. away = location-sensitive
// (only ever surfaced to the 'inner' tier). Deliberately conservative: guesses 'sleeping' only in deep night,
// and never invents driving/eating (those come from an explicit set), so the butler can't say something false.
export async function currentStatus() {
  const explicit = getExplicitStatus()
  let away = false, placeKnown = false
  try {
    const { getCurrentPlace } = await import('./mobileEvents.js')
    const place = getCurrentPlace && getCurrentPlace()
    if (place && !place.stale) { placeKnown = true; away = place.label !== 'home' }
  } catch {}
  if (explicit) {
    const locationy = /driv|out\b|away|road|travel|office|gym|market|outside|commut/i.test(explicit)
    return { busy: true, activity: explicit, away: away || locationy }
  }
  let modeBusy = false
  try { const { getMode } = await import('./modeManager.js'); if (/passive|private/i.test(String(getMode()))) modeBusy = true } catch {}
  const h = new Date().getHours()
  if (h >= 1 && h < 7 && (!placeKnown || !away)) return { busy: true, activity: 'sleeping', away: false }
  if (away) return { busy: true, activity: 'out', away: true }
  if (modeBusy) return { busy: true, activity: 'busy', away: false }
  return { busy: false, activity: 'free', away: false }
}

// ── THE SHARED LINE — what the butler may reveal to THIS person, given trust ────
// Returns a short phrase, or null (→ butler replies normally, no status). Enforces the two rules HARD:
// location only to 'inner'; 'allowed' hears activity but any location/away collapses to a vague "tied up";
// 'none' only ever gets the generic busy line (and only when he's actually busy).
export async function statusFor(person) {
  const t = trustOf(person)
  const st = await currentStatus()
  if (!st.busy) return null                                   // he's free — nothing to explain
  if (t === 'none') return 'he is a bit busy right now but will get back to you'
  const isLocationy = st.away || /driv|out\b|road|travel|market|outside|commut/i.test(st.activity)
  if (isLocationy) {
    if (t !== 'inner') return 'he is tied up right now, will reply a little later'   // allowed → NO location
    if (/driv/i.test(st.activity)) return 'he is driving right now, will reply once he stops'
    return 'he is out right now, will get back to you soon'
  }
  const map = {
    sleeping: 'he is asleep right now, he will reply once he is up',
    eating:   'he is having his meal, will reply in a bit',
    meeting:  'he is in a meeting right now, will reply after',
    busy:     'he is a bit busy right now, will reply soon',
  }
  return map[st.activity] || map.busy
}
