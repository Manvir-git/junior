/**
 * habitTracker.js
 * Longitudinal habit analysis across all available data.
 * Writes ~/.junior/habit_trends.json used by morning briefing and agent.
 *
 * Tracks: sleep, work focus, health (steps/HRV/HR), music, screen time
 * Infers: why habits are changing, trajectory, specific recommendations
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'
import { callLLM } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'

const __dirname       = path.dirname(fileURLToPath(import.meta.url))
const JUNIOR_DIR      = path.join(homedir(), '.junior')
const SYNTH_DIR       = path.join(JUNIOR_DIR, 'synthesis', 'daily')
const HEALTH_FILE     = path.join(JUNIOR_DIR, 'health_history.json')
const MODEL_FILE      = path.join(JUNIOR_DIR, 'memory', 'behavioral_model.json')
const TRENDS_FILE     = path.join(JUNIOR_DIR, 'habit_trends.json')
const GOALS_FILE      = path.join(__dirname, '../memory/goals.json')

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

// ── Data loaders ──────────────────────────────────────────────────────────────

function loadAllDailySynth() {
  if (!fs.existsSync(SYNTH_DIR)) return []
  return fs.readdirSync(SYNTH_DIR)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(SYNTH_DIR, f), 'utf8')) }
      catch { return null }
    })
    .filter(Boolean)
}

function loadHealthHistory() {
  const h = readJson(HEALTH_FILE)
  if (!h) return []
  return Object.entries(h)
    .map(([date, v]) => ({ date, ...v }))
    .filter(e => e.date >= '2026-01-01')
    .sort((a, b) => a.date.localeCompare(b.date))
}

// ── Statistical helpers ───────────────────────────────────────────────────────

function avg(arr) {
  const v = arr.filter(x => x != null && !isNaN(x))
  return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : null
}

function trend(values) {
  // Simple linear trend: positive = improving, negative = declining
  const v = values.filter(x => x != null)
  if (v.length < 3) return null
  const n = v.length
  const mean_x = (n - 1) / 2
  const mean_y = v.reduce((s, x) => s + x, 0) / n
  let num = 0, den = 0
  for (let i = 0; i < n; i++) {
    num += (i - mean_x) * (v[i] - mean_y)
    den += (i - mean_x) ** 2
  }
  if (den === 0) return 0
  return Math.round((num / den) * 100) / 100
}

function trendLabel(slope, metric) {
  // trend() returns null when there are <3 real samples. Callers used `trend ?? 0`, which turned
  // "no data" into slope 0 → "stable" — so Junior asserted "HRV/steps stable" and "walk to hit 8k"
  // off ZERO data. Surface the absence honestly instead of inventing a flat trend.
  if (slope == null) return 'insufficient_data'
  const thresholds = {
    steps:   100,
    hrv:     2,
    sleep:   10,
    focus:   5,
    hr:      1,
  }
  const t = thresholds[metric] ?? 1
  if (Math.abs(slope) < t) return 'stable'
  return slope > 0 ? 'improving' : 'declining'
}

function pct(current, baseline) {
  if (!current || !baseline) return null
  return Math.round((current / baseline) * 100)
}

// Compute rolling window averages (7d, 30d, all-time)
function windowAvg(data, key, days) {
  const cutoff = new Date(Date.now() - days * 86400000).toISOString().split('T')[0]
  const slice = data.filter(d => d.date >= cutoff).map(d => d[key]).filter(x => x != null)
  return avg(slice)
}

// ── Habit extraction from daily synthesis ─────────────────────────────────────

function extractDailyHabits(days) {
  return days.map(d => ({
    date:              d.date,
    focusMinutes:      d.work?.totalFocusMinutes ?? null,
    entertainmentMins: d.work?.entertainmentMinutes ?? null,
    longestSession:    d.work?.longestSessionMinutes ?? null,
    peakFocusHour:     d.work?.peakFocusHour ?? null,
    totalSongs:        d.music?.totalSongs ?? null,
    listeningMins:     d.music?.listeningMinutes ?? null,
    dayScore:          d.dayScore ?? null,
    steps:             d.health?.steps ?? null,
    hrv:               null, // from health_history
    wakeTime:          d.sleep?.wakeTime ?? null,
    sleepDurMins:      d.sleep?.durationMinutes ?? null,
  }))
}

// ── Goal progress ─────────────────────────────────────────────────────────────

function buildGoalProgress(goals, model, recentDays) {
  if (!goals) return []
  const results = []

  for (const [domain, goal] of Object.entries(goals)) {
    const item = { domain, goal: JSON.stringify(goal) }

    if (domain === 'career') {
      const target = goal.target_salary
      item.target = target
      const focusAvg = avg(recentDays.map(d => d.focusMinutes))
      item.signal = focusAvg ? `Avg daily focus: ${focusAvg}min` : 'no data'
      item.gap = focusAvg && focusAvg < 240 ? 'Focus below 4h/day — increase deep work time' : null
    }

    results.push(item)
  }
  return results
}

// ── Core analysis ─────────────────────────────────────────────────────────────

export async function runHabitAnalysis() {
  console.log('[habits] starting longitudinal habit analysis...')

  const days      = loadAllDailySynth()
  const health    = loadHealthHistory()
  const model     = readJson(MODEL_FILE)
  const goals     = readJson(GOALS_FILE)

  if (days.length < 3) {
    console.log('[habits] not enough daily data yet — need 3+ days')
    return null
  }

  const habits = extractDailyHabits(days)

  // Merge HRV/steps/HR AND SLEEP from health_history into habits. Sleep was omitted here, so
  // metrics.sleep.* stayed null even though health_history carries sleepMinutes (e.g. 502) — which
  // made the "No sleep data — connect HealthKit" nag fire forever and the LLM insight catastrophize
  // "flying blind" while the Watch was in fact recording a full night. daily-synth's own
  // sleep.durationMinutes is unpopulated, so health_history is the real source.
  const healthByDate = Object.fromEntries(health.map(h => [h.date, h]))
  for (const h of habits) {
    const hh = healthByDate[h.date]
    if (hh) {
      h.hrv          = hh.hrv   ?? null
      h.steps        = h.steps  ?? hh.steps ?? null
      h.hr           = hh.avgHR ?? null
      h.sleepDurMins = h.sleepDurMins ?? hh.sleepMinutes ?? null
    }
  }

  const last7  = habits.slice(-7)
  const last14 = habits.slice(-14)
  const last30 = habits.slice(-30)

  // ── Metric windows ────────────────────────────────────────────────────────
  const metrics = {
    focus: {
      avg7:    avg(last7.map(d => d.focusMinutes)),
      avg14:   avg(last14.map(d => d.focusMinutes)),
      avg30:   avg(last30.map(d => d.focusMinutes)),
      allTime: avg(habits.map(d => d.focusMinutes)),
      trend:   trend(last14.map(d => d.focusMinutes)),
      values:  habits.map(d => ({ date: d.date, v: d.focusMinutes })),
    },
    hrv: {
      avg7:    avg(last7.map(d => d.hrv)),
      avg14:   avg(last14.map(d => d.hrv)),
      allTime: model?.health?.avgHRV ?? avg(habits.map(d => d.hrv)),
      trend:   trend(last14.map(d => d.hrv)),
      values:  habits.map(d => ({ date: d.date, v: d.hrv })),
    },
    steps: {
      avg7:    avg(last7.map(d => d.steps)),
      avg14:   avg(last14.map(d => d.steps)),
      allTime: model?.health?.avgDailySteps ?? avg(habits.map(d => d.steps)),
      trend:   trend(last14.map(d => d.steps)),
      values:  habits.map(d => ({ date: d.date, v: d.steps })),
    },
    sleep: {
      avg7:    avg(last7.map(d => d.sleepDurMins)),
      avg14:   avg(last14.map(d => d.sleepDurMins)),
      allTime: avg(habits.map(d => d.sleepDurMins)),
      trend:   trend(last14.map(d => d.sleepDurMins)),
      values:  habits.map(d => ({ date: d.date, v: d.sleepDurMins })),
    },
    hr: {
      avg7:    avg(last7.map(d => d.hr)),
      allTime: model?.health?.allTimeAvgHR ?? avg(habits.map(d => d.hr)),
      trend:   trend(last14.map(d => d.hr)),
    },
  }

  // ── Trend directions ───────────────────────────────────────────────────────
  const directions = {
    focus: trendLabel(metrics.focus.trend, 'focus'),
    hrv:   trendLabel(metrics.hrv.trend,   'hrv'),
    steps: trendLabel(metrics.steps.trend, 'steps'),
    sleep: trendLabel(metrics.sleep.trend, 'sleep'),
    hr:    trendLabel(metrics.hr.trend == null ? null : -metrics.hr.trend, 'hr'), // lower HR = improving
  }

  // ── VS baseline ───────────────────────────────────────────────────────────
  const vsPrev = {
    focus: metrics.focus.avg7 && metrics.focus.avg14
      ? Math.round(metrics.focus.avg7 - metrics.focus.avg14) : null,
    steps: metrics.steps.avg7 && metrics.steps.avg14
      ? Math.round(metrics.steps.avg7 - metrics.steps.avg14) : null,
    hrv: metrics.hrv.avg7 && metrics.hrv.allTime
      ? pct(metrics.hrv.avg7, metrics.hrv.allTime) : null,
  }

  // ── Pattern-based why inference (no LLM — pure logic) ─────────────────────
  const whyChanging = []

  // HRV declining + late night focus → overtraining / sleep debt
  if (directions.hrv === 'declining' && model?.work?.peakFocusHours?.some(h => h >= 0 && h <= 4)) {
    whyChanging.push({ signal: 'hrv_declining_late_work', text: 'HRV falling — late-night coding (after midnight) is accumulating sleep debt' })
  }

  // Steps declining → less movement. Require a REAL avg (was `?? 0`, which read no-data as 0 < 5000
  // and fired "steps dropping below 5k" from zero data).
  if (directions.steps === 'declining' && metrics.steps.avg7 != null && metrics.steps.avg7 < 5000) {
    whyChanging.push({ signal: 'low_steps', text: 'Step count dropping below 5k — likely more sedentary work sessions' })
  }

  // Focus declining → distraction increase
  if (directions.focus === 'declining') {
    const distCount = avg(last7.map(d => d.entertainmentMins))
    if (distCount && distCount > 30) {
      whyChanging.push({ signal: 'focus_distraction', text: `Focus declining — entertainment mins creeping up (avg ${distCount}min/day this week)` })
    } else {
      whyChanging.push({ signal: 'focus_declining', text: 'Focus minutes declining — check for context switching or fatigue' })
    }
  }

  // Focus improving → positive reinforcement
  if (directions.focus === 'improving' && (vsPrev.focus ?? 0) > 20) {
    whyChanging.push({ signal: 'focus_improving', text: `Focus up ${vsPrev.focus}min vs previous week — momentum building` })
  }

  // Sleep data GENUINELY missing → flag it (only when truly null; sleep is now merged from
  // health_history above, so this no longer fires while a real night is on record).
  if (metrics.sleep.avg7 == null) {
    whyChanging.push({ signal: 'sleep_no_data', text: 'No sleep data from iPhone — connect Health kit sync for better sleep tracking' })
  }

  // ── Recommendations ────────────────────────────────────────────────────────
  const recommendations = []

  if (directions.hrv === 'declining') {
    recommendations.push({ priority: 'high', area: 'recovery', action: 'Stop work by midnight for 7 days, check HRV recovery' })
  }
  if (metrics.steps.avg7 != null && metrics.steps.avg7 < 5000) {
    recommendations.push({ priority: 'medium', area: 'movement', action: '10-min walk after lunch or dinner — targets 8k steps with minimal time cost' })
  }
  if (metrics.focus.avg7 != null && metrics.focus.avg7 < 180) {
    recommendations.push({ priority: 'high', area: 'work', action: 'Block 9am–12pm as distraction-free zone — 3h deep work before decision fatigue sets in' })
  }
  if (directions.focus === 'improving') {
    recommendations.push({ priority: 'low', area: 'work', action: 'Streak active — protect morning routine, avoid late-night meetings' })
  }

  // ── Goal progress ──────────────────────────────────────────────────────────
  const goalProgress = buildGoalProgress(goals, model, last14)

  // ── LLM synthesis (optional — only runs if we have enough signal) ──────────
  let llmInsight = null
  const dataLines = [
    `Focus last 7d avg: ${metrics.focus.avg7 ?? 'N/A'}min/day (14d: ${metrics.focus.avg14 ?? 'N/A'}min, trend: ${directions.focus})`,
    `HRV last 7d avg: ${metrics.hrv.avg7 ?? 'N/A'}ms (baseline: ${metrics.hrv.allTime ?? 'N/A'}ms, trend: ${directions.hrv})`,
    `Steps last 7d avg: ${metrics.steps.avg7 ?? 'N/A'}/day (trend: ${directions.steps})`,
    `Sleep last 7d avg: ${metrics.sleep.avg7 ? Math.round(metrics.sleep.avg7 / 60 * 10) / 10 + 'h' : 'N/A'} (trend: ${directions.sleep})`,
    habits.length > 0 ? `Data range: ${habits[0].date} → ${habits[habits.length - 1].date} (${habits.length} days)` : '',
    `Peak focus hours: ${model?.work?.peakFocusHours?.join(', ') ?? 'unknown'}`,
    whyChanging.length ? `Detected signals: ${whyChanging.map(w => w.text).join('; ')}` : '',
  ].filter(Boolean).join('\n')

  if (days.length >= 5) {
    try {
      const resp = await callLLM([
        {
          role: 'system',
          content: `You are Junior analyzing Manvir's habits. He is 22, a developer building an AI OS, based in Punjab.
Be specific and actionable. Max 3 sentences. No fluff. Reference actual numbers.
Focus on the most important insight about what is changing and why.
TONE: honest and measured — never catastrophize. Do NOT say "critical", "failure", "flying blind",
"running on fumes", "recovery debt" or similar. "N/A" or "insufficient_data" means a sensor simply
wasn't recording — treat it as a data gap to note in passing, NEVER as a health problem or crisis, and
never build the insight around missing data. If the only real signal is one metric, talk about that one.`,
        },
        {
          role: 'user',
          content: `Habit data:\n${dataLines}\n\nWhat is the single most important pattern here and what should he do about it?`,
        },
      ], null, MODELS.GEMMA, 0.4)
      llmInsight = (resp.content ?? '').trim().slice(0, 400)
    } catch {}
  }

  const result = {
    updatedAt: new Date().toISOString(),
    daysAnalyzed: habits.length,
    dataRange: habits.length ? { from: habits[0].date, to: habits[habits.length - 1].date } : null,
    metrics,
    directions,
    vsPrev,
    whyChanging,
    recommendations,
    goalProgress,
    llmInsight,
    // Latest day for quick dashboard reads
    latest: habits[habits.length - 1] ?? null,
  }

  // Write atomically
  const tmp = TRENDS_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(result, null, 2))
  fs.renameSync(tmp, TRENDS_FILE)

  console.log(`[habits] analysis complete: ${habits.length} days | focus:${directions.focus} hrv:${directions.hrv} steps:${directions.steps}`)
  if (llmInsight) console.log(`[habits] insight: ${llmInsight.slice(0, 100)}`)

  return result
}

// Load from file (fast — no recomputation)
export function loadHabitTrends() {
  return readJson(TRENDS_FILE)
}
