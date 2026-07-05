// Builds a reliable life-state picture by fusing three data sources:
//   1. mac_activity.json  — definitively awake when Mac is in use
//   2. song_registry      — awake + mood signal
//   3. mobile_events.jsonl — location only (NOT used for sleep inference)
//
// Never infers sleep from phone silence. Only infers sleep from Mac idle at night.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'

const JUNIOR_DIR     = path.join(homedir(), '.junior')
const ACTIVITY_FILE  = path.join(JUNIOR_DIR, 'mac_activity.json')
const EVENTS_FILE    = path.join(JUNIOR_DIR, 'mobile_events.jsonl')
const REGISTRY_FILE  = path.join(JUNIOR_DIR, 'song_registry.json')
// Write to the LIVING memory (what /memory-browser serves → what the apps show) — the old
// src/memory/schedule.json path was invisible to the Memory tab, so learned routine never surfaced.
const SCHEDULE_FILE  = path.join(JUNIOR_DIR, 'memory', 'facts', 'schedule.json')
const CTX_FILE       = path.join(JUNIOR_DIR, 'current_context.json')

// ── Current life state ────────────────────────────────────────────────────────
// Call this to get a snapshot of what Manvir is doing right now

export async function getCurrentState() {
  const now = Date.now()

  // Mac activity in last 20 min
  const macActive = getMacActivitySince(now - 20 * 60000)
  const workingOn = macActive.length
    ? [...new Set(macActive.map(s => s.app))].slice(0, 3).join(', ')
    : null

  // Music in last 20 min
  const recentMusic = getRecentMusic(now - 20 * 60000)

  // Last phone ping
  const lastPing = getLastPing()
  const location = lastPing ? {
    place:    lastPing.place || 'unknown',
    lat:      lastPing.lat,
    lng:      lastPing.lng,
    battery:  lastPing.battery,
    charging: lastPing.charging,
    ageMin:   Math.round((now - new Date(lastPing.ts).getTime()) / 60000),
  } : null

  const awake = !!(workingOn || recentMusic || (location?.ageMin < 60))

  // Latest iPhone context event from webhook (focus mode, location events, wake/sleep, etc.)
  let iphoneContext = null
  try {
    const raw = JSON.parse(fs.readFileSync(CTX_FILE, 'utf8'))
    const ageMin = Math.round((now - new Date(raw.receivedAt ?? 0).getTime()) / 60000)
    if (ageMin < 120) {
      iphoneContext = { event: raw.event, value: raw.value, metadata: raw.metadata, ageMin }
    }
  } catch {}

  // HealthKit snapshot (non-blocking — null if binary not built or no data)
  let healthSnap = null
  try {
    const { getLatestHealthSnapshot } = await import('../health/healthReader.js')
    healthSnap = await getLatestHealthSnapshot()
  } catch {}

  // iPhone Scriptable iCloud log snapshot
  let iphoneSnap = null
  try {
    const { getLatestIphoneSnapshot } = await import('../integrations/iphoneLog.js')
    iphoneSnap = await getLatestIphoneSnapshot()
  } catch {}

  return {
    awake,
    workingOn,
    music: recentMusic,
    location,
    iphoneContext,
    iphone:         iphoneSnap             ?? null,
    health:         healthSnap?.today      ?? null,
    sevenDayHealth: healthSnap?.sevenDay   ?? null,
    lastSleep:      healthSnap?.lastSleep  ?? null,
    lastWorkout:    healthSnap?.lastWorkout ?? null,
    ts: new Date().toISOString(),
  }
}

// ── Routine learning ──────────────────────────────────────────────────────────
// Runs daily (triggered by observer or on first event each day)
// Uses Mac activity as the ground truth for wake/sleep

