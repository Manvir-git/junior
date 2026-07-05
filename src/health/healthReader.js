import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import path from 'path'
import fs from 'fs'
import { homedir } from 'os'
import { logEvent, getTodayEvents, getRecentEvents } from '../events/logEvent.js'

const JUNIOR_DIR = path.join(homedir(), '.junior')
const MOBILE_EVENTS_FILE = path.join(JUNIOR_DIR, 'mobile_events.jsonl')

const BINARY = path.join(fileURLToPath(new URL('.', import.meta.url)), 'HealthReader.app', 'Contents', 'MacOS', 'health_reader')

// Circuit breaker: skip binary after repeated failures, reset on success
let _hkBackoffUntil = 0
let _hkFailures     = 0
let _hkRunning      = false
const HK_BACKOFF_MS = 5 * 60 * 1000  // 5 min between retries after failure

export async function readHealthData() {
  if (Date.now() < _hkBackoffUntil) return null  // circuit open
  if (_hkRunning) return null  // prevent concurrent spawns

  _hkRunning = true
  return new Promise((resolve) => {
    let stdout = ''
    const proc = spawn(BINARY, [], { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] })
    proc.stdout.on('data', d => { stdout += d })
    proc.on('error', () => {
      _hkRunning = false
      _hkFailures++
      _hkBackoffUntil = Date.now() + HK_BACKOFF_MS * Math.min(_hkFailures, 12)
      if (_hkFailures === 1) console.warn('[health] health_reader unavailable — retrying in 5min')
      resolve(null)
    })
    proc.on('close', () => {
      _hkRunning = false
      if (!stdout.trim()) {
        _hkFailures++
        _hkBackoffUntil = Date.now() + HK_BACKOFF_MS * Math.min(_hkFailures, 12)
        if (_hkFailures === 1) console.warn('[health] health_reader returned no data — retrying in 5min')
        resolve(null)
        return
      }
      _hkFailures     = 0
      _hkBackoffUntil = 0  // reset on success
      try { resolve(JSON.parse(stdout)) }
      catch { resolve(null) }
    })
  })
}

function readMobileEvents(maxAgeMs = 48 * 3600000) {
  try {
    const cutoff = Date.now() - maxAgeMs
    return fs.readFileSync(MOBILE_EVENTS_FILE, 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts ?? 0).getTime() > cutoff)
  } catch { return [] }
}

function getHealthFromWebhookData() {
  const events = readMobileEvents()
  if (!events.length) return null

  // Find most recent sleep dump and steps dump
  const sleepEntry = [...events].reverse().find(e => e.sleepStart || e.sleepEnd || e.sleepDuration)
  const stepsEntry = [...events].reverse().find(e => e.steps != null || e.activeEnergy != null)

  if (!sleepEntry && !stepsEntry) return null

  const lastSleep = sleepEntry ? {
    start:           sleepEntry.sleepStart ?? null,
    end:             sleepEntry.sleepEnd ?? null,
    durationMinutes: sleepEntry.sleepDuration ?? null,
    stage:           'asleep',
    quality:         sleepEntry.sleepQuality ?? null,
  } : null

  return {
    today: {
      steps:          stepsEntry?.steps ?? 0,
      activeCalories: stepsEntry?.activeEnergy ?? 0,
      exerciseMinutes: null,
      avgHR:          null,
      restingHR:      sleepEntry?.restingHR ?? null,
    },
    lastSleep,
    lastWorkout: null,
    latestHRV:   sleepEntry?.hrv ?? null,
    sevenDay: {
      avgSteps:       null,
      avgSleepMinutes: sleepEntry?.sleepDuration ?? null,
      avgRestingHR:   sleepEntry?.restingHR ?? null,
      avgHRV:         sleepEntry?.hrv ?? null,
      workoutCount:   null,
    },
    source: 'iphone_webhook',
  }
}

function mean(arr) {
  const valid = arr.filter(v => v != null && Number.isFinite(v))
  return valid.length ? Math.round(valid.reduce((s, v) => s + v, 0) / valid.length) : null
}

function todayStr() { return new Date().toISOString().split('T')[0] }

