import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { getTodayEvents } from '../events/logEvent.js'
import { loadBehavioralModel } from '../memory/behavioral/schema.js'
import { getWorking } from '../memory/workingMemory.js'
import { callLLM } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'

const JUNIOR_DIR    = path.join(homedir(), '.junior')
const WEATHER_CACHE = path.join(JUNIOR_DIR, 'weather_cache.json')
const ACTIVITY_FILE = path.join(JUNIOR_DIR, 'mac_activity.json')

export function readWeather() {
  try {
    const w = JSON.parse(fs.readFileSync(WEATHER_CACHE, 'utf8'))
    const ageMin = (Date.now() - new Date(w.fetchedAt).getTime()) / 60000
    return ageMin < 60 ? w : null
  } catch { return null }
}

export function getTodayFocusMinutes() {
  try {
    const today = new Date().toISOString().split('T')[0]
    const cutoff = new Date(today + 'T00:00:00').getTime()
    const sessions = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    return sessions
      .filter(s => new Date(s.start).getTime() >= cutoff && /Code|cursor|Xcode|Terminal|vim|nvim/i.test(s.app))
      .reduce((sum, s) => sum + (s.duration_sec ?? 0), 0) / 60
  } catch { return 0 }
}

export function getContinuousFocusMinutes() {
  try {
    const now = Date.now()
    const sessions = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    const recent = sessions
      .filter(s =>
        new Date(s.start).getTime() > now - 120 * 60000 &&
        /Code|cursor|Xcode|Terminal|vim|nvim/i.test(s.app)
      )
      .sort((a, b) => new Date(a.start) - new Date(b.start))
    if (!recent.length) return 0
    let startMs = new Date(recent[0].start).getTime()
    let prevEnd = startMs + (recent[0].duration_sec ?? 0) * 1000
    for (let i = 1; i < recent.length; i++) {
      const s = new Date(recent[i].start).getTime()
      if (s - prevEnd > 10 * 60000) startMs = s
      prevEnd = s + (recent[i].duration_sec ?? 0) * 1000
    }
    return (now - startMs) / 60000
  } catch { return 0 }
}

export function getDeskHoursToday() {
  try {
    const today = new Date().toISOString().split('T')[0]
    const cutoff = new Date(today + 'T00:00:00').getTime()
    const sessions = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    const secs = sessions
      .filter(s => new Date(s.start).getTime() >= cutoff)
      .reduce((sum, s) => sum + Math.min(s.duration_sec ?? 0, 3600), 0) // cap per session at 1h to avoid stale open sessions
    return Math.round(secs / 360) / 10  // 1 decimal
  } catch { return null }
}

export function timeOfDay() {
  const h = new Date().getHours()
  return h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 18 ? 'afternoon' : h >= 18 && h < 22 ? 'evening' : 'night'
}

export async function buildRecommendation(trigger, context) {
  const now    = new Date()
  const h      = now.getHours()
  const model  = loadBehavioralModel()
  const working = getWorking()

  // Pre-compute explicit values the LLM must use — never let it invent numbers
  const weather    = context?.weather ?? readWeather()
  const tempC      = weather?.temp_C != null ? Math.round(weather.temp_C) : null
  const focusMin   = Math.round(getTodayFocusMinutes())
  const deskHours  = context?.deskHours ?? getDeskHoursToday()
  const peakHours  = model?.work?.peakFocusHours ?? []
  const peakEnd    = peakHours.length ? Math.max(...peakHours) + 1 : null
  const peakAlreadyPassed = peakEnd != null && h >= peakEnd
  const daysSinceWorkout  = context?.daysSince ?? null
  const timeStr    = `${h}:${String(now.getMinutes()).padStart(2,'0')}`

  const facts = {
    trigger,
    currentTime:       timeStr,
    timeOfDay:         timeOfDay(),
    tempC,             // use THIS — null if unknown
    deskHoursToday:    deskHours,
    focusMinutesToday: focusMin,
    peakFocusHours:    peakHours,
    peakAlreadyPassed, // if true: peak window is OVER — do NOT say "still time"
    daysSinceWorkout,
    lastSleep:         context?.lastSleep ?? null,
    music:             context?.music ?? null,
    hrv:               context?.health?.hrv ?? null,
    restingHR:         context?.health?.restingHR ?? null,
    steps:             context?.health?.steps ?? null,
    behavioralNotes: model ? {
      typicalSleepTime: model.sleep?.typicalSleepTime,
      avgHRV:           model.health?.avgHRV,
      avgRestingHR:     model.health?.avgRestingHR,
    } : null,
    recentFocus: working?.currentFocus,
  }

  const system = `You are Junior — Manvir's personal AI. Generate ONE direct recommendation.

STRICT RULES:
1. Use ONLY the numbers from the JSON below. Never invent or approximate figures.
2. If peakAlreadyPassed is true → never say "still time" or reference the peak window as current.
3. If a value is null → don't mention that metric at all.
4. 1-2 sentences max. No "Consider", no "I notice", no "Hey". Never start with "I".
5. Be specific: use the actual tempC, deskHoursToday, daysSinceWorkout — not generic phrases.
6. If nothing actionable to say based on this data → return null.

Return ONLY valid JSON: { "message": string|null, "priority": "high"|"normal"|"low", "category": "health"|"focus"|"music"|"workout"|"sleep"|"life" }`

  try {
    const resp = await callLLM(
      [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(facts, null, 2) }],
      null,
      MODELS.GEMMA,
      0.3
    )
    const raw   = (resp.content ?? '').trim()
    const match = raw.match(/\{[\s\S]*?\}/)
    if (!match) return null
    const result = JSON.parse(match[0])
    if (!result.message) return null
    return {
      message:  result.message,
      priority: result.priority ?? 'normal',
      category: result.category ?? 'life',
      trigger,
      ts: now.toISOString(),
    }
  } catch (err) {
    console.error('[recs] engine error:', err.message)
    return null
  }
}
