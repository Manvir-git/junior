import '../utils/processGuard.js'
import express from 'express'
import cors from 'cors'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'
import dotenv from 'dotenv'
dotenv.config()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const JUNIOR_DIR      = path.join(homedir(), '.junior')
const SYNTH_DAILY     = path.join(JUNIOR_DIR, 'synthesis', 'daily')
const SYNTH_WEEKLY    = path.join(JUNIOR_DIR, 'synthesis', 'weekly')
const PERMISSIONS_FILE = path.join(JUNIOR_DIR, 'permissions.json')
const FOCUS_FILE      = path.join(JUNIOR_DIR, 'focus_events.jsonl')

const app = express()
app.use(cors())
app.use(express.json())

// ── helpers ───────────────────────────────────────────────────────────────────

function readJSON(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback }
}

function writeJSON(p, data) {
  fs.writeFileSync(p, JSON.stringify(data, null, 2))
}

function todayStr() { return new Date().toISOString().split('T')[0] }

function readSynthDaily(dateStr) {
  return readJSON(path.join(SYNTH_DAILY, `${dateStr}.json`))
}

function readLatestWeekly() {
  try {
    const files = fs.readdirSync(SYNTH_WEEKLY)
      .filter(f => f.endsWith('.json'))
      .sort()
      .reverse()
    if (!files.length) return null
    return readJSON(path.join(SYNTH_WEEKLY, files[0]))
  } catch { return null }
}

function getRecentDailySummaries(n = 7) {
  const results = []
  for (let i = 0; i < n; i++) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    const dateStr = d.toISOString().split('T')[0]
    const s = readSynthDaily(dateStr)
    if (s) results.push({ date: dateStr, ...s })
  }
  return results
}

function loadPermissions() {
  return readJSON(PERMISSIONS_FILE, {
    proactiveRecs:    true,
    morningBriefing:  true,
    musicQueue:       true,
    healthChecks:     true,
    focusChecks:      true,
    workoutChecks:    true,
    sleepChecks:      true,
    hydrationChecks:  true,
  })
}

function getPm2List() {
  try {
    const raw = execSync('pm2 jlist', { timeout: 5000, encoding: 'utf8' })
    return JSON.parse(raw)
  } catch { return [] }
}

const ICLOUD_BASE = path.join(
  homedir(),
  'Library/Mobile Documents/iCloud~dk~simonbs~Scriptable/Documents/Junior'
)

function getWorkingOn() {
  try {
    const today   = todayStr()
    const content = fs.readFileSync(FOCUS_FILE, 'utf8')
    const lines   = content.trim().split('\n').filter(Boolean).slice(-20)
    const parsed  = lines
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && e.app && e.ts && e.ts.startsWith(today))
    if (!parsed.length) return null
    const last = parsed[parsed.length - 1]
    return {
      app:        last.app,
      title:      (last.window_title || '').slice(0, 60),
      minutesAgo: Math.round((Date.now() - new Date(last.ts).getTime()) / 60000),
    }
  } catch { return null }
}

function getAwake(workingOn) {
  if (workingOn && workingOn.minutesAgo < 30) return true
  // Check if any focus events today
  try {
    const today   = todayStr()
    const content = fs.readFileSync(FOCUS_FILE, 'utf8')
    const lines   = content.trim().split('\n').filter(Boolean)
    return lines.some(l => l.includes(`"${today}`))
  } catch { return false }
}

function getMusicNow() {
  // 1. iCloud now_playing.json (< 10 min fresh)
  try {
    const np     = JSON.parse(fs.readFileSync(path.join(ICLOUD_BASE, 'now_playing.json'), 'utf8'))
    const ageMs  = Date.now() - new Date(np.writtenAt).getTime()
    if (ageMs < 10 * 60000 && np.title) {
      return { title: np.title, artist: np.artist || null, source: 'iphone' }
    }
  } catch {}
  // 2. Last music event in today's event store (< 30 min)
  try {
    const raw = fs.readFileSync(path.join(JUNIOR_DIR, 'events', `${todayStr()}.jsonl`), 'utf8')
    const events = raw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e?.domain === 'music' && e.data?.title)
    if (events.length) {
      const last   = events[events.length - 1]
      const ageMs  = Date.now() - new Date(last.ts).getTime()
      if (ageMs < 30 * 60000) {
        return { title: last.data.title, artist: last.data.artist || null, source: last.data.source || 'mac' }
      }
    }
  } catch {}
  // 3. Last entry in song_registry
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'song_registry.json'), 'utf8'))
    const arr = Array.isArray(reg) ? reg : Object.values(reg)
    if (arr.length) {
      const last = arr[arr.length - 1]
      return { title: last.song ?? last.title, artist: last.artist || null, source: 'registry' }
    }
  } catch {}
  return null
}

