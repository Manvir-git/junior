import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import dotenv from 'dotenv'
dotenv.config()

import { getTodayEvents } from '../events/logEvent.js'
import { loadBehavioralModel } from '../memory/behavioral/schema.js'
import { getWorking } from '../memory/workingMemory.js'
import { readWeather } from './engine.js'
import { callLLM } from '../agent/callLLM.js'
import { loadHabitTrends, runHabitAnalysis } from './habitTracker.js'
import { MODELS } from '../constants.js'

const JUNIOR_DIR    = path.join(homedir(), '.junior')
const BRIEFING_FILE = path.join(JUNIOR_DIR, 'briefing_sent.json')
const SYNTH_DIR     = path.join(JUNIOR_DIR, 'synthesis', 'daily')

function todayStr() { return new Date().toISOString().split('T')[0] }

function alreadySentToday() {
  try {
    const b = JSON.parse(fs.readFileSync(BRIEFING_FILE, 'utf8'))
    return b.date === todayStr()
  } catch { return false }
}

function markSent(briefing) {
  fs.writeFileSync(BRIEFING_FILE, JSON.stringify({
    date: todayStr(),
    sentAt: new Date().toISOString(),
    briefing,
  }, null, 2))
}

function readYesterdaySummary() {
  try {
    const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0]
    const p = path.join(SYNTH_DIR, `${yesterday}.json`)
    if (!fs.existsSync(p)) return null
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch { return null }
}

function getCalendarToday() {
  try {
    const d = new Date()
    const month = d.getMonth() + 1, day = d.getDate(), year = d.getFullYear()
    const script = `
      set targetDate to date "${month}/${day}/${year}"
      set nextDay to targetDate + (60 * 60 * 24)
      set output to ""
      tell application "Calendar"
        repeat with cal in every calendar
          set evts to (every event of cal whose start date >= targetDate and start date < nextDay)
          repeat with e in evts
            set t to time string of (start date of e)
            set output to output & summary of e & " at " & t & "\\n"
          end repeat
        end repeat
      end tell
      if output is "" then return "No events"
      return output`
    return execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, { encoding: 'utf8', timeout: 8000, stdio: 'pipe' }).trim()
  } catch { return null }
}

function loadPrefs() {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(homedir(), '.junior', 'preferences.json'), 'utf8'))
    return p.proactive ?? {}
  } catch { return {} }
}

