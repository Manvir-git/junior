import fs from 'fs'
import { JUNIOR_DIR, FILES } from '../constants.js'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const STATE_FILE        = FILES.CURRENT_STATE
const MAC_ACTIVITY_FILE = FILES.MAC_ACTIVITY
const HOME_COORDS_FILE  = `${JUNIOR_DIR}/home_coords.json`

// ── Location helpers ──────────────────────────────────────────────────────────

function haversineKm(lat1, lon1, lat2, lon2) {
  const R    = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLon = (lon2 - lon1) * Math.PI / 180
  const a    = Math.sin(dLat / 2) ** 2
              + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180)
              * Math.sin(dLon / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// Returns 'home' | 'away' | 'unknown'.
// 'unknown' when home_coords.json is absent — caller should prompt user to set it.
function locationContextFromCoords(lat, lon) {
  if (lat == null || lon == null) return 'unknown'
  try {
    const home = JSON.parse(fs.readFileSync(HOME_COORDS_FILE, 'utf8'))
    if (home?.lat == null || home?.lon == null) return 'unknown'
    return haversineKm(lat, lon, home.lat, home.lon) <= 0.3 ? 'home' : 'away'
  } catch {
    return 'unknown'   // home_coords.json not configured yet
  }
}

// Per-device home/away, from THAT device's last-reported coords in current_activity.json.
// Returns 'home' | 'away' | 'unknown'. 'unknown' when the device has no fresh coords or no home
// anchor is set — callers should treat 'unknown' conservatively (e.g. assume co-located).
export function deviceLocationContext(deviceId, maxAgeMs = 6 * 60 * 60 * 1000) {
  if (!deviceId || deviceId === 'mac') return 'home'   // the Mac IS the home anchor
  try {
    const act = JSON.parse(fs.readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
    const dev = act?.context?.devices?.[deviceId]
    const loc = dev?.location
    if (!loc || loc.lat == null || loc.lon == null) return 'unknown'
    if (dev.lastSeen && (Date.now() - new Date(dev.lastSeen).getTime()) > maxAgeMs) return 'unknown'
    return locationContextFromCoords(loc.lat, loc.lon)
  } catch { return 'unknown' }
}

fs.mkdirSync(JUNIOR_DIR, { recursive: true })

// ── Room state ────────────────────────────────────────────────────────────────

export function calculateRoomState(state) {
  const mode  = state.junior?.mode || 'active'
  const music = state.music?.playing || false

  // Hard gates — no speech at all
  if (mode === 'private') return {
    signal: 'red', score: 0, reason: 'private mode', canSpeak: false, speakViaVoice: false,
  }
  if (state.activity?.inCall) return {
    signal: 'red', score: 0, reason: 'in call', canSpeak: false, speakViaVoice: false,
  }

  // TTS voice budget (15 spoken messages per day — app notifications are unlimited)
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const sameDay = state.junior?.date === today
  const spokenToday = sameDay ? (state.junior?.spokenToday || 0) : 0
  if (spokenToday >= 15) return {
    signal: 'red', score: 0, reason: 'voice budget used', canSpeak: true, speakViaVoice: false,
  }

  // Spoke within last 5 min — hard gate
  if (state.junior?.lastSpokenAt) {
    const minsSince = (Date.now() - new Date(state.junior.lastSpokenAt)) / 60000
    if (minsSince < 5) return {
      signal: 'red', score: 0, reason: 'just spoke', canSpeak: false, speakViaVoice: false,
    }
  }

  let score = 6
  const reasons = []
  const textOnly = mode === 'passive'

  const category   = state.activity?.category || ''
  const sessionMins = state.activity?.sessionMinutes || 0
  const switchFreq  = state.activity?.switchFrequency || 'medium'

  if (category === 'entertainment')                   { score += 2; reasons.push('leisure') }
  if (category === 'coding' && sessionMins > 90)      { score -= 1; reasons.push('deep coding') }
  if (switchFreq === 'high')                          { score -= 1; reasons.push('switching') }
  if (state.schedule?.activeEvent)                    { score -= 5; reasons.push('in meeting') }

  // Spoke 5-20 min ago — soft penalty
  if (state.junior?.lastSpokenAt) {
    const minsSince = (Date.now() - new Date(state.junior.lastSpokenAt)) / 60000
    if (minsSince < 20) { score -= 2; reasons.push('spoke recently') }
  }

  const signal = score >= 6 ? 'green' : score >= 3 ? 'yellow' : 'red'

  // Voice: only when no music and active mode and not red
  const speakViaVoice = !music && mode === 'active' && signal !== 'red' && !textOnly

  return {
    signal,
    score,
    reason:       reasons.join(', ') || 'normal',
    canSpeak:     signal !== 'red',
    speakViaVoice,
  }
}

function calculateSwitchFrequency() {
  try {
    const sessions = JSON.parse(fs.readFileSync(MAC_ACTIVITY_FILE, 'utf8'))
    const cutoff = Date.now() - 30 * 60000
    const recent = sessions.filter(s => new Date(s.start).getTime() > cutoff)
    const uniqueApps = new Set(recent.map(s => s.app).filter(Boolean)).size
    if (uniqueApps >= 6) return 'high'
    if (uniqueApps >= 3) return 'medium'
    return 'low'
  } catch { return 'medium' }
}

// ── Core read/write ───────────────────────────────────────────────────────────

export function getState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}

export function updateState(section, data) {
  let state = {}
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch {}
  state[section] = { ...(state[section] || {}), ...data, asOf: new Date().toISOString() }
  state.updatedAt = new Date().toISOString()
  state.roomState = calculateRoomState(state)
  // Atomic + race-safe: current_state.json is written from multiple processes (this API path
  // and the music/mood writer). A fixed ".tmp" made their renames collide → ENOENT write
  // failures. writeJsonAtomic uses a unique temp per write.
  writeJsonAtomic(STATE_FILE, state)
  return state
}

// ── Freshness helpers ─────────────────────────────────────────────────────────

export const FRESHNESS = {
  activity:  5  * 60 * 1000,        // 5 min — fast-moving (app switches, errors)
  messages:  10 * 60 * 1000,        // 10 min
  music:     10 * 60 * 1000,        // 10 min
  system:    15 * 60 * 1000,        // 15 min — battery, DND, wifi
  roomState: 5  * 60 * 1000,        // 5 min
  location:  6  * 60 * 60 * 1000,   // 6 h — slow-moving
  health:    12 * 60 * 60 * 1000,   // 12 h — synced from watch periodically
  weather:   30 * 60 * 1000,        // 30 min
}

export function ageOf(section) {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))[section]
    if (!s?.asOf) return Infinity
    return Date.now() - new Date(s.asOf).getTime()
  } catch { return Infinity }
}

