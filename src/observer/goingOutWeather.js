// Weather check before going out — deterministic, event-driven (Manvir: "no weather check when
// going out — that's too bad"). The old hydration/weather check-loops were removed in the
// proactive consolidation and never replaced; this is the replacement for the going-out case.
//
// Trigger: a calendar event starts within 30–90 minutes → read the live weather cache →
// nudge ONLY when the weather actually matters (heat ≥38°C feels-like, rain/storm, UV ≥9).
// One nudge per event, ever (state file). Silent otherwise.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { getUpcomingEvents } from './batteryWatcher.js'

const STATE = path.join(homedir(), '.junior', 'weather_nudge_state.json')
const CACHE = path.join(homedir(), '.junior', 'weather_cache.json')

function loadState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} } }
function saveState(s) { try { fs.writeFileSync(STATE, JSON.stringify(s)) } catch {} }

export async function checkGoingOutWeather(deliver) {
  let weather
  try {
    weather = JSON.parse(fs.readFileSync(CACHE, 'utf8'))
    if (Date.now() - new Date(weather.fetchedAt).getTime() > 2 * 3600000) return null   // stale cache
  } catch { return null }

  const events = getUpcomingEvents(2)
  if (!events.length) return null

  const state = loadState()
  for (const ev of events) {
    const startMs = new Date(ev.date).getTime()
    if (!startMs) continue
    const minsAway = Math.round((startMs - Date.now()) / 60000)
    if (minsAway < 30 || minsAway > 90) continue
    const key = `${ev.title}|${ev.date}`.slice(0, 80)
    if (state[key]) continue

    const feels = weather.feelsLike_C ?? weather.temp_C
    const desc = String(weather.weatherDesc || '').toLowerCase()
    const bits = []
    if (/rain|storm|drizzle|shower|thunder/.test(desc)) bits.push(`${weather.weatherDesc} expected — take an umbrella`)
    if (feels >= 38) bits.push(`it feels like ${Math.round(feels)}°C out — carry water`)
    else if (feels >= 34 && weather.uvIndex >= 8) bits.push(`${Math.round(feels)}°C with harsh sun (UV ${Math.round(weather.uvIndex)}) — cover up, carry water`)
    if (!bits.length) continue   // pleasant weather = say nothing

    state[key] = Date.now()
    saveState(state)
    const msg = `"${ev.title}" in ${minsAway} minutes — ${bits.join('; ')}.`
    await deliver(msg, { topic: 'weather', title: 'Junior · heads up' })
    console.log(`[goingOut] weather nudge: ${msg}`)
    return msg
  }
  // prune old entries (events long past)
  for (const k of Object.keys(state)) if (Date.now() - state[k] > 7 * 86400000) delete state[k]
  saveState(state)
  return null
}

// Heat hydration — deterministic and BOUNDED (the June version fired on every tick and became
// spam; this one: feels-like ≥ 39°C, max twice a day, ≥3h apart, daytime only — enforced by the
// scheduler's hour guard).
export async function checkHeatHydration(deliver) {
  let weather
  try {
    weather = JSON.parse(fs.readFileSync(CACHE, 'utf8'))
    if (Date.now() - new Date(weather.fetchedAt).getTime() > 2 * 3600000) return null
  } catch { return null }

  const feels = weather.feelsLike_C ?? weather.temp_C
  if (feels < 39) return null

  const state = loadState()
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const h = state.hydration ?? {}
  if (h.day === today && (h.count ?? 0) >= 2) return null
  if (h.lastAt && Date.now() - h.lastAt < 3 * 3600000) return null

  state.hydration = { day: today, count: (h.day === today ? (h.count ?? 0) : 0) + 1, lastAt: Date.now() }
  saveState(state)
  const msg = `It feels like ${Math.round(feels)}°C right now — have some water.`
  await deliver(msg, { topic: 'hydration', title: 'Junior' })
  console.log(`[goingOut] hydration nudge (${Math.round(feels)}°C feels-like)`)
  return msg
}