export function learnRoutine() {
  const schedule = loadSchedule()
  const now = Date.now()
  const cutoff = now - 60 * 86400000 // 60 days of history

  // ── 1. Wake time = first Mac activity after 5am each day ──────────────────
  const wakeTimes = []
  const sleepTimes = []
  const macByDay = groupMacByDay(cutoff)

  for (const [day, sessions] of Object.entries(macByDay)) {
    const sorted = sessions.sort((a, b) => new Date(a.start) - new Date(b.start))
    const lastSorted = [...sessions].sort((a, b) => new Date(b.start) - new Date(a.start))

    // First session after 5am
    const first = sorted.find(s => {
      const h = new Date(s.start).getHours()
      return h >= 5 && h < 12
    })
    if (first) {
      const d = new Date(first.start)
      wakeTimes.push(d.getHours() * 60 + d.getMinutes())
    }

    // Last session end after 8pm (approximate sleep time = when Mac last used)
    const last = lastSorted.find(s => {
      const h = new Date(s.start).getHours()
      return h >= 20 || h < 5
    })
    if (last) {
      const d = new Date(last.start)
      sleepTimes.push(d.getHours() * 60 + d.getMinutes())
    }
  }

  // ── 2. Session lengths — how long does Manvir typically work? ─────────────
  const allSessions = loadMacActivity().filter(s => new Date(s.start).getTime() > cutoff)
  const codingApps  = /Code|cursor|Xcode|Terminal|vim|IntelliJ|WebStorm/i
  const codingMins  = allSessions
    .filter(s => codingApps.test(s.app))
    .reduce((sum, s) => sum + (s.duration_sec || 0) / 60, 0)
  const totalDays   = Object.keys(macByDay).length || 1
  const avgDailyCoding = Math.round(codingMins / totalDays)

  // ── 3. Location patterns from phone pings ─────────────────────────────────
  const pings = loadPings(cutoff)
  const placePatterns = buildPlacePatterns(pings)

  // ── 4. Persist ────────────────────────────────────────────────────────────
  const typical = {}
  if (wakeTimes.length >= 5)  typical.wake  = minutesToTime(circularAvg(wakeTimes))
  if (sleepTimes.length >= 5) typical.sleep = minutesToTime(circularAvg(sleepTimes))
  if (avgDailyCoding > 0)     typical.daily_coding_mins = avgDailyCoding

  schedule.routine = {
    typical,
    place_patterns: placePatterns,
    data_points: { mac_days: Object.keys(macByDay).length, pings: pings.length },
    last_updated: new Date().toISOString(),
  }
  saveSchedule(schedule)
  console.log(`[routine] learned: wake=${typical.wake || 'need more data'} sleep=${typical.sleep || 'need more data'} coding=${avgDailyCoding}min/day`)
  return schedule.routine
}

// ── Place patterns from pings ─────────────────────────────────────────────────
// Location from phone: reliable. Activity inference from location: not attempted.

function buildPlacePatterns(pings) {
  if (!pings.length) return {}

  // Group by coordinate key (111m grid)
  const clusters = {}
  for (const p of pings) {
    if (!p.lat || !p.lng) continue
    const key = `${p.lat.toFixed(3)}_${p.lng.toFixed(3)}`
    if (!clusters[key]) clusters[key] = { name: p.place, pings: [], nightPings: 0 }
    clusters[key].pings.push(p)
    const h = new Date(p.ts).getHours()
    if (h >= 23 || h < 7) clusters[key].nightPings++
  }

  // Auto-label home from overnight patterns (5+ night pings)
  const patterns = {}
  let homeKey = null
  let maxNight = 0
  for (const [key, c] of Object.entries(clusters)) {
    if (c.nightPings > maxNight && c.nightPings >= 5) { maxNight = c.nightPings; homeKey = key }
  }

  for (const [key, c] of Object.entries(clusters)) {
    if (c.pings.length < 3) continue
    const label  = key === homeKey ? 'home' : null
    const hours  = c.pings.map(p => new Date(p.ts).getHours())
    const avgHour = Math.round(hours.reduce((a, b) => a + b, 0) / hours.length)
    patterns[c.name || key] = {
      label,
      visits: c.pings.length,
      typical_hour: avgHour,
    }
  }

  return patterns
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getMacActivitySince(sinceMs) {
  try {
    return JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
      .filter(s => new Date(s.start).getTime() > sinceMs)
  } catch { return [] }
}

function loadMacActivity() {
  try { return JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8')) } catch { return [] }
}

function getRecentMusic(sinceMs) {
  try {
    const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'))
    const recent = registry
      .flatMap(s => (s.plays || []).map(p => ({ song: s.song, artist: s.artist, date: p.date })))
      .filter(p => new Date(p.date).getTime() > sinceMs)
    return recent.length ? `${recent[0].song} by ${recent[0].artist}` : null
  } catch { return null }
}

function getLastPing() {
  try {
    const lines = fs.readFileSync(EVENTS_FILE, 'utf8').trim().split('\n').filter(Boolean).reverse()
    for (const line of lines) {
      try {
        const e = JSON.parse(line)
        if (e.event === 'ping') return e
      } catch {}
    }
  } catch {}
  return null
}

function loadPings(sinceMs = 0) {
  try {
    return fs.readFileSync(EVENTS_FILE, 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e?.event === 'ping' && new Date(e.ts).getTime() > sinceMs)
  } catch { return [] }
}

function groupMacByDay(sinceMs) {
  const sessions = loadMacActivity().filter(s => new Date(s.start).getTime() > sinceMs)
  const byDay = {}
  for (const s of sessions) {
    const day = new Date(s.start).toISOString().split('T')[0]
    if (!byDay[day]) byDay[day] = []
    byDay[day].push(s)
  }
  return byDay
}

function minutesToTime(m) {
  const h = Math.floor(m / 60) % 24
  const min = m % 60
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

function circularAvg(arr) {
  const rad = arr.map(m => (m / 1440) * 2 * Math.PI)
  const sin = rad.reduce((s, r) => s + Math.sin(r), 0) / arr.length
  const cos = rad.reduce((s, r) => s + Math.cos(r), 0) / arr.length
  return Math.round(((Math.atan2(sin, cos) / (2 * Math.PI)) * 1440 + 1440) % 1440)
}

function loadSchedule() {
  try { return JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8')) } catch { return {} }
}
function saveSchedule(s) { fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(s, null, 2)) }
