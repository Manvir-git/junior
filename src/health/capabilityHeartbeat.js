// capabilityHeartbeat.js — the answer to "why do features silently die and Junior never notices?"
//
// Root cause: a feature that comes UNWIRED (cron removed, import dropped, call site lost) emits
// NOTHING — no error, no log, no outcome. Every monitor watches things that run; dead code is
// invisible because it does nothing. Calendar auto-quiet died this way for MONTHS (its import was
// removed to silence a TCC popup) and family seeding was built with zero call sites.
//
// The fix: every periodic capability stamps a HEARTBEAT when it runs, and this MANIFEST declares
// how often each one must beat. A capability overdue past its window = "this part of me has come
// unwired" — flagged by the behavior monitor within hours, escalated like any other defect.
// A new capability MUST add itself here: the manifest is the contract that it stays alive.

import fs from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'

const FILE = join(JUNIOR_DIR, 'capability_heartbeats.json')

// key → { maxGapH, desc (plain words — users see this), critical? }
// maxGapH is generous (≥2× the cadence) so a busy system never false-alarms.
export const MANIFEST = {
  'selfheal':           { maxGapH: 3,   desc: 'self-check and repair loop', critical: true },
  'behavior-checks':    { maxGapH: 3,   desc: 'behaviour watchdog', critical: true },
  'proactive-reasoner': { maxGapH: 16,  desc: 'proactive brain (nudges, briefs)', critical: true },  // sleeps 23:00–08:00
  'money-scan':         { maxGapH: 2,   desc: 'money tracking (bank messages → ledger)' },
  'money-offers':       { maxGapH: 36,  desc: 'coupon expiry watch' },
  'memory-hygiene':     { maxGapH: 30,  desc: 'nightly memory clean-up' },
  'calendar-autoquiet': { maxGapH: 2,   desc: 'meeting auto-quiet (calendar)' },
  'family-seed':        { maxGapH: 200, desc: 'weekly family-contacts review' },
  'subscription-review':{ maxGapH: 200, desc: 'weekly unused-subscription review' },
  'data-health':        { maxGapH: 14,  desc: 'data pipeline freshness check' },
  'screen-flow':        { maxGapH: 72,  desc: 'screen awareness (captures flowing)' },   // event-driven — generous
  'world-adapt':        { maxGapH: 30,  desc: 'world adaptation (new platforms/tools noticed from the news stream)' },
}

function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } }
function save(s) { try { fs.writeFileSync(FILE, JSON.stringify(s, null, 1)) } catch {} }

// Stamp "capability <key> just ran". Cheap (one small file write), called from the run sites.
export function beat(key) {
  const s = load()
  s[key] = { last: Date.now(), first: s[key]?.first || Date.now() }
  save(s)
}

// Which manifest capabilities are overdue? A never-beaten key gets a grace period from the first
// time this CHECK sees it (system just installed / first boot) — then silence becomes a finding.
export function checkHeartbeats() {
  const s = load()
  const issues = []
  let dirty = false
  for (const [key, m] of Object.entries(MANIFEST)) {
    const rec = s[key]
    if (!rec) {                                       // never beaten — start the grace clock
      s[`_seen_${key}`] = s[`_seen_${key}`] || Date.now()
      dirty = true
      const graceStart = s[`_seen_${key}`]
      if (Date.now() - graceStart < m.maxGapH * 3600_000) continue
      issues.push({ key: `heartbeat:${key}`, severity: m.critical ? 'critical' : 'warn',
        summary: `the ${m.desc} has NEVER run — it looks unwired (built but not called)`,
        detail: `Capability "${key}" is in the manifest (max gap ${m.maxGapH}h) but has no heartbeat since first observed ${new Date(graceStart).toISOString()}. This is the silent-death class: no error, no log, just absent. Check its cron/call site.` })
      continue
    }
    const gapH = (Date.now() - rec.last) / 3600_000
    if (gapH > m.maxGapH) {
      issues.push({ key: `heartbeat:${key}`, severity: m.critical ? 'critical' : 'warn',
        summary: `the ${m.desc} hasn't run in ${Math.round(gapH)}h (limit ${m.maxGapH}h) — it may have come unwired`,
        detail: `Capability "${key}" last beat ${new Date(rec.last).toISOString()}. If its process is up but this stays stale, a cron entry or call site was removed — the calendar-auto-quiet failure mode.` })
    }
  }
  if (dirty) save(s)
  return issues
}
