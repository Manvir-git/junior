import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { loadBehavioralModel, saveBehavioralModel, updateField, appendDailyLog } from './schema.js'
import { pruneExpiredFacts, writeFact } from '../factMemory.js'
import { buildDailySummary, readRecentSummaries } from '../../synthesis/dailySummary.js'
import { getTopContacts as getTopContactsSync } from '../../observer/contactRecency.js'
import { MODELS } from '../../constants.js'
import { OLLAMA_URL } from '../../constants.js'

const JUNIOR_DIR    = path.join(homedir(), '.junior')
const REGISTRY_FILE = path.join(JUNIOR_DIR, 'song_registry.json')
const MAC_FILE      = path.join(JUNIOR_DIR, 'mac_activity.json')
const CTX_FILE      = path.join(JUNIOR_DIR, 'context_events.jsonl')
const EVENTS_FILE   = path.join(JUNIOR_DIR, 'mobile_events.jsonl')
const MOOD_FILE     = path.join(JUNIOR_DIR, 'mood_index.json')
const FOCUS_FILE    = path.join(JUNIOR_DIR, 'focus_events.jsonl')

const DAYS = 30
const cutoff = () => Date.now() - DAYS * 86400000

// ── Helpers ───────────────────────────────────────────────────────────────────

function avg(arr) {
  if (!arr.length) return null
  return Math.round(arr.reduce((s, v) => s + v, 0) / arr.length)
}

function minutesToTime(m) {
  const h = Math.floor(((m % 1440) + 1440) % 1440 / 60)
  const min = ((m % 1440) + 1440) % 1440 % 60
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

function circularAvg(arr) {
  if (!arr.length) return null
  const rad = arr.map(m => (m / 1440) * 2 * Math.PI)
  const sin = rad.reduce((s, r) => s + Math.sin(r), 0) / arr.length
  const cos = rad.reduce((s, r) => s + Math.cos(r), 0) / arr.length
  return Math.round(((Math.atan2(sin, cos) / (2 * Math.PI)) * 1440 + 1440) % 1440)
}

function readJSONL(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

// ── Music patterns ────────────────────────────────────────────────────────────
// The observer compresses individual plays into song.summary after each session,
// so song.plays[] is usually empty. We derive patterns from summary fields:
//   song.total_plays — play count
//   song.summary.best_time — predominant time period (morning/afternoon/evening/late_night)
//   mood_index.json — mood tags per song

function synthesizeMusic() {
  let songs
  try { songs = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) } catch { return {} }

  // Build song → dominant mood map from mood_index
  const songMoodMap = {}
  try {
    const moodIndex = JSON.parse(fs.readFileSync(MOOD_FILE, 'utf8'))
    for (const [mood, entries] of Object.entries(moodIndex)) {
      for (const entry of entries) {
        if (entry.song && !songMoodMap[entry.song]) songMoodMap[entry.song] = mood
      }
    }
  } catch {}

  const periodMoods = { morning: {}, afternoon: {}, evening: {}, late_night: {} }
  const playsByPeriod = { morning: 0, afternoon: 0, evening: 0, late_night: 0 }
  const artistCounts = {}
  let totalPlays = 0

  for (const song of songs) {
    const plays = song.total_plays || 0
    if (!plays) continue
    totalPlays += plays

    const period = song.summary?.best_time ?? null
    const mood   = songMoodMap[song.song] ?? null

    if (period && playsByPeriod[period] !== undefined) {
      playsByPeriod[period] += plays
      if (mood) periodMoods[period][mood] = (periodMoods[period][mood] || 0) + plays
    }

    if (song.artist) artistCounts[song.artist] = (artistCounts[song.artist] || 0) + plays
  }

  const topMood = obj => {
    const entries = Object.entries(obj)
    return entries.length ? entries.sort((a, b) => b[1] - a[1])[0][0] : null
  }

  // Peak listening period → representative hour
  const periodToHour = { morning: 9, afternoon: 15, evening: 20, late_night: 1 }
  const peakPeriod = Object.entries(playsByPeriod).sort((a, b) => b[1] - a[1])[0]?.[0]
  const peakListeningHour = peakPeriod ? periodToHour[peakPeriod] : null

  const topArtists = Object.entries(artistCounts)
    .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([a]) => a)

  const avgSongsPerDay = totalPlays > 0 ? Math.round(totalPlays / 30) : null

  return {
    morningGenre:    topMood(periodMoods.morning),
    afternoonGenre:  topMood(periodMoods.afternoon),
    eveningGenre:    topMood(periodMoods.evening),
    nightGenre:      topMood(periodMoods.late_night),
    topArtists,
    avgSongsPerDay,
    peakListeningHour,
    moodSignals: Object.fromEntries(
      Object.entries(periodMoods).filter(([, v]) => Object.keys(v).length > 0)
    ),
  }
}

// ── Work patterns ─────────────────────────────────────────────────────────────
// Reads mac_activity.json: derives focus hours, productive apps, session lengths.