export function isFresh(section, maxAgeMs) {
  return ageOf(section) <= maxAgeMs
}

// ── Updaters ──────────────────────────────────────────────────────────────────

export function updateActivity(axEvent) {
  const dc = axEvent.deepContext ?? {}
  updateState('activity', {
    what:            dc.app_context === 'vscode'
                       ? `Coding ${dc.file ?? ''}${dc.project ? ' in ' + dc.project : ''}`.trim()
                       : dc.topic ?? axEvent.app ?? 'unknown',
    app:             axEvent.app,
    bundleId:        axEvent.bundleId,
    windowTitle:     axEvent.windowTitle,
    category:        dc.app_context ?? 'unknown',
    hasError:        dc.has_error   ?? false,
    errorText:       dc.error_text  ?? null,
    contact:         dc.contact     ?? null,
    newMessages:     dc.recent_messages ?? null,
    inCall:          false,   // overwritten by detectCallFromActivity in events.js
    switchFrequency: calculateSwitchFrequency(),
    updatedAt:       axEvent.ts ?? new Date().toISOString(),
  })
}

export function updateHealth(snapshot) {
  if (!snapshot) return
  // Per-field merge: only include fields with non-null incoming values.
  // updateState() spreads over existing section, so omitting a key preserves its stored value.
  const HEALTH_FIELDS = ['heartRate', 'restingHR', 'hrv', 'steps', 'activeCalories', 'bloodOxygen', 'respiratoryRate']
  const sampleTs = snapshot.writtenAt ?? new Date().toISOString()
  const existing = getState().health ?? {}
  const fieldAt  = { ...(existing._fieldAt ?? {}) }

  const partial = {}
  for (const field of HEALTH_FIELDS) {
    if (snapshot[field] != null) {
      partial[field] = snapshot[field]
      // Prefer per-field HealthKit endDate (_at suffix) sent by iOS over the global sampleTs
      fieldAt[field] = snapshot[`${field}_at`] ?? sampleTs
    }
  }
  if (snapshot.sleep && typeof snapshot.sleep === 'object') {
    partial.sleep = snapshot.sleep
    fieldAt.sleep = snapshot.sleep?.endTime ?? sampleTs
  }

  partial._fieldAt   = fieldAt
  partial.writtenAt  = sampleTs
  partial.ageMinutes = Math.round((Date.now() - new Date(sampleTs).getTime()) / 60000)
  partial.energySignal = snapshot.energySignal ?? existing.energySignal ?? 'medium'

  updateState('health', partial)
}

