import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { getTodayEvents } from '../events/logEvent.js'
import { getCurrentState } from '../observer/routineObserver.js'
import { loadBehavioralModel } from '../memory/behavioral/schema.js'
import { getWorking } from '../memory/workingMemory.js'
import {
  buildRecommendation,
  readWeather,
  getTodayFocusMinutes,
  getContinuousFocusMinutes,
  getDeskHoursToday,
  timeOfDay,
} from './engine.js'

const JUNIOR_DIR       = path.join(homedir(), '.junior')
const REGISTRY_FILE    = path.join(JUNIOR_DIR, 'song_registry.json')
const MOOD_INDEX_FILE  = path.join(JUNIOR_DIR, 'mood_index.json')
const ACTIVITY_FILE    = path.join(JUNIOR_DIR, 'mac_activity.json')
const SYNTH_DIR        = path.join(JUNIOR_DIR, 'synthesis', 'daily')
const PERMISSIONS_FILE = path.join(JUNIOR_DIR, 'permissions.json')

function allowed(key) {
  try {
    const p = JSON.parse(fs.readFileSync(PERMISSIONS_FILE, 'utf8'))
    return p[key] !== false
  } catch { return true }
}

function getDeskHours(lookbackH = 4) {
  try {
    const cutoff = Date.now() - lookbackH * 3600000
    const sessions = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    const secs = sessions
      .filter(s => new Date(s.start).getTime() > cutoff)
      .reduce((sum, s) => sum + (s.duration_sec ?? 0), 0)
    return Math.round(secs / 3600 * 10) / 10
  } catch { return null }
}

function minutesSince(isoStr) {
  if (!isoStr) return Infinity
  return (Date.now() - new Date(isoStr).getTime()) / 60000
}

function getSongMoods(song, artist) {
  try {
    const idx = JSON.parse(fs.readFileSync(MOOD_INDEX_FILE, 'utf8'))
    const normalize = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const key = normalize(song + artist)
    for (const [bucket, entries] of Object.entries(idx)) {
      if (bucket.startsWith('_')) continue
      if ((entries ?? []).some(e => normalize(e.song + e.artist) === key)) return [bucket]
    }
  } catch {}
  return []
}

// ── Hydration ─────────────────────────────────────────────────────────────────

export async function checkHydration() {
  if (!allowed('hydrationChecks')) return null
  const h = new Date().getHours()
  if (h < 7 || h > 22) return null

  const weather = readWeather()
  const isHot = (weather?.temp_C ?? 0) > 35

  const allToday = getTodayEvents()
  const recentWorkout = allToday.some(
    e => e.domain === 'workout' && minutesSince(e.ts) < 30
  )

  if (!isHot && !recentWorkout) return null

  const hydrationLogs = allToday.filter(
    e => e.event === 'hydration' || e.data?.type === 'water'
  )
  const lastHydrationTs = hydrationLogs.length ? hydrationLogs[hydrationLogs.length - 1].ts : null
  const minSinceWater = minutesSince(lastHydrationTs)

  if (!recentWorkout && minSinceWater < 120) return null

  const context = await getCurrentState()
  const deskHours = getDeskHoursToday()
  const trigger = recentWorkout ? 'post_workout_hydration' : 'hot_weather_hydration'
  return buildRecommendation(trigger, { ...context, weather, deskHours })
}

// ── Focus session ─────────────────────────────────────────────────────────────

export async function checkFocusSession() {
  if (!allowed('focusChecks')) return null
  const h = new Date().getHours()
  const model = loadBehavioralModel()
  const peakHours = model?.work?.peakFocusHours ?? []
  const peakEnd = peakHours.length ? Math.max(...peakHours) + 1 : null
  const peakAlreadyPassed = peakEnd != null && h >= peakEnd
  const isInPeak = peakHours.includes(h)

  if (!isInPeak && (h >= 5 && h < 8)) return null

  const continuousMin = getContinuousFocusMinutes()
  const context = await getCurrentState()

  // Long session break — valid any time, not a "peak opportunity" message
  if (continuousMin >= 90) {
    return buildRecommendation('long_focus_session', {
      ...context,
      continuousFocusMin: Math.round(continuousMin),
    })
  }

  // Peak opportunity — only fire DURING peak, not after it's passed
  if (!isInPeak || peakAlreadyPassed) return null

  const focusMinutes = Math.round(getTodayFocusMinutes())
  if (focusMinutes >= 60) return null

  const recentFocusFeedback = getTodayEvents('mood').filter(
    e => e.event === 'recommendation_feedback' &&
      e.data?.category === 'focus' &&
      minutesSince(e.ts) < 120
  )
  if (recentFocusFeedback.length) return null

  return buildRecommendation('peak_focus_opportunity', { ...context, focusMinutes })
}

// ── Workout suggestion ────────────────────────────────────────────────────────