function getLastMusicEventTs() {
  try {
    const raw = fs.readFileSync(path.join(JUNIOR_DIR, 'events', `${todayStr()}.jsonl`), 'utf8')
    const events = raw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e?.domain === 'music')
    return events.length ? events[events.length - 1]?.ts : null
  } catch { return null }
}

// ── GET /api/status ───────────────────────────────────────────────────────────

app.get('/api/status', async (req, res) => {
  try {
    const processes = getPm2List().map(p => ({
      name:   p.name,
      status: p.pm2_env?.status,
      pid:    p.pid,
      uptime: p.pm2_env?.pm_uptime,
      restarts: p.pm2_env?.restart_time,
      memory: p.monit?.memory,
      cpu:    p.monit?.cpu,
    }))

    const fired = readJSON(path.join(JUNIOR_DIR, 'recommendations_fired.json'), {})
    const lastProactive = Object.entries(fired)
      .map(([cat, v]) => ({ category: cat, lastFired: v.lastFired, count: v.count }))
      .filter(e => e.lastFired)
      .sort((a, b) => b.lastFired.localeCompare(a.lastFired))[0] ?? null

    const behavioral = readJSON(path.join(JUNIOR_DIR, 'memory', 'behavioral_model.json'))
    const briefing   = readJSON(path.join(JUNIOR_DIR, 'briefing_sent.json'))

    const todayEventFiles = (() => {
      try {
        const dateStr = todayStr()
        const raw = fs.readFileSync(path.join(JUNIOR_DIR, 'events', `${dateStr}.jsonl`), 'utf8')
        return raw.trim().split('\n').filter(Boolean).length
      } catch { return 0 }
    })()

    res.json({
      processes,
      lastProactive,
      lastLearningPass:     behavioral?.lastUpdated ?? null,
      briefingSent:         briefing?.sentAt ?? null,
      todayEventCount:      todayEventFiles,
      musicObserverLastEvent: getLastMusicEventTs(),
      uptime:               process.uptime(),
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── Health fallback: read recent event-store health snapshots ─────────────────

function getHealthFromEventStore(lookbackDays = 2) {
  const events = []
  for (let i = 0; i <= lookbackDays; i++) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    const dateStr = d.toISOString().split('T')[0]
    try {
      const raw = fs.readFileSync(path.join(JUNIOR_DIR, 'events', `${dateStr}.jsonl`), 'utf8')
      raw.trim().split('\n').filter(Boolean).forEach(l => {
        try {
          const e = JSON.parse(l)
          if (e.domain === 'health' && e.data) events.push({ ...e, _dateStr: dateStr })
        } catch {}
      })
    } catch {}
  }
  if (!events.length) return null

  // Use the most recent health snapshot
  const last = events[events.length - 1]
  const today = todayStr()
  const isToday = last._dateStr === today
  const behavioral = readJSON(path.join(JUNIOR_DIR, 'memory', 'behavioral_model.json'))

  return {
    today: {
      steps:          last.data.steps ?? null,
      activeCalories: null,
      exerciseMinutes: null,
      avgHR:          last.data.heartRate ?? null,
      restingHR:      null,
    },
    lastSleep: null,
    lastWorkout: null,
    latestHRV: null,
    sevenDay: {
      avgSteps:        behavioral?.health?.avgDailySteps ?? null,
      avgSleepMinutes: null,
      avgRestingHR:    null,
      avgHRV:          null,
      workoutCount:    null,
    },
    _source:     'event_store',
    _sourceDate: last._dateStr,
    _isToday:    isToday,
  }
}

// ── GET /api/now ──────────────────────────────────────────────────────────────

app.get('/api/now', async (req, res) => {
  try {
    const [
      { getCurrentState },
      { getEventStats },
      { getLatestHealthSnapshot },
      { getLatestIphoneSnapshot },
    ] = await Promise.all([
      import('../observer/routineObserver.js'),
      import('../events/logEvent.js'),
      import('../health/healthReader.js'),
      import('../integrations/iphoneLog.js'),
    ])

    const [currentState, todayEvents, health, iphone] = await Promise.all([
      getCurrentState().catch(() => null),
      getEventStats(1),
      getLatestHealthSnapshot().catch(() => null),
      getLatestIphoneSnapshot().catch(() => null),
    ])

    const weather    = readJSON(path.join(JUNIOR_DIR, 'weather_cache.json'))
    const workingOn  = getWorkingOn()
    const musicNow   = getMusicNow()
    const awake      = getAwake(workingOn) || !!(currentState?.awake)

    // When health_reader is unavailable, build health object from iphone healthSnap
    const behavioral = readJSON(path.join(JUNIOR_DIR, 'memory', 'behavioral_model.json'))
    const snap = iphone?.healthSnap ?? null
    const effectiveHealth = health ?? (snap ? {
      today: {
        steps:           snap.steps          ?? null,
        activeCalories:  snap.activeCalories ?? null,
        exerciseMinutes: null,
        avgHR:           snap.heartRate      ?? null,
        restingHR:       snap.restingHR      ?? null,
      },
      lastSleep:   null,
      lastWorkout: null,
      latestHRV:   snap.hrv ?? null,
      sevenDay: {
        avgSteps:        behavioral?.health?.avgDailySteps  ?? null,
        avgSleepMinutes: behavioral?.sleep?.avgSleepMinutes ?? null,
        avgRestingHR:    behavioral?.health?.avgRestingHR   ?? null,
        avgHRV:          behavioral?.health?.avgHRV         ?? null,
        workoutCount:    null,
      },
      _source: 'iphone_snapshot',
    } : null)

    res.json({ currentState, todayEvents, health: effectiveHealth, iphone, weather, workingOn, musicNow, awake })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/memory ───────────────────────────────────────────────────────────

app.get('/api/memory', async (req, res) => {
  try {
    const { loadIdentity, loadBehavioralModel } = await import('../memory/behavioral/schema.js')
    const { getWorking } = await import('../memory/workingMemory.js')

    // Live computed facts (~/.junior/memory/facts) — where writeFact actually writes. Was reading the
    // stale git-tracked src/memory copies, so the dashboard never reflected real memory.
    const memDir = path.join(JUNIOR_DIR, 'memory', 'facts')
    const facts = {}
    const memFiles = ['personal', 'preferences', 'behaviour', 'goals', 'people',
                      'schedule', 'technology', 'work_environment', 'communication']
    for (const f of memFiles) {
      const p = path.join(memDir, `${f}.json`)
      facts[f] = readJSON(p, {})
    }

    const relationships = readJSON(path.join(memDir, 'relationships.json'))

    let identity = null
    try { identity = loadIdentity() } catch {}

    res.json({
      identity,
      behavioral: loadBehavioralModel(),
      facts,
      relationships,
      working: getWorking(),
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/recommendations ──────────────────────────────────────────────────

app.get('/api/recommendations', async (req, res) => {
  try {
    const { getTodayEvents } = await import('../events/logEvent.js')
    const { loadBehavioralModel } = await import('../memory/behavioral/schema.js')

    const fired   = readJSON(path.join(JUNIOR_DIR, 'recommendations_fired.json'), {})
    const model   = loadBehavioralModel()
    const moodEvt = getTodayEvents('mood')
    const feedback = moodEvt.filter(e => e.event === 'recommendation_feedback')
    const sent     = moodEvt.filter(e => e.event === 'recommendation_sent')

    res.json({
      fired,
      sent,
      feedback,
      ignored:  model?.suggestions?.ignoredCategories  ?? [],
      accepted: model?.suggestions?.acceptedCategories ?? [],
      permissions: loadPermissions(),
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/synthesis ────────────────────────────────────────────────────────

app.get('/api/synthesis', async (req, res) => {
  try {
    const todaySummary    = readSynthDaily(todayStr())
    const weeklyReflection = readLatestWeekly()
    const recentDays      = getRecentDailySummaries(7)

    const registry = readJSON(path.join(JUNIOR_DIR, 'song_registry.json'), [])
    const musicCount = Array.isArray(registry) ? registry.length : 0

    // Count today's events
    const { getEventStats } = await import('../events/logEvent.js')
    const stats = getEventStats(1)

    res.json({
      todaySummary,
      weeklyReflection,
      recentDays,
      musicCacheCount: musicCount,
      todayStats: stats,
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /api/events ───────────────────────────────────────────────────────────

app.get('/api/events', async (req, res) => {
  try {
    const { getRecentEvents } = await import('../events/logEvent.js')
    const days   = parseInt(req.query.days ?? '1', 10)
    const domain = req.query.domain && req.query.domain !== 'all' ? req.query.domain : null
    const events = getRecentEvents(Math.min(days, 30), domain)
    res.json({ events, count: events.length })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /api/memory/update ───────────────────────────────────────────────────

app.post('/api/memory/update', async (req, res) => {
  try {
    const { file, key, value } = req.body
    if (!file || !key) return res.status(400).json({ success: false, message: 'file and key required' })

    const { validateFact, isProtectedKey, writeFact } = await import('../memory/factMemory.js')

    if (isProtectedKey(key)) {
      return res.status(403).json({ success: false, message: `"${key}" is a protected key` })
    }
    if (!validateFact(key, value)) {
      return res.status(400).json({ success: false, message: 'Value looks like a command artifact, not a fact' })
    }

    const entry = writeFact(file, key, value, { source: 'dashboard' })
    // Never claim success for a write the store deflected — the silent-swallow made the UI lie.
    if (!entry) return res.status(500).json({ success: false, message: 'store unreadable — write refused' })
    if (entry.deflected) return res.status(409).json({ success: false, message: `edit rejected (${entry.reason})`, entry })
    res.json({ success: true, entry })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// ── POST /api/behavioral/update ───────────────────────────────────────────────

app.post('/api/behavioral/update', async (req, res) => {
  try {
    const { path: dotPath, value } = req.body
    if (!dotPath) return res.status(400).json({ success: false, message: 'path required' })

    const { loadBehavioralModel, saveBehavioralModel, updateField } = await import('../memory/behavioral/schema.js')
    const model = loadBehavioralModel() ?? {}
    updateField(model, dotPath, value)
    saveBehavioralModel(model)

    res.json({ success: true })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// ── POST /api/permissions/toggle ─────────────────────────────────────────────

app.post('/api/permissions/toggle', (req, res) => {
  try {
    const { permission, enabled } = req.body
    const validKeys = ['proactiveRecs', 'morningBriefing', 'musicQueue', 'healthChecks',
                       'focusChecks', 'workoutChecks', 'sleepChecks', 'hydrationChecks']
    if (!validKeys.includes(permission)) {
      return res.status(400).json({ success: false, message: 'Unknown permission' })
    }
    const perms = loadPermissions()
    perms[permission] = Boolean(enabled)
    writeJSON(PERMISSIONS_FILE, perms)
    res.json({ success: true, permissions: perms })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// ── POST /api/trigger ─────────────────────────────────────────────────────────

app.post('/api/trigger', async (req, res) => {
  const { action } = req.body
  try {
    let result = null
    if (action === 'morning_briefing') {
      try { fs.unlinkSync(path.join(JUNIOR_DIR, 'briefing_sent.json')) } catch {}
      const { sendMorningBriefing } = await import('../recommendations/morningBriefing.js')
      const r = await sendMorningBriefing()
      result = { summary: r ? 'Morning briefing sent to Telegram' : 'Already sent today' }

    } else if (action === 'learning_pass') {
      const { runLearningPass } = await import('../memory/behavioral/learningPass.js')
      const passResult = await runLearningPass()
      const dq = passResult?.dataQuality ?? {}
      result = {
        summary: 'Learning pass complete',
        details: [
          dq.focusDays  != null ? `Focus: ${dq.focusDays}d` : null,
          dq.musicDays  != null ? `Music: ${dq.musicDays}d` : null,
          dq.healthDays != null ? `Health: ${dq.healthDays}d` : null,
          passResult?.work?.peakFocusHours?.length
            ? `Peak hours: ${passResult.work.peakFocusHours.join(', ')}`
            : null,
        ].filter(Boolean).join(' · ') || null,
      }

    } else if (action === 'weekly_reflection') {
      const { buildWeeklyReflection } = await import('../synthesis/weeklyReflection.js')
      await buildWeeklyReflection()
      result = { summary: 'Weekly reflection saved' }

    } else if (action === 'recommendation_check') {
      const { runRecommendationChecks } = await import('../recommendations/delivery.js')
      const r = await runRecommendationChecks()
      result = r
        ? { summary: `Sent: ${r.category} · ${r.priority}`, details: r.message }
        : { summary: 'No recommendations ready right now' }

    } else if (action === 'clear_working') {
      const { clearWorking } = await import('../memory/workingMemory.js')
      clearWorking()
      result = { summary: 'Working memory cleared' }

    } else if (action === 'clear_recs') {
      writeJSON(path.join(JUNIOR_DIR, 'recommendations_fired.json'), {})
      result = { summary: 'Recommendation history cleared' }

    } else {
      return res.status(400).json({ success: false, message: `Unknown action: ${action}` })
    }
    res.json({ success: true, result: result ?? { summary: 'done' } })
  } catch (err) {
    res.status(500).json({ success: false, message: err.message })
  }
})

// ── GET /api/music ────────────────────────────────────────────────────────────

app.get('/api/music', (req, res) => {
  try {
    const moodIndex = readJSON(path.join(JUNIOR_DIR, 'mood_index.json'), {})
    const registry  = readJSON(path.join(JUNIOR_DIR, 'song_registry.json'), [])
    const EXCLUDED  = new Set(['_untagged', '_meta'])
    const moods = {}
    for (const [mood, songs] of Object.entries(moodIndex)) {
      if (EXCLUDED.has(mood) || !Array.isArray(songs)) continue
      moods[mood] = songs.length
    }
    const untaggedCount = (moodIndex._untagged ?? []).length
    const taggedSongs   = Object.values(moods).reduce((s, c) => s + c, 0)
    res.json({
      totalSongs:   Array.isArray(registry) ? registry.length : 0,
      taggedSongs,
      untaggedSongs: untaggedCount,
      moods,
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── Chat API ──────────────────────────────────────────────────────────────────

import { chatBus, appendMessage, loadHistory, notifyBus, pushNotification, loadNotifications } from './chatStore.js'

// GET /api/chat/history
app.get('/api/chat/history', (req, res) => {
  const limit = parseInt(req.query.limit ?? '60', 10)
  res.json({ messages: loadHistory(limit) })
})

// POST /api/notify — receive proactive notifications from any pm2 process
app.post('/api/notify', (req, res) => {
  const { text, topic = 'general', title = 'Junior' } = req.body ?? {}
  if (!text?.trim()) return res.status(400).json({ error: 'text required' })
  const entry = pushNotification(text.trim(), topic, title)
  res.json({ ok: true, entry })
})

// GET /api/notifications — recent notification history
app.get('/api/notifications', (req, res) => {
  const limit = parseInt(req.query.limit ?? '50', 10)
  res.json({ notifications: loadNotifications(limit) })
})

// GET /api/notifications/stream — SSE stream for real-time notifications
app.get('/api/notifications/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.flushHeaders()

  const send = (n) => res.write(`data: ${JSON.stringify(n)}\n\n`)
  send({ type: 'connected' })

  const hb = setInterval(() => res.write(': ping\n\n'), 20000)
  notifyBus.on('notification', send)
  req.on('close', () => { clearInterval(hb); notifyBus.off('notification', send) })
})

// GET /api/chat/events — SSE stream; delivers new messages in real-time
app.get('/api/chat/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.flushHeaders()

  const send = (msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`)
  send({ type: 'connected' })

  // Heartbeat every 20s to keep connection alive through iOS Safari's aggressive timeouts
  const hb = setInterval(() => res.write(': ping\n\n'), 20000)

  chatBus.on('message', send)
  req.on('close', () => { clearInterval(hb); chatBus.off('message', send) })
})

// POST /api/chat/send — run user message through agentLoop
app.post('/api/chat/send', async (req, res) => {
  const { text } = req.body ?? {}
  if (!text?.trim()) return res.status(400).json({ error: 'text required' })

  appendMessage('user', text)

  try {
    const { agentLoop } = await import('../agent/agentLoop.js')
    const { loadState }  = await import('../agent/state.js')
    const state  = loadState()
    const userId = String(Object.values(state.chatIds ?? {})[0] ?? 'mobile')

    // Collect all intermediate results (tool outputs shown as they arrive)
    const steps = []
    const sendChunk = async (chunk) => {
      if (!chunk) return
      steps.push({ role: 'tool', content: chunk, ts: new Date().toISOString() })
      appendMessage('tool', chunk)
    }

    const result = await agentLoop(text, userId, {
      send: sendChunk,
      signal: AbortSignal.timeout(30000),
      sourceDevice: 'mac',
    })

    const finalText = result || steps[steps.length - 1]?.content || ''

    // If agentLoop returned something different from the last step, store as assistant
    if (finalText && (steps.length === 0 || steps[steps.length - 1].content !== finalText)) {
      appendMessage('assistant', finalText)
    }

    // Return: all steps + final response so client can render in one shot
    res.json({ ok: true, response: finalText, steps })
  } catch (err) {
    const errMsg = err.name === 'TimeoutError' ? '⏱ Took too long — try again' : `❌ ${err.message}`
    appendMessage('assistant', errMsg, { error: true })
    res.status(500).json({ ok: false, error: errMsg })
  }
})

// ── GET /api/feed — recent proactive messages + life facts (last 24h) ────────

// Map any category (internal snake_case OR a raw topic) to a clean display bucket, deriving from the
// text when the category is missing/generic — so a card's bucket ALWAYS matches what it actually says.
// This is the fix for "feed cards show the wrong category": stale topics + internal keys + placeholder
// text all collapse to one honest, text-consistent vocabulary.
const FEED_BUCKETS = ['health', 'work', 'shopping', 'travel', 'finance', 'social', 'food', 'learning', 'general']
function feedBucketFromText(text = '') {
  const t = String(text).toLowerCase()
  if (/\b(sleep|steps?|heart|hydrat|water|break|rest|workout|exercise|walk|run|calorie|health|stress|breathe|posture|desk ?hours?|screen ?time|fatigue)\b/.test(t)) return 'health'
  if (/\b(focus|deep work|meeting|deadline|task|assignment|coding|work|productiv|standup|deploy|bug|ship)\b/.test(t)) return 'work'
  if (/\b(buy|order|cart|price|deal|discount|sale|purchase|amazon|flipkart|shop|delivery)\b/.test(t)) return 'shopping'
  if (/\b(trip|travel|flight|hotel|book|visit|uber|ride|drive|route|directions)\b/.test(t)) return 'travel'
  if (/\b(pay|bill|money|rupees?|₹|budget|spend|invest|stock|trade|emi|subscription|renew)\b/.test(t)) return 'finance'
  if (/\b(message|call|whatsapp|reply|reach out|birthday|anniversary|friend|meet|catch up)\b/.test(t)) return 'social'
  if (/\b(food|eat|lunch|dinner|breakfast|hungry|meal|coffee|snack|order in)\b/.test(t)) return 'food'
  if (/\b(learn|study|read|course|research|explain|understand|revise|exam)\b/.test(t)) return 'learning'
  return 'general'
}
const CAT_MAP = {
  social_commitment: 'social', message: 'social', messages: 'social', people: 'social',
  purchase_interest: 'shopping', purchase: 'shopping', price_watch: 'shopping', order: 'shopping',
  trip_plan: 'travel', trip: 'travel', ride: 'travel',
  workout: 'health', fitness: 'health', hydration: 'health', sleep: 'health',
  focus: 'work', productivity: 'work', deadline: 'work', task: 'work',
  money: 'finance', bill: 'finance', stock: 'finance', trade: 'finance', tradebot: 'finance',
  meal: 'food',
}
function feedBucket(rawCat, text) {
  const c = String(rawCat || '').toLowerCase()
  if (CAT_MAP[c]) return CAT_MAP[c]
  if (FEED_BUCKETS.includes(c)) return c
  return feedBucketFromText(text)   // unknown/internal/generic → classify from the actual words
}

app.get('/api/feed', (req, res) => {
  const items = []
  const cutoff = Date.now() - 24 * 3600000

  // Life facts from life_log.jsonl
  try {
    const lines = fs.readFileSync(path.join(JUNIOR_DIR, 'life_log.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
    for (const l of lines) {
      try {
        const e = JSON.parse(l)
        if (new Date(e.ts).getTime() < cutoff) continue
        items.push({ type: 'life_fact', category: e.category, bucket: feedBucket(e.category, e.text), text: e.text, ts: e.ts })
      } catch {}
    }
  } catch {}

  // Proactive messages from recommendations_fired.json — show the REAL message, not "X check fired".
  try {
    const fired = readJSON(path.join(JUNIOR_DIR, 'recommendations_fired.json'), {})
    for (const [cat, v] of Object.entries(fired)) {
      if (!v.lastFired || new Date(v.lastFired).getTime() < cutoff) continue
      const text = v.lastMessage || `${cat} reminder`   // was the placeholder "cat + ' check fired'"
      items.push({ type: 'recommendation', category: cat, bucket: feedBucket(cat, text), text, ts: v.lastFired })
    }
  } catch {}

  // Recent proactive message from junior state — bucket derived from the MESSAGE (lastTopic can be stale).
  try {
    const state = readJSON(path.join(JUNIOR_DIR, 'current_state.json'), {})
    if (state.junior?.lastMessage && state.junior?.lastSpokenAt) {
      if (new Date(state.junior.lastSpokenAt).getTime() > cutoff) {
        const text = state.junior.lastMessage
        items.push({ type: 'proactive', category: state.junior.lastTopic ?? 'general', bucket: feedBucketFromText(text), text, ts: state.junior.lastSpokenAt })
      }
    }
  } catch {}

  items.sort((a, b) => b.ts.localeCompare(a.ts))
  res.json({ items })
})

// ── GET /api/live — lightweight current state for mobile PWA ─────────────────

app.get('/api/live', (req, res) => {
  try {
    const state = readJSON(path.join(JUNIOR_DIR, 'current_state.json'), {})
    res.json({
      activity:  state.activity  ?? {},
      music:     state.music     ?? {},
      weather:   state.weather   ?? {},
      health:    state.health    ?? {},
      junior:    state.junior    ?? {},
      system:    state.system    ?? {},
      roomState: state.roomState ?? {},
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /api/command — send a text command to Junior via the agent ───────────

app.post('/api/command', async (req, res) => {
  const { text } = req.body ?? {}
  if (!text) return res.status(400).json({ error: 'text required' })

  try {
    // Mode shortcuts
    const modeMatch = text.trim().match(/^(active|passive|private)\s*mode$/i)
    if (modeMatch) {
      const { updateState } = await import('../state/currentState.js')
      updateState('junior', { mode: modeMatch[1].toLowerCase() })
      return res.json({ message: `Mode set to ${modeMatch[1]}` })
    }

    const { agentLoop } = await import('../agent/agentLoop.js')
    const stateFile = path.join(homedir(), '.junior', 'state.json')
    const state = readJSON(stateFile, {})
    const userId = String(Object.values(state.chatIds ?? {})[0] ?? 'mobile')

    let responseText = ''
    const send = async (chunk) => { responseText += (chunk || '') }

    const result = await agentLoop(text, userId, { send, signal: AbortSignal.timeout(25000), sourceDevice: 'mac' })
    const finalText = result || responseText
    if (!finalText) return res.json({ message: 'Done' })
    res.json({ response: finalText })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /api/proactive — fire a proactive ambient check ─────────────────────

app.post('/api/proactive', async (req, res) => {
  try {
    const { triggerProactive } = await import('../recommendations/proactiveEngine.js')
    const decision = await triggerProactive('manual')
    if (decision) {
      res.json({ message: decision.message, topic: decision.topic, reason: decision.reason })
    } else {
      res.json({ message: null, reason: 'Nothing worth saying right now' })
    }
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /mobile → PWA shell ───────────────────────────────────────────────────

app.get('/mobile', (req, res) => res.sendFile(path.join(__dirname, 'mobile.html')))
app.get('/manifest.json', (req, res) => res.sendFile(path.join(__dirname, 'manifest.json')))
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript')
  res.sendFile(path.join(__dirname, 'sw.js'))
})

// ── GET / → serve dashboard ───────────────────────────────────────────────────

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'))
})

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3848
// Bind LOOPBACK only by default — the dashboard has no auth and exposes real orders/memory/permissions,
// so listening on all interfaces let any device on the WiFi drive it. deliver()/notifyApp hit it over
// localhost, so this doesn't change local behaviour. Intentional LAN exposure must be opted into
// explicitly (DASHBOARD_HOST=0.0.0.0) AND fronted by auth/a tunnel — never the silent default.
const HOST = process.env.DASHBOARD_HOST || '127.0.0.1'
app.listen(PORT, HOST, () => {
  console.log(`[dashboard] running on http://${HOST}:${PORT}${HOST === '127.0.0.1' ? ' (loopback only)' : ''}`)
})
