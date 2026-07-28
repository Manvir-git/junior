import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const JUNIOR_DIR    = path.join(homedir(), '.junior')
const EVENTS_FILE   = path.join(JUNIOR_DIR, 'mobile_events.jsonl')
const PLACES_FILE   = path.join(JUNIOR_DIR, 'known_places.json')
// Runtime PII (wake/sleep/location routine) belongs in ~/.junior, NEVER in the git-tracked repo —
// the old repo-relative path was committing his daily routine to git (audit #5, privacy).
const SCHEDULE_FILE = path.join(homedir(), '.junior', 'memory', 'facts', 'schedule.json')
const DAYS = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday']

// ── Parse a [mobile] message from Telegram ────────────────────────────────────
// Handles two formats:
//   [mobile] ping lat:X lng:Y place:Name battery:N charging:true   ← Scriptable
//   [mobile] focus:work  /  [mobile] wake  /  [mobile] sleep        ← manual shortcuts

export function parseMobileMessage(body) {
  const parts = body.trim().split(/\s+/)
  const event = parts[0]

  if (event === 'ping') {
    const kv = {}
    for (const p of parts.slice(1)) {
      const i = p.indexOf(':')
      if (i < 0) continue
      kv[p.slice(0, i)] = p.slice(i + 1)
    }
    return {
      event: 'ping',
      lat:      parseFloat(kv.lat)      || null,
      lng:      parseFloat(kv.lng)      || null,
      place:    kv.place?.replace(/_/g, ' ') || null,
      battery:  parseInt(kv.battery)    || null,
      charging: kv.charging === 'true',
    }
  }

  // event:value or just event
  const colon = event.indexOf(':')
  if (colon >= 0) {
    return { event: event.slice(0, colon), value: event.slice(colon + 1) }
  }
  return { event }
}

// ── Record & dispatch ─────────────────────────────────────────────────────────

export function recordMobileEvent(parsed) {
  const entry = { ts: new Date().toISOString(), ...parsed }
  fs.appendFileSync(EVENTS_FILE, JSON.stringify(entry) + '\n')
  console.log(`[mobile] ${entry.event}${entry.place ? ' @ ' + entry.place : ''}${entry.battery != null ? ' 🔋' + entry.battery + '%' : ''}`)

  if (entry.event === 'ping') {
    learnPlaces(entry)
    updateRoutineFromPings()
  } else {
    updateRoutineFromEvents()
  }
  return entry
}

// ── Shape normalizer ─────────────────────────────────────────────────────────
// The live phone app posts `{type:'sensor', location:{lat,lon,area,district}, ts}` (server.js
// /iphone/sensor), while every learner here filters for the LEGACY shortcut shape
// `{event:'ping', lat, lng, place}`. That mismatch meant 18k+ live GPS events matched nothing:
// known_places was never learned and location routine had zero input. Normalize both shapes.
export function toPing(e) {
  if (!e) return null
  if (e.event === 'ping' && e.lat != null && e.lng != null) return e
  if (e.type === 'sensor' && e.location?.lat != null && e.location?.lon != null) {
    return {
      event: 'ping',
      lat:      e.location.lat,
      lng:      e.location.lon,
      place:    e.location.area ?? null,
      battery:  e.battery?.level != null ? Math.round(e.battery.level * 100) : null,
      charging: e.battery?.charging ?? false,
      ts:       e.ts ?? e.sampledAt,
    }
  }
  return null
}

// Called from the live sensor ingest (server.js /iphone/sensor) so place-learning runs on the
// stream that actually flows — recordMobileEvent only fires for legacy shortcut messages.
export function ingestSensorLocation(entry) {
  const ping = toPing(entry)
  if (!ping) return
  try {
    learnPlaces(ping)
    updateRoutineFromPings()
  } catch {}
}

// One-shot catch-up over the historical stream (the GPS points collected while the schema
// mismatch had place-learning at zero input). Safe to re-run; counts just accumulate.
export function backfillPlaces(days = 60) {
  const pings = readMobileEvents(days).map(toPing).filter(Boolean)
  for (const p of pings) { try { learnPlaces(p) } catch {} }
  try { updateRoutineFromPings() } catch {}
  return pings.length
}

// ── Read events ───────────────────────────────────────────────────────────────

export function readMobileEvents(days = 30) {
  try {
    const cutoff = Date.now() - days * 86400000
    return fs.readFileSync(EVENTS_FILE, 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)
  } catch { return [] }
}

export function getLastPing() {
  try {
    const lines = fs.readFileSync(EVENTS_FILE, 'utf8').trim().split('\n').filter(Boolean).reverse()
    for (const line of lines) {
      try {
        const p = toPing(JSON.parse(line))
        if (p) return p
      } catch {}
    }
  } catch {}
  return null
}

