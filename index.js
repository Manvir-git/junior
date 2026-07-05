import './src/utils/processGuard.js'
import dotenv from 'dotenv'
dotenv.config()

import fs from 'fs'
import path from 'path'
import { FILES, JUNIOR_DIR } from './src/constants.js'
import { agentLoop } from './src/agent/agentLoop.js'
import { startScheduler } from './src/scheduler.js'
import { loadState, saveState, pruneState } from './src/agent/state.js'
import { loadIdentity, loadBehavioralModel } from './src/memory/behavioral/schema.js'
import { setIdentityContext } from './src/agent/systemPrompt.js'
import { runLearningPass } from './src/memory/behavioral/learningPass.js'
import { clearWorking } from './src/memory/workingMemory.js'
import { buildWeeklyReflection } from './src/synthesis/weeklyReflection.js'

const LOCK_FILE = '/tmp/junior.lock'
const IS_CHILD  = !!process.env.JUNIOR_EVENTS_PARENT

if (!IS_CHILD) {
  if (fs.existsSync(LOCK_FILE)) {
    const pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10)
    try {
      process.kill(pid, 0)
      console.error(`[junior] already running (pid ${pid}). Kill it first: kill ${pid}`)
      process.exit(1)
    } catch {
      // stale lock — continue
    }
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid))
  process.on('exit', () => { try { fs.unlinkSync(LOCK_FILE) } catch {} })
  process.on('SIGINT',  () => process.exit())
  process.on('SIGTERM', () => process.exit())
}

// ── Behavioral context ────────────────────────────────────────────────────────

try {
  const identity       = loadIdentity()
  const behavioralModel = loadBehavioralModel()
  setIdentityContext(identity, behavioralModel)
  console.log(`[junior] identity loaded: core v${identity._meta?.version ?? '?'} — ${Object.keys(identity).filter(k => k !== '_meta').length} sections, ${identity.people?.length ?? 0} people`)
} catch (err) {
  console.warn('[junior] identity load failed:', err.message)
}

// Load health snapshot into system prompt (non-blocking)
import('./src/health/healthReader.js').then(async ({ getLatestHealthSnapshot }) => {
  const snap = await getLatestHealthSnapshot()
  if (snap) {
    const { setIdentityContext } = await import('./src/agent/systemPrompt.js')
    const { loadIdentity, loadBehavioralModel } = await import('./src/memory/behavioral/schema.js')
    setIdentityContext(loadIdentity(), loadBehavioralModel(), snap)
    console.log('[junior] health snapshot loaded into system prompt')
  }
}).catch(() => {})

// ── App command queue consumer ────────────────────────────────────────────────
// Picks up messages written by the chat observer (source=chat_observer) and
// any legacy file-based app commands (source=app).

const COMMAND_QUEUE_FILE = FILES.COMMAND_QUEUE
const CHAT_FILE          = FILES.MOBILE_CHAT

function appendChat(role, content) {
  try {
    const entry = { role, content, ts: new Date().toISOString() }
    fs.appendFileSync(CHAT_FILE, JSON.stringify(entry) + '\n')
  } catch {}
}

async function processCommandQueue() {
  let queue
  try {
    queue = JSON.parse(fs.readFileSync(COMMAND_QUEUE_FILE, 'utf8'))
  } catch { return }

  const pending = queue.filter(c => !c.processed && (c.source === 'app' || c.source === 'chat_observer'))
  if (!pending.length) return

  for (const cmd of pending) {
    cmd.processed    = true
    cmd.processedAt  = new Date().toISOString()
    // Atomic write — a plain writeFileSync could leave the queue truncated mid-write, and the
    // next poll's parse failure would silently drop every queued command.
    try {
      const { writeJsonAtomic } = await import('./src/utils/atomicWrite.js')
      writeJsonAtomic(COMMAND_QUEUE_FILE, queue)
    } catch {}

    // chat_observer tasks: run full agentLoop, deliver result via app deliver path
    if (cmd.source === 'chat_observer') {
      try {
        const responses = []
        const send   = (m) => { responses.push(m); return Promise.resolve() }
        const reply  = await agentLoop(cmd.message, 'chat_observer', { send, signal: new AbortController().signal })
        const text   = reply || responses.join('\n')
        if (text) {
          const { deliver } = await import('./src/utils/deliver.js')
          const contact = cmd.meta?.contact ? ` (re: ${cmd.meta.contact})` : ''
          await deliver(`🔍${contact}\n${text}`)
        }
      } catch (e) {
        console.error('[chat-cmd] error:', e.message)
      }
      continue
    }

    appendChat('user', cmd.message)
    try {
      const { classifyIntent, INTENTS } = await import('./src/intentClassifier.js')
      const { intent } = await classifyIntent(cmd.message)
      let reply
      if (intent === INTENTS.CHAT) {
        const { buildSystemPrompt } = await import('./src/agent/systemPrompt.js')
        const state   = loadState()
        const history = (state.conversation ?? []).slice(-6)
        const sysPrompt = buildSystemPrompt(null, '', [], 'normal', 'general', null, false)
        const messages  = [
          { role: 'system', content: sysPrompt },
          ...history.filter(m => m.role === 'user' || m.role === 'assistant'),
          { role: 'user', content: cmd.message },
        ]
        const res  = await fetch('http://localhost:11434/api/chat', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          // E4B-ONLY: this was qwen2.5:7b, which silently pulled a second ~5GB model into ollama
          // on every app-chat message — exactly the RAM thrash the 2026-07-02 E4B collapse removed.
          body:    JSON.stringify({ model: 'hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M', messages, stream: false, options: { temperature: 0.7, num_predict: 200 } }),
          signal:  AbortSignal.timeout(12000),
        })
        const data = await res.json()
        reply = (data.message?.content ?? '').trim()
      } else {
        const responses = []
        const send  = (m) => { responses.push(m); return Promise.resolve() }
        reply = await agentLoop(cmd.message, 'app', { send, signal: new AbortController().signal })
        if (!reply && responses.length) reply = responses.join('\n')
      }
      if (reply) appendChat('assistant', reply)
    } catch (e) {
      console.error('[app-cmd] error:', e.message)
      appendChat('assistant', `❌ ${e.message}`)
    }
  }
}