function synthesizeWork() {
  let entries
  try { entries = JSON.parse(fs.readFileSync(MAC_FILE, 'utf8')) } catch { return {} }

  const cutoffMs = cutoff()
  const recent = entries.filter(e => new Date(e.start).getTime() > cutoffMs)

  const productiveRx  = /Code|cursor|Xcode|Terminal|vim|IntelliJ|WebStorm|Zed|Neovim/i
  const distractionRx = /YouTube|Instagram|Reddit|Twitter|Discord|TikTok|Netflix/i

  // Productive app time totals
  const appTime = {}
  for (const e of recent) {
    if (!e.app || !e.duration_sec) continue
    appTime[e.app] = (appTime[e.app] || 0) + e.duration_sec
  }

  const productiveApps = Object.entries(appTime)
    .filter(([app]) => productiveRx.test(app))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([app]) => app)

  // Peak focus hours (by productive app usage time)
  const hourFocus = {}
  for (const e of recent) {
    if (!productiveRx.test(e.app || '') || !e.duration_sec) continue
    const h = new Date(e.start).getHours()
    hourFocus[h] = (hourFocus[h] || 0) + e.duration_sec
  }

  const peakFocusHours = Object.entries(hourFocus)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([h]) => parseInt(h))
    .sort((a, b) => a - b)

  // Work start/end: first and last productive session per day
  const byDay = {}
  for (const e of recent) {
    if (!productiveRx.test(e.app || '')) continue
    const day = e.start.split('T')[0]
    const totalMin = new Date(e.start).getHours() * 60 + new Date(e.start).getMinutes()
    if (!byDay[day]) byDay[day] = { start: totalMin, end: totalMin }
    if (totalMin < byDay[day].start) byDay[day].start = totalMin
    if (totalMin > byDay[day].end)   byDay[day].end = totalMin
  }

  const days = Object.values(byDay)
  const avgStartMin = days.length ? Math.round(days.reduce((s, d) => s + d.start, 0) / days.length) : null
  const avgEndMin   = days.length ? Math.round(days.reduce((s, d) => s + d.end,   0) / days.length) : null

  // Avg daily productive time (mac_activity has sub-minute focus blips, so per-entry avg → 0)
  const dailyWork = {}
  for (const e of recent) {
    if (!productiveRx.test(e.app || '') || !e.duration_sec) continue
    const day = e.start.split('T')[0]
    dailyWork[day] = (dailyWork[day] || 0) + e.duration_sec
  }
  const dailyWorkVals = Object.values(dailyWork)
  const avgSession = dailyWorkVals.length
    ? Math.max(1, Math.round(dailyWorkVals.reduce((s, v) => s + v, 0) / dailyWorkVals.length / 60))
    : null

  // Distraction pattern: which distraction apps appear and at what average hour
  const distractionHours = recent
    .filter(e => distractionRx.test(e.app || ''))
    .map(e => new Date(e.start).getHours())
  const distractionPattern = distractionHours.length
    ? `${distractionHours.length} distraction sessions, avg at ${minutesToTime(avg(distractionHours) * 60)}h`
    : null

  return {
    peakFocusHours,
    typicalStartTime:        avgStartMin != null ? minutesToTime(avgStartMin) : null,
    typicalEndTime:          avgEndMin   != null ? minutesToTime(avgEndMin)   : null,
    avgSessionLengthMinutes: avgSession,
    productiveApps,
    distractionPattern,
  }
}

// ── Sleep patterns ────────────────────────────────────────────────────────────
// PRIMARY source: the Apple Watch via health_history.json (sleepStart/sleepEnd, true UTC —
// convert to IST clock minutes). The old source, context_events.jsonl iPhone-Shortcut pings,
// died after a single event in May and left typicalWakeTime fossilised at that one value
// (updateField skips null, so a source that stops producing can never correct the model).
// Shortcut pings still count as extra samples when they exist.

function watchSleepSamples() {
  const HH_FILE = path.join(JUNIOR_DIR, 'health_history.json')
  const wake = [], sleep = []
  try {
    const hist = JSON.parse(fs.readFileSync(HH_FILE, 'utf8'))
    const cutoffMs = cutoff()
    const seen = new Set()
    const istMinutes = iso => {
      const [h, m] = new Date(iso)
        .toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
        .split(':').map(Number)
      return h * 60 + m
    }
    for (const d of Object.values(hist)) {
      if (!d?.sleepEnd || seen.has(d.sleepEnd)) continue   // same night lands in 2 day-keys
      seen.add(d.sleepEnd)
      if (new Date(d.updatedAt ?? d.sleepEnd).getTime() < cutoffMs) continue
      wake.push(istMinutes(d.sleepEnd))
      if (d.sleepStart) sleep.push(istMinutes(d.sleepStart))
    }
  } catch {}
  return { wake, sleep }
}