export async function sendMorningBriefing() {
  if (alreadySentToday()) return null
  const prefs = loadPrefs()
  if (prefs.morningBriefing === false) return null

  // Primary source: current_state.json (always fresh)
  let state = {}
  try {
    const { getState } = await import('../state/currentState.js')
    state = getState()
  } catch {}

  const model      = loadBehavioralModel()
  const lastNight  = readYesterdaySummary()
  const calendarEvents = getCalendarToday()

  // Run habit analysis (fast if already fresh; recomputes if stale >6h)
  let habits = loadHabitTrends()
  const habitsAge = habits?.updatedAt ? (Date.now() - new Date(habits.updatedAt).getTime()) : Infinity
  if (habitsAge > 6 * 3600 * 1000) {
    habits = await runHabitAnalysis().catch(() => null)
  }

  // Health: state takes priority; fall back to healthReader
  let healthSnap = null
  if (!state.health?.hrv) {
    try {
      const { getLatestHealthSnapshot } = await import('../health/healthReader.js')
      healthSnap = await getLatestHealthSnapshot()
    } catch {}
  }

  const hrv         = state.health?.hrv       ?? healthSnap?.latestHRV ?? null
  const steps       = state.health?.steps     ?? lastNight?.health?.steps ?? null
  const hrvBaseline = model?.health?.avgHRV   ?? null
  const sleepDur    = lastNight?.health?.lastSleep?.durationMinutes
                   ?? healthSnap?.lastSleep?.durationMinutes
  const sleepStr    = sleepDur ? `${(sleepDur / 60).toFixed(1)}h` : 'no data'

  // Weather: state takes priority
  const weatherStr = state.weather?.temp_C != null
    ? `${state.weather.temp_C}°C, ${state.weather.weatherDesc ?? ''}`.trim()
    : readWeather()
      ? `${readWeather().temp_C}°C, ${readWeather().weatherDesc ?? ''}`.trim()
      : null

  const working = getWorking()
  const ctx = {
    sleep:            sleepStr,
    hrv,
    hrvBaseline,
    steps,
    weather:          weatherStr,
    uvIndex:          state.weather?.uvIndex ?? null,
    musicMood:        lastNight?.music?.dominantMood ?? null,
    topArtists:       lastNight?.music?.topArtists?.slice(0, 2).join(', ') ?? null,
    calendarEvents:   calendarEvents && calendarEvents !== 'No events' ? calendarEvents.trim() : null,
    currentPhase:     model?.currentPhase ?? null,
    pendingFollowUps: working?.pendingFollowUps?.length
      ? working.pendingFollowUps.slice(0, 3).join(', ')
      : null,
    whatWorkedOnYesterday: lastNight?.work?.mainProject ?? null,
    energySignal:     state.health?.energySignal ?? null,
    // Longitudinal habit signals
    focusTrend:       habits?.directions?.focus ?? null,
    focusAvg7:        habits?.metrics?.focus?.avg7 ?? null,
    focusVsPrev:      habits?.vsPrev?.focus ?? null,
    stepsTrend:       habits?.directions?.steps ?? null,
    stepsAvg7:        habits?.metrics?.steps?.avg7 ?? null,
    hrvTrend:         habits?.directions?.hrv ?? null,
    topHabitInsight:  habits?.llmInsight ?? null,
    topRecommendation: habits?.recommendations?.filter(r => r.priority === 'high')?.[0]?.action ?? null,
    whyChanging:      habits?.whyChanging?.slice(0, 2).map(w => w.text).join('; ') ?? null,
  }

  const system = `You are Junior — Manvir's personal AI assistant, like Jarvis.
Write his morning briefing. Be Jarvis: sharp, confident, direct. Talk to him like you've been watching his data all night.
Voice-optimized: no markdown, no asterisks, no bullet points. Short sentences, natural spoken rhythm.
Max 4 sentences. Use real numbers. Start with the most important signal right now.
Priorities: energy/recovery (HRV/sleep) > today's plan > habit trend > weather.
Never say "Good morning" or "Have a great day". He's a developer — skip the pleasantries.`

  // Build context string, most important first
  const ctxLines = []
  if (ctx.hrv && ctx.hrvBaseline) {
    const pct = Math.round((ctx.hrv / ctx.hrvBaseline) * 100)
    ctxLines.push(`HRV: ${ctx.hrv}ms (${pct}% of ${ctx.hrvBaseline}ms baseline, trend: ${ctx.hrvTrend ?? 'unknown'})`)
  } else if (ctx.hrv) {
    ctxLines.push(`HRV: ${ctx.hrv}ms (trend: ${ctx.hrvTrend ?? 'unknown'})`)
  }
  ctxLines.push(`Sleep: ${ctx.sleep}`)
  if (ctx.energySignal && ctx.energySignal !== 'medium') ctxLines.push(`Energy: ${ctx.energySignal}`)
  if (ctx.steps) ctxLines.push(`Steps yesterday: ${ctx.steps}${ctx.stepsAvg7 ? ` (7d avg: ${ctx.stepsAvg7})` : ''}`)
  if (ctx.focusAvg7) {
    const focusChange = ctx.focusVsPrev != null ? ` (${ctx.focusVsPrev >= 0 ? '+' : ''}${ctx.focusVsPrev}min vs last week)` : ''
    ctxLines.push(`Focus 7d avg: ${ctx.focusAvg7}min/day${focusChange}, trend: ${ctx.focusTrend}`)
  }
  if (ctx.weather) ctxLines.push(`Weather: ${ctx.weather}${ctx.uvIndex > 7 ? ` UV ${ctx.uvIndex} — high` : ''}`)
  if (ctx.calendarEvents) ctxLines.push(`Today: ${ctx.calendarEvents}`)
  if (ctx.whatWorkedOnYesterday) ctxLines.push(`Yesterday: working on ${ctx.whatWorkedOnYesterday}`)
  if (ctx.whyChanging) ctxLines.push(`Detected: ${ctx.whyChanging}`)
  if (ctx.topRecommendation) ctxLines.push(`Recommendation: ${ctx.topRecommendation}`)
  if (ctx.musicMood) ctxLines.push(`Last night music: ${ctx.musicMood} mood`)
  if (ctx.pendingFollowUps) ctxLines.push(`Pending: ${ctx.pendingFollowUps}`)
  if (ctx.topHabitInsight) ctxLines.push(`Habit insight: ${ctx.topHabitInsight}`)

  const userMsg = ctxLines.join('\n')

  let briefingText = null
  try {
    const resp = await callLLM(
      [{ role: 'system', content: system }, { role: 'user', content: userMsg }],
      null,
      MODELS.GEMMA,
      0.6
    )
    briefingText = (resp.content ?? '').trim()
  } catch (err) {
    console.error('[briefing] LLM error:', err.message)
    // Template fallback
    const parts = []
    if (ctx.hrv && ctx.hrvBaseline) {
      const pct = Math.round((ctx.hrv / ctx.hrvBaseline) * 100)
      parts.push(`Slept ${ctx.sleep}. HRV ${ctx.hrv}ms — ${pct}% of your ${ctx.hrvBaseline} baseline.`)
    } else {
      parts.push(`Slept ${ctx.sleep}.`)
    }
    if (weatherStr) parts.push(`${weatherStr} today.`)
    briefingText = parts.join(' ')
  }

  if (!briefingText) return null

  // Build the full message — LLM handles the core narrative, we append actionable addons
  const lines = [`🌅 ${briefingText}`]

  // Top recommendation if LLM didn't include it
  if (ctx.topRecommendation && !briefingText.toLowerCase().includes(ctx.topRecommendation.toLowerCase().slice(0, 20))) {
    lines.push(`\n\n👉 ${ctx.topRecommendation}`)
  }

  // High-heat warning
  if ((state.weather?.temp_C ?? 0) > 37) {
    lines.push(`\n\n${state.weather.temp_C}°C today — stay hydrated.`)
  }

  // Goal gap if applicable
  const goalGap = habits?.goalProgress?.find(g => g.gap)?.gap
  if (goalGap) lines.push(`\n\n📌 ${goalGap}`)

  lines.push(`\n\n— Junior`)

  const message = lines.join('')

  // Route to active device, fallback to Pushover push
  const { deliver } = await import('../utils/deliver.js')
  await deliver(message, { title: '☀️ Morning Briefing' })

  markSent(briefingText)
  console.log('[briefing] morning briefing sent')
  return message
}