export function getTodayEvents() {
  const today = new Date().toISOString().split('T')[0]
  return readMobileEvents(1).filter(e => e.ts.startsWith(today))
}

// ── Place learning ────────────────────────────────────────────────────────────
// Groups pings by place name + coordinate cluster, infers "home" from night patterns

function loadPlaces() {
  try { return JSON.parse(fs.readFileSync(PLACES_FILE, 'utf8')) } catch { return {} }
}
function savePlaces(p) { fs.writeFileSync(PLACES_FILE, JSON.stringify(p, null, 2)) }

function coordKey(lat, lng) {
  // 3 decimal places ≈ 111m grid — enough to distinguish home vs cafe
  return `${lat?.toFixed(3)}_${lng?.toFixed(3)}`
}

function learnPlaces(ping) {
  if (!ping.lat || !ping.lng) return
  const places = loadPlaces()
  const key = coordKey(ping.lat, ping.lng)

  if (!places[key]) {
    places[key] = { lat: ping.lat, lng: ping.lng, name: ping.place, label: null, pings: 0, nightPings: 0 }
  }
  places[key].pings++
  places[key].name = ping.place || places[key].name // update with latest geocoded name

  // Night ping (11pm–7am) is strong signal for "home"
  const h = new Date(ping.ts).getHours()
  if (h >= 23 || h < 7) places[key].nightPings++

  // Auto-label home: most frequent night location with ≥5 night pings
  const candidates = Object.values(places).filter(p => p.nightPings >= 5)
  if (candidates.length) {
    const homeCandidate = candidates.sort((a, b) => b.nightPings - a.nightPings)[0]
    // Clear old home labels, set new one
    for (const p of Object.values(places)) if (p.label === 'home') p.label = null
    const homeKey = coordKey(homeCandidate.lat, homeCandidate.lng)
    places[homeKey].label = 'home'
  }

  savePlaces(places)
}

export function getCurrentPlace() {
  const last = getLastPing()
  if (!last?.lat) return null
  const places = loadPlaces()
  const key = coordKey(last.lat, last.lng)
  const p = places[key]
  return {
    name:    p?.label || p?.name || last.place || 'unknown',
    label:   p?.label || null,
    lat:     last.lat,
    lng:     last.lng,
    battery: last.battery,
    charging: last.charging,
    ts:      last.ts,
    stale:   (Date.now() - new Date(last.ts).getTime()) > 90 * 60 * 1000, // >90 min old
  }
}

export function getKnownPlaces() {
  const places = loadPlaces()
  return Object.values(places)
    .filter(p => p.pings >= 3)
    .sort((a, b) => b.pings - a.pings)
    .map(p => ({ name: p.label || p.name, label: p.label, pings: p.pings }))
}

// ── Routine learning ──────────────────────────────────────────────────────────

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

function updateRoutineFromPings() {
  const pings = readMobileEvents(60).map(toPing).filter(Boolean)
  if (pings.length < 20) return // not enough data yet

  const places = loadPlaces()
  const homeKey = Object.keys(places).find(k => places[k].label === 'home')

  const typical = {}

  if (homeKey) {
    // Wake: first ping NOT at home after 5am (battery usually jumps when you start moving)
    // Simple proxy: first ping at home but after 6am, assume that's around wake time
    const wakeTimes = []
    const byDay = {}
    for (const p of pings) {
      const d = new Date(p.ts)
      const day = d.toISOString().split('T')[0]
      if (!byDay[day]) byDay[day] = []
      byDay[day].push(p)
    }
    for (const dayPings of Object.values(byDay)) {
      const sorted = dayPings.sort((a, b) => new Date(a.ts) - new Date(b.ts))
      // first ping after 5am = approximate wake time
      const firstMorning = sorted.find(p => new Date(p.ts).getHours() >= 5 && new Date(p.ts).getHours() < 11)
      if (firstMorning) {
        const d = new Date(firstMorning.ts)
        wakeTimes.push(d.getHours() * 60 + d.getMinutes())
      }
    }
    if (wakeTimes.length >= 5) typical.wake = minutesToTime(circularAvg(wakeTimes))

    // Sleep: last ping after 9pm
    const sleepTimes = []
    for (const dayPings of Object.values(byDay)) {
      const sorted = dayPings.sort((a, b) => new Date(b.ts) - new Date(a.ts))
      const lastNight = sorted.find(p => new Date(p.ts).getHours() >= 21)
      if (lastNight) {
        const d = new Date(lastNight.ts)
        sleepTimes.push(d.getHours() * 60 + d.getMinutes())
      }
    }
    if (sleepTimes.length >= 5) typical.sleep = minutesToTime(circularAvg(sleepTimes))
  }

  // Place visit patterns — when does Manvir usually go to each known place?
  for (const [key, place] of Object.entries(places)) {
    if (place.pings < 5 || place.label === 'home') continue
    const visitTimes = pings
      .filter(p => coordKey(p.lat, p.lng) === key)
      .map(p => { const d = new Date(p.ts); return d.getHours() * 60 + d.getMinutes() })
    if (visitTimes.length >= 5) {
      const label = place.label || place.name?.split(',')[0] || 'place'
      typical[`visit_${label.toLowerCase().replace(/\s+/g, '_')}`] = minutesToTime(circularAvg(visitTimes))
    }
  }

  try {
    const schedule = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'))
    schedule.routine = {
      typical,
      data_points: pings.length,
      home: places[Object.keys(places).find(k => places[k].label === 'home')]?.name || null,
      last_updated: new Date().toISOString(),
    }
    writeJsonAtomic(SCHEDULE_FILE, schedule)
  } catch {}
}