if (!IS_CHILD) {
  setInterval(() => processCommandQueue().catch(() => {}), 3000)
}

// ── Nightly learning pass at 23:30 IST ───────────────────────────────────────

function scheduleNightlyLearning() {
  const ist    = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
  const target = new Date(ist)
  target.setUTCHours(18, 0, 0, 0) // 18:00 UTC = 23:30 IST
  if (target <= ist) target.setUTCDate(target.getUTCDate() + 1)
  const ms = target.getTime() - ist.getTime()
  setTimeout(async () => {
    try { await runLearningPass() } catch (e) { console.error('[learning] error:', e.message) }
    try {
      const { runNightlyProfileSynthesis } = await import('./src/observer/activitySynthesizer.js')
      await runNightlyProfileSynthesis()
    } catch (e) { console.error('[profile] nightly synthesis error:', e.message) }
    try {
      const { runHabitAnalysis } = await import('./src/recommendations/habitTracker.js')
      await runHabitAnalysis()
    } catch (e) { console.error('[habits] nightly analysis error:', e.message) }
    scheduleNightlyLearning()
  }, ms)
  console.log(`[learning] next pass in ${(ms / 3600000).toFixed(1)}h`)
}

if (!IS_CHILD) scheduleNightlyLearning()

// ── Morning briefing at 08:00 IST ────────────────────────────────────────────

function scheduleMorningBriefing() {
  const ist    = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
  const target = new Date(ist)
  target.setUTCHours(2, 30, 0, 0) // 02:30 UTC = 08:00 IST
  if (target <= ist) target.setUTCDate(target.getUTCDate() + 1)
  const ms = target.getTime() - ist.getTime()
  setTimeout(async () => {
    try {
      const { sendMorningBriefing } = await import('./src/recommendations/morningBriefing.js')
      await sendMorningBriefing()
    } catch (e) { console.error('[briefing] error:', e.message) }
    scheduleMorningBriefing()
  }, ms)
  console.log(`[briefing] next morning briefing in ${(ms / 3600000).toFixed(1)}h`)
}

if (!IS_CHILD) scheduleMorningBriefing()

// ── Morning working-memory clear at 06:00 IST ────────────────────────────────

function scheduleMorningClear() {
  const ist    = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
  const target = new Date(ist)
  target.setUTCHours(0, 30, 0, 0) // 00:30 UTC = 06:00 IST
  if (target <= ist) target.setUTCDate(target.getUTCDate() + 1)
  const ms = target.getTime() - ist.getTime()
  setTimeout(() => {
    try { clearWorking() } catch (e) { console.error('[working-memory] clear error:', e.message) }
    scheduleMorningClear()
  }, ms)
  console.log(`[working-memory] next clear in ${(ms / 3600000).toFixed(1)}h`)
}

if (!IS_CHILD) scheduleMorningClear()

// Discovery scheduling is owned by junior-scheduler (src/scheduler.js).
// It fires at evening idle (21:00–02:00 IST) and morning fallback (06:00–07:00 IST).
// No fixed-time cron here.

// ── Weekly reflection at Sunday 23:00 IST (17:30 UTC) ────────────────────────

function scheduleWeeklyReflection() {
  const now    = new Date()
  const target = new Date(now)
  target.setUTCHours(17, 30, 0, 0) // 17:30 UTC = 23:00 IST
  const daysUntilSunday = (7 - target.getUTCDay()) % 7 || 7
  target.setUTCDate(target.getUTCDate() + daysUntilSunday)
  if (target <= now) target.setUTCDate(target.getUTCDate() + 7)
  const ms = target.getTime() - now.getTime()
  setTimeout(async () => {
    try { await buildWeeklyReflection() } catch (e) { console.error('[weekly] error:', e.message) }
    scheduleWeeklyReflection()
  }, ms)
  console.log(`[weekly] next reflection in ${(ms / 3600000).toFixed(1)}h`)
}

if (!IS_CHILD) scheduleWeeklyReflection()

// ── State pruning on startup + every 6h ──────────────────────────────────────

if (!IS_CHILD) {
  pruneState()
  setInterval(pruneState, 6 * 60 * 60 * 1000)
  console.log('[junior] running — app + API interface active')
}