export async function getLatestHealthSnapshot() {
  const data = await readHealthData()
  if (!data) return getHealthFromWebhookData()

  const today = todayStr()

  // Today's steps
  const todaySteps = (data.steps || []).find(d => d.date === today)?.count ?? 0

  // Today's active calories
  const todayKcal = (data.activeCalories || []).find(d => d.date === today)?.kcal ?? 0

  // Today's exercise minutes
  const todayExercise = (data.exerciseMinutes || []).find(d => d.date === today)?.minutes ?? 0

  // Today's HR readings
  const todayHR = (data.heartRate || [])
    .filter(h => h.ts?.startsWith(today))
    .map(h => h.bpm)
  const avgHRToday = mean(todayHR)

  // Today's resting HR
  const restingHRToday = (data.restingHR || []).find(d => d.date === today)?.bpm ?? null

  // Most recent sleep session where stage = asleep/deep/rem
  const sleepSessions = (data.sleep || []).filter(s => ['asleep', 'deep', 'rem'].includes(s.stage))
  const lastSleep = sleepSessions.length ? sleepSessions[0] : null

  // Most recent workout
  const lastWorkout = (data.workouts || []).length ? data.workouts[0] : null

  // Latest HRV reading
  const latestHRV = data.hrv?.length ? data.hrv[0].ms : null

  // 7-day averages
  const avgSteps    = mean((data.steps || []).map(d => d.count))
  const avgRestingHR = mean((data.restingHR || []).map(d => d.bpm))
  const avgHRV      = mean((data.hrv || []).map(d => d.ms))

  // 7-day avg sleep: group asleep/deep/rem by night, sum per night
  const sleepByNight = {}
  for (const s of (data.sleep || [])) {
    if (!['asleep', 'deep', 'rem'].includes(s.stage)) continue
    const night = s.start?.split('T')[0] ?? ''
    sleepByNight[night] = (sleepByNight[night] ?? 0) + (s.durationMinutes ?? 0)
  }
  const avgSleepMinutes = mean(Object.values(sleepByNight))

  const workoutCount = (data.workouts || []).length

  return {
    today: {
      steps: todaySteps,
      activeCalories: todayKcal,
      exerciseMinutes: todayExercise,
      avgHR: avgHRToday,
      restingHR: restingHRToday,
    },
    lastSleep,
    lastWorkout,
    latestHRV,
    sevenDay: {
      avgSteps,
      avgSleepMinutes,
      avgRestingHR,
      avgHRV,
      workoutCount,
    },
  }
}

export async function ingestHealthToEventStore() {
  const data = await readHealthData()
  if (!data) {
    // Fall back to ingesting iPhone webhook health entries
    await ingestWebhookHealthEvents()
    return
  }

  let workoutsIngested = 0, sleepIngested = 0

  // ── Workouts ────────────────────────────────────────────────────────────────
  const existingWorkouts = getTodayEvents('workout').map(e => e.data?.start)
  for (const w of (data.workouts || [])) {
    if (existingWorkouts.includes(w.start)) continue
    await logEvent('workout', 'workout_session', {
      workoutType:     w.type,
      durationMinutes: w.durationMinutes,
      calories:        w.calories,
      distance:        w.distance,
      avgHR:           w.avgHR,
      start:           w.start,
      end:             w.end,
    }, 'healthkit')
    workoutsIngested++
  }

  // ── Sleep (last 2 days) ─────────────────────────────────────────────────────
  const recentSleepEvents = getRecentEvents(2, 'sleep').map(e => e.data?.start)
  for (const s of (data.sleep || [])) {
    if (!['asleep', 'deep', 'rem', 'inBed'].includes(s.stage)) continue
    // only ingest last 2 days
    const cutoff = new Date(Date.now() - 2 * 86400000).toISOString()
    if (s.start < cutoff) continue
    if (recentSleepEvents.includes(s.start)) continue
    await logEvent('sleep', 'sleep_session', {
      start:           s.start,
      end:             s.end,
      durationMinutes: s.durationMinutes,
      stage:           s.stage,
    }, 'healthkit')
    sleepIngested++
  }

  console.log(`[health] ingested ${workoutsIngested} workouts, ${sleepIngested} sleep sessions`)
}

async function ingestWebhookHealthEvents() {
  const events = readMobileEvents(48 * 3600000)
  if (!events.length) return

  const recentSleepEvents = getRecentEvents(2, 'sleep').map(e => e.data?.start)
  let ingested = 0

  for (const e of events) {
    if (!e.sleepEnd) continue
    if (recentSleepEvents.includes(e.sleepEnd)) continue
    await logEvent('sleep', 'sleep_session', {
      start:           e.sleepStart ?? null,
      end:             e.sleepEnd,
      durationMinutes: e.sleepDuration ?? null,
      stage:           'asleep',
      quality:         e.sleepQuality ?? null,
      source:          'iphone_shortcuts',
    }, 'iphone_shortcuts')
    ingested++
  }

  if (ingested) console.log(`[health] ingested ${ingested} sleep sessions from iPhone webhook`)
}
