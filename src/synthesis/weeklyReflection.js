import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import dotenv from 'dotenv'
dotenv.config()

import { readRecentSummaries } from './dailySummary.js'
import { loadBehavioralModel, saveBehavioralModel } from '../memory/behavioral/schema.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const JUNIOR_DIR = path.join(homedir(), '.junior')
const WEEKLY_DIR = path.join(JUNIOR_DIR, 'synthesis', 'weekly')
const STATE_FILE = path.join(JUNIOR_DIR, 'state.json')
const BOT_TOKEN  = process.env.TELEGRAM_BOT_TOKEN

function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const weekNum = Math.ceil((((d - yearStart) / 86400000) + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`
}

function stddev(arr) {
  if (arr.length < 2) return 0
  const mean = arr.reduce((s, v) => s + v, 0) / arr.length
  return Math.sqrt(arr.reduce((s, v) => s + (v - mean) ** 2, 0) / arr.length)
}

function blend(oldVal, newVal, alpha = 0.3) {
  if (oldVal == null) return newVal
  if (newVal == null) return oldVal
  return Math.round((alpha * newVal + (1 - alpha) * oldVal) * 10) / 10
}

async function ollama(system, user, maxTokens = 250) {
  try {
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        stream: false,
        think: false,   // capped call: the thinking channel otherwise eats the budget → empty content
        options: { temperature: 0.5, num_predict: maxTokens },
      }),
      signal: AbortSignal.timeout(30000),
    })
    const data = await res.json()
    return (data.message?.content || '').trim() || null
  } catch { return null }
}

export async function buildWeeklyReflection(weekKey = null) {
  const summaries = readRecentSummaries(7)
  if (summaries.length < 2) {
    console.log('[weekly] not enough data (need ≥2 days), skipping')
    return null
  }

  if (!weekKey) weekKey = isoWeek()

  // ── Week stats ─────────────────────────────────────────────────────────────

  const focusMins  = summaries.map(s => s.work?.totalFocusMinutes ?? 0)
  const sleepMins  = summaries.map(s => s.sleep?.durationMinutes).filter(v => v != null)
  const stepValues = summaries.map(s => s.health?.steps).filter(v => v != null)
  const dayScores  = summaries.map(s => s.dayScore ?? 0)
  const songCounts = summaries.map(s => s.music?.totalSongs ?? 0)

  const avgFocusMinutes   = Math.round(focusMins.reduce((a, b) => a + b, 0) / focusMins.length)
  const totalFocusMinutes = focusMins.reduce((a, b) => a + b, 0)
  const bestFocusDay      = summaries[focusMins.indexOf(Math.max(...focusMins))]?.date ?? null

  const hourCounts = {}
  for (const s of summaries) {
    const h = s.work?.peakFocusHour
    if (h != null) hourCounts[h] = (hourCounts[h] || 0) + 1
  }
  const peakFocusHour = Object.keys(hourCounts).length
    ? Number(Object.entries(hourCounts).sort((a, b) => b[1] - a[1])[0][0])
    : null

  const avgSleepMinutes  = sleepMins.length
    ? Math.round(sleepMins.reduce((a, b) => a + b, 0) / sleepMins.length) : null
  const sleepConsistency = sleepMins.length >= 2
    ? Math.max(0, Math.round(10 - stddev(sleepMins) / 10)) : null
  const missedSleepDays  = summaries.filter(s => !s.sleep?.durationMinutes).length

  const workoutDays = summaries.filter(s => s.health?.workoutDone).length
  const avgSteps    = stepValues.length
    ? Math.round(stepValues.reduce((a, b) => a + b, 0) / stepValues.length) : null

  const totalSongs     = songCounts.reduce((a, b) => a + b, 0)
  const avgSongsPerDay = Math.round(totalSongs / summaries.length)

  const genreAgg = {}, moodAgg = {}
  for (const s of summaries) {
    for (const [g, c] of Object.entries(s.music?.genres || {})) genreAgg[g] = (genreAgg[g] || 0) + c
    for (const [m, c] of Object.entries(s.music?.moods  || {}))  moodAgg[m]  = (moodAgg[m]  || 0) + c
  }
  const dominantGenre = Object.keys(genreAgg).length
    ? Object.entries(genreAgg).sort((a, b) => b[1] - a[1])[0][0] : null
  const dominantMood  = Object.keys(moodAgg).length
    ? Object.entries(moodAgg).sort((a, b) => b[1] - a[1])[0][0]  : null

  const learningSummaries  = summaries.filter(s => s.browser?.learningRatio != null)
  const avgLearningRatio   = learningSummaries.length
    ? Math.round(learningSummaries.reduce((a, s) => a + s.browser.learningRatio, 0) / learningSummaries.length * 100) / 100
    : null

  const avgDayScore = Math.round(dayScores.reduce((a, b) => a + b, 0) / dayScores.length * 10) / 10
  const bestDay     = summaries[dayScores.indexOf(Math.max(...dayScores))]?.date ?? null
  const worstDay    = summaries[dayScores.indexOf(Math.min(...dayScores))]?.date ?? null

  const stats = {
    work:    { avgFocusMinutes, totalFocusMinutes, bestFocusDay, peakFocusHour },
    sleep:   { avgSleepMinutes, consistencyScore: sleepConsistency, missedSleepDays },
    music:   { totalSongs, avgSongsPerDay, dominantGenre, dominantMood },
    health:  { avgSteps, workoutDays },
    browser: { avgLearningRatio },
    overall: { avgDayScore, bestDay, worstDay, daysTracked: summaries.length },
  }

  // ── Drift detection ───────────────────────────────────────────────────────

  const model  = loadBehavioralModel() ?? {}
  const drifts = []

  const modelSleep = model?.sleep?.avgDurationMinutes ?? null
  if (modelSleep && avgSleepMinutes != null && Math.abs(avgSleepMinutes - modelSleep) > 45) {
    const dir = avgSleepMinutes < modelSleep ? 'down' : 'up'
    drifts.push(`sleep ${dir} by ${Math.abs(avgSleepMinutes - modelSleep)}min`)
  }

  const modelFocus = model?.work?.avgSessionLengthMinutes ?? null
  if (modelFocus && avgFocusMinutes > 0) {
    const pct = Math.abs(avgFocusMinutes - modelFocus) / modelFocus
    if (pct > 0.2) {
      const dir = avgFocusMinutes < modelFocus ? 'down' : 'up'
      drifts.push(`focus ${dir} ${Math.round(pct * 100)}%`)
    }
  }

  const modelWorkouts = model?.health?.workoutFrequencyPerWeek ?? null
  if (modelWorkouts && Math.abs(workoutDays - modelWorkouts) > 1) {
    const dir = workoutDays < modelWorkouts ? 'below' : 'above'
    drifts.push(`workouts ${dir} norm (${workoutDays} vs ${modelWorkouts})`)
  }

  const modelSteps = model?.health?.avgDailySteps ?? null
  if (modelSteps && avgSteps != null && Math.abs(avgSteps - modelSteps) > 1000) {
    const dir = avgSteps < modelSteps ? 'down' : 'up'
    drifts.push(`steps ${dir} by ${Math.abs(avgSteps - modelSteps).toLocaleString()}`)
  }

  // ── Narrative ─────────────────────────────────────────────────────────────

  const narratives = summaries.map(s => s.narrative).filter(Boolean)

  const sysPrompt = 'You are Manvir\'s personal AI assistant. Write a 3-4 sentence weekly reflection in a direct, mentor tone. Reference specific numbers. No filler phrases like "This week". Start with a concrete observation.'
  const userPrompt =
    `Week ${weekKey} for Manvir:\n` +
    `- Focus: ${avgFocusMinutes}min/day avg (${totalFocusMinutes}min total), best day ${bestFocusDay ?? 'N/A'}\n` +
    `- Sleep: ${avgSleepMinutes != null ? avgSleepMinutes + 'min avg' : 'not tracked'}, consistency ${sleepConsistency ?? 'N/A'}/10, ${missedSleepDays} days untracked\n` +
    `- Workout: ${workoutDays} session${workoutDays !== 1 ? 's' : ''}${avgSteps ? `, ${avgSteps.toLocaleString()} avg steps` : ''}\n` +
    `- Music: ${totalSongs} songs, genre ${dominantGenre ?? 'unknown'}, mood ${dominantMood ?? 'unknown'}\n` +
    `- Score: ${avgDayScore}/10 avg (best ${bestDay ?? 'N/A'}, worst ${worstDay ?? 'N/A'})` +
    (drifts.length ? `\n- Changes vs baseline: ${drifts.join(', ')}` : '') +
    (narratives.length ? `\nDaily notes: ${narratives.slice(0, 5).join(' | ')}` : '') +
    '\n\nWrite the reflection now.'

  let narrative = await ollama(sysPrompt, userPrompt, 200)

  if (!narrative) {
    const parts = [`${weekKey}: ${summaries.length}-day snapshot.`]
    if (avgFocusMinutes) parts.push(`Averaged ${avgFocusMinutes}min focus/day.`)
    if (workoutDays)     parts.push(`${workoutDays} workout session${workoutDays > 1 ? 's' : ''}.`)
    if (avgSleepMinutes) parts.push(`Sleep avg ${(avgSleepMinutes / 60).toFixed(1)}h.`)
    narrative = parts.join(' ')
  }

  // ── Update behavioral model ───────────────────────────────────────────────

  if (!model.work)   model.work   = {}
  if (!model.sleep)  model.sleep  = {}
  if (!model.health) model.health = {}
  if (!model.music)  model.music  = {}

  if (avgFocusMinutes)  model.work.avgSessionLengthMinutes   = blend(model.work.avgSessionLengthMinutes, avgFocusMinutes)
  if (avgSleepMinutes)  model.sleep.avgDurationMinutes       = blend(model.sleep.avgDurationMinutes, avgSleepMinutes)
  if (sleepConsistency) model.sleep.consistency              = blend(model.sleep.consistency, sleepConsistency)
  if (avgSteps)         model.health.avgDailySteps           = blend(model.health.avgDailySteps, avgSteps)
  if (workoutDays)      model.health.workoutFrequencyPerWeek = blend(model.health.workoutFrequencyPerWeek, workoutDays)
  if (avgSongsPerDay)   model.music.avgSongsPerDay           = blend(model.music.avgSongsPerDay, avgSongsPerDay)

  if (narratives.length >= 3) {
    const phase = await ollama(
      'Identify Manvir\'s current life phase in 3-6 words. Examples: "deep build phase", "recovery and recharge", "academic sprint". Reply with ONLY the phase name, no punctuation.',
      narratives.slice(-7).join(' | '),
      20
    )
    if (phase && phase.length < 50) {
      if (!model.identity) model.identity = {}
      model.identity.currentPhase = phase
    }
  }

  saveBehavioralModel(model)
  console.log('[weekly] behavioral model updated')

  // ── Save to disk ──────────────────────────────────────────────────────────

  fs.mkdirSync(WEEKLY_DIR, { recursive: true })
  const result = {
    weekKey,
    generatedAt: new Date().toISOString(),
    narrative,
    drifts,
    stats,
    dailySummaries: summaries.map(s => s.date),
  }
  fs.writeFileSync(path.join(WEEKLY_DIR, `${weekKey}.json`), JSON.stringify(result, null, 2))
  console.log(`[weekly] saved ${weekKey}.json`)

  await sendWeeklySummary(result)
  return result
}

async function sendWeeklySummary(result) {
  try {
    const state  = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    const chatId = Object.values(state.chatIds || {})[0]
    if (!chatId) return

    const { weekKey, narrative, stats, drifts } = result
    const s = stats

    const sleepStr = s.sleep.avgSleepMinutes
      ? `${(s.sleep.avgSleepMinutes / 60).toFixed(1)}h avg · consistency ${s.sleep.consistencyScore ?? '—'}/10`
      : 'not tracked'

    const lines = [
      `📊 *Week ${weekKey}*`,
      '',
      narrative,
      '',
      `*Focus:* ${s.work.avgFocusMinutes}min/day · ${s.work.totalFocusMinutes}min total`,
      `*Sleep:* ${sleepStr}`,
      `*Workout:* ${s.health.workoutDays} session${s.health.workoutDays !== 1 ? 's' : ''}${s.health.avgSteps ? ` · ${s.health.avgSteps.toLocaleString()} steps/day` : ''}`,
      `*Music:* ${s.music.totalSongs} songs · ${s.music.dominantGenre ?? 'various'}`,
      `*Day score:* ${s.overall.avgDayScore}/10 avg`,
    ]

    if (drifts.length) lines.push('', `⚠️ *vs baseline:* ${drifts.join(', ')}`)

    const tsUnix = Math.floor(Date.now() / 1000)
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[
          { text: '📈 Full Stats', callback_data: `ws|full|${weekKey}|${tsUnix}` },
        ]] },
      }),
    })
    console.log('[weekly] Telegram message sent')
  } catch (err) {
    console.error('[weekly] Telegram send error:', err.message)
  }
}

export function readWeeklySummary(weekKey) {
  try {
    return JSON.parse(fs.readFileSync(path.join(WEEKLY_DIR, `${weekKey}.json`), 'utf8'))
  } catch { return null }
}