function updateRoutineFromEvents() {
  // For manual events (focus:work, wake, sleep) — update schedule.json
  const events = readMobileEvents(60).filter(e => e.event !== 'ping')
  if (!events.length) return
  const buckets = {}
  for (const e of events) {
    const key = e.value ? `${e.event}_${e.value}` : e.event
    const minutes = new Date(e.ts).getHours() * 60 + new Date(e.ts).getMinutes()
    if (!buckets[key]) buckets[key] = []
    buckets[key].push(minutes)
  }
  const typical = {}
  for (const [key, times] of Object.entries(buckets)) {
    if (times.length >= 3) typical[key] = minutesToTime(circularAvg(times))
  }
  try {
    const schedule = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'))
    if (!schedule.routine) schedule.routine = {}
    schedule.routine.typical = { ...schedule.routine.typical, ...typical }
    schedule.routine.last_updated = new Date().toISOString()
    writeJsonAtomic(SCHEDULE_FILE, schedule)
  } catch {}
}

export function getRoutine() {
  try {
    const s = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'))
    return s.routine || null
  } catch { return null }
}

// ── Setup instructions (Scriptable approach) ──────────────────────────────────

export function getShortcutInstructions(chatId, botToken) {
  const script = `// Junior Tracker — paste this into the Scriptable app
// One script replaces all location automations

const BOT_TOKEN = "${botToken}"
const CHAT_ID = "${chatId}"

// Get location (100m accuracy to save battery)
Location.setAccuracyToHundredMeters()
const loc = await Location.current()
const geo = await Location.reverseGeocode(loc.latitude, loc.longitude)
const place = [geo[0]?.subLocality, geo[0]?.locality]
  .filter(Boolean).join(', ')
  .replace(/\\s+/g, '_') || 'unknown'

const battery  = Math.round(Device.batteryLevel() * 100)
const charging = Device.isCharging()

const text = \`[mobile] ping lat:\${loc.latitude.toFixed(4)} lng:\${loc.longitude.toFixed(4)} place:\${place} battery:\${battery} charging:\${charging}\`

const req = new Request(\`https://api.telegram.org/bot\${BOT_TOKEN}/sendMessage\`)
req.method = "POST"
req.headers = {"Content-Type": "application/json"}
req.body = JSON.stringify({chat_id: CHAT_ID, text})
await req.loadString()`

  return [
    `📱 *Junior Mobile Tracking Setup*`,
    ``,
    `Uses *Scriptable* (free) — one script, one automation, tracks everything.`,
    ``,
    `*Step 1:* Install Scriptable from App Store`,
    `*Step 2:* Open Scriptable → + → paste this script → name it "Junior Tracker"`,
    ``,
    '```',
    script,
    '```',
    ``,
    `*Step 3:* iOS Shortcuts → Automation → + → Personal Automation`,
    `→ Trigger: *Time of Day* → Every 1 hour, repeat`,
    `→ Action: *Run Scriptable Script* → "Junior Tracker"`,
    `→ Turn off "Ask Before Running"`,
    ``,
    `*That's it.* Junior will track your location, battery, and movement every hour.`,
    `After ~7 days Junior will know your home, usual wake/sleep times, and places you visit.`,
    ``,
    `*Optional extras* (Shortcuts, just 2):`,
    `• Focus mode on → send \`[mobile] focus:work\``,
    `• Focus mode off → send \`[mobile] focus:off\``,
  ].join('\n')
}