// Returns only fields with a non-null value AND a recent _fieldAt timestamp.
// Callers see only metrics that genuinely exist — absent key = unknown (not null-but-recent).
export function getKnownHealth() {
  const h = getState().health ?? {}
  const fieldAt = h._fieldAt ?? {}
  const nowMs   = Date.now()

  // Per-field freshness windows
  const WINDOWS = {
    heartRate:      2  * 3600000,   // 2h  — requires Watch to be worn
    restingHR:      24 * 3600000,   // 24h — HealthKit daily aggregate
    hrv:            2  * 3600000,   // 2h  — requires Watch to be worn
    steps:          4  * 3600000,   // 4h  — iPhone pedometer, updated periodically
    activeCalories: 12 * 3600000,   // 12h
    bloodOxygen:    4  * 3600000,   // 4h
  }

  const result = {}
  for (const [field, windowMs] of Object.entries(WINDOWS)) {
    const value = h[field]
    const ts    = fieldAt[field]
    if (value != null && ts && (nowMs - new Date(ts).getTime()) < windowMs) {
      result[field] = { value, ageMin: Math.round((nowMs - new Date(ts).getTime()) / 60000) }
    }
  }

  // Watch-presence inference: steps arriving but HR/HRV both stale → Watch is off
  const stepsKnown = result.steps != null
  const hrKnown    = result.heartRate != null
  const hrvKnown   = result.hrv != null
  result.watchActive = stepsKnown ? (hrKnown || hrvKnown ? true : false) : null

  return result
}

export function updateMusic(track) {
  if (!track) return
  const playing = track.playing !== undefined ? track.playing : !!(track.title)
  updateState('music', {
    playing,
    title:     track.title  ?? null,
    artist:    track.artist ?? null,
    genre:     track.genre  ?? null,
    energy:    track.energy ?? null,
    source:    track.source ?? null,
    updatedAt: new Date().toISOString(),
  })
}

export function updateWeather(weather) {
  if (!weather || weather.available === false) return
  updateState('weather', {
    temp_C:      weather.temp_C,
    weatherDesc: weather.weatherDesc,
    uvIndex:     weather.uvIndex,
    humidity:    weather.humidity,
    updatedAt:   new Date().toISOString(),
  })
}

export function updateLocation(location) {
  if (!location) return
  updateState('location', {
    area:        location.area ?? location.place ?? null,
    context:     locationContextFromCoords(location.lat, location.lon),
    lastUpdated: new Date().toISOString(),
    ...location,
  })
  logLocationPoint(location)
}

