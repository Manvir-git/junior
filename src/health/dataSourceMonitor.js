// Self-healing data-source monitor.
// Scans every pipeline Junior depends on and flags any that has gone stale beyond its
// expected freshness window — so a dead pipeline (like message ingestion freezing for
// 17 days) can never again fail silently. Writes a health report and alerts on criticals.

import { statSync, writeFileSync } from 'fs'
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

// Returns { checkedAt, healthy:[], stale:[{name, ageH, maxAgeH, critical, domain}] }
export function checkDataSources() {
  const now = Date.now()
  const healthy = []
  const stale = []
  for (const s of SOURCES) {
    const path = join(JUNIOR_DIR, s.file)
    let ageH = Infinity
    try { ageH = (now - statSync(path).mtimeMs) / 3_600_000 } catch { /* missing = infinitely stale */ }
    const entry = { name: s.name, file: s.file, ageH: Math.round(ageH * 10) / 10, maxAgeH: s.maxAgeH, critical: s.critical, domain: s.domain }
    if (ageH > s.maxAgeH) stale.push(entry); else healthy.push(entry)
  }
  return { checkedAt: new Date().toISOString(), healthy, stale }
}

// Runs the check, persists the report, logs, and alerts on critical stale sources.
// notify(msg) is an optional async alert hook (e.g. push / SSE feed).
export async function runDataHealthCheck(notify = null) {
  const report = checkDataSources()
  try { writeFileSync(HEALTH_FILE, JSON.stringify(report, null, 2)) } catch {}

  if (report.stale.length === 0) {
    console.log(`[dataHealth] ✓ all ${report.healthy.length} sources fresh`)
    return report
  }

  for (const s of report.stale) {
    const tag = s.critical ? '🔴 CRITICAL' : '🟡 stale'
    console.warn(`[dataHealth] ${tag}: ${s.name} — ${s.ageH}h old (max ${s.maxAgeH}h) [${s.domain}]`)
  }

  const criticals = report.stale.filter(s => s.critical)
  if (criticals.length && typeof notify === 'function') {
    const list = criticals.map(s => `${s.name} (${Math.round(s.ageH)}h)`).join(', ')
    try { await notify(`⚠️ Junior data pipeline stale: ${list}. Learning is degraded until fixed.`) } catch {}
  }
  return report
}