function synthesizeSleep() {
  const events = readJSONL(CTX_FILE).filter(e => {
    const ts = new Date(e.receivedAt ?? e.ts ?? 0).getTime()
    return ts > cutoff()
  })

  const parseTimeValue = val => {
    // value format: "HH:MM" string
    const parts = (val || '').split(':').map(Number)
    if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) return null
    return parts[0] * 60 + parts[1]
  }

  const watch = watchSleepSamples()
  const wakeMinutes  = [...watch.wake,  ...events.filter(e => e.event === 'wake').map(e => parseTimeValue(e.value)).filter(m => m != null)]
  const sleepMinutes = [...watch.sleep, ...events.filter(e => e.event === 'sleep').map(e => parseTimeValue(e.value)).filter(m => m != null)]

  const avgWake  = circularAvg(wakeMinutes)
  const avgSleep = circularAvg(sleepMinutes)

  let avgDuration = null
  if (avgWake != null && avgSleep != null) {
    let diff = avgWake - avgSleep
    if (diff < 0) diff += 1440  // crosses midnight
    avgDuration = diff
  }

  // Sleep consistency = std dev of wake times in minutes (lower = more consistent)
  let consistency = null
  if (wakeMinutes.length >= 3 && avgWake != null) {
    const variance = wakeMinutes.reduce((s, t) => {
      let d = t - avgWake
      if (d > 720) d -= 1440
      if (d < -720) d += 1440
      return s + d * d
    }, 0) / wakeMinutes.length
    consistency = Math.round(Math.sqrt(variance))
  }

  // Trend: is wake time shifting later or earlier? Compare first half vs second half
  let trend = null
  if (wakeMinutes.length >= 6) {
    const half = Math.floor(wakeMinutes.length / 2)
    const earlyAvg = circularAvg(wakeMinutes.slice(0, half))
    const lateAvg  = circularAvg(wakeMinutes.slice(half))
    if (earlyAvg != null && lateAvg != null) {
      let diff = lateAvg - earlyAvg
      if (diff > 720) diff -= 1440
      if (diff < -720) diff += 1440
      if (Math.abs(diff) >= 15) trend = diff > 0 ? 'sleeping_later' : 'sleeping_earlier'
    }
  }

  return {
    typicalWakeTime:      avgWake  != null ? minutesToTime(avgWake)  : null,
    typicalSleepTime:     avgSleep != null ? minutesToTime(avgSleep) : null,
    avgDurationMinutes:   avgDuration,
    consistency,
    trend,
    source: watch.wake.length ? 'watch' : (wakeMinutes.length ? 'shortcut_pings' : null),
    sampleCount: wakeMinutes.length,
  }
}

// ── Health baselines ──────────────────────────────────────────────────────────
// Reads mobile_events.jsonl for health dumps from iPhone Shortcuts.

function synthesizeHealth() {
  const cutoffMs = cutoff()
  const events = readJSONL(EVENTS_FILE).filter(e => {
    const ts = new Date(e.ts ?? e.receivedAt ?? 0).getTime()
    return ts > cutoffMs
  })

  const hrValues   = events.map(e => e.restingHR ?? e.heartRate ?? e.hr).filter(Number.isFinite)
  const hrvValues  = events.map(e => e.hrv).filter(Number.isFinite)
  const stepValues = events.map(e => e.steps).filter(Number.isFinite)

  // Low energy days: days where both steps < 4000 and HR is high (relative)
  const dayStats = {}
  for (const e of events) {
    const day = (e.ts || e.receivedAt || '').split('T')[0]
    if (!day) continue
    if (!dayStats[day]) dayStats[day] = { steps: null, hr: null }
    if (e.steps != null)      dayStats[day].steps = e.steps
    if (e.restingHR != null)  dayStats[day].hr    = e.restingHR
  }

  const avgHR = avg(hrValues)
  const lowEnergyDays = Object.entries(dayStats)
    .filter(([, d]) => d.steps != null && d.steps < 4000)
    .map(([day]) => day)

  return {
    avgRestingHR:   avgHR,
    avgHRV:         avg(hrvValues),
    avgDailySteps:  avg(stepValues),
    lowEnergySignals:  lowEnergyDays,
    highEnergySignals: [],  // populated when steps + HRV data accumulates
  }
}

// ── Communication patterns ────────────────────────────────────────────────────
// Ranks who Manvir ACTUALLY talks to from the raw capture stream (x_messages.jsonl via
// getTopContacts). The old version read ~/.junior/relationship_signals.json — a file no code
// has ever written — so highPriorityContacts was permanently [] and "who do I talk to the
// most" had no data to answer from.

function synthesizeCommunication() {
  try {
    const top = getTopContactsSync(30, 6)
    // Most-active messaging hours (IST) from the same stream
    const hourCounts = {}
    try {
      const raw = fs.readFileSync(path.join(JUNIOR_DIR, 'x_messages.jsonl'), 'utf8')
      const cutoffMs = cutoff()
      for (const line of raw.split('\n')) {
        if (!line) continue
        let m; try { m = JSON.parse(line) } catch { continue }
        if (!m.isFromMe) continue   // HIS active hours = when he sends
        const ts = new Date(m.timestamp ?? m.receivedAt ?? 0)
        if (ts.getTime() < cutoffMs) continue
        const h = Number(ts.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }))
        hourCounts[h] = (hourCounts[h] ?? 0) + 1
      }
    } catch {}
    const activeHours = Object.entries(hourCounts)
      .sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([h]) => Number(h)).sort((a, b) => a - b)

    return {
      highPriorityContacts:   top,   // [{name, msgs, sent, received, lastAt}]
      avgResponseDelayMinutes: null,
      mostActiveHours:         activeHours,
    }
  } catch {
    return {
      highPriorityContacts:   [],
      avgResponseDelayMinutes: null,
      mostActiveHours:         [],
    }
  }
}

// ── Data quality counters ─────────────────────────────────────────────────────
// Count unique days that have signal data of each type.