// ── Location history ────────────────────────────────────────────────────────────
// current_state only ever held the LATEST position — no history, so "where was I
// today / how long at LPU" was unanswerable. Log a point whenever he moves ≥250m
// (or the area name changes); dayLedger clusters these into visits.
let _lastLoggedPoint = null
let _ctlLoc = null
import('../config/controls.js').then(m => { _ctlLoc = m }).catch(() => {})
function logLocationPoint(loc) {
  try { if (_ctlLoc && !_ctlLoc.getControl('capture.location')) return } catch {}
  if (loc?.lat == null || loc?.lon == null) return
  try {
    const file = `${JUNIOR_DIR}/location_log.jsonl`
    if (!_lastLoggedPoint) {
      // survive restarts: seed from the file's last line
      try {
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
        _lastLoggedPoint = JSON.parse(lines[lines.length - 1])
      } catch {}
    }
    const moved = !_lastLoggedPoint
      || haversineM(_lastLoggedPoint.lat, _lastLoggedPoint.lon, loc.lat, loc.lon) > 250
      || (loc.area && loc.area !== _lastLoggedPoint.area)
    if (!moved) return
    const entry = {
      ts: new Date().toISOString(),
      lat: +loc.lat.toFixed(5), lon: +loc.lon.toFixed(5),
      area: loc.area ?? null,
      context: locationContextFromCoords(loc.lat, loc.lon),
    }
    fs.appendFileSync(file, JSON.stringify(entry) + '\n')
    _lastLoggedPoint = entry
  } catch {}
}

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = d => d * Math.PI / 180
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1)
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

// Sync world_state location from the freshest device in current_activity.json.
// Called after every /iphone/sensor POST that includes location.
// Picks the device with the most recent lastSeen that has real coordinates.
// Falls back to keeping existing location if no device has fresh data (≤12h).
export function syncLocationFromDevices() {
  let activity
  try {
    activity = JSON.parse(fs.readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
  } catch { return }

  const devices   = activity?.context?.devices ?? {}
  const MAX_AGE   = 12 * 60 * 60 * 1000   // 12 hours
  const now       = Date.now()

  const candidates = Object.values(devices)
    .filter(d => d.location?.lat != null && d.lastSeen)
    .filter(d => now - new Date(d.lastSeen).getTime() < MAX_AGE)
    .sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime())

  if (!candidates.length) return   // no fresh device location — keep existing world_state

  const best = candidates[0]
  const loc  = best.location

  updateState('location', {
    lat:         loc.lat,
    lon:         loc.lon,
    area:        loc.area     ?? null,
    district:    loc.district ?? null,
    available:   true,
    context:     locationContextFromCoords(loc.lat, loc.lon),
    lastUpdated: best.lastSeen,
  })
}

// The USER's home/away from the latest REAL location ping. The device MAP frequently lacks location
// (it lives in mobile_events.jsonl), so deviceLocationContext returns 'unknown' for the real phone and
// greeting/away logic never knew he was home. This reads the freshest GENUINE ping — dropping the
// simulator's San-Francisco ghost pings (>3000km from home) — and resolves home/away against
// home_coords (≤0.3km = home). Returns 'home' | 'away' | 'unknown'.
export function latestUserLocationContext({ maxAgeMs = 6 * 60 * 60 * 1000 } = {}) {
  let home
  try { home = JSON.parse(fs.readFileSync(HOME_COORDS_FILE, 'utf8')) } catch { return 'unknown' }
  if (home?.lat == null || home?.lon == null) return 'unknown'
  try {
    const lines = fs.readFileSync(`${JUNIOR_DIR}/mobile_events.jsonl`, 'utf8').trim().split('\n')
    const now = Date.now()
    for (let i = lines.length - 1; i >= 0; i--) {
      let o; try { o = JSON.parse(lines[i]) } catch { continue }
      const loc = o.location
      if (!loc || loc.lat == null || loc.lon == null) continue
      const ts = new Date(o.ts || o.sampledAt).getTime()
      if (!ts) continue
      if (now - ts > maxAgeMs) return 'unknown'                              // freshest ping is stale
      if (haversineKm(loc.lat, loc.lon, home.lat, home.lon) > 3000) continue // simulator/foreign ghost — skip
      return locationContextFromCoords(loc.lat, loc.lon)
    }
  } catch {}
  return 'unknown'
}

