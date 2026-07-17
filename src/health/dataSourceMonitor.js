// Self-healing data-source monitor.
// Scans every pipeline Junior depends on and flags any that has gone stale beyond its
// expected freshness window — so a dead pipeline (like message ingestion freezing for
// 17 days) can never again fail silently. Writes a health report and alerts on criticals.

import { statSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'

const HEALTH_FILE = join(JUNIOR_DIR, 'data_health.json')

// Each source: how fresh it MUST be. critical=true → alert immediately when stale.
// maxAgeH tuned to each pipeline's natural cadence (live streams short, models longer).
const SOURCES = [
  // Ingestion (the foundation — must stay live)
  { name: 'WhatsApp/message ingestion', file: 'x_messages.jsonl',          maxAgeH: 36,  critical: true,  domain: 'messages' },
  { name: 'Message summaries',          file: 'message_summaries.jsonl',   maxAgeH: 168, critical: true,  domain: 'messages' },
  { name: 'People model',               file: 'memory/people.json',        maxAgeH: 120, critical: false, domain: 'messages' },
  // Music
  { name: 'Now-playing events',         file: 'nowplaying_events.jsonl',   maxAgeH: 48,  critical: false, domain: 'music' },
  { name: 'Song registry',              file: 'song_registry.json',        maxAgeH: 72,  critical: false, domain: 'music' },
  { name: 'Mood index',                 file: 'mood_index.json',           maxAgeH: 120, critical: false, domain: 'music' },
  { name: 'Music profile',              file: 'music_profile.json',        maxAgeH: 120, critical: false, domain: 'music' },
  // Activity / presence
  { name: 'Focus events',               file: 'focus_events.jsonl',        maxAgeH: 12,  critical: false, domain: 'activity' },
  { name: 'Mobile events',              file: 'mobile_events.jsonl',        maxAgeH: 24,  critical: false, domain: 'activity' },
  { name: 'World state',                file: 'world_state.json',          maxAgeH: 6,   critical: false, domain: 'activity' },
  { name: 'Health snapshot',            file: 'health_snapshot.json',      maxAgeH: 24,  critical: false, domain: 'health' },
  // Behavioral learning
  { name: 'Behavioral model',           file: 'memory/behavioral_model.json', maxAgeH: 48, critical: false, domain: 'learning' },
  // Lifestyle pipelines (added 2026-07-04 — the July audit found the chat observer dead
  // since May 10 and the event log starving for weeks, all silent; everything new gets
  // a heartbeat so rot can't hide again)
  { name: 'Mac activity sessions',      file: 'mac_activity.json',          maxAgeH: 12,  critical: true,  domain: 'activity' },
  { name: 'Day ledger',                 file: 'day_ledger',                 maxAgeH: 26,  critical: true,  domain: 'activity' },
  { name: 'Watch history',              file: 'watch_history.jsonl',        maxAgeH: 96,  critical: false, domain: 'activity' },
  { name: 'Call log capture',           file: 'call_log.jsonl',             maxAgeH: 48,  critical: false, domain: 'phone' },
  { name: 'Notification capture',       file: 'notifications.jsonl',        maxAgeH: 72,  critical: false, domain: 'phone' },
  { name: 'Location history',           file: 'location_log.jsonl',         maxAgeH: 48,  critical: false, domain: 'phone' },
  { name: 'World feed',                 file: 'world_feed.json',            maxAgeH: 8,   critical: false, domain: 'world' },
  { name: 'Commitment extraction',      file: 'commitments.jsonl',          maxAgeH: 336, critical: false, domain: 'messages' },
  { name: 'Proactive candidates',       file: 'proactive_candidates.jsonl', maxAgeH: 96,  critical: false, domain: 'proactive' },
]

// ── TRUTH checks — cross-source consistency, not freshness ─────────────────────
// The 2026-07-17 "Navjot" incident: 168 of 281 call rows carried WRONG names (WhatsApp
// push-name cache vs the user's real AddressBook) inside perfectly FRESH files. Freshness
// monitoring can never see that class of rot — data that flows but lies. These checks compare
// each derived value against an INDEPENDENT second source and flag disagreement for the
// repair agent. Verify truth, not just liveness.
export async function checkDataTruth() {
  const findings = []

  // 1) Call-log identity vs AddressBook (the exact Navjot class).
  try {
    const { nameFor } = await import('../observer/phoneChannels.js')
    const lines = readFileSync(join(JUNIOR_DIR, 'call_log.jsonl'), 'utf8').trim().split('\n').slice(-120)
    const mismatches = {}
    let checked = 0
    for (const l of lines) {
      let e; try { e = JSON.parse(l) } catch { continue }
      if (!e.number) continue
      const truth = nameFor(e.number)
      checked++
      if (truth && e.name && truth !== e.name) mismatches[`${e.name} should be ${truth}`] = (mismatches[`${e.name} should be ${truth}`] || 0) + 1
    }
    for (const [what, n] of Object.entries(mismatches)) {
      findings.push({ check: 'call-identity', severity: 'critical', what: `call_log name mismatch ×${n}: ${what} (AddressBook is ground truth)` })
    }
    if (checked === 0) findings.push({ check: 'call-identity', severity: 'info', what: 'no recent call rows to verify' })
  } catch {}

  // 2) Fossil detection: derived model values whose provenance (asOf/last_updated) is far
  //    older than their live source — the "wake 07:23 forever" class.
  try {
    const bm = JSON.parse(readFileSync(join(JUNIOR_DIR, 'memory/behavioral_model.json'), 'utf8'))
    const srcFresh = (f, days) => {
      try { return (Date.now() - statSync(join(JUNIOR_DIR, f)).mtimeMs) < days * 86400000 } catch { return false }
    }
    const sleepAsOf = bm.sleep?.asOf ? Date.now() - new Date(bm.sleep.asOf).getTime() : null
    if (bm.sleep?.typicalWakeTime && sleepAsOf == null && srcFresh('health_history.json', 3)) {
      findings.push({ check: 'fossil', severity: 'critical', what: 'sleep.typicalWakeTime has NO provenance (asOf) while watch data flows — value may be a fossil' })
    } else if (bm.sleep?.typicalWakeTime && sleepAsOf > 21 * 86400000 && srcFresh('health_history.json', 3)) {
      findings.push({ check: 'fossil', severity: 'warn', what: `sleep.typicalWakeTime is ${Math.round(sleepAsOf / 86400000)}d old while its source updates daily` })
    }
  } catch {}

  // 3) Contradiction: the two identity models disagree (the "Unemployed vs Myntra intern" class).
  try {
    const jm = JSON.parse(readFileSync(join(JUNIOR_DIR, 'junior_memory.json'), 'utf8'))
    const mp = JSON.parse(readFileSync(join(JUNIOR_DIR, 'manvir_profile.json'), 'utf8'))
    const employer = (jm.identity?.employer || '').toLowerCase()
    const projects = (mp.active_projects || []).join(' ').toLowerCase()
    if (/unemployed|none/.test(employer) && /intern|sde|job|employ/.test(projects)) {
      findings.push({ check: 'contradiction', severity: 'warn', what: `identity.employer says "${jm.identity.employer}" but observed profile lists "${(mp.active_projects || []).join(', ')}" — needs the user to confirm which is true` })
    }
  } catch {}

  // 4) Ledger vs raw: the top contact by raw interactions must exist in contact_recency —
  //    a ranked person missing from the live ledger means the ledger writer is broken.
  try {
    const { getTopContacts } = await import('../observer/contactRecency.js')
    const top = getTopContacts(30, 1)[0]
    if (top) {
      const rec = JSON.parse(readFileSync(join(JUNIOR_DIR, 'contact_recency.json'), 'utf8'))
      const key = top.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
      if (!rec[key]) findings.push({ check: 'ledger-vs-raw', severity: 'warn', what: `top contact "${top.name}" (raw logs) missing from contact_recency ledger` })
    }
  } catch {}

  return findings
}

// Returns { checkedAt, healthy:[], stale:[...], missing:[...] }. A file that has NEVER existed
// is "missing" (unwired on this setup — e.g. location logging off), NOT a degraded pipeline:
// it must not trip alerts or repair loops forever.
export function checkDataSources() {
  const now = Date.now()
  const healthy = []
  const stale = []
  const missing = []
  for (const s of SOURCES) {
    const path = join(JUNIOR_DIR, s.file)
    let ageH = null
    try { ageH = (now - statSync(path).mtimeMs) / 3_600_000 } catch { /* file absent */ }
    const entry = { name: s.name, file: s.file, ageH: ageH == null ? null : Math.round(ageH * 10) / 10, maxAgeH: s.maxAgeH, critical: s.critical, domain: s.domain }
    if (ageH == null) missing.push(entry)
    else if (ageH > s.maxAgeH) stale.push(entry)
    else healthy.push(entry)
  }
  return { checkedAt: new Date().toISOString(), healthy, stale, missing }
}

// Runs the check, persists the report, logs, and alerts on critical stale sources — ONCE per
// distinct stale-set, not every cycle (the old version re-nagged "pipeline stale" each run with
// nothing new to say). Re-alerts only when the critical set CHANGES or after 24h still-broken.
// notify(msg) is an optional async alert hook (e.g. push / SSE feed).
const ALERT_STATE = join(JUNIOR_DIR, 'data_health_alert.json')
export async function runDataHealthCheck(notify = null) {
  const report = checkDataSources()

  // Truth pass rides with every health run — a lying-but-fresh pipeline must surface exactly
  // like a stale one. Findings persist in the same report the repair agent reads.
  try {
    report.truth = await checkDataTruth()
    for (const f of report.truth) {
      if (f.severity === 'critical') console.warn(`[dataHealth] 🔴 TRUTH: ${f.what}`)
      else if (f.severity === 'warn') console.warn(`[dataHealth] 🟡 truth: ${f.what}`)
    }
    const truthCrit = report.truth.filter(f => f.severity === 'critical')
    if (truthCrit.length && typeof notify === 'function') {
      const sig = 'truth:' + truthCrit.map(f => f.what.slice(0, 40)).sort().join('|')
      let prev = { sig: '', at: 0 }
      try { prev = JSON.parse(readFileSync(ALERT_STATE + '.truth', 'utf-8')) } catch {}
      if (sig !== prev.sig || Date.now() - (prev.at || 0) > 24 * 3_600_000) {
        try {
          await notify(`⚠️ Junior data TRUTH check failed: ${truthCrit.map(f => f.what).join(' | ').slice(0, 300)}`)
          writeFileSync(ALERT_STATE + '.truth', JSON.stringify({ sig, at: Date.now() }))
        } catch {}
      }
    }
  } catch (e) { console.warn('[dataHealth] truth pass failed:', e.message) }

  try { writeFileSync(HEALTH_FILE, JSON.stringify(report, null, 2)) } catch {}

  if (report.missing.length) {
    console.log(`[dataHealth] unwired (file never present, not alerting): ${report.missing.map(s => s.name).join(', ')}`)
  }
  if (report.stale.length === 0) {
    console.log(`[dataHealth] ✓ all ${report.healthy.length} sources fresh`)
    try { writeFileSync(ALERT_STATE, JSON.stringify({ sig: '', at: 0 })) } catch {}   // recovered → next incident alerts fresh
    return report
  }

  for (const s of report.stale) {
    const tag = s.critical ? '🔴 CRITICAL' : '🟡 stale'
    console.warn(`[dataHealth] ${tag}: ${s.name} — ${s.ageH}h old (max ${s.maxAgeH}h) [${s.domain}]`)
  }

  const criticals = report.stale.filter(s => s.critical)
  if (criticals.length && typeof notify === 'function') {
    const sig = criticals.map(s => s.file).sort().join('|')
    let prev = { sig: '', at: 0 }
    try { prev = JSON.parse(readFileSync(ALERT_STATE, 'utf-8')) } catch {}
    const changed = sig !== prev.sig
    const reAlertDue = Date.now() - (prev.at || 0) > 24 * 3_600_000
    if (changed || reAlertDue) {
      const list = criticals.map(s => `${s.name} (${Math.round(s.ageH)}h)`).join(', ')
      try {
        await notify(`⚠️ Junior data pipeline stale: ${list}. Learning is degraded until fixed.`)
        writeFileSync(ALERT_STATE, JSON.stringify({ sig, at: Date.now() }))
      } catch {}
    } else {
      console.log('[dataHealth] critical stale unchanged — already alerted, staying quiet')
    }
  }
  return report
}
