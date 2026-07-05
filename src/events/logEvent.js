import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const JUNIOR_DIR    = path.join(homedir(), '.junior')
const EVENTS_DIR    = path.join(JUNIOR_DIR, 'events')
const WEATHER_CACHE = path.join(JUNIOR_DIR, 'weather_cache.json')

function ensureEventsDir() {
  if (!fs.existsSync(EVENTS_DIR)) fs.mkdirSync(EVENTS_DIR, { recursive: true })
}

function isoWeekNumber(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  return Math.ceil((((d - yearStart) / 86400000) + 1) / 7)
}

function buildTimeContext() {
  const now = new Date()
  const h = now.getHours()
  const timeOfDay = h >= 5 && h < 12 ? 'morning'
    : h >= 12 && h < 18 ? 'afternoon'
    : h >= 18 && h < 22 ? 'evening'
    : 'night'
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
  return {
    timeOfDay,
    dayOfWeek: days[now.getDay()],
    hour: h,
    isWeekend: now.getDay() === 0 || now.getDay() === 6,
    weekNumber: isoWeekNumber(now),
  }
}

async function getWeather() {
  try {
    if (fs.existsSync(WEATHER_CACHE)) {
      const cache = JSON.parse(fs.readFileSync(WEATHER_CACHE, 'utf8'))
      const age = Date.now() - new Date(cache.fetchedAt).getTime()
      if (age < 30 * 60 * 1000) return cache
    }
  } catch {}

  try {
    // Use actual GPS lat/lon from current_state; skip if not available
    let lat, lon
    try {
      const state = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'current_state.json'), 'utf8'))
      if (state.location?.lat && state.location?.lon) { lat = state.location.lat; lon = state.location.lon }
    } catch {}
    if (!lat || !lon) return { available: false }

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,uv_index&timezone=Asia/Kolkata&forecast_days=1`
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return { available: false }
    const json = await res.json()
    const cur = json.current
    if (!cur) return { available: false }
    const wmoDesc = (c) => c === 0 ? 'Clear sky' : c <= 3 ? 'Partly cloudy' : c <= 9 ? 'Foggy' : c <= 29 ? 'Rain' : c <= 67 ? 'Rain' : c <= 82 ? 'Showers' : c <= 99 ? 'Thunderstorm' : 'Cloudy'
    const weather = {
      temp_C:       Math.round(cur.temperature_2m * 10) / 10,
      feelsLike_C:  Math.round(cur.apparent_temperature * 10) / 10,
      weatherDesc:  wmoDesc(cur.weather_code),
      humidity:     cur.relative_humidity_2m,
      uvIndex:      cur.uv_index,
      fetchedAt:    new Date().toISOString(),
    }
    try { fs.writeFileSync(WEATHER_CACHE, JSON.stringify(weather, null, 2)) } catch {}
    import('../state/currentState.js').then(({ updateWeather }) => updateWeather(weather)).catch(() => {})
    return weather
  } catch {
    return { available: false }
  }
}

export async function logEvent(domain, eventName, data, source) {
  const now     = new Date()
  const dateStr = now.toISOString().split('T')[0]
  const timeCtx = buildTimeContext()
  const weather = await getWeather()

  const event = {
    ts:      now.toISOString(),
    domain,
    event:   eventName,
    source,
    data,
    context: { ...timeCtx, weather },
  }

  ensureEventsDir()
  fs.appendFileSync(path.join(EVENTS_DIR, `${dateStr}.jsonl`), JSON.stringify(event) + '\n')
  return event
}

function readDayFile(dateStr) {
  try {
    return fs.readFileSync(path.join(EVENTS_DIR, `${dateStr}.jsonl`), 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

function dateStrOffset(daysAgo) {
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  return d.toISOString().split('T')[0]
}

export function getTodayEvents(domain = null) {
  const today = new Date().toISOString().split('T')[0]
  const events = readDayFile(today)
  return domain ? events.filter(e => e.domain === domain) : events
}

export function getRecentEvents(days = 7, domain = null) {
  const all = []
  for (let i = 0; i < days; i++) all.push(...readDayFile(dateStrOffset(i)))
  all.sort((a, b) => a.ts.localeCompare(b.ts))
  return domain ? all.filter(e => e.domain === domain) : all
}

export function getEventStats(days = 7) {
  const events = getRecentEvents(days)
  const byDomain = {}, bySource = {}
  for (const e of events) {
    byDomain[e.domain]  = (byDomain[e.domain]  || 0) + 1
    bySource[e.source]  = (bySource[e.source]   || 0) + 1
  }
  return {
    totalEvents: events.length,
    byDomain,
    bySource,
    firstEvent: events[0]?.ts ?? null,
    lastEvent:  events[events.length - 1]?.ts ?? null,
  }
}