// Recent TRAVEL MODE from real location pings — "is he moving by vehicle vs on foot vs still?" (Manvir:
// driving vs walking changes the whole calculus). Drops the simulator's foreign ghost pings, needs two
// real pings inside a recent window. Returns {mode:'stationary'|'walking'|'vehicle'|'unknown', kmh, area}.
export function movementContext({ windowMs = 12 * 60 * 1000 } = {}) {
  let home = null
  try { home = JSON.parse(fs.readFileSync(HOME_COORDS_FILE, 'utf8')) } catch {}
  try {
    const lines = fs.readFileSync(`${JUNIOR_DIR}/mobile_events.jsonl`, 'utf8').trim().split('\n')
    const now = Date.now()
    const pts = []
    for (let i = lines.length - 1; i >= 0 && pts.length < 6; i--) {
      let o; try { o = JSON.parse(lines[i]) } catch { continue }
      const loc = o.location
      if (!loc || loc.lat == null || loc.lon == null) continue
      const ts = new Date(o.ts || o.sampledAt).getTime()
      if (!ts || now - ts > windowMs) break
      if (home && home.lat != null && haversineKm(loc.lat, loc.lon, home.lat, home.lon) > 3000) continue  // sim/foreign ghost
      pts.push({ lat: loc.lat, lon: loc.lon, ts, area: loc.area })
    }
    if (pts.length < 2) return { mode: 'unknown', kmh: null, area: pts[0]?.area || null }
    const a = pts[0], b = pts[pts.length - 1]
    const km = haversineKm(a.lat, a.lon, b.lat, b.lon)
    const hrs = Math.abs(a.ts - b.ts) / 3600000
    const kmh = hrs > 0 ? km / hrs : 0
    const mode = kmh < 2 ? 'stationary' : kmh < 10 ? 'walking' : 'vehicle'  // <2 absorbs GPS jitter
    return { mode, kmh: Math.round(kmh), area: a.area || null }
  } catch { return { mode: 'unknown', kmh: null, area: null } }
}

export function updateEmails(emailSummary) {
  if (!emailSummary) return
  updateState('emails', { ...emailSummary, updatedAt: new Date().toISOString() })
}

export function recordJuniorSpoke(message, topic, { voiced = false } = {}) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const state  = getState()
  const sameDay = state.junior?.date === today
  const count      = sameDay ? (state.junior?.messagesToday || 0) + 1 : 1
  const spokenCount = voiced ? (sameDay ? (state.junior?.spokenToday || 0) + 1 : 1) : (sameDay ? (state.junior?.spokenToday || 0) : 0)

  // Rolling history of last 20 spoken messages — used to avoid repetition
  const existing = sameDay ? (state.junior?.recentlySpoken ?? []) : []
  const entry = { message: message?.slice(0, 200), topic: topic ?? null, ts: new Date().toISOString() }
  const recentlySpoken = [...existing, entry].slice(-20)

  updateState('junior', {
    date:            today,
    messagesToday:   count,
    spokenToday:     spokenCount,
    budgetRemaining: Math.max(0, 15 - spokenCount),
    lastSpokenAt:    voiced ? new Date().toISOString() : (state.junior?.lastSpokenAt ?? null),
    lastMessage:     message?.slice(0, 200),
    lastTopic:       topic,
    recentlySpoken,
  })
}

export function updateBaseline(model) {
  updateState('behavioralBaseline', {
    avgHRV:           model.health?.avgHRV,
    avgRestingHR:     model.health?.avgRestingHR,
    avgDailySteps:    model.health?.avgDailySteps,
    peakFocusHours:   model.work?.peakFocusHours,
    typicalSleepTime: model.sleep?.typicalSleepTime,
  })
}