function countUniqueDays(filePath, filterFn) {
  try {
    const lines = readJSONL(filePath)
    const days = new Set(
      lines
        .filter(filterFn)
        .map(e => (e.ts ?? e.receivedAt ?? '').split('T')[0])
        .filter(Boolean)
    )
    return days.size
  } catch { return 0 }
}

function countMusicDays() {
  let songs
  try { songs = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) } catch { return 0 }
  // Individual plays are compressed into summary after each session.
  // Use last_summarized dates as proxy; fall back to 1 if any songs have plays.
  const days = new Set()
  for (const s of songs) {
    if (s.summary?.last_summarized) days.add(s.summary.last_summarized)
  }
  if (days.size > 0) return days.size
  return songs.some(s => (s.total_plays || 0) > 0) ? 1 : 0
}

function countFocusDays() {
  let mac
  try { mac = JSON.parse(fs.readFileSync(MAC_FILE, 'utf8')) } catch { return 0 }
  const days = new Set()
  for (const e of mac) {
    if (e.start) days.add(e.start.split('T')[0])
  }
  return days.size
}

// ── Mind slot synthesis ───────────────────────────────────────────────────────
// Reads focus_events.jsonl (11k+ events) → execution_pattern, learning_style,
// deep_state signals. Deterministic thresholds — no model call.

function synthesizeMindSlots() {
  const cutoffMs = cutoff()
  const events = readJSONL(FOCUS_FILE)
    .filter(e => e.ts && new Date(e.ts).getTime() > cutoffMs && e.app)

  if (events.length < 10) return null

  const appCounts = {}
  for (const e of events) appCounts[e.app] = (appCounts[e.app] || 0) + 1
  const total = events.length

  const productiveRx  = /Code|cursor|Xcode|Terminal|vim|neovim|IntelliJ|WebStorm|Zed/i
  const browserRx     = /Chrome|Safari|Firefox|Brave/i

  const termCode = Object.entries(appCounts)
    .filter(([a]) => productiveRx.test(a)).reduce((s, [, n]) => s + n, 0)
  const browser  = Object.entries(appCounts)
    .filter(([a]) => browserRx.test(a)).reduce((s, [, n]) => s + n, 0)

  const productiveFraction = termCode / total
  const browserFraction    = browser / total

  // execution_pattern
  let execution_pattern
  if (productiveFraction >= 0.35) {
    execution_pattern = 'deep_focus_blocks'
  } else if (browserFraction > 0.45) {
    execution_pattern = 'research_heavy'
  } else {
    execution_pattern = 'context_switching'
  }

  // learning_style: more time in tools vs browser
  const learning_style = termCode > browser ? 'hands_on_builder' : 'research_then_build'

  // uniqueDays = distinct calendar days with focus data — the correct unit for confidence.
  // Curve matches memoryManager.js:301: 0.30 + n*0.03, capped at 0.95.
  // 1 day → 0.33, 15 days → 0.75 (promotion threshold), 22 days → 0.96 → capped.
  const uniqueDays = new Set(events.map(e => e.ts?.split('T')[0]).filter(Boolean)).size

  // deep_state signals: top productive apps by frequency
  const deepSignals = Object.entries(appCounts)
    .filter(([a]) => productiveRx.test(a))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([a]) => a)

  return { execution_pattern, learning_style, observed: total, uniqueDays, deepSignals }
}

// ── Behavioral pattern candidates from mood + work ────────────────────────────
// All new patterns enter as 'forming'. Promotion to 'confirmed' happens only through
// the 0.75-confidence gate in memoryManager.js:updatePattern().
// observed_count = unique days the pattern held (not raw event rows).
// confidence computed with the same curve as mind slots: 0.30 + n*0.03.

function buildPatternCandidates(work, moodIndex, focusDays, musicDays) {
  const patternConf = (days) => +(Math.min(0.95, 0.30 + days * 0.03).toFixed(3))
  const candidates = []

  // Peak focus hour pattern — observed_count = unique productive days from mac_activity.
  // pattern_type is the stable dedup key; description carries the human-readable hour list
  // and will update each run. addPattern() merges on pattern_type, not description text.
  if (work.peakFocusHours?.length >= 2) {
    const h = work.peakFocusHours[0]
    const period = h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 22 ? 'evening' : 'night'
    const desc = `Peak productive focus during ${period} (${work.peakFocusHours.join(', ')}h from mac_activity)`
    const days = focusDays ?? 1
    candidates.push({ type: 'forming', pattern_type: 'focus_peak_hours', description: desc,
      observed_count: days, confidence: patternConf(days) })
  }

  // Dominant mood pattern — observed_count = unique music days (correct unit, not row count).
  // pct changes each run; pattern_type keeps it from spawning duplicate entries.
  if (moodIndex && typeof moodIndex === 'object') {
    const moodCounts = Object.entries(moodIndex)
      .map(([m, arr]) => [m, Array.isArray(arr) ? arr.length : 0])
      .sort((a, b) => b[1] - a[1])
    const [topMood, count] = moodCounts[0] ?? []
    const total = moodCounts.reduce((s, [, n]) => s + n, 0)
    if (topMood && count >= 5 && (count / total) > 0.25) {
      const pct = Math.round(count / total * 100)
      const desc = `Predominantly ${topMood} music listener (${pct}% of tagged songs from mood_index)`
      const days = musicDays ?? 1
      candidates.push({ type: 'forming', pattern_type: 'music_mood_dominant', description: desc,
        observed_count: days, confidence: patternConf(days) })
    }
  }

  return candidates
}