export async function checkWorkoutSuggestion() {
  if (!allowed('workoutChecks')) return null
  const context = await getCurrentState()
  const model = loadBehavioralModel()
  const weather = readWeather()

  const { getLatestHealthSnapshot } = await import('../health/healthReader.js')
  const snap = await getLatestHealthSnapshot()
  const latestHRV = snap?.latestHRV ?? null
  const avgHRV = model?.health?.avgHRV ?? null
  const sleepMin = context.lastSleep?.durationMinutes ?? null

  // Recovery signals: fire regardless of time
  if (latestHRV && avgHRV && latestHRV < avgHRV * 0.7) {
    return buildRecommendation('low_hrv_recovery', { ...context, latestHRV, avgHRV, weather })
  }
  if (sleepMin && sleepMin < 300) {
    return buildRecommendation('short_sleep_recovery', { ...context, sleepMin, weather })
  }

  const h = new Date().getHours()
  if (h < 14 || h > 22) return null

  const lastWorkoutDate = context.lastWorkout?.start?.split('T')[0] ?? null
  if (!lastWorkoutDate) return null

  const daysSince = Math.floor((Date.now() - new Date(lastWorkoutDate).getTime()) / 86400000)
  if (daysSince <= 2) return null

  const badWeather = weather && (weather.temp_C > 38 || (weather.weatherDesc ?? '').toLowerCase().includes('rain'))
  if (badWeather) return null

  const deskHours = getDeskHoursToday()
  return buildRecommendation('workout_overdue', { ...context, daysSince, weather, deskHours })
}

// ── Sleep signal ──────────────────────────────────────────────────────────────

export async function checkSleepSignal() {
  if (!allowed('sleepChecks')) return null
  const context = await getCurrentState()
  const model = loadBehavioralModel()
  const now = new Date()
  const h = now.getHours()
  const tod = timeOfDay()

  // Morning: short sleep warning
  if (tod === 'morning' && context.lastSleep?.durationMinutes) {
    if (context.lastSleep.durationMinutes < 360) {
      const sleptH = (context.lastSleep.durationMinutes / 60).toFixed(1)
      return buildRecommendation('short_sleep_morning', { ...context, sleptH })
    }
  }

  // Night: past typical sleep time
  const typicalSleepTime = model?.sleep?.typicalSleepTime
  if (!typicalSleepTime) return null
  if (h >= 6 && h < 21) return null  // only evening/night

  const [sh, sm] = typicalSleepTime.split(':').map(Number)
  const nowMin = h * 60 + now.getMinutes()
  const sleepMin = sh * 60 + sm

  // Normalize past midnight
  const nowNorm   = h < 6 ? nowMin + 1440 : nowMin
  const sleepNorm = sh < 6 ? sleepMin + 1440 : sleepMin

  if (nowNorm < sleepNorm + 60) return null

  const sleepEvents = getTodayEvents('sleep')
  if (sleepEvents.length) return null

  return buildRecommendation('past_sleep_time', { ...context, typicalSleepTime })
}

// ── Music mood ────────────────────────────────────────────────────────────────

export async function checkMusicMood() {
  if (!allowed('musicQueue')) return null
  const context = await getCurrentState()
  const h = new Date().getHours()

  // Only fire when music is actually playing right now
  if (!context.music) return null

  // Don't fire late at night / early morning
  if (h >= 1 && h < 7) return null


  // Music is playing — check for melancholic mood
  const match = context.music.match(/^(.+?) by (.+)$/)
  if (!match) return null
  const [, song, artist] = match

  const moods = getSongMoods(song, artist)
  const isMelancholic = moods.some(m => ['sad', 'melancholic', 'heartbreak', 'emotional', 'breakup'].includes(m))
  if (!isMelancholic) return null

  // Require 3+ melancholic songs in last 50min (pattern, not one song)
  const cutoff = Date.now() - 50 * 60000
  try {
    const idx = JSON.parse(fs.readFileSync(MOOD_INDEX_FILE, 'utf8'))
    const normalize = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const melancholicKeys = new Set()
    for (const [bucket, entries] of Object.entries(idx)) {
      if (!['sad', 'melancholic', 'heartbreak', 'emotional', 'breakup'].includes(bucket)) continue
      for (const e of (entries ?? [])) melancholicKeys.add(normalize(e.song + e.artist))
    }
    if (!melancholicKeys.size) return null

    const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'))
    const sadCount = registry
      .filter(s => melancholicKeys.has(normalize(s.song + s.artist)))
      .flatMap(s => (s.plays ?? []))
      .filter(p => new Date(p.date).getTime() > cutoff)
      .length

    if (sadCount < 3) return null
  } catch { return null }

  return buildRecommendation('extended_sad_music', context)
}

// ── Recovery signal ───────────────────────────────────────────────────────────
// Reads health_snapshot.json (written by JuniorHealth shortcut) and fires
// when HRV is suppressed or resting HR is elevated vs behavioral baseline.

