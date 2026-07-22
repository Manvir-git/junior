/**
 * stateSynthesizer.js
 * Runs every 5 min. Merges all live data sources into one file:
 *   ~/.junior/world_state.json
 *
 * This is the ONLY file the proactive engine and system prompt need to read
 * for "what is happening right now". No more reading 4+ separate files.
 *
 * Sources merged:
 *   - current_state.json    (music, system, location, room state, junior counters)
 *   - current_activity.json (now, today, context.health, context.iphone, shell)
 *   - screen_context.json   (app, window, content type, errors)
 *   - health_summary.json   (baselines, last7, last30)
 *   - calendar              (today's events + next event with minsAway, cached 5 min)
 *   - people active today   (contacts who sent a message in last 24h via lastContactAt)
 *   - email signal          (unread count + any from important senders)
 *   - pending reminders     (from state.json pendingReminders if present)
 */

import fs from 'fs'
import { FILES, MEMORY_FILES, TIMING, FIELDS } from '../constants.js'
import { getActiveContacts } from './contactRecency.js'

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

function writeJson(p, data) {
  // Unique temp per write (pid + counter) — a fixed "p.tmp" made concurrent writers clobber each
  // other's temp file, so one rename hit ENOENT and world_state.json write failed. Unique names +
  // rename = each write is atomic and independent; last one wins cleanly.
  const tmp = `${p}.${process.pid}.${Date.now()}.${(writeJson._n = (writeJson._n || 0) + 1)}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
    fs.renameSync(tmp, p)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

// ── Calendar — fetched via AppleScript, cached 5 min ─────────────────────────

let _calCache    = null
let _calCacheTs  = 0

async function fetchCalendarEvents() {
  if (Date.now() - _calCacheTs < TIMING.CALENDAR_CACHE_MS) return _calCache
  try {
    const { getCalendarEvents } = await import('../tools/applescript.js')
    const raw = await getCalendarEvents({ date: null })
    if (!raw || raw === 'No events found.') {
      _calCache = []
      _calCacheTs = Date.now()
      return _calCache
    }
    const now   = new Date()
    const lines = raw.split('\n').filter(Boolean)
    const events = []
    for (const line of lines) {
      const m = line.match(/^(.+?) at (\d+:\d+:\d+ [AP]M)$/)
      if (!m) continue
      const title   = m[1].trim()
      const dateStr = `${now.toLocaleDateString('en-US')} ${m[2]}`
      const start   = new Date(dateStr)
      if (isNaN(start.getTime())) continue
      const minsAway = Math.round((start.getTime() - Date.now()) / 60000)
      events.push({ title, start: start.toISOString(), minsAway })
    }
    events.sort((a, b) => new Date(a.start) - new Date(b.start))
    _calCache   = events
    _calCacheTs = Date.now()
    return events
  } catch {
    _calCache   = _calCache ?? []
    _calCacheTs = Date.now()
    return _calCache
  }
}

// ── People active today ───────────────────────────────────────────────────────
// Anyone in people.json with lastContactAt in the last 24h

function getPeopleActiveToday() {
  // Reads the contact-recency ledger (updated on every inbound/outbound message) — accurate
  // "who pinged you / who you talked to today", decoupled from the people-model schemas.
  try {
    return getActiveContacts(24)
  } catch { return [] }
}

// ── Email signal ──────────────────────────────────────────────────────────────
// Reads state.json pendingEmails summary if present (written by email checker)

function getEmailSignal(stateJs) {
  try {
    const pending = stateJs?.pendingEmails
    if (!pending) return null
    const count = Array.isArray(pending) ? pending.length
      : (typeof pending === 'object' ? (pending.count ?? 0) : 0)
    if (!count) return null
    return {
      unreadCount: count,
      hasImportant: stateJs?.hasImportantEmail ?? false,
    }
  } catch { return null }
}

// ── Next event with travel signal ─────────────────────────────────────────────
// If event location != current city → flag as "may require travel"

function getNextEvent(events, currentLocation) {
  const upcoming = events.filter(e => e.minsAway > 0 && e.minsAway < 480)
  if (!upcoming.length) return null
  const next = upcoming[0]
  return {
    title:    next.title,
    start:    next.start,
    minsAway: next.minsAway,
  }
}

// ── Location picker — freshest device wins ───────────────────────────────────
// Prefers current_state.location when it was recently written (within 12h).
// Falls back to the device in current_activity.json with the most recent lastSeen
// that has real coordinates — avoids returning the stale iCloud-path data.

function pickBestLocation(currentState, activity) {
  const cs = currentState.location
  if (cs?.asOf) {
    const ageMs = Date.now() - new Date(cs.asOf).getTime()
    if (ageMs < 12 * 3600000) return cs
  }
  // current_state.location is stale — pull direct from freshest device
  const devices = activity?.context?.devices ?? {}
  const nowMs   = Date.now()
  const best    = Object.values(devices)
    .filter(d => d.location?.lat != null && d.lastSeen)
    .filter(d => nowMs - new Date(d.lastSeen).getTime() < 12 * 3600000)
    .sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime())[0]
  if (best) {
    return {
      ...best.location,
      lastUpdated: best.lastSeen,
      available:   true,
      context:     'unknown',   // syncLocationFromDevices (called on each POST) computes this properly
    }
  }
  return cs ?? null   // nothing fresh — keep stale rather than nulling
}

// ── In-memory cache — prevents hammering disk on rapid event bursts ───────────

let _worldCache    = null
let _worldCacheTs  = 0
const WORLD_CACHE_MS = 30 * 1000  // 30s

// ── Main synthesizer ──────────────────────────────────────────────────────────

export async function synthesizeWorldState({ force = false } = {}) {
  if (!force && _worldCache && Date.now() - _worldCacheTs < WORLD_CACHE_MS) {
    return _worldCache
  }

  const currentState = readJson(FILES.CURRENT_STATE) ?? {}
  const activity     = readJson(FILES.CURRENT_ACTIVITY) ?? {}
  const screen       = readJson(FILES.SCREEN_CONTEXT) ?? {}
  const health       = readJson(FILES.HEALTH_SUMMARY) ?? {}
  const stateJs      = readJson(FILES.STATE) ?? {}

  const calendarEvents  = await fetchCalendarEvents()
  const peopleActive    = getPeopleActiveToday()
  const emailSignal     = getEmailSignal(stateJs)
  const nextEvent       = getNextEvent(calendarEvents, currentState.location)

  // Health snapshot: per-field freshness from _fieldAt timestamps.
  // A field is "fresh" ONLY when: value is non-null AND _fieldAt[field] is recent.
  // null + recent writtenAt = NOT fresh = "unknown". Absent from output, not null.
  const liveHealth = activity?.context?.health ?? null
  const fieldAt    = liveHealth?._fieldAt ?? {}
  const round1     = (v) => v != null ? Math.round(v * 10) / 10 : null
  const nowMs      = Date.now()

  const FIELD_WINDOWS = {
    heartRate:      2  * 3600000,   // 2h  — requires Watch to be worn
    restingHR:      24 * 3600000,   // 24h — HealthKit daily aggregate
    hrv:            2  * 3600000,   // 2h  — requires Watch to be worn
    steps:          4  * 3600000,   // 4h  — cumulative, updated periodically
    activeCalories: 12 * 3600000,   // 12h
    bloodOxygen:    4  * 3600000,   // 4h
  }

  function fieldFresh(field) {
    const ts = fieldAt[field]
    if (!ts) return false
    if (liveHealth?.[field] == null) return false
    return (nowMs - new Date(ts).getTime()) < FIELD_WINDOWS[field]
  }

  const healthSnap = {}
  for (const field of Object.keys(FIELD_WINDOWS)) {
    if (fieldFresh(field)) {
      healthSnap[field] = field === 'steps'
        ? Math.round(liveHealth[field]) || null
        : round1(liveHealth[field])
    }
    // absent key = unknown — downstream treats missing as "no data", never as null reading
  }

  // Watch-presence inference: steps arriving but HR/HRV both stale → Watch is off
  const stepsKnown = healthSnap.steps != null
  const hrFresh    = fieldFresh('heartRate')
  const hrvFresh   = fieldFresh('hrv')
  healthSnap.watchActive = stepsKnown ? (hrFresh || hrvFresh ? true : false) : null

  // Baselines from health_summary.json — but ONLY when that summary is actually current. HealthReader
  // froze it at 2026-05-11 and these were emitted UNCONDITIONALLY, so proactiveReasoner asserted a
  // "Health (7d avg): HRV …" context line AND computed "HRV below baseline" wellbeing diagnoses off
  // 70+-day-old numbers, comparing them against today's fresh live HRV (the HRV-lie Manvir caught).
  // Gate on the same rule systemPrompt already uses (dateRange.to within 30d); when stale, emit null
  // so every downstream `if (ws.health.last7)` / `hrvBase != null` guard shows nothing instead of a
  // fossil. The FRESH live reading still flows via health_snapshot.json (hs.hrv), so Junior stays
  // health-aware — it just stops asserting and comparing against stale summary numbers.
  const summaryFresh = health.dateRange?.to && (Date.now() - new Date(health.dateRange.to).getTime()) < 30 * 86400000
  healthSnap.baseline  = summaryFresh ? { avgHRV: health.allTimeAvgHRV ?? null, avgRestingHR: health.allTimeAvgRestingHR ?? null } : null
  healthSnap.last7     = summaryFresh ? (health.last7 ?? null) : null
  healthSnap.summaryStale = !summaryFresh
  healthSnap.writtenAt = liveHealth?.writtenAt ?? null

  const worldState = {
    [FIELDS.UPDATED_AT]: new Date().toISOString(),

    // ── Current state of the world ──────────────────────────────────────────
    music:      currentState.music    ?? null,
    system:     currentState.system   ?? null,
    location:   pickBestLocation(currentState, activity),
    weather:    currentState.weather  ?? null,
    roomState:  currentState.roomState ?? null,
    junior:     currentState.junior   ?? null,

    // ── What Manvir is doing right now ──────────────────────────────────────
    screen: screen.app ? {
      app:         screen.app,
      windowTitle: screen.windowTitle,
      contentType: screen.contentType ?? null,
      hasError:    screen.hasError   ?? false,
      errorText:   screen.errorText  ?? null,
    } : null,

    activity: {
      now:   activity.now   ?? null,
      today: activity.today ?? null,
      shell: activity.shellContext ?? null,
    },

    // ── Device context (multi-device) ──────────────────────────────────────
    iphone:           activity?.context?.iphone ?? null,
    devices:          activity?.context?.devices ?? null,
    portableDevice:   Object.values(activity?.context?.devices ?? {}).find(d => d.role === 'portable') ?? null,
    stationaryDevice: Object.values(activity?.context?.devices ?? {}).find(d => d.role === 'stationary') ?? null,

    // ── Health ──────────────────────────────────────────────────────────────
    health: healthSnap,

    // ── Calendar ────────────────────────────────────────────────────────────
    calendar: {
      todayEvents: calendarEvents,
      nextEvent,
    },

    // ── Communication ───────────────────────────────────────────────────────
    peopleActiveToday: peopleActive,
    emailSignal,
  }

  writeJson(FILES.WORLD_STATE, worldState)
  _worldCache   = worldState
  _worldCacheTs = Date.now()
  return worldState
}

// ── Standalone runner ─────────────────────────────────────────────────────────
// Background interval ensures systemPrompt always reads a fresh world_state.json.
// All other callers (proactiveEngine, agent) call synthesizeWorldState() directly
// and get the 30s in-memory cache — no extra file I/O on rapid triggers.

export function startStateSynthesizer() {
  synthesizeWorldState({ force: true }).catch(e => console.error('[stateSynthesizer] error:', e.message))
  setInterval(() => {
    synthesizeWorldState({ force: true }).catch(e => console.error('[stateSynthesizer] error:', e.message))
  }, 2 * 60 * 1000)  // 2min — keeps world_state.json fresh for systemPrompt file reads
  console.log('[stateSynthesizer] started — rebuilding world_state.json every 2 min')
}