// ── Main pass ─────────────────────────────────────────────────────────────────

export async function runLearningPass() {
  const model = loadBehavioralModel()
  if (!model) { console.log('[learning] no model file — skipping'); return }

  console.log('[learning] starting synthesis pass...')

  // Last.fm ingest removed 2026-07-11 — pipeline deleted (src/integrations/lastfm.js);
  // real listening now flows in via /music/played + the Mac nowplaying watcher.

  // ── iPhone Scriptable log ingest ───────────────────────────────────────────
  try {
    const { ingestIphoneLog, getLatestIphoneSnapshot } = await import('../../integrations/iphoneLog.js')
    const iphoneResult = await ingestIphoneLog()
    console.log(`[iphone] ${iphoneResult.locations} locations, ${iphoneResult.workouts} workouts, ${iphoneResult.songs} songs from iPhone log`)

    // Fold latest health_snapshot.json metrics into the behavioral model
    const iphoneSnap = await getLatestIphoneSnapshot()
    const hs = iphoneSnap?.healthSnap ?? null
    if (hs) {
      if (hs.restingHR      != null) updateField(model, 'health.avgRestingHR',      hs.restingHR)
      if (hs.hrv            != null) updateField(model, 'health.avgHRV',            hs.hrv)
      if (hs.bloodOxygen    != null) updateField(model, 'health.avgBloodOxygen',    hs.bloodOxygen)
      if (hs.respiratoryRate != null) updateField(model, 'health.avgRespiratoryRate', hs.respiratoryRate)
      if (hs.steps          != null) updateField(model, 'health.avgDailySteps',     hs.steps)
      console.log(`[iphone] health snap: HR ${hs.restingHR ?? '?'} HRV ${hs.hrv ?? '?'} SpO2 ${hs.bloodOxygen ?? '?'}%`)
    }
  } catch (err) {
    console.warn('[iphone] ingest failed:', err.message)
  }

  // ── HealthKit ingest ────────────────────────────────────────────────────────
  try {
    const { ingestHealthToEventStore, getLatestHealthSnapshot } = await import('../../health/healthReader.js')
    await ingestHealthToEventStore()
    const snap = await getLatestHealthSnapshot()
    if (snap) {
      if (snap.sevenDay.avgRestingHR != null) updateField(model, 'health.avgRestingHR',             snap.sevenDay.avgRestingHR)
      if (snap.sevenDay.avgHRV        != null) updateField(model, 'health.avgHRV',                  snap.sevenDay.avgHRV)
      if (snap.sevenDay.avgSteps      != null) updateField(model, 'health.avgDailySteps',            snap.sevenDay.avgSteps)
      if (snap.sevenDay.avgSleepMinutes != null) updateField(model, 'health.avgSleepMinutes',        snap.sevenDay.avgSleepMinutes)
      if (snap.sevenDay.workoutCount  != null) updateField(model, 'health.workoutFrequencyPerWeek',  snap.sevenDay.workoutCount)
      if (snap.lastWorkout) {
        updateField(model, 'health.lastWorkoutType', snap.lastWorkout.type)
        updateField(model, 'health.lastWorkoutDate', snap.lastWorkout.start)
      }
      saveBehavioralModel(model)
      console.log(`[health] model updated — HRV: ${snap.sevenDay.avgHRV}ms, steps: ${snap.sevenDay.avgSteps}/day, sleep: ${snap.sevenDay.avgSleepMinutes}min avg`)
    }
  } catch (err) {
    console.warn('[health] healthkit ingest failed:', err.message)
  }

  // ── Music ──────────────────────────────────────────────────────────────────
  const music = synthesizeMusic()
  for (const [k, v] of Object.entries(music)) {
    if (v != null && !(Array.isArray(v) && !v.length)) updateField(model, `music.${k}`, v)
  }
  console.log(`[learning] music — peak hours: [${(music.peakListeningHours || []).join(', ')}] | evening: ${music.eveningGenre ?? '?'}`)

  // ── Work ───────────────────────────────────────────────────────────────────
  const work = synthesizeWork()
  for (const [k, v] of Object.entries(work)) {
    if (v != null && !(Array.isArray(v) && !v.length)) updateField(model, `work.${k}`, v)
  }
  console.log(`[learning] work — start: ${work.typicalStartTime ?? '?'} end: ${work.typicalEndTime ?? '?'} | session: ${work.avgSessionLengthMinutes ?? '?'}min | peak: [${(work.peakFocusHours || []).join(', ')}]`)

  // ── Sleep ──────────────────────────────────────────────────────────────────
  const sleep = synthesizeSleep()
  for (const [k, v] of Object.entries(sleep)) {
    if (v != null) updateField(model, `sleep.${k}`, v)
  }
  if (sleep.typicalWakeTime != null) {
    updateField(model, 'sleep.asOf', new Date().toISOString())
  } else {
    // FOSSIL GUARD: no sleep samples in the whole window means the source is dead. A value
    // with no asOf (pre-provenance legacy, e.g. the one-ping 07:23 from May) or an asOf older
    // than 45d must not keep being recited as if current — Junior saying "I don't know your
    // wake time yet" is correct; a months-old wrong time is not.
    const asOf = model.sleep?.asOf ? new Date(model.sleep.asOf).getTime() : 0
    if (model.sleep?.typicalWakeTime && (Date.now() - asOf) > 45 * 86400000) {
      updateField(model, 'sleep.typicalWakeTime', null)
      updateField(model, 'sleep.typicalSleepTime', null)
      console.log('[learning] sleep — cleared fossilised wake/sleep times (source dead >45d)')
    }
  }
  console.log(`[learning] sleep — wake: ${sleep.typicalWakeTime ?? '?'} sleep: ${sleep.typicalSleepTime ?? '?'} | duration: ${sleep.avgDurationMinutes ?? '?'}min | source: ${sleep.source ?? 'none'} (${sleep.sampleCount} samples)`)

  // ── Health ─────────────────────────────────────────────────────────────────
  const health = synthesizeHealth()
  if (health.avgRestingHR   != null) updateField(model, 'energy.avgRestingHR',  health.avgRestingHR)
  if (health.avgHRV         != null) updateField(model, 'energy.avgHRV',        health.avgHRV)
  if (health.avgDailySteps  != null) updateField(model, 'energy.avgDailySteps', health.avgDailySteps)
  if (health.lowEnergySignals.length) updateField(model, 'energy.lowEnergySignals', health.lowEnergySignals)
  console.log(`[learning] health — HR: ${health.avgRestingHR ?? '?'} HRV: ${health.avgHRV ?? '?'} steps: ${health.avgDailySteps ?? '?'}`)

  // ── Mind slots (core.json) ─────────────────────────────────────────────────
  // Reads focus_events.jsonl → execution_pattern, learning_style, deep_state signals.
  // Uses updateCore() from memoryManager so observed_count increments each nightly run.
  const mindData = synthesizeMindSlots()
  if (mindData) {
    try {
      const { updateCore, readPatterns, addPattern } = await import('../memoryManager.js')

      // confirmFact increments observed_count; use the returned core to read the
      // NEW count so confidence reflects reality (0.30 + n*0.03).
      const execResult  = updateCore('mind.execution_pattern.value', mindData.execution_pattern, { confirmFact: true })
      const execN       = execResult?.mind?.execution_pattern?.observed_count ?? 1
      updateCore('mind.execution_pattern.confidence', Math.min(0.95, 0.30 + execN * 0.03))

      const learnResult = updateCore('mind.learning_style.value', mindData.learning_style, { confirmFact: true })
      const learnN      = learnResult?.mind?.learning_style?.observed_count ?? 1
      updateCore('mind.learning_style.confidence', Math.min(0.95, 0.30 + learnN * 0.03))

      // focus.deep_state: confidence also uses observed_count curve after increment
      if (mindData.deepSignals.length) {
        const dsResult = updateCore('mind.focus.deep_state.signals', mindData.deepSignals)
        const dsResult2 = updateCore('mind.focus.deep_state.observed_count', 1, { increment: true })
        const dsN = dsResult2?.mind?.focus?.deep_state?.observed_count ?? 1
        updateCore('mind.focus.deep_state.confidence', Math.min(0.95, 0.30 + dsN * 0.03))
      }

      // patterns.json — all new candidates enter as 'forming', never confirmed directly.
      // addPattern() handles dedup by pattern_type — no need to pre-build a description set.
      let moodIndex = null
      try { moodIndex = JSON.parse(fs.readFileSync(MOOD_FILE, 'utf8')) } catch {}

      const candidates = buildPatternCandidates(work, moodIndex, countFocusDays(), countMusicDays())
      for (const p of candidates) {
        addPattern('forming', { ...p, first_seen: new Date().toISOString() })
      }

      console.log(
        `[learning] mind slots — execution: ${mindData.execution_pattern} (n=${execN}, conf=${(0.30 + execN * 0.03).toFixed(2)}) | ` +
        `learning: ${mindData.learning_style} (n=${learnN}) | patterns added: ${candidates.length}`
      )
    } catch (e) {
      console.warn('[learning] mind slot update failed:', e.message)
    }
  }

  // ── Communication ──────────────────────────────────────────────────────────
  // NOTE: the model's canonical key is `social` (schema + all readers) — this previously wrote
  // to a parallel `communication` key nothing read, on top of the empty-input bug.
  const comm = synthesizeCommunication()
  if (comm.highPriorityContacts.length)    updateField(model, 'social.highPriorityContacts',   comm.highPriorityContacts)
  if (comm.avgResponseDelayMinutes != null) updateField(model, 'social.avgResponseDelayMinutes', comm.avgResponseDelayMinutes)
  if (comm.mostActiveHours.length)         updateField(model, 'social.mostActiveHours',        comm.mostActiveHours)
  // Also surface in the facts store so the MEMORY answer path (loadContext → facts/relationships.json)
  // can answer "who do I talk to the most" — previously that path had only stated relations, no frequency.
  if (comm.highPriorityContacts.length) {
    try {
      const summary = comm.highPriorityContacts
        .map(c => {
          const vol = [c.msgs ? `${c.msgs} msgs` : null, c.calls ? `${c.calls} calls` : null].filter(Boolean).join(' + ')
          return `${c.name} (${vol}/30d)`
        }).join(', ')
      writeFact('relationships', 'talks_most_to',
        `Talks most to (messages + calls, observed, last 30d): ${summary}`,
        { source: 'observed', confidence: 0.95, ttl_days: 14 })
    } catch (e) { console.warn('[learning] comm summary failed:', e.message) }
  }

  // ── Music preference DECAY (Manvir: "it should decay over time") ─────────────
  // Skips and plays age: a song skipped hard in May shouldn't be buried forever, and an old
  // binge shouldn't outrank current taste. Nightly recompute of preferenceScore with
  // half-lives (plays 60d, skips 30d — skips are situational, they fade faster).
  try {
    const fs2 = await import('fs')
    const regPath = `${process.env.HOME}/.junior/song_registry.json`
    const reg = JSON.parse(fs2.readFileSync(regPath, 'utf8'))
    const now = Date.now()
    let touched = 0
    for (const e of reg) {
      const p = e.preference
      if (!p) continue
      const lastMs = new Date(p.lastListened || 0).getTime() || now
      const ageD = Math.max(0, (now - lastMs) / 86400000)
      const decayedPlays = (p.totalPlays || 0) * Math.pow(0.5, ageD / 60)
      const decayedSkips = (p.totalSkips || 0) * Math.pow(0.5, ageD / 30)
      const score = Math.round((decayedPlays * 2 - decayedSkips * 3) * 10) / 10
      if (p.preferenceScore !== score) { p.preferenceScore = score; touched++ }
      p.tier = score >= 6 ? 'loved' : score >= 2 ? 'liked' : score <= -3 ? 'avoid' : 'neutral'
    }
    fs2.writeFileSync(regPath, JSON.stringify(reg, null, 1))
    console.log(`[learning] music decay — ${touched} scores recomputed (plays t½=60d, skips t½=30d)`)
  } catch (e) { console.warn('[learning] music decay failed:', e.message) }

  // ── Daily log ──────────────────────────────────────────────────────────────
  appendDailyLog(model, {
    sleepMinutes:   sleep.avgDurationMinutes,
    avgHR:          health.avgRestingHR,
    steps:          health.avgDailySteps,
    peakFocusHours: work.peakFocusHours,
    notes:          [],
  })

  // ── Data quality ───────────────────────────────────────────────────────────
  const healthDays = countUniqueDays(EVENTS_FILE, e => e.restingHR != null || e.hrv != null || e.steps != null)
  const focusDays  = countFocusDays()
  const musicDays  = countMusicDays()
  const ctxDays    = countUniqueDays(CTX_FILE, () => true)

  updateField(model, 'dataQuality.daysOfHealthData', healthDays)
  updateField(model, 'dataQuality.daysOfFocusData',  focusDays)
  updateField(model, 'dataQuality.daysOfMusicData',  musicDays)
  updateField(model, 'dataQuality.daysOfChatData',   ctxDays)

  // ── Prune expired facts ─────────────────────────────────────────────────────
  const pruned = pruneExpiredFacts()

  saveBehavioralModel(model)

  console.log(
    `[learning] nightly complete — pruned: ${pruned} facts | ` +
    `health days: ${healthDays} | focus days: ${focusDays} | music days: ${musicDays}`
  )

  // ── Daily synthesis pass ───────────────────────────────────────────────────
  const yesterday = (() => {
    const d = new Date()
    d.setDate(d.getDate() - 1)
    return d.toISOString().split('T')[0]
  })()

  let dailySummary = null
  try {
    console.log(`[synthesis] building daily summary for ${yesterday}...`)
    dailySummary = await buildDailySummary(yesterday)
    if (dailySummary) {
      console.log(`[synthesis] daily summary built — score: ${dailySummary.dayScore}/10`)
      console.log(`[synthesis] narrative: ${dailySummary.narrative ?? '(no narrative)'}`)
    } else {
      console.log(`[synthesis] no events found for ${yesterday} — skipping`)
    }
  } catch (err) {
    console.warn('[synthesis] buildDailySummary failed:', err.message)
  }

  // ── Update behavioral model from recent daily summaries ────────────────────
  try {
    const summaries = readRecentSummaries(14)
    if (summaries.length >= 1) {
      const n = summaries.length
      const w = (i) => i + 1  // weight: oldest=1, newest=n

      // Weighted circular average for HH:MM time strings
      const weightedCircularAvg = (pairs) => {
        // pairs: [{value: "HH:MM", weight}]
        const valid = pairs.filter(p => p.value)
        if (!valid.length) return null
        const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m }
        const totalW = valid.reduce((s, p) => s + p.weight, 0)
        const rad = valid.map(p => ({ r: (toMin(p.value) / 1440) * 2 * Math.PI, wt: p.weight }))
        const sinSum = rad.reduce((s, r) => s + Math.sin(r.r) * r.wt, 0) / totalW
        const cosSum = rad.reduce((s, r) => s + Math.cos(r.r) * r.wt, 0) / totalW
        const min = Math.round(((Math.atan2(sinSum, cosSum) / (2 * Math.PI)) * 1440 + 1440) % 1440)
        return minutesToTime(min)
      }

      const weightedAvg = (pairs) => {
        const valid = pairs.filter(p => p.value != null && Number.isFinite(p.value))
        if (!valid.length) return null
        const totalW = valid.reduce((s, p) => s + p.weight, 0)
        return Math.round(valid.reduce((s, p) => s + p.value * p.weight, 0) / totalW)
      }

      const topMode = (pairs) => {
        const counts = {}
        for (const p of pairs) {
          if (p.value != null) counts[p.value] = (counts[p.value] || 0) + p.weight
        }
        const entries = Object.entries(counts)
        return entries.length ? entries.sort((a, b) => b[1] - a[1])[0][0] : null
      }

      const toPairs = (fn) => summaries.map((s, i) => ({ value: fn(s), weight: w(i) }))

      const newStartTime = weightedCircularAvg(toPairs(s => s.work?.firstFocusTime
        ? `${String(new Date(s.work.firstFocusTime).getHours()).padStart(2,'0')}:${String(new Date(s.work.firstFocusTime).getMinutes()).padStart(2,'0')}`
        : null))
      const newEndTime = weightedCircularAvg(toPairs(s => s.work?.lastFocusTime
        ? `${String(new Date(s.work.lastFocusTime).getHours()).padStart(2,'0')}:${String(new Date(s.work.lastFocusTime).getMinutes()).padStart(2,'0')}`
        : null))
      const newSessionLen  = weightedAvg(toPairs(s => s.work?.longestSessionMinutes || null))
      const newPeakHour    = topMode(toPairs(s => s.work?.peakFocusHour))
      const newSteps       = weightedAvg(toPairs(s => s.health?.steps))
      const newSongsPerDay = weightedAvg(toPairs(s => s.music?.totalSongs || null))
      const newWakeTime    = weightedCircularAvg(toPairs(s => s.sleep?.wakeTime))
      const newSleepTime   = weightedCircularAvg(toPairs(s => s.sleep?.sleepTime))

      // workout frequency: count days with workout / weeks spanned
      const workoutDays  = summaries.filter(s => s.health?.workoutDone).length
      const weeksSpanned = Math.max(1, Math.ceil(summaries.length / 7))
      const workoutFreq  = Math.round((workoutDays / weeksSpanned) * 10) / 10

      // music genres from moodArc
      const morningGenre  = topMode(toPairs(s => s.music?.moodArc?.[0] ?? null))
      const eveningGenre  = topMode(toPairs(s => s.music?.moodArc?.[2] ?? null))

      const freshModel = loadBehavioralModel()
      if (newStartTime)   updateField(freshModel, 'work.typicalStartTime',        newStartTime)
      if (newEndTime)     updateField(freshModel, 'work.typicalEndTime',          newEndTime)
      if (newSessionLen)  updateField(freshModel, 'work.avgSessionLengthMinutes', newSessionLen)
      if (newPeakHour != null) updateField(freshModel, 'work.peakFocusHour',     Number(newPeakHour))
      if (newSteps)       updateField(freshModel, 'health.avgDailySteps',         newSteps)
      if (workoutDays)    updateField(freshModel, 'health.workoutFrequencyPerWeek', workoutFreq)
      if (newSongsPerDay) updateField(freshModel, 'music.avgSongsPerDay',         newSongsPerDay)
      if (newWakeTime)    updateField(freshModel, 'sleep.typicalWakeTime',         newWakeTime)
      if (newSleepTime)   updateField(freshModel, 'sleep.typicalSleepTime',        newSleepTime)
      if (morningGenre)   updateField(freshModel, 'music.morningGenre',            morningGenre)
      if (eveningGenre)   updateField(freshModel, 'music.eveningGenre',            eveningGenre)

      // currentPhase: one Ollama call with last 7 narratives
      const recentNarratives = summaries.slice(-7).map(s => s.narrative).filter(Boolean)
      if (recentNarratives.length >= 2) {
        try {
          const phaseRes = await fetch(OLLAMA_URL + '/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: MODELS.GEMMA,
              messages: [
                { role: 'system', content: 'You are a life pattern analyst. Reply with ONE sentence only. No markdown, no quotes.' },
                { role: 'user', content: `Based on these ${recentNarratives.length} daily summaries for Manvir, write ONE sentence describing what phase of life he is in right now. Be specific. Example: "Intensive late-night build phase — coding past 1am, skipping workouts, high music, low sleep consistency."\n\nSummaries:\n${recentNarratives.map((n, i) => `Day ${i + 1}: ${n}`).join('\n')}` },
              ],
              stream: false,
              options: { temperature: 0.4, num_predict: 80 },
            }),
            signal: AbortSignal.timeout(20000),
          })
          const phaseData = await phaseRes.json()
          const currentPhase = (phaseData.message?.content || '').trim().replace(/^["']|["']$/g, '') || null
          if (currentPhase) {
            updateField(freshModel, 'currentPhase', currentPhase)
            console.log(`[synthesis] currentPhase: ${currentPhase}`)
          }
        } catch {}
      }

      saveBehavioralModel(freshModel)
      console.log(`[synthesis] behavioral model updated from ${summaries.length} daily summaries`)
    }
  } catch (err) {
    console.warn('[synthesis] behavioral model update failed:', err.message)
  }

  return { music, work, sleep, health, dataQuality: { healthDays, focusDays, musicDays, ctxDays } }
}