export async function checkRecovery() {
  if (!allowed('healthChecks')) return null
  const model = loadBehavioralModel()
  const context = await getCurrentState()

  let snap = null
  try {
    const { getLatestIphoneSnapshot } = await import('../integrations/iphoneLog.js')
    const iphoneSnap = await getLatestIphoneSnapshot()
    snap = iphoneSnap?.healthSnap ?? null
  } catch { return null }

  if (!snap) return null

  const { hrv, restingHR } = snap
  const avgHRV = model?.health?.avgHRV    ?? null
  const avgHR  = model?.health?.avgRestingHR ?? null

  // HRV < 70% of 30-day baseline → body needs recovery
  if (hrv != null && avgHRV != null && hrv < avgHRV * 0.7) {
    return buildRecommendation('low_hrv_recovery', {
      ...context, hrv, avgHRV,
      pct: Math.round((hrv / avgHRV) * 100),
    })
  }

  // Resting HR > 110% of baseline → elevated, likely under-recovered
  if (restingHR != null && avgHR != null && restingHR > avgHR * 1.1) {
    return buildRecommendation('elevated_resting_hr', {
      ...context, restingHR, avgHR,
      pct: Math.round((restingHR / avgHR) * 100),
    })
  }

  return null
}

// ── Energy level ──────────────────────────────────────────────────────────────

export async function checkEnergyLevel() {
  const h = new Date().getHours()
  if (h >= 15) return null  // only before 3 PM

  const working = getWorking()
  const signal = working.todayMoodSignal

  const isLowEnergy = signal === 'low' ||
    (typeof signal === 'object' && signal?.energy === 'low')
  if (!isLowEnergy) return null

  const context = await getCurrentState()
  const model = loadBehavioralModel()
  return buildRecommendation('low_energy_morning', {
    ...context,
    moodSignal: signal,
    lowEnergySignals: model?.health?.lowEnergySignals ?? [],
  })
}

// ── Session awareness ─────────────────────────────────────────────────────────

export async function checkSessionAwareness() {
  if (!allowed('focusChecks')) return null
  const h = new Date().getHours()
  if (h < 18) return null  // evening/night only

  const context = await getCurrentState()
  if (!context.music) return null

  const isCoding = context.workingOn &&
    /Code|cursor|Xcode|Terminal|vim|nvim/i.test(context.workingOn)
  if (!isCoding) return null

  const alreadyFired = getTodayEvents('mood').some(
    e => e.event === 'recommendation_sent' && e.data?.trigger === 'session_awareness'
      && minutesSince(e.ts) < 240
  )
  if (alreadyFired) return null

  return buildRecommendation('session_awareness', { ...context, hour: h })
}

// ── Daily progress ────────────────────────────────────────────────────────────

export async function checkDailyProgress() {
  if (!allowed('focusChecks')) return null
  const h = new Date().getHours()
  if (h < 15 || h >= 17) return null  // 3-5pm only

  const alreadyFiredToday = getTodayEvents('mood').some(
    e => e.event === 'recommendation_sent' && e.data?.trigger === 'daily_progress'
  )
  if (alreadyFiredToday) return null

  const model = loadBehavioralModel()
  const focusMin = Math.round(getTodayFocusMinutes())
  const avgFocusMin = model?.work?.avgDailyFocusMinutes
    ?? model?.work?.avgSessionLengthMinutes
    ?? 120

  const context = await getCurrentState()
  return buildRecommendation('daily_progress', {
    ...context,
    focusMin,
    avgFocusMin,
    peakFocusHours: model?.work?.peakFocusHours ?? [],
  })
}

// ── Learning pass summary ─────────────────────────────────────────────────────

export async function checkLearningPass() {
  const now = new Date()
  const h = now.getHours(), m = now.getMinutes()
  if (h !== 23 || m < 35) return null  // only 23:35-23:59

  const alreadyFiredToday = getTodayEvents('mood').some(
    e => e.event === 'recommendation_sent' && e.data?.trigger === 'learning_pass'
  )
  if (alreadyFiredToday) return null

  const dateStr = now.toISOString().split('T')[0]
  let summary = null
  try {
    const p = path.join(SYNTH_DIR, `${dateStr}.json`)
    if (fs.existsSync(p)) summary = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {}
  if (!summary) return null

  const topArtist = summary.music?.topArtists?.[0]
    ?? Object.keys(summary.music?.genres ?? {})[0]
    ?? null
  const focusMin = summary.work?.totalFocusMinutes ?? 0
  const sleepDur = summary.health?.lastSleep?.durationMinutes
  const sleepH   = sleepDur ? (sleepDur / 60).toFixed(1) : null
  const insight  = summary.narrative
    ? summary.narrative.split(/[.!?]/)[0]?.trim()
    : null

  let msg = `Learned tonight:`
  if (topArtist) msg += ` ${topArtist} was your soundtrack,`
  msg += ` ${focusMin}min focus`
  if (sleepH) msg += `, slept ${sleepH}h last night`
  msg += '.'
  if (insight) msg += ` ${insight}.`

  return {
    message:  msg,
    priority: 'low',
    category: 'life',
    trigger:  'learning_pass',
    ts:       now.toISOString(),
  }
}
