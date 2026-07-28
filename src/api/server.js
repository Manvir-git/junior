process.on('unhandledRejection', (reason) => {
  console.error('[api] unhandledRejection:', reason?.stack || reason)
})
process.on('uncaughtException', (err) => {
  console.error('[api] uncaughtException:', err?.stack || err)
})
process.on('exit', (code) => {
  console.error('[api] process exit code:', code)
})
process.on('SIGTERM', () => {
  console.error('[api] received SIGTERM')
  process.exit(0)
})
process.on('SIGINT', () => {
  console.error('[api] received SIGINT')
  process.exit(0)
})

import express from 'express'
import jwt from 'jsonwebtoken'
import crypto from 'crypto'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import fs from 'fs/promises'
import fss from 'fs'
import path from 'path'
import os from 'os'
import { fileURLToPath } from 'url'
import multer from 'multer'
import { JUNIOR_DIR, FILES, MEMORY_FILES } from '../constants.js'
import { upsertDevice, ensureRegistryExists } from '../features/media/deviceRegistry.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const __dirname   = path.dirname(fileURLToPath(import.meta.url))
const app         = express()
const JUNIOR_HOME = JUNIOR_DIR
// Live, computed fact memory (~/.junior/memory/facts) — the files Junior actually reads/writes.
// (Was pointing at the stale git-tracked src/memory copies, so the app's Memory tab never changed.)
const MEMORY_DIR  = path.join(JUNIOR_DIR, 'memory', 'facts')
const JWT_SECRET  = process.env.JUNIOR_JWT_SECRET || 'change-this-in-production'
const API_TOKEN   = process.env.JUNIOR_API_TOKEN  || 'junior-dev-token'
// Refuse to run with the publicly-known default secrets. PM2 (ecosystem.config.cjs) supplies real
// values, so the live deploy is unaffected — this only fires if the server is ever started with no
// env (a bare `node index.js`), which would otherwise let ANYONE forge a valid 30-day JWT.
if (JWT_SECRET === 'change-this-in-production' || API_TOKEN === 'junior-dev-token') {
  console.error('[security] FATAL: JUNIOR_JWT_SECRET / JUNIOR_API_TOKEN are unset or default. Refusing to start with forgeable auth. Set both to random 32-byte values (see ecosystem.config.cjs).')
  process.exit(1)
}
const CHAT_FILE   = FILES.MOBILE_CHAT
const AUDIO_DIR   = path.join(JUNIOR_HOME, 'audio')
const upload = multer({ dest: AUDIO_DIR, limits: { fileSize: 10 * 1024 * 1024 } })

// trust Cloudflare / nginx proxy so rate-limiter uses real IP not tunnel IP
app.set('trust proxy', 1)
app.use(helmet())
// CORS is a BROWSER control. Junior's clients are the native app (sends no Origin, unaffected) and
// the local HUD (server-side proxy, no browser CORS). So only same-machine browser origins are
// allowed to make credentialed cross-origin calls; a random website a victim visits cannot script
// their browser into calling this API. Requests with no Origin (native app, curl) pass through.
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true)                       // native app / server-to-server
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return cb(null, true)
    return cb(null, false)                                    // reject the CORS reflection; no error thrown
  },
}))
// Default express.json() caps bodies at 100kb — too small for our real payloads:
// base64 face photos (/faces/upload), device state blobs (/phone/backup) and batched
// WhatsApp/iMessage message dumps (/iphone/sensor). Match the 10MB media ceiling above
// (multer fileSize) with base64 headroom so legitimate posts stop hitting PayloadTooLargeError.
app.use(express.json({ limit: '25mb' }))
app.use(rateLimit({ windowMs: 60000, max: 200 }))

// ── Auth middleware ───────────────────────────────────────────────────────────
function auth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '')
  if (!token) return res.status(401).json({ error: 'No token' })
  try {
    jwt.verify(token, JWT_SECRET)
    next()
  } catch {
    res.status(401).json({ error: 'Invalid token' })
  }
}

// Flexible auth for physical-world triggers (an NFC-tag Shortcut, a home button): accept a JWT OR the
// static API_TOKEN directly, so a Shortcut doesn't need the /auth/login dance — it just sends the token
// the app already has. Constant-time compare so timing can't leak it. Used only for low-risk toggles.
function authTokenOrJwt(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '')
  if (!token) return res.status(401).json({ error: 'No token' })
  try { jwt.verify(token, JWT_SECRET); return next() } catch {}
  try {
    const a = Buffer.from(token), b = Buffer.from(API_TOKEN)
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next()
  } catch {}
  return res.status(401).json({ error: 'Invalid token' })
}

// ── Landing page ──────────────────────────────────────────────────────────────
// juniordesign.uk is BOTH the public face and the phone's production API base (cloudflared
// tunnel → this server). GET / used to answer "Cannot GET /", which looks dead to anyone
// checking the domain (e.g. the Picovoice trial reviewer). Root now serves a real page;
// every API route is untouched.
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'landing.html'))
})

// ── Login ─────────────────────────────────────────────────────────────────────
app.post('/auth/login', (req, res) => {
  const token = String(req.body?.token || '')
  // Constant-time compare so a network attacker can't recover the token byte-by-byte via timing.
  const a = Buffer.from(token), b = Buffer.from(API_TOKEN)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Invalid token' })
  const jwt_token = jwt.sign({ client: 'junior-app' }, JWT_SECRET, { expiresIn: '30d' })
  res.json({ token: jwt_token })
})

// ── State ─────────────────────────────────────────────────────────────────────
app.get('/state', auth, async (req, res) => {
  try {
    const [state, screen, activity, health] = await Promise.all([
      fs.readFile(FILES.CURRENT_STATE,    'utf-8').then(JSON.parse).catch(() => ({})),
      fs.readFile(FILES.SCREEN_CONTEXT,   'utf-8').then(JSON.parse).catch(() => ({})),
      fs.readFile(FILES.CURRENT_ACTIVITY, 'utf-8').then(JSON.parse).catch(() => ({})),
      fs.readFile(FILES.HEALTH_SUMMARY,   'utf-8').then(JSON.parse).catch(() => null),
    ])
    res.json({ ...state, screen, activity, healthSummary: health })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Jobs ──────────────────────────────────────────────────────────────────────
const JOB_CONFIG_PATH       = FILES.JOB_CONFIG
const JOB_TRACKER_PATH      = FILES.OUTREACH_TRACKER
const ATTACHMENTS_DIR       = path.join(JUNIOR_HOME, 'attachments')
const attachUpload = multer({ dest: ATTACHMENTS_DIR, limits: { fileSize: 20 * 1024 * 1024 } })
const UPLOADS_DIR = path.join(JUNIOR_HOME, 'uploads')
const imageUpload = multer({ dest: UPLOADS_DIR, limits: { fileSize: 15 * 1024 * 1024 } })

app.get('/jobs', auth, async (req, res) => {
  await fs.mkdir(ATTACHMENTS_DIR, { recursive: true })
  const [tracker, config, attachFiles] = await Promise.all([
    fs.readFile(JOB_TRACKER_PATH, 'utf-8').then(JSON.parse).catch(() => []),
    fs.readFile(JOB_CONFIG_PATH,  'utf-8').then(JSON.parse).catch(() => ({})),
    fs.readdir(ATTACHMENTS_DIR).catch(() => []),
  ])
  const attachments = await Promise.all(attachFiles.map(async name => {
    const stat = await fs.stat(path.join(ATTACHMENTS_DIR, name)).catch(() => null)
    return stat ? { name, size: stat.size, addedAt: stat.birthtime.toISOString() } : null
  })).then(a => a.filter(Boolean))
  const queue  = tracker.filter(t => t.status === 'pending')
  const history = tracker.filter(t => t.status !== 'pending')
  res.json({ tracker: history, queue, config, attachments })
})

app.put('/jobs/config', auth, async (req, res) => {
  try {
    const current = JSON.parse(await fs.readFile(JOB_CONFIG_PATH, 'utf-8').catch(() => '{}'))
    const updated = { ...current, ...req.body }
    await fs.writeFile(JOB_CONFIG_PATH, JSON.stringify(updated, null, 2))
    res.json({ ok: true, config: updated })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Widget data endpoint ──────────────────────────────────────────────────────
app.get('/widget', auth, async (req, res) => {
  try {
    const [healthRaw, chatRaw, stateRaw] = await Promise.all([
      fs.readFile(FILES.HEALTH_SUMMARY,  'utf-8').catch(() => '{}'),
      fs.readFile(FILES.MOBILE_CHAT,     'utf-8').catch(() => ''),
      fs.readFile(FILES.CURRENT_STATE,   'utf-8').catch(() => '{}'),
    ])
    const health  = JSON.parse(healthRaw)
    const state   = JSON.parse(stateRaw)

    // Last proactive or assistant message
    const lines   = chatRaw.trim().split('\n').filter(Boolean)
    const lastMsg = lines.slice(-30).reverse()
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .find(m => m && (m.role === 'proactive' || m.role === 'assistant'))

    res.json({
      health: {
        heartRate: health.heartRate ?? null,
        steps:     health.steps     ?? null,
      },
      battery: {
        level:    state.system?.batteryLevel ?? null,
        charging: state.system?.isCharging   ?? false,
      },
      lastMessage: lastMsg?.content?.slice(0, 120) ?? '',
      location:    state.location?.area ?? null,
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

let _discoveryRunning = false
// Live on-demand job search (same fetchers as the digest, no seen-filter) — for the app's Jobs tab
// and anything else that wants current listings with links right now.
app.get('/jobs/live', auth, async (req, res) => {
  try {
    const { searchJobsLive } = await import('../jobDiscovery.js')
    const cities = req.query.cities ? String(req.query.cities).split(',').map(s => s.trim()).filter(Boolean) : null
    const roles  = req.query.role ? [String(req.query.role)] : null
    const r = await searchJobsLive({ locations: cities, roles })
    res.json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get('/jobs/status', auth, (req, res) => {
  res.json({ running: _discoveryRunning })
})

app.post('/jobs/run', auth, async (req, res) => {
  if (_discoveryRunning) return res.json({ ok: true, status: 'already_running' })
  // Respond immediately — Playwright scraping takes 30-60s and would timeout/crash inline
  res.json({ ok: true, status: 'started' })
  _discoveryRunning = true
  ;(async () => {
    try {
      const { runDiscovery } = await import('../jobDiscovery.js')
      const noop = async () => {}
      await runDiscovery(noop)
    } catch (e) {
      console.error('[discovery] run error:', e.message)
    } finally {
      _discoveryRunning = false
    }
  })()
})

// ── Job auto-apply (Junior drafts AND sends daily, capped — see src/jobs/autoApply.js) ──
app.get('/jobs/auto/status', auth, async (req, res) => {
  try {
    const { getAutoStatus } = await import('../jobs/autoApply.js')
    res.json(await getAutoStatus())
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/jobs/auto/toggle', auth, async (req, res) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) required' })
    const { setAutoEnabled } = await import('../jobs/autoApply.js')
    res.json(await setAutoEnabled(req.body.enabled))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

let _autoApplyRunning = false
app.post('/jobs/auto/run', auth, async (req, res) => {
  if (_autoApplyRunning) return res.json({ ok: true, status: 'already_running' })
  _autoApplyRunning = true
  try {
    const { runAutoApply } = await import('../jobs/autoApply.js')
    // Synchronous on purpose — a manual trigger wants the summary back. Discovery can
    // take 30–60s (Playwright); the cap + cooldown are enforced inside runAutoApply.
    const summary = await runAutoApply({ dryRun: !!req.body?.dryRun, trigger: 'manual' })
    res.json({ ok: summary.status !== 'error', summary })
  } catch (e) {
    res.status(500).json({ error: e.message })
  } finally {
    _autoApplyRunning = false
  }
})

// ── Music ─────────────────────────────────────────────────────────────────────
app.get('/music', auth, async (req, res) => {
  const state = await fs.readFile(FILES.CURRENT_STATE, 'utf-8').then(JSON.parse).catch(() => ({}))
  res.json(state.music || {})
})

// ── Memory ────────────────────────────────────────────────────────────────────
app.get('/memory', auth, async (req, res) => {
  try {
    const memDir = path.join(JUNIOR_HOME, 'memory')
    const files = await fs.readdir(memDir).catch(() => [])
    const memories = {}
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const key = f.replace('.json', '')
      memories[key] = JSON.parse(await fs.readFile(path.join(memDir, f), 'utf-8'))
    }
    res.json(memories)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Chat helpers ──────────────────────────────────────────────────────────────
// Last time the brain was actually used — drives the idle-aware keep-warm (so gemma's 5.5GB only
// stays pinned in RAM while Manvir is active, not 24/7). Init 0 (not now) so a fresh restart with
// no actual use doesn't keep it pinned — it loads once on the startup pre-warm, then unloads on
// its own keep_alive until the first real message. Active use re-arms the warm window.
let lastBrainUse = 0

// Deterministic message-KIND classifier — drives per-type formatting in the apps. Order matters:
// most-specific first. Cheap regexes on the command+reply, never a model call.
// The chat-log/HTTP text for a self-narrating deck (the overlay speaks the content; this is just the
// bubble that accompanies it, so it stays short).
function deckLeadReply(cat, card) {
  if (cat === 'news') return 'Here’s the latest.'
  if (cat === 'shop') return card?.recommended ? `Best pick: ${card.recommended}.` : 'Here are the best options I found.'
  return card?.story?.[0]?.title ? `Here’s a rundown on ${card.story[0].title}.` : 'Here’s a rundown.'
}

function classifyMsgKind(cmd = '', reply = '', routerCap = null) {
  const c = String(cmd).toLowerCase(), r = String(reply).toLowerCase()
  // The SEMANTIC ROUTER, when it's confident, owns intent → card kind (its whole point: retire regex
  // gates). Only these content intents map to a card kind; device/system cards stay reply-shape-driven.
  if (routerCap === 'explainer') return 'explainer'
  if (routerCap === 'news') return 'news'
  // SHOP → the ranked-options deck, but ONLY for explore/compare turns that reached the card builder.
  // A committed "buy/order/find-best X" is intercepted upstream by the conversational purchase loop
  // (which returns its own ack + pushes results async), so those never reach here — no double-run.
  if (routerCap === 'shop') return 'shop'
  // FILE/FOLDER LISTING format FIRST — "X — N items:" header or numbered *name* rows each followed
  // by a /path line (findFile + folderListing output). Must beat the media/music regexes so a
  // Desktop full of screenshots still renders as a tappable file list, not a "media" bubble.
  if (/^.+ — \d+ items?(?: \(showing \d+\))?:/m.test(reply)
      || (/^\s*\d+\.\s*\*[^*]+\*.*$/m.test(reply) && /^\s*\/[^\n]+$/m.test(reply))) return 'files'
  if (/screenshot|recording|📤|🎥|\[\+?img/i.test(c + ' ' + r) || /\/media\//.test(reply)) return 'media'
  if (/▶|⏸|⏹|playing|paused|skipped|volume|♪|playlist/i.test(r) || /^(play|pause|resume|stop|next)\b/.test(c)) return 'music'
  if (/morning brief|daily brief|यह रहा.*brief|here'?s your (day|brief)/i.test(r)) return 'brief'
  if (/found \d+ file|saved to|file written|folder —|\.pdf|\.docx?\b|items? on your desktop/i.test(r)) return 'files'
  if ((/news|headline|top stories/i.test(c) && r.length > 80) || /^today'?s top headlines:/i.test(r) || /^i can't verify claims myself, but here's what news sources/i.test(r)) return 'news'
  if (/\bstorage\b|disk space|space (left|free)|gb free/i.test(c)) return 'storage'
  if (/system (check|status)|full system|check (my|the) (mac|system)|\b(mac(book)?|iphone(\s*(13|x|\d+))?|device)s?\s+status\b/i.test(c)) return 'system'
  if (/°c|°f|humidity|rain chance|forecast/i.test(r)) return 'weather'
  if (/recent calls|missed|↙|↗|call log/i.test(r)) return 'calls'
  // SLEEP — any sleep question (incl. "compare my sleep past 2 months", "sleep trend", ranges),
  // not just "how did I sleep last night". Excludes sleep-as-action ("put me to sleep", timers).
  if ((/\b(sleep|slept|neend|नींद)\b/i.test(c)
        && /\b(how|did|last|night|week|month|day|days|compare|comparison|vs|average|avg|trend|pattern|chart|data|hours?|score|much|long|over the|past|recover|rest(?:ed)?)\b/i.test(c)
        && !/\b(timer|mode|go(?:ing)? to sleep|put .* (to )?sleep|before .* sleep|make .* sleep|screen)\b/i.test(c))
      || /you slept \d|sleep: \d+h|you averaged .* a night|(?:this week|over the last [\w\s]+?) you(?:'re| )averag/i.test(r)) return 'sleep'
  if (/\b(?:health|vitals?|heart\s*rate|resting|hrv|steps?|blood\s*oxygen|spo2)\b/i.test(c) && /\b(?:how|show|my|report|chart|trend|snapshot|status|today|check|data|stats?|doing|latest)\b/i.test(c) || /^here's where you're at right now:/i.test(r)) return 'health'
  if (/\bworkout|exercise\b/i.test(c) || /your most recent workout|workouts? logged|don't have any workouts/i.test(r)) return 'workouts'
  if (/\bbattery\b|charge (left|remaining)/i.test(c) || (/battery/i.test(r) && /\d+\s?%/.test(r) && r.length < 250)) return 'battery'
  if (/\bwi-?fi\b|which network|network name|\bssid\b/i.test(c)) return 'wifi'
  if (/\bcompare\b|difference between|\bvs\.?\b/i.test(c) && /\n\s*\|.+\|/.test(reply)) return 'compare'
  if (/whatsapp|imessage|sent to|compose box|dry-run/i.test(r)) return 'message'
  if (/\d+\s?%|battery|disk|wifi|storage|gb free|volume/i.test(r) && r.length < 120) return 'system'
  if (/https?:\/\//.test(reply)) return 'web'
  return 'chat'
}

function appendChat(role, content, meta = {}) {
  lastBrainUse = Date.now()
  const entry = { role, content, ts: new Date().toISOString(), ...meta }
  try {
    fss.appendFileSync(CHAT_FILE, JSON.stringify(entry) + '\n')
  } catch {}
  // REAL-TIME chat sync: push every appended message down the live SSE socket, so the phone's chat
  // tab updates the moment anything lands (a voice-command reply, a proactive line, a reply
  // triggered from the other phone) — no refresh, no polling. SSE is a held-open TCP stream:
  // the server pushes, the client renders. sendToPhone no-ops when no client is connected.
  try { sendToPhone('chat', entry) } catch {}
  // Follow-up window opens ONLY when Junior's reply invites one (a question back to the user).
  // It used to open on EVERY reply — so "Junior, play music" → "Playing X" opened the wakeless
  // window and the SONG'S LYRICS became the next command (Manvir's exact bug). An action
  // confirmation is the END of the exchange: wake word required for whatever comes next.
  if (role === 'assistant' && content?.trim()) {
    const invitesReply = /\?\s*$|\?\s*["')\]]*\s*$/m.test(content.trim()) || content.includes('?')
    import('../voice/conversationWindow.js')
      .then(m => invitesReply ? m.markJuniorSpoke() : m.closeConversation())
      .catch(() => {})
  }
}

// lazy-load agentLoop once (avoids circular import at module load)
let _agentLoop = null
async function getAgentLoop() {
  if (!_agentLoop) {
    const mod = await import('../agent/agentLoop.js')
    _agentLoop = mod.agentLoop
  }
  return _agentLoop
}

// Inject recent mobile_chat messages (including proactive) into state.conversation
// so the agent has full context of what the user saw before sending a message.
async function syncChatContext() {
  try {
    const { loadState, saveState } = await import('../agent/state.js')
    const state = loadState()
    const raw = await fs.readFile(CHAT_FILE, 'utf-8').catch(() => '')
    const lines = raw.trim().split('\n').filter(Boolean)
    const recent = lines.slice(-10).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    // Build what the agent already knows (last user/assistant turns)
    const knownTs = new Set(state.conversation.map(m => m.ts).filter(Boolean))
    const newTurns = recent.filter(m => !knownTs.has(m.ts) && (m.role === 'user' || m.role === 'assistant' || m.role === 'proactive'))
    if (!newTurns.length) return
    for (const m of newTurns) {
      if (m.role === 'proactive') {
        // Proactive messages are assistant context — inject as assistant turn
        state.conversation.push({ role: 'assistant', content: `[Junior said proactively]: ${m.content}`, ts: m.ts })
      } else {
        state.conversation.push({ role: m.role, content: m.content, ts: m.ts })
      }
    }
    // Keep last 20
    state.conversation = state.conversation.slice(-20)
    saveState(state)
  } catch {}
}

// ── Command: synchronous — process inline and return reply ────────────────────
// CAR MODE — an NFC tag in the car (tapped via an iOS Shortcut) POSTs here on the way in and out. A
// DEFINITIVE "he's in the car" signal (better than guessing driving from GPS). On enter, Junior goes
// hands-free and treats travel as driving. POST /car/enter and /car/exit. Body may carry {music:false}.
app.post('/car/:action', authTokenOrJwt, async (req, res) => {
  try {
    const { enterCarMode, exitCarMode, carMode } = await import('../state/carMode.js')
    const action = String(req.params.action || '').toLowerCase()
    if (action === 'enter' || action === 'on') {
      const s = enterCarMode(req.body || {})
      console.log('[car] entered car mode (NFC/shortcut)')
      // AUTO-MUSIC: start his personalized mix on the phone (which plays through the car once BT/CarPlay
      // connects). Skip with {music:false}. Non-fatal — car mode still engages if music can't start.
      let music = null
      if (req.body?.music !== false) {
        try {
          const { playPersonalizedQueue } = await import('../features/media/musicTools.js')
          music = await playPersonalizedQueue({ preferPhone: true })
        } catch (e) { console.warn('[car] auto-music failed:', e.message) }
      }
      return res.json({ ok: true, carMode: s, music, reply: `Car mode on — hands-free.${music ? ' Starting your music.' : ''} Say the word for directions.` })
    }
    if (action === 'exit' || action === 'off') {
      const s = exitCarMode()
      console.log('[car] exited car mode')
      return res.json({ ok: true, carMode: s, reply: 'Car mode off.' })
    }
    return res.json({ ok: true, carMode: carMode() })
  } catch (e) { return res.status(500).json({ error: e.message }) }
})

app.post('/command', auth, async (req, res) => {
  const { message, sourceDevice, captureMode, source, silent } = req.body
  if (!message?.trim()) return res.status(400).json({ error: 'No message' })
  // SILENT actions (card buttons that "do the work" — e.g. music transport, toggles): execute and
  // return the reply in the HTTP response, but DON'T add a user/assistant bubble or push any chat
  // echo. Keeps the card interactive in place instead of spamming the thread with command bubbles.
  const silentAction = silent === true
  noteDeviceActivity(sourceDevice)   // spoken proactivity follows the device he's USING

  // BULLETPROOF latency-report block: some client (a stale HUD tab, the phone app's diagnostics)
  // polls "latency report" every 2 min and it pollutes the chat. Diagnostics belong on /hud/latency,
  // never in the conversation. Drop it here — no processing, no chat append, no reply persisted —
  // so NOTHING any client sends can put it back (2026-07-05, after 3 partial fixes).
  if (/^(latency report|speed report|response times?)\.?$/i.test(message.trim())) {
    return res.json({ reply: '', ignored: true, reason: 'diagnostic — see /hud/latency' })
  }

  // MULTI-DEVICE DEDUP — two phones in the same room both hear one spoken command, both
  // transcribe it, both POST it here → double execution ("both phones spoke", music fired on
  // a second device). Manvir's rule: linked devices coordinate, otherwise ONE device owns a
  // command. Near-identical text arriving within a short window = the SAME utterance: first
  // device wins, the rest get a silent ignore (their app speaks nothing).
  {
    const norm = message.trim().toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ')
    const now = Date.now()
    const prev = global._lastVoiceCmd
    if (prev && now - prev.at < 4000 && prev.norm === norm && prev.device !== sourceDevice) {
      console.log(`[command] duplicate utterance from ${sourceDevice} (first: ${prev.device}) — dropped`)
      return res.json({ reply: '', ignored: true, reason: 'duplicate_device_utterance' })
    }
    global._lastVoiceCmd = { norm, at: now, device: sourceDevice }
  }

  // Latency trace — every command's server time lands in latency_log.jsonl so "where do
  // the seconds hide" is a measured question, not a guess. (Phone-side wake→STT time needs
  // an app build; this covers receive→reply.)
  {
    const _t0 = Date.now()
    const _json = res.json.bind(res)
    res.json = (body) => {
      const ms = Date.now() - _t0
      try {
        fss.appendFileSync(path.join(JUNIOR_DIR, 'latency_log.jsonl'), JSON.stringify({
          ts: new Date().toISOString(), kind: 'command', ms,
          voice: source === 'voice' || !!captureMode, len: message.length,
          gate: typeof body?.reply === 'string' && ms < 1500 ? 'fast-path' : 'model',
        }) + '\n')
      } catch {}
      if (ms > 4000) console.log(`[latency] slow /command ${ms}ms: "${message.slice(0, 40)}"`)
      // DOUBLE-SPEAK FIX: if a handler already deliver()'d this exact text during processing (deliver()
      // speaks + shows it), BLANK the command reply so the phone doesn't speak it a second time. Otherwise
      // mark it as the command's own so deliver() suppresses a later duplicate (the other timing).
      const spokenReply = (body && typeof body.reply === 'string') ? body.reply : ''   // real reply, for the metric
      try {
        const ld = global._lastDelivered
        // compare markdown-stripped — deliver() stores the CLEANED text, so a raw compare missed any reply with * _ ` # ~
        const cleanSpoken = spokenReply.replace(/[*_`#~]/g, '').trim()
        if (cleanSpoken && ld && ld.text === cleanSpoken && (Date.now() - ld.at) < 12000) {
          console.log(`[command] reply already delivered — blanking to avoid double-speak: "${spokenReply.slice(0, 40)}…"`)
          body = { ...body, reply: '', alreadyDelivered: true }
        } else if (cleanSpoken) {
          // store CLEANED — deliver.js compares its own cleaned text against this
          global._lastCommandReply = { text: cleanSpoken, at: Date.now() }
        }
      } catch {}
      // RELIABILITY METRIC — classify this command (semantic router, accuracy signal) + record whether the
      // reply looks like success/failure (reliability signal) + latency. Uses the REAL reply (even if
      // blanked for the phone). Fire-and-forget, never blocks. Off with JUNIOR_INTENT_SHADOW=0.
      // ONLY real user commands: silent card-button actions (the phone synthesizes literal text like
      // "pause the music on MacBook") and non-user sources would pollute the per-capability numbers.
      if (process.env.JUNIOR_INTENT_SHADOW !== '0' && body && !body.ignored && spokenReply
          && !silentAction && (!source || source === 'user' || source === 'voice')) {
        import('../agent/reliabilityMetric.js')
          .then(m => m.recordCommandOutcome({ cmd: message.trim(), reply: spokenReply, ms, errored: !!body.error }))
          .catch(() => {})
      }
      return _json(body)
    }
  }

  // Wake gate for VOICE input. The phone's always-on mic posts transcribed speech here; ambient
  // audio (TV, a podcast) must not reach the agent. Only gate phone-sourced or mode-flagged input —
  // typed Mac/desktop commands are deliberate and pass straight through.
  let message_ = message.trim()
  global._lastCmdAt = Date.now()   // activity stamp — the knowledge warmer only works when Junior is idle
  const isPhoneSource = /^iphone/i.test(String(sourceDevice || ''))
  const isVoiceSource = captureMode || isPhoneSource
  // Entity snapping (Siri's library trick): rewrite fuzzy-matched artist/song spans in the
  // transcript to canonical spelling BEFORE any gate sees it ("dalit desanj" → Diljit Dosanjh).
  // VOICE ONLY — typed text has no ASR garble, and snapping it rewrote plain English
  // ("who are you" → "who Adore You", seen live 2026-07-05).
  if (isVoiceSource) try {
    const { getControl } = await import('../config/controls.js')
    if (!getControl('music.entitySnap')) throw new Error('snap off')
    const { snapEntities } = await import('../features/media/musicVocab.js')
    const snapped = snapEntities(message_)
    if (snapped !== message_) {
      console.log(`[entity-snap] "${message_}" → "${snapped}"`)
      message_ = snapped
    }
  } catch {}
  if (isVoiceSource) {
    const { gateVoiceInput, modeFromSource } = await import('../voice/wakeGate.js')
    const { isConversationOpen } = await import('../voice/conversationWindow.js')
    // The /command TEXT path only receives input the phone ALREADY vetted on-device (always-on
    // discards wakeless audio locally; daemon/app-chat are deliberate). So a phone text command is
    // verified — don't re-gate it as ambient (that was silently dropping conversational replies).
    // Raw always-on AUDIO still goes through /voice, which keeps the strict gate.
    const mode = captureMode || (isPhoneSource ? 'phone_verified' : modeFromSource(source))
    const gate = gateVoiceInput(message_, {
      mode,
      conversationOpen: isConversationOpen(),
    })
    if (!gate.accept) {
      console.log(`[command] voice ignored (${gate.reason}): "${message_.slice(0, 60)}"`)
      return res.json({ reply: '', ignored: true, reason: gate.reason })
    }
    message_ = gate.transcript

    // A REAL command (wake-word / ptt / verified) ANCHORS the follow-up window; a window-accepted
    // follow-up must not — otherwise each follow-up re-anchors and the mic never closes (the
    // "keeps hearing after executing" chain).
    if (gate.reason !== 'conversation follow-up') {
      try { const { markWakeAnchor } = await import('../voice/conversationWindow.js'); markWakeAnchor() } catch {}
    }

    // Leading wake-word remnant: STT sometimes mangles the spoken "Junior" into the transcript
    // ("Union de Panjab Toh Sohna…") — strip junior-like lead tokens so gates see the command.
    message_ = message_.replace(/^(?:junior|juniya|juniar|junier|junia|union)[,.!? ]+(?:de |da )?/i, '')

    // BROADCAST GUARD — with a TV running, the follow-up window CHAINS: each reply renews it and
    // the next TV sentence walks in as a "command" (a movie monologue and a game-ad voiceover
    // both made it through). Speech directed at an assistant is short or carries a command verb;
    // broadcast speech is long and never addresses Junior. Voice-sourced text with no "junior",
    // no command verb, and ≥7 words is ambient — drop it and let the window die.
    // (≥9 let an 8-word game line through: "Who dares disturb the peace of the avatar?")
    const CMD_VERB = /\b(play|player|laga|lagao|chala|chalao|band|rok|pause|stop|next|agla|pichla|volume|search|labh|remind|yaad|message|bhej|send|email|call|open|close|set|timer|alarm|check|dass|batao|dikha|dikhao|karo|kinni|kinna|kitna|mausam|weather|battery|brief|news|order|book|note|likh|save|delete|cancel|resume|shuffle|repeat|mute|suna|sunao|baja|bajao|show|display|buy|kharid|add|select|pick|choose|chun|compare|get|find|dhundh|tell|list|want|chahida|need|help)\b/i
    // Speech DIRECTED at an assistant ("can you…", "show me…", "I want…", "please…") is never TV/
    // broadcast noise — a monologue doesn't address you. Never drop these, even without "junior".
    // Self-referential questions ("who do I talk to…", "when do I wake up…") are directed at the
    // assistant by definition — broadcast speech doesn't ask about YOUR life. Without this the
    // guard silently ate legit personal questions from the phone (7+ words, no command verb).
    const DIRECTED = /\b(can|could|would|will) (you|we)\b|\b(show|tell|give|get|find|bring|order|buy|book|send) me\b|\bi (want|need|would like|wanna)\b|\bplease\b|\bfor me\b|\bhelp me\b|\bmy \w|\b(who|what|when|where|which|how|why)\b.{0,40}\b(i|my|me|am i|do i)\b/i
    // FACT-GIVING — the user TELLING Junior about themselves ("I was born on 16 January 2004")
    // is directed speech by definition, but carried no question/command/my-word and the guard
    // SILENTLY ATE IT (his birthday, twice — pure silence, the worst failure mode). First-person
    // facts always pass; the agent's own gates still handle whatever slips through.
    const FACT_GIVING = /\b(i was born|i am \d|my birthday|my name is|call me|i live (in|at)|i work (at|in|for)|i study|i got (married|engaged)|main .*(janm|paida)|mera (janam|birthday|naam))\b/i
    const wordCount = message_.trim().split(/\s+/).length
    // AUDIT FIXES (silent-failure audit, 2026-07-17): the regex allowlist provably failed 3
    // times ("I was born…" ate his birthday). New order of protection:
    //   1. TYPED input is NEVER ambient — a keyboard can't pick up the TV.
    //   2. A window-accepted FOLLOW-UP already passed the stricter reply gate — Junior asked,
    //      the answer must not be eaten by a blunter filter one line later.
    //   3. Regexes are now only a FIRST OPINION: when they say drop, a fast local model gets
    //      the final word ("is this addressed to the assistant?") — fail-OPEN on timeout.
    //   4. Even a confirmed drop lands in chat history (visible, recoverable) — never pure silence.
    const isTyped = source === 'keyboard' || source === 'typed'
    if (!isTyped && gate.reason !== 'conversation follow-up'
        && !/junior/i.test(message_) && wordCount >= 7
        && !CMD_VERB.test(message_) && !DIRECTED.test(message_) && !FACT_GIVING.test(message_)) {
      let ambient = true
      try {
        const { MODELS, OLLAMA_URL } = await import('../constants.js')
        const r = await fetch(OLLAMA_URL + '/api/chat', {
          method: 'POST',
          body: JSON.stringify({
            model: MODELS.FAST ?? MODELS.DEFAULT,
            messages: [{ role: 'user', content: `A voice assistant overheard: "${message_}"\nIs this sentence ADDRESSED TO the assistant (an instruction, question, fact, or reply meant for it) — or is it background speech (TV, music lyrics, people talking to each other)?\nAnswer one word: ASSISTANT or BACKGROUND` }],
            stream: false, options: { temperature: 0, num_predict: 5 },
          }),
          signal: AbortSignal.timeout(3500),
        })
        const verdict = ((await r.json())?.message?.content ?? '').toUpperCase()
        ambient = verdict.includes('BACKGROUND')
        console.log(`[voice-gate] regex said ambient; model says ${ambient ? 'BACKGROUND (drop)' : 'ASSISTANT (pass)'}: "${message_.slice(0, 50)}"`)
      } catch { ambient = false }   // model unavailable → FAIL OPEN, never silently eat
      if (ambient) {
        console.log(`[voice-gate] broadcast-like, dropped: "${message_.slice(0, 70)}"`)
        // Visible, recoverable — the drop appears in chat history instead of vanishing.
        appendChat('user', message_, { gated: 'ambient' })
        try {
          const { appendAmbient } = await import('../observer/ambientMemory.js')
          appendAmbient({ device: sourceDevice || 'phone', text: message_ })
        } catch {}
        return res.json({ reply: '', ignored: true, reason: 'broadcast_like' })
      }
    }
  }

  if (!silentAction) {
    appendChat('user', message_); await syncChatContext()
    // AUTO-THREAD on context shift — if this message opens a new topic, park the old one (resumable) and
    // start fresh, so Junior threads by CONTEXT without a "start a new conversation" command. Gated +
    // self-healing; runs before the agent so the new topic gets a clean context.
    try { const { maybeAutoThread } = await import('../agent/threads.js'); await maybeAutoThread(message_) } catch {}
  }

  // CONTROL COMMANDS — highest priority after the wake gate. Two ways these were being
  // eaten: (1) "i dont want X" reads as a DECLINE to the draft/conversational paths, and
  // (2) the music entity-snapper rewrote "dont want" → "Dont Wanna" (song-title fuzzy
  // match) breaking the pattern — so parse the RAW pre-snap text. The model then FAKED
  // compliance when these leaked to it. Controls are deterministic and must always win.
  try {
    const { handleControlCommand } = await import('../config/controls.js')
    const ctl = handleControlCommand(message.trim())
    if (ctl.handled) {
      if (!silentAction) appendChat('assistant', ctl.reply)
      return res.json({ reply: ctl.reply, topic: 'controls' })
    }
  } catch {}

  // CONVERSATIONAL FAST-PATH — a reply in an open conversation that isn't a command. The phone
  // forwards these as text, which otherwise pays for the multi-command split (LLM) + intent
  // classification (~1.7s+) before a single reply token. A back-and-forth doesn't need any of
  // that, so skip straight to the lean spoken path. Command-like utterances ("play…", "send…")
  // still take the full tool path even mid-conversation, so tools aren't lost.
  let conversational = false
  try {
    const { isConversationOpen } = await import('../voice/conversationWindow.js')
    const looksLikeCommand = /^(play|pause|stop|skip|next|previous|resume|set|turn|open|close|launch|start|send|text|message|email|remind|add|create|make|delete|remove|find|search|show|call|lock|unlock|mute|unmute|volume|brightness|switch|connect|kill|read|check)\b/i.test(message_)
    conversational = isVoiceSource && isConversationOpen() && !looksLikeCommand
  } catch {}

  try {
    if (!conversational) {
      // Front-door dispatch: if the message holds SEVERAL commands, split → run independents in
      // parallel, chain dependents → merge side by side. A single command takes the fast path below.
      const { decompose, dispatch } = await import('../agent/dispatcher.js')
      const plan = await decompose(message_)
      if (plan.multi) {
        if (!silentAction) sendToPhone('llm_chunk', { text: `Running ${plan.units.length} things…\n\n` })
        const r = await dispatch(message_, {
          onUnitDone: (u, res) => { if (!silentAction) sendToPhone('llm_chunk', { text: `**${u.command}**\n${res.error ? '⚠️ ' + res.error : res.output}\n\n` }) },
          baseOpts: { signal: AbortSignal.timeout(150000), sourceDevice: sourceDevice || 'mac' },
        })
        const finalReply = r.units.map((u, i) => `**${i + 1}. ${u.command}**\n${u.error ? '⚠️ ' + u.error : u.output}`).join('\n\n')
        if (!silentAction) {
          appendChat('assistant', finalReply)
          sendToPhone('llm_done', { reply: finalReply })
          maybePushReply(finalReply, { source, sourceDevice })   // AUDIT FIX: multi-command replies never reached a backgrounded phone
        }
        return res.json({ reply: finalReply, multi: true, units: r.units })
      }
    }

    const agentLoop = await getAgentLoop()
    const responses = []

    // AUDIT #15: gemma sometimes opens a reply with a raw tool-call marker ("<|tool_call|>…",
    // "```json {\"name\":…") — streaming those to the phone showed machine syntax in chat before
    // the server recognized the tool call. Buffer the first 48 chars; if they look like a tool
    // call, suppress streaming for this turn (the final reply after tool execution still lands).
    let _streamHead = ''
    let _streamMode = 'buffering'   // buffering | pass | suppress
    const TOOL_MARKER = /^\s*(<\|?tool|```json|\{\s*"name"\s*:|\[TOOL|<tool_call)/i
    const onStream = (chunk) => {
      if (silentAction) return   // silent card action: no live token streaming to the thread
      if (_streamMode === 'suppress') return
      if (_streamMode === 'pass') { sendToPhone('llm_chunk', { text: chunk }); return }
      _streamHead += chunk
      if (TOOL_MARKER.test(_streamHead)) { _streamMode = 'suppress'; return }
      if (_streamHead.length >= 48 || /[.!?\n]/.test(_streamHead)) {
        _streamMode = 'pass'
        sendToPhone('llm_chunk', { text: _streamHead })
        _streamHead = ''
      }
    }

    // If Junior is stuck and waiting for a hint, a reply about THAT problem is fed to the task (not run
    // as a fresh command); unrelated messages fall through to the normal agent.
    try {
      const { tryConsumeHelpUtterance } = await import('../agent/helpRouter.js')
      if (await tryConsumeHelpUtterance(message_)) return res.json({ reply: 'On it — trying that.', blocks: [] })
    } catch {}

    // Rich envelope: gates push typed blocks (cards / question / confirm) into this as they work,
    // and the app renders them natively — buttons instead of typed "yes", cards instead of text walls.
    const rich = { blocks: [] }

    // SEMANTIC ROUTER in PARALLEL with the reply (same as the voice path) — a confident router
    // decision, not a regex, picks the content-card kind (news/explainer → the narrated InfoDeck).
    const routerP = import('../agent/intentRouter.js')
      .then(m => m.classifyIntent(message_)).catch(() => null)

    const reply = await agentLoop(message_, 'app', {
      send: (m) => { responses.push(String(m)); return Promise.resolve() },
      isVoice: conversational,   // conversational turns use the lean, classify-skipping spoken path
      signal: AbortSignal.timeout(90000),
      onStream,
      sourceDevice: sourceDevice || 'mac',
      rich,
    })
    const finalReply = reply || responses.join('\n') || '✓'
    const _router = await routerP
    const routerCap = (_router && _router.confidence >= 0.7) ? _router.capability : null

    // Inline confirmations: if this turn staged something awaiting approval, attach the buttons.
    try {
      const { loadState } = await import('../agent/state.js')
      const st = loadState()
      const pending = st.pendingOutbound?.app || st.pendingOutbound?.mac
      if (pending && /send it|tell me what to change/i.test(finalReply)) {
        rich.blocks.push({
          type: 'confirm', summary: `To ${pending.contact} (${pending.channel || 'WhatsApp'})`,
          actions: [
            { label: '✅ Send it', command: 'yes send it' },
            { label: '✏️ Change…', command: null, focusInput: true },
            { label: '✕ Cancel', command: 'cancel' },
          ],
        })
      }
      const { getPendingPayment } = await import('../agent/actionLayer.js')
      if (getPendingPayment()) {
        rich.blocks.push({
          type: 'confirm', summary: 'Order is at the final payment step',
          actions: [
            { label: '💳 Approve & place order', command: 'approve' },
            { label: '✕ Cancel order', command: 'cancel the order' },
          ],
        })
      }
    } catch {}

    // Topic (for threads): whatever the working context is focused on after this turn.
    let topic = null
    try { const { loadWC } = await import('../agent/workingContext.js'); topic = loadWC().focus?.topic || null } catch {}

    // Cards ride WITH the chat entry (not only the response JSON) — the "sometimes plain text,
    // sometimes cards" inconsistency was cards existing only in the immediate HTTP response.
    const chatMeta = {}
    if (topic) chatMeta.topic = topic
    if (rich.blocks.length) chatMeta.blocks = rich.blocks
    // KIND tag — deterministic message-type so the apps can render each kind with its own layout
    // (music row, file list, brief card…) instead of undifferentiated text walls (Manvir's ask).
    chatMeta.category = classifyMsgKind(message_, finalReply, routerCap)
    // ACTIVE-FILE context: any files-reply remembers its paths, so "send it to X" / "open it" later
    // acts on THE file just discussed — no re-finding, no ambiguity.
    if (chatMeta.category === 'files') {
      try {
        const paths = [...finalReply.matchAll(/^\s*(\/[^\n]+?\.[A-Za-z0-9]{1,6})\s*$/gm)].map(m => m[1])
        if (paths.length) {
          const { loadState, saveState } = await import('../agent/state.js')
          const st = loadState(); st.lastFiles = paths.slice(0, 10); st.lastFile = paths[0]; saveState(st)
        }
      } catch {}
    }
    // STRUCTURED CARD — the per-kind styled bubble payload (sleep chart, live music box,
    // battery/wifi tiles, weather, calls, news rows, compare table, payment approval, gallery).
    // Deterministic real-data builders; null → the reply renders as before. Rides in history +
    // SSE + HTTP response so live replies AND reloaded history draw the same card.
    try {
      // KNOWLEDGE LARDER first (news/explainer/research): a fresh pre-computed result serves
      // instantly; a miss computes live and is stored for next time. See larder.js.
      const { larderGet, larderPut, larderable } = await import('./larder.js')
      let card = null
      if (larderable(chatMeta.category)) {
        const warm = larderGet(chatMeta.category, message_)
        if (warm && warm.card) { card = warm.card; chatMeta.fromLarder = true }
      }
      if (!card) {
        const { buildCard } = await import('./cards.js')
        card = await buildCard(chatMeta.category, message_, finalReply, rich.blocks)
        if (card && larderable(chatMeta.category)) larderPut(chatMeta.category, message_, { card, reply: finalReply })
      }
      if (card) chatMeta.card = card
    } catch (e) { console.warn('[cards]', e.message) }
    // DOUBLE-SPEAK FIX at the EMISSION point: a handler may have deliver()'d this exact text during
    // processing — the phone already rendered+spoke it as a proactive SSE bubble. The old blanking in
    // the res.json wrapper only gated the HTTP body; the SSE 'chat' event below had ALREADY drawn the
    // second bubble (proven in the "buy airpods" incident). Gate every emission channel here instead.
    // Normalization mirrors deliver.js, which stores the markdown-stripped text.
    let alreadyDelivered = false
    try {
      const _ld = global._lastDelivered
      const _cleanReply = finalReply.replace(/[*_`#~]/g, '').trim()
      alreadyDelivered = !!(_cleanReply && _ld && _ld.text === _cleanReply && (Date.now() - _ld.at) < 12000)
      if (alreadyDelivered) console.log(`[command] reply already delivered — suppressing echo at emission: "${_cleanReply.slice(0, 40)}…"`)
    } catch {}
    if (!silentAction && !alreadyDelivered) {
      appendChat('assistant', finalReply, chatMeta)
      sendToPhone('llm_done', { reply: finalReply, blocks: rich.blocks.length ? rich.blocks : undefined, category: chatMeta.category, card: chatMeta.card })
      maybePushReply(finalReply, { source, sourceDevice })   // lock-screen push when app is backgrounded
    }
    if (!silentAction) {
      // LEARN from every exchange, async (adds zero latency): the model checks "do I already
      // know what he just told me?" and saves what's new; the raw utterance also lands in
      // semantic memory. Junior's whole purpose — learn from/about him. Runs even when the reply
      // echo was suppressed above — the exchange still happened.
      import('../memory/conversationLearner.js')
        .then(m => m.learnFromMessage(message))
        .catch(e => console.warn('[learner] failed:', e.message))
    }
    // blocks is ALWAYS an array — the app's card renderer got `undefined` on most replies and
    // rendered cards inconsistently ("sometimes cards appear, sometimes they don't").
    res.json({ reply: finalReply, blocks: rich.blocks, topic: topic || undefined, category: chatMeta.category, card: chatMeta.card })
  } catch (e) {
    const errMsg = e.name === 'TimeoutError' ? 'Took too long — try a simpler request.' : `Error: ${e.message}`
    if (!silentAction) {
      appendChat('assistant', errMsg)
      sendToPhone('llm_done', { reply: errMsg })
    }
    res.json({ reply: errMsg })
  }
})

// ── Agentic task-runner ───────────────────────────────────────────────────────
// POST /task {goal, autopilot} → starts a task in the background, returns taskId immediately.
// GET  /task/:id               → live status + progress + cards/decisions.
// POST /task/:id/answer {answers}  → answer clarifying questions (re-runs with answers).
// POST /task/:id/autopilot         → proceed without you (map space → variants → plan).
const TASKS_HOME = path.join(JUNIOR_HOME, 'tasks')

function runTaskBackground(goal, id, opts) {
  import('../agent/taskRunner.js').then(({ runTask }) => {
    const dir = path.join(TASKS_HOME, id)
    const onProgress = (stage, info) => {
      try {
        const p = path.join(dir, 'task.json')
        const t = JSON.parse(fss.readFileSync(p, 'utf8'))
        t.progress = stage; t.progressInfo = info; t.progressAt = new Date().toISOString()
        fss.writeFileSync(p, JSON.stringify(t, null, 2))
      } catch {}
    }
    runTask(goal, { id, onProgress, ...opts }).catch(e => {
      try {
        const p = path.join(dir, 'task.json')
        const t = fss.existsSync(p) ? JSON.parse(fss.readFileSync(p, 'utf8')) : { id, goal }
        t.status = 'error'; t.error = e.message
        fss.writeFileSync(p, JSON.stringify(t, null, 2))
      } catch {}
    })
  })
}

// Screen-task approval — the phone's notification Approve/Deny buttons (and the app) POST here to
// unblock a paused sensitive action (password/OTP/captcha). {decision:'approve'|'deny', value?}.
app.post('/screen/approve', auth, async (req, res) => {
  try {
    const { id = null, decision = 'approve', value = null } = req.body || {}
    const { resolveApproval } = await import('../tools/screen/approvalGate.js')
    res.json(resolveApproval({ id, decision, value }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/screen/approvals', auth, async (_req, res) => {
  try { const { pendingApprovals } = await import('../tools/screen/approvalGate.js'); res.json({ pending: pendingApprovals() }) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/task', auth, (req, res) => {
  const { goal, autopilot = false } = req.body || {}
  if (!goal?.trim()) return res.status(400).json({ error: 'goal required' })
  const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  const dir = path.join(TASKS_HOME, id)
  fss.mkdirSync(dir, { recursive: true })
  fss.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ id, goal, status: 'starting', progress: 'starting', createdAt: new Date().toISOString() }, null, 2))
  res.json({ ok: true, taskId: id })
  runTaskBackground(goal.trim(), id, { skipClarify: !!autopilot })
})

app.get('/task/:id', auth, (req, res) => {
  try {
    const t = JSON.parse(fss.readFileSync(path.join(TASKS_HOME, req.params.id, 'task.json'), 'utf8'))
    res.json(t)
  } catch { res.status(404).json({ error: 'task not found' }) }
})

// Flip the task out of a terminal/awaiting status immediately, so the polling client doesn't see a
// stale "awaiting_clarification" and stop. (This was the "answering a clarifying question does
// nothing" bug — re-running does web research before writing any new status.)
function markResuming(dir) {
  try {
    const p = path.join(dir, 'task.json')
    const t = JSON.parse(fss.readFileSync(p, 'utf8'))
    t.status = 'running'; t.progress = 'resuming'; t.progressAt = new Date().toISOString()
    fss.writeFileSync(p, JSON.stringify(t, null, 2))
  } catch {}
}

app.post('/task/:id/answer', auth, (req, res) => {
  const { answers } = req.body || {}
  const dir = path.join(TASKS_HOME, req.params.id)
  let goal
  try { goal = JSON.parse(fss.readFileSync(path.join(dir, 'task.json'), 'utf8')).goal } catch { return res.status(404).json({ error: 'task not found' }) }
  markResuming(dir)
  res.json({ ok: true })
  runTaskBackground(goal, req.params.id, { answers: String(answers || '') })
})

app.post('/task/:id/autopilot', auth, (req, res) => {
  const dir = path.join(TASKS_HOME, req.params.id)
  let goal
  try { goal = JSON.parse(fss.readFileSync(path.join(dir, 'task.json'), 'utf8')).goal } catch { return res.status(404).json({ error: 'task not found' }) }
  markResuming(dir)
  res.json({ ok: true })
  runTaskBackground(goal, req.params.id, { skipClarify: true })
})

// RAG knowledge base — ingest a document (txt/md/json/csv) so Junior can answer from it.
app.post('/knowledge/ingest', auth, async (req, res) => {
  const { path: p, source, text } = req.body || {}
  try {
    const k = await import('../rag/knowledge.js')
    if (text && source) return res.json({ ok: true, chunks: await k.ingestText(String(source), String(text)) })
    if (p) return res.json(await k.ingestFile(String(p)))
    res.status(400).json({ error: 'provide {path} or {source,text}' })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/knowledge/stats', auth, async (_req, res) => {
  try { const { knowledgeStats } = await import('../rag/knowledge.js'); res.json(knowledgeStats()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// Real-time discussion over a task's findings — the "talk to Junior about what it found" layer.
app.post('/task/:id/chat', auth, async (req, res) => {
  const { message, history } = req.body || {}
  if (!message || !String(message).trim()) return res.status(400).json({ error: 'no message' })
  try {
    const { chatAboutTask } = await import('../agent/taskRunner.js')
    const out = await chatAboutTask(req.params.id, String(message), Array.isArray(history) ? history : [])
    if (!out.ok) return res.status(404).json(out)
    res.json(out)
  } catch (e) {
    console.error('[task/chat] error:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// POST /action/checkout {url?, productName?} — Junior's hands: open the pick, add to cart, walk up
// to the checkout, then STOP at payment (it never pays). Runs in background, speaks the outcome.
// Explicit-confirm only — this is the only thing that triggers it.
app.post('/action/checkout', auth, (req, res) => {
  const { url, productName } = req.body || {}
  if (!url && !productName) return res.status(400).json({ error: 'url or productName required' })
  res.json({ ok: true, message: 'On it — setting up the order, I\'ll stop at the final pay step and ask you.' })
  import('../agent/actionLayer.js')
    .then(({ confirmAndPrepare }) => confirmAndPrepare({ url, productName }))
    .catch(e => console.warn('[action] checkout error:', e.message))
})

// GET /action/pending → the order (if any) waiting for your permission to pay.
app.get('/action/pending', auth, async (req, res) => {
  try { const { getPendingPayment } = await import('../agent/actionLayer.js'); res.json({ pending: getPendingPayment() }) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// POST /action/approve {actionId?} → explicit permission to PLACE THE ORDER (commits money).
// This is the only path that pays, and it requires this deliberate call.
app.post('/action/approve', auth, async (req, res) => {
  try { const { approvePayment } = await import('../agent/actionLayer.js'); res.json(await approvePayment(req.body?.actionId)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// POST /action/cancel → abandon the pending order, close the browser.
app.post('/action/cancel', auth, async (req, res) => {
  try { const { cancelPayment } = await import('../agent/actionLayer.js'); res.json(await cancelPayment()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Junior Help — follow-up from Mac app overlay ─────────────────────────────
app.post('/junior-help', auth, async (req, res) => {
  const { instruction, history = [] } = req.body
  if (!instruction) return res.status(400).json({ error: 'instruction required' })
  console.log('[api] junior-help follow-up:', instruction?.slice(0, 60))
  res.json({ ok: true })

  // Build synthetic trigger event with history context
  let screenCtx = {}
  try {
    screenCtx = JSON.parse(fss.readFileSync(path.join(process.env.HOME || '', '.junior', 'screen_context.json'), 'utf8'))
  } catch {}

  const historyText = history
    .map(h => `${h.role === 'junior' ? 'Junior' : 'Manvir'}: ${h.text}`)
    .join('\n')

  const syntheticEvent = {
    event:       'junior_help',
    app:         screenCtx.app || 'unknown',
    windowTitle: screenCtx.windowTitle || 'unknown',
    bundleId:    screenCtx.bundleId || '',
    instruction: historyText
      ? `Previous conversation:\n${historyText}\n\nNew instruction: ${instruction}`
      : instruction,
  }

  const { handleJuniorHelp } = await import('../observer/events.js')
  handleJuniorHelp(syntheticEvent).catch(e =>
    console.warn('[api] junior-help error:', e.message))
})

// ── Open interaction loops ────────────────────────────────────────────────────

app.get('/loops', auth, async (req, res) => {
  try {
    const { getOpenItems } = await import('../memory/interactionLedger.js')
    res.json({ loops: getOpenItems() })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/loops/close', auth, async (req, res) => {
  const { topicKey, action } = req.body
  if (!topicKey || !['close', 'ignore'].includes(action)) {
    return res.status(400).json({ error: 'topicKey and action (close|ignore) required' })
  }
  try {
    const { logInteraction, recordFeedback } = await import('../memory/interactionLedger.js')
    if (action === 'close') {
      logInteraction({ type: 'closure', topicKey, closedBy: 'manual' })
      recordFeedback(topicKey, 'acted_on')
    } else {
      recordFeedback(topicKey, 'dismissed')
    }
    res.json({ ok: true, topicKey, action })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Morning brief ─────────────────────────────────────────────────────────────

app.get('/brief', auth, async (req, res) => {
  try {
    const { buildBrief } = await import('../recommendations/morningBrief.js')
    const brief = await buildBrief()
    res.json(brief)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/brief/deliver', auth, async (req, res) => {
  try {
    const { deliverBrief } = await import('../recommendations/morningBrief.js')
    const brief = await deliverBrief({ manual: true })
    res.json({ ok: true, isEmpty: brief?.isEmpty ?? true, sections: brief?.sections?.length ?? 0 })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Recommendation feedback ───────────────────────────────────────────────────
app.post('/recs/feedback', auth, async (req, res) => {
  const { category, action } = req.body
  if (!category || !action) return res.status(400).json({ error: 'category and action required' })
  try {
    const { updateRecommendationFeedback } = await import('../recommendations/delivery.js')
    await updateRecommendationFeedback(category, action)
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Chat: image ───────────────────────────────────────────────────────────────
app.post('/chat/image', auth, imageUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image file' })
  try {
    await fs.mkdir(UPLOADS_DIR, { recursive: true })
    const imageData = await fs.readFile(req.file.path)
    const base64 = imageData.toString('base64')
    const mimeType = req.file.mimetype || 'image/jpeg'
    const userText = req.body?.text?.trim() || 'What is in this image?'

    // CARD PHOTO → read it ON-DEVICE ONLY (local gemma), never the cloud vision path. Save
    // number/expiry/name encrypted, delete the photo immediately, and reply with last-4 only.
    try {
      const { looksLikeCardRequest, saveCardFromPhoto } = await import('../features/payments/cardVision.js')
      if (looksLikeCardRequest(userText)) {
        const r = await saveCardFromPhoto(base64)
        try { await fs.unlink(req.file.path) } catch {}   // shred the card photo now
        const reply = r.ok
          ? `Card saved — •••• ${r.last4}${r.expiry ? `, exp ${r.expiry}` : ''}, encrypted in your Mac's Keychain. Photo deleted. I never store the CVV — at pay time reply "approve <cvv>".`
          : `Couldn't save the card — ${r.message}. (Photo deleted, nothing stored.)`
        appendChat('user', '[sent a card photo]', {})
        appendChat('assistant', reply)
        return res.json({ reply })
      }
    } catch (e) { console.error('[chat/image] card path error:', e.message) }

    // PURCHASE PHOTO → "I want to buy this / a skin for this laptop": vision identifies the EXACT
    // product (brand/model/color) first, then purchase research runs with that identity baked in.
    // Smart follow-ups (printed or plain? budget?) arrive in chat; his next reply binds as answers.
    try {
      const { isImagePurchase, identifyPrompt, parseIdentity, buildGoal, startImagePurchase } = await import('../intelligence/imagePurchase.js')
      if (isImagePurchase(userText)) {
        const ext2 = mimeType.includes('png') ? '.png' : mimeType.includes('webp') ? '.webp'
                   : mimeType.includes('heic') ? '.heic' : mimeType.includes('gif') ? '.gif' : '.jpg'
        const idCopy = `${req.file.path}_id${ext2}`
        await fs.copyFile(req.file.path, idCopy)
        let ident = null
        try {
          const { claudeCLI } = await import('../agent/claudeCLI.js')
          const r = await claudeCLI(identifyPrompt(idCopy, userText), { model: 'claude-haiku-4-5-20251001', timeout: 60000, cwd: UPLOADS_DIR })
          ident = parseIdentity(r?.ok ? r.text : '')
        } catch (e) { console.warn('[chat/image] product identify failed:', e.message) }
        finally { try { await fs.unlink(idCopy) } catch {} }
        const goal = buildGoal(userText, ident)
        const product = ident?.product
          ? `${ident.product}${ident.color && !/unknown|n\/a/i.test(ident.color) ? ` (${ident.color})` : ''}`
          : 'item in the photo'
        await startImagePurchase({ goal, product })
        const reply2 = ident?.product
          ? `That's a ${product}. On it — finding the right options; I'll ask you a couple of quick things here if I need them.`
          : `Couldn't pin the exact model from the photo, but I'm on it — researching from what I can see, and I'll check the details with you here.`
        try { await fs.unlink(req.file.path) } catch {}
        appendChat('user', userText, { imageRef: true })
        appendChat('assistant', reply2)
        return res.json({ reply: reply2 })
      }
    } catch (e) { console.error('[chat/image] purchase path error:', e.message) }

    let reply = ''
    // 1) Claude Code CLI on the Max subscription — the CLI's Read tool handles images natively,
    //    $0 API cost, and it's the path that actually works (the API key here is stale and the
    //    old primary path returned empty replies; verified 2026-07-12 with a live test image).
    //    multer temp files have no extension and Read detects images BY extension, so hand the
    //    CLI a properly-suffixed copy.
    let cliCopy = null
    try {
      const ext = mimeType.includes('png') ? '.png' : mimeType.includes('webp') ? '.webp'
                : mimeType.includes('heic') ? '.heic' : mimeType.includes('gif') ? '.gif' : '.jpg'
      cliCopy = `${req.file.path}${ext}`
      await fs.copyFile(req.file.path, cliCopy)
      const { claudeCLI } = await import('../agent/claudeCLI.js')
      const r = await claudeCLI(
        `Read the image file at ${cliCopy} and then answer this about it: ${userText}\n` +
        `Reply with just the answer — no preamble, no mention of files or tools.`,
        { model: 'claude-haiku-4-5-20251001', timeout: 60000, cwd: UPLOADS_DIR })
      reply = (r?.ok ? r.text : '')?.trim() ?? ''
    } catch (e) { console.warn('[chat/image] CLI vision failed:', e.message) }
    finally { if (cliCopy) { try { await fs.unlink(cliCopy) } catch {} } }
    // 2) Anthropic API (only if a key is configured AND the CLI came back empty)
    if (!reply && process.env.ANTHROPIC_API_KEY) {
      try {
        const { callLLM } = await import('../agent/callLLM.js')
        const result = await callLLM([
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } },
              { type: 'text', text: userText },
            ],
          },
        ], null, 'claude-haiku-4-5-20251001', 0.7)
        reply = result?.content?.trim() ?? ''
      } catch (e) { console.warn('[chat/image] API vision failed:', e.message) }
    }
    // 3) Local fallback: Ollama llava (only if pulled)
    if (!reply) {
      const ollamaRes = await fetch(OLLAMA_URL + '/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'llava',
          prompt: userText,
          images: [base64],
          stream: false,
        }),
      }).catch(() => null)
      const ollamaJson = await ollamaRes?.json().catch(() => ({})) ?? {}
      reply = ollamaJson.response?.trim() ?? ''
    }
    if (!reply) reply = "I couldn't read that image just now — try sending it again."

    // Clean up temp file
    try { await fs.unlink(req.file.path) } catch {}

    appendChat('user', userText, { imageRef: true })
    if (reply) appendChat('assistant', reply)
    res.json({ reply })
  } catch (e) {
    try { await fs.unlink(req.file.path) } catch {}
    res.status(500).json({ error: e.message })
  }
})

// ── Chat: file ────────────────────────────────────────────────────────────────
app.post('/chat/file', auth, attachUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' })
  const filename = req.file.originalname || req.file.filename
  try {
    const rawText = await fs.readFile(req.file.path, 'utf-8').catch(() => '')
    const excerpt = rawText.slice(0, 12000)
    const userText = req.body?.text?.trim() || ''
    const prompt = userText
      ? `The user uploaded a file named "${filename}" and says: "${userText}"\n\nFile contents:\n${excerpt}`
      : `The user uploaded a file named "${filename}". Here are its contents:\n${excerpt}\n\nPlease summarise or help with this file.`

    // Clean up temp file
    try { await fs.unlink(req.file.path) } catch {}

    await syncChatContext()
    const agentLoop = await getAgentLoop()
    const responses = []
    const reply = await agentLoop(prompt, 'app', {
      send: (m) => { responses.push(String(m)); return Promise.resolve() },
      signal: AbortSignal.timeout(90000),
      sourceDevice: 'mac',
    })
    const finalReply = reply || responses.join('\n') || '✓'

    appendChat('user', userText || `[File: ${filename}]`, { fileName: filename })
    appendChat('assistant', finalReply)
    res.json({ reply: finalReply, filename })
  } catch (e) {
    try { await fs.unlink(req.file.path) } catch {}
    const errMsg = e.name === 'TimeoutError' ? 'Took too long — try a simpler request.' : `Error: ${e.message}`
    res.json({ reply: errMsg, filename })
  }
})

// ── Provision Groq key to trusted devices ─────────────────────────────────────
// The phone fetches this once (authenticated) and caches it, so it can transcribe
// via Groq Whisper directly — Mac-independent afterward. Key never ships in the app binary.
app.get('/config/groq-key', auth, (req, res) => {
  const key = process.env.GROQ_API_KEY || ''
  if (!key) return res.status(404).json({ error: 'GROQ_API_KEY not configured on Mac' })
  res.json({ key })
})

// Sarvam Saarika (Indic code-mix STT — benchmarked 90.6% on his recordings vs Groq 49.6%).
// Provisioned to the phone once, like the Groq key; the phone then transcribes Mac-independent.
app.get('/config/sarvam-key', auth, (req, res) => {
  const key = process.env.SARVAM_API_KEY || ''
  if (!key) return res.status(404).json({ error: 'SARVAM_API_KEY not configured on Mac' })
  res.json({ key })
})

// ── Endpoint discovery — lets an ALREADY-PAIRED phone self-heal its off-Wi-Fi route.
// A phone paired before PUBLIC_BASE_URL was set only knows the LAN/.local address (dead on
// cellular). Whenever it CAN reach the Mac (i.e. on Wi-Fi), it fetches this and caches the
// public tunnel URL as its fallback — so leaving Wi-Fi next time just works, no re-pairing.
app.get('/config/endpoints', auth, async (_req, res) => {
  try {
    const os = await import('os')
    const port = process.env.JUNIOR_PORT || 4521
    const lanIps = []
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) lanIps.push(a.address)
    }
    let mdns = ''
    try { mdns = os.hostname().replace(/\.local$/i, '') + '.local' } catch {}
    const lanURLs = [...(mdns ? [`http://${mdns}:${port}`] : []), ...lanIps.map(ip => `http://${ip}:${port}`)]
    res.json({ public: process.env.PUBLIC_BASE_URL || '', lan: lanURLs })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Setup mode (X-ears / 13-music split) — synced to both phones ──────────────
// GET returns the current global mode; POST sets it (either phone toggles → both pick it up on poll).
app.get('/setup/mode', auth, async (req, res) => {
  try { const { getSetupMode } = await import('../state/setupMode.js'); res.json(getSetupMode()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/setup/mode', auth, async (req, res) => {
  try {
    const { setSetupMode } = await import('../state/setupMode.js')
    const patch = {}
    if (typeof req.body?.linkedMode === 'boolean') patch.linkedMode = req.body.linkedMode
    if (req.body?.musicDevice) patch.musicDevice = String(req.body.musicDevice)
    if (req.body?.micDevice)   patch.micDevice   = String(req.body.micDevice)
    const next = setSetupMode(patch)
    console.log(`[setup] mode → ${next.linkedMode ? 'LINKED' : 'isolated'} (music=${next.musicDevice}, mic=${next.micDevice})`)
    res.json(next)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Setup wizard: readiness, profile, password import ─────────────────────────
// The onboarding surface — no CLI needed. junior-hud (or the phone app) renders these.
app.get('/setup/ready', auth, async (_req, res) => {
  try { const { readiness } = await import('../health/readiness.js'); res.json(await readiness()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/setup/profile', auth, async (_req, res) => {
  try { const { getProfile } = await import('../profile.js'); res.json(getProfile()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/setup/profile', auth, async (req, res) => {
  try { const { setProfile } = await import('../profile.js'); res.json(setProfile(req.body || {})) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// Import a Chrome/Safari passwords CSV → encrypted Keychain (the "every login instant" onboarding).
app.post('/setup/import-passwords', auth, async (req, res) => {
  try {
    const csv = String(req.body?.csv || '')
    if (!csv.trim()) return res.status(400).json({ error: 'no csv' })
    const { importPasswordCsv } = await import('../tools/keychain.js')
    const n = await importPasswordCsv(csv)
    res.json({ ok: true, imported: n })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// What Junior needs — the self-describing requirements list (required/recommended/optional, why,
// how-to, satisfied?). The setup page renders it; Junior also asks for a missing one when a task needs it.
app.get('/setup/requirements', auth, async (_req, res) => {
  try { const { checkRequirements } = await import('../config/requirements.js'); res.json(checkRequirements()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/setup/requirement', auth, async (req, res) => {
  try {
    const { saveRequirementValue } = await import('../config/requirements.js')
    res.json(saveRequirementValue(req.body?.field, req.body?.value))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Pair-your-phone: the setup page shows this so a fresh phone app connects to THIS Mac with
// THIS install's token (never the developer's). Auth-gated + served only via the local HUD,
// so the token is revealed only to the owner on localhost — exactly what the phone needs.
app.get('/setup/pairing', auth, async (_req, res) => {
  try {
    const os = await import('os')
    const port = process.env.JUNIOR_PORT || 4521
    const nets = os.networkInterfaces()
    const lanIps = []
    for (const addrs of Object.values(nets)) {
      for (const a of addrs || []) {
        if (a.family === 'IPv4' && !a.internal) lanIps.push(a.address)
      }
    }
    // Prefer a private-range LAN address (what a phone on the same Wi-Fi reaches).
    lanIps.sort(a => (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) ? -1 : 1))
    // mDNS hostname FIRST — a raw IP breaks every time DHCP reshuffles (it did today: .78 → .81 and
    // the phone silently lost the Mac). <hostname>.local follows the machine across IP changes.
    let mdns = ''
    try { mdns = os.hostname().replace(/\.local$/i, '') + '.local' } catch {}
    const lanURLs = [...(mdns ? [`http://${mdns}:${port}`] : []), ...lanIps.map(ip => `http://${ip}:${port}`)]
    // Remote (tunnel) URL for far-away access — required to reach the Mac off-Wi-Fi (no magic:
    // without same-network OR this tunnel there is no route to the Mac). Set PUBLIC_BASE_URL to
    // your cloudflared hostname (e.g. https://yourname.example.com).
    const remote = process.env.PUBLIC_BASE_URL || ''
    const primary = lanURLs[0] || remote || `http://localhost:${port}`
    const token = process.env.JUNIOR_API_TOKEN || ''
    // The QR/clipboard link carries BOTH: base (LAN, fast on same Wi-Fi) and remote (tunnel, works
    // anywhere). The app stores both and uses whichever is reachable.
    const q = new URLSearchParams({ base: primary, token })
    if (remote && remote !== primary) q.set('remote', remote)
    const pairingLink = `junior://pair?${q.toString()}`
    let qrDataURI = ''
    try { const QR = (await import('qrcode')).default; qrDataURI = await QR.toDataURL(pairingLink, { margin: 1, width: 260 }) } catch (e) { console.warn('[pairing] qr:', e.message) }
    res.json({ lanURLs, remote, token, primary, pairingLink, qrDataURI })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Serve a tool artifact (screenshot / generated image) so it can appear IN the chat. The 24-byte
// random token IS the capability (no Bearer — so the phone's AsyncImage can load it directly); the
// registry is in-memory + 15-min TTL, so a token can't be guessed or replayed later.
// ── Live music box ────────────────────────────────────────────────────────────
// The phone's now-playing bubble polls this to animate progress + reflect
// pause/skip done anywhere. Read-only AppleScript — never launches or pauses a player.
app.get('/music/now', auth, async (req, res) => {
  try {
    const { musicNow } = await import('./cards.js')
    res.json(await musicNow())
  } catch (e) { res.json({ state: 'stopped', error: e.message }) }
})

// Live sleep snapshot for the chat's sleep card — re-derives from the CURRENT health_history.json at
// request time, so the phone and the simulator never show frozen, divergent values (the stale "3:56 AM"
// vs fresh "10:29 AM" split). Read-only. Mirrors GET /music/now. Optional ?q= carries a range like "2 weeks".
app.get('/sleep', auth, async (req, res) => {
  try {
    const { sleepCard } = await import('./cards.js')
    const card = sleepCard(String(req.query.q || ''))
    res.json(card?.sleep || { nights: [] })
  } catch (e) { res.json({ nights: [], error: e.message }) }
})

// Home-screen greeting — the one intelligent line the phone "types" on the hero. Junior keeps it
// READY (composed ahead of time, recomposed only when context changes), so this just serves it and
// returns instantly. The phone caches the line and falls back to its own local line when offline.
app.get('/greeting', auth, async (req, res) => {
  try {
    const { getReadyGreeting } = await import('./heroGreeting.js')
    const r = await getReadyGreeting(String(req.query.deviceId || '') || null)
    res.json({ line: r.line || '' })
  } catch (e) { res.json({ line: '', error: e.message }) }
})

// Device model — every device Junior has seen, its kind (portable/stationary), which is the main phone,
// and its home/away. Drives the Controls "Devices" section and any kind-based behaviour.
app.get('/devices/profiles', auth, async (req, res) => {
  try {
    const { getDeviceProfiles } = await import('../state/deviceProfiles.js')
    res.json({ devices: getDeviceProfiles() })
  } catch (e) { res.json({ devices: [], error: e.message }) }
})
// Set a device's kind ('portable'|'stationary') and/or mark it the primary (main) phone.
app.post('/devices/profile', auth, async (req, res) => {
  try {
    const { setDeviceKind, setPrimaryDeviceId, getDeviceProfiles } = await import('../state/deviceProfiles.js')
    const { id, kind, primary } = req.body || {}
    if (id && kind) setDeviceKind(String(id), String(kind))
    if (id && primary) setPrimaryDeviceId(String(id))
    res.json({ ok: true, devices: getDeviceProfiles() })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// Artwork of the current Apple Music track. Unauthenticated like /media/:token —
// AsyncImage can't send headers; album art is not sensitive. Cached per track on disk.
app.get('/music/artwork/current.jpg', async (req, res) => {
  try {
    const { currentArtworkFile } = await import('./cards.js')
    const file = await currentArtworkFile()
    if (!file) return res.status(404).end()
    res.set('Cache-Control', 'public, max-age=600')
    res.type('image/jpeg').send(await fs.readFile(file))
  } catch { res.status(404).end() }
})

app.get('/media/:token', async (req, res) => {
  try {
    const { resolveMedia } = await import('../tools/mediaRegistry.js')
    const m = resolveMedia(req.params.token)
    if (!m) return res.status(404).json({ error: 'not found or expired' })
    const buf = await (await import('fs')).promises.readFile(m.path)
    // ?dl=1 → download-to-device instead of inline render (the app's "save this" long-press uses it)
    if (req.query.dl) res.set('Content-Disposition', `attachment; filename="${m.path.split('/').pop()}"`)
    res.type(m.contentType).send(buf)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Meeting/call notes — POST a transcript, get structured notes back (and optionally delivered).
// The phone records a session, transcribes it (Sarvam/Groq/on-device), and posts the text here.
app.post('/meeting/summarize', auth, async (req, res) => {
  try {
    const transcript = String(req.body?.transcript || '')
    if (transcript.trim().length < 20) return res.status(400).json({ error: 'transcript too short' })
    const { meetingNotesFromTranscript, renderMeetingNotes } = await import('../features/meetingNotes.js')
    const notes = await meetingNotesFromTranscript(transcript, { title: req.body?.title || '', source: req.body?.source || 'phone', now: new Date().toISOString() })
    const markdown = renderMeetingNotes(notes)
    if (req.body?.deliver) {
      try { const { deliver } = await import('../utils/deliver.js'); await deliver(markdown, { topic: 'meeting', title: notes.title || 'Meeting notes' }) } catch {}
    }
    res.json({ ok: true, notes, markdown })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Feature connectors — Junior's own capabilities, toggleable, each with a settings schema ──
app.get('/features', auth, async (_req, res) => {
  try { const { listFeatures } = await import('../config/features.js'); res.json({ features: listFeatures() }) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/features/:id', auth, async (req, res) => {
  try { const { getFeature } = await import('../config/features.js'); const f = getFeature(req.params.id); f ? res.json(f) : res.status(404).json({ error: 'unknown feature' }) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/features/:id/toggle', auth, async (req, res) => {
  try { const { setFeatureEnabled } = await import('../config/features.js'); res.json(setFeatureEnabled(req.params.id, !!req.body?.enabled)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/features/:id/setting', auth, async (req, res) => {
  try { const { saveFeatureSetting } = await import('../config/features.js'); res.json(saveFeatureSetting(req.params.id, req.body?.key, req.body?.value)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// Feature actions (halt/resume/reset/unlock/status) — routed to the feature's real controls.
app.post('/features/:id/action', auth, async (req, res) => {
  const { id } = req.params
  const action = String(req.body?.action || '')
  try {
    if (id === 'stocks') {
      const s = await import('../stocks.js')
      if (action === 'halt')   return res.json({ ok: true, ...(await s.haltTradebot()) })
      if (action === 'resume') return res.json({ ok: true, ...(await s.resumeTradebot()) })
      if (action === 'status') { const st = await s.buildStocks('longterm', null).catch(() => null); return res.json({ ok: true, mode: st?.account?.mode || 'paper', realLocked: st?.account?.realLocked ?? true }) }
      if (action === 'reset')  { const r = s.resetPaper ? await s.resetPaper() : { ok: false, error: 'reset not supported by the tradebot' }; return res.json(r) }
      if (action === 'unlock-real') {
        // Real trading is HARD-gated: never flip from here. Report the gate status and what's needed.
        const gate = s.realTradingGate ? await s.realTradingGate() : null
        return res.json({ ok: false, locked: true,
          message: gate?.ready
            ? 'Readiness gate passed. To enable real money, add your broker details in the tradebot and confirm there — Junior will still ask before every real order.'
            : `Real trading stays locked. It unlocks only after a paper track record (currently ${gate?.trackDays ?? 0} days). This is a safety guardrail.` })
      }
    }
    return res.status(400).json({ ok: false, error: `no action "${action}" for feature "${id}"` })
  } catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

// ── Connectors (MCP) — one-click add/remove/toggle, Cowork-style ──────────────
app.get('/connectors', auth, async (_req, res) => {
  try { const { listConnectors } = await import('../mcp/connectorManager.js'); res.json(await listConnectors()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/connectors/add', auth, async (req, res) => {
  try { const { addConnector } = await import('../mcp/connectorManager.js'); res.json(await addConnector(req.body?.id, req.body?.values || {})) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/connectors/add-custom', auth, async (req, res) => {
  try { const { addCustomConnector } = await import('../mcp/connectorManager.js'); res.json(await addCustomConnector(req.body || {})) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/connectors/remove', auth, async (req, res) => {
  try { const { removeConnector } = await import('../mcp/connectorManager.js'); res.json(await removeConnector(req.body?.name)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/connectors/toggle', auth, async (req, res) => {
  try { const { toggleConnector } = await import('../mcp/connectorManager.js'); res.json(await toggleConnector(req.body?.name, !!req.body?.enabled)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/connectors/reconnect', auth, async (_req, res) => {
  try { const { reconnect } = await import('../mcp/connectorManager.js'); res.json(await reconnect()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Draft approve / discard ───────────────────────────────────────────────────
// ── Transcribe voice to text ──────────────────────────────────────────────────
app.post('/transcribe', auth, upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file' })
  // Latency trace (see /command) — STT is a prime suspect in the voice hot-path.
  {
    const _t0 = Date.now()
    const _json = res.json.bind(res)
    res.json = (body) => {
      try {
        fss.appendFileSync(path.join(JUNIOR_DIR, 'latency_log.jsonl'), JSON.stringify({
          ts: new Date().toISOString(), kind: 'transcribe', ms: Date.now() - _t0,
          bytes: req.file?.size ?? 0, model: body?.model ?? null,
        }) + '\n')
      } catch {}
      return _json(body)
    }
  }
  try {
    fss.mkdirSync(AUDIO_DIR, { recursive: true })
    const { transcribeAudio } = await import('../tools/audio.js')
    let text = (await transcribeAudio(req.file.path)).trim()
    // Entity snapping — canonical artist/song spellings in the transcript itself.
    try {
      const { snapEntities } = await import('../features/media/musicVocab.js')
      text = snapEntities(text)
    } catch {}
    // model tells the phone WHICH whisper answered: "personal" = the fine-tune trained on
    // Manvir's voice (Mac-first rung uses it); "stock" = small.en (phone should prefer Groq).
    const personal = fss.existsSync(path.join(JUNIOR_DIR, 'models', 'junior-whisper-ct2'))
    res.json({ text, model: personal ? 'personal' : 'stock' })
  } catch (e) {
    // Clean up temp file on error
    try { fss.unlinkSync(req.file.path) } catch {}
    res.status(500).json({ error: e.message })
  }
})

// ── Voice conversation — SSE streaming ─────────────────────────────────────────
// JuniorPhone POSTs audio → Mac transcribes → streams reply sentences as SSE events.
// Events: {type:'transcript',text} | {type:'sentence',text} | {type:'done',reply} | {type:'error',message}
// Phone speaks each sentence as it arrives via AVSpeechSynthesizer — first word at ~1.5s.
app.post('/voice', auth, upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file' })
  const t0      = Date.now()
  const inPath  = req.file.path
  const wavPath = inPath + '.wav'

  // Set SSE headers before any async work so the phone enters streaming mode immediately.
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('X-Accel-Buffering', 'no')  // disable nginx/cloudflare buffering
  res.flushHeaders()

  let sseDead = false
  const sse = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`) } catch { sseDead = true } }

  try {
    fss.mkdirSync(AUDIO_DIR, { recursive: true })

    const { execSync } = await import('child_process')
    execSync(`ffmpeg -y -i "${inPath}" -ar 16000 -ac 1 "${wavPath}"`, {
      timeout: 15000, stdio: 'pipe',
    })
    try { fss.unlinkSync(inPath) } catch {}
    const t1 = Date.now()
    console.log(`[voice] upload+ffmpeg: ${t1 - t0}ms`)

    const { transcribeAudio } = await import('../tools/audio.js')
    const transcript = (await transcribeAudio(wavPath)).trim()
    const t2 = Date.now()
    console.log(`[voice] transcribe: ${t2 - t1}ms | "${transcript.slice(0, 70)}"`)

    if (!transcript || transcript.startsWith('ERROR:')) {
      // AUDIT FIX: an empty transcript used to end with pure silence — the user spoke, nothing
      // happened. Say so, briefly, so the failure is visible and retryable.
      sse({ type: 'sentence', text: "I didn't catch that — say it again?" })
      sse({ type: 'done', reply: "I didn't catch that — say it again?", transcript: '', sttEmpty: true })
      res.end()
      return
    }

    // Wake gate: /voice is always-voice, so drop ambient captures. captureMode/source come from
    // the multipart body; default 'auto' rejects only broadcast-like noise (non-breaking for PTT).
    const { gateVoiceInput, modeFromSource } = await import('../voice/wakeGate.js')
    const { isConversationOpen } = await import('../voice/conversationWindow.js')
    const vgate = gateVoiceInput(transcript, {
      mode: req.body?.captureMode || modeFromSource(req.body?.source),
      conversationOpen: isConversationOpen(),
    })
    if (!vgate.accept) {
      console.log(`[voice] ignored (${vgate.reason}): "${transcript.slice(0, 60)}"`)
      // Ambient memory (opt-in): the X's raw-audio path hears the room — keep rejected
      // non-command speech as searchable recall when the switch is on.
      try {
        const { appendAmbient } = await import('../observer/ambientMemory.js')
        appendAmbient({ device: req.body?.source || 'voice', text: transcript })
      } catch {}
      sse({ type: 'done', reply: '', transcript: '', ignored: true, reason: vgate.reason })
      res.end()
      return
    }
    let gatedTranscript = vgate.transcript
    // Entity snapping — canonical artist/song spellings before routing (see /command).
    try {
      const { snapEntities } = await import('../features/media/musicVocab.js')
      gatedTranscript = snapEntities(gatedTranscript)
    } catch {}

    // Send transcript immediately so the phone can display "You said: ..." before reply starts.
    sse({ type: 'transcript', text: gatedTranscript })
    appendChat('user', `[voice] ${gatedTranscript}`)

    // Hands-free task engine: if this is a real "go research/plan/buy/decide" task (or the spoken
    // answer to one already in flight), hand it to the task runner — it works in the background and
    // SPEAKS the verdict via deliver(). We just reply with a short ack here so the call returns fast.
    try {
      const { handleVoiceUtterance } = await import('../agent/voiceTaskRouter.js')
      const routed = await handleVoiceUtterance(gatedTranscript)
      if (routed.handled) {
        sse({ type: 'sentence', text: routed.reply })
        appendChat('assistant', routed.reply)
        sse({ type: 'done', reply: routed.reply })
        res.end()
        return
      }
    } catch (e) { console.warn('[voice] task router error:', e.message) }

    // Sentence-boundary streaming: emit each sentence as it completes.
    // Flush on [.!?] followed by whitespace (more text coming); flush remainder at stream end.
    let sentBuf = ''
    const flushSentences = () => {
      const re = /(.+?[.!?])\s+/g
      let m, lastIdx = 0
      while ((m = re.exec(sentBuf)) !== null) {
        const s = m[1].trim()
        if (s) sse({ type: 'sentence', text: s })
        lastIdx = m.index + m[0].length
      }
      sentBuf = sentBuf.slice(lastIdx)
    }
    const onStream = (token) => {
      sentBuf += token
      if (/[.!?]\s/.test(sentBuf)) flushSentences()
    }

    const agentLoop = await getAgentLoop()
    const responses  = []
    const sourceDevice = req.body?.sourceDevice || 'iphone_x'
    console.log(`[voice] sourceDevice: ${sourceDevice}`)
    const vrich = { blocks: [] }   // voice path gets the SAME rich envelope as typed chat
    // Stuck-task hint interception: a spoken reply about the open problem feeds the task, not a fresh
    // command; unrelated speech falls through. (Focused mic — Manvir's design.)
    try {
      const { tryConsumeHelpUtterance } = await import('../agent/helpRouter.js')
      if (await tryConsumeHelpUtterance(gatedTranscript)) { const ack = 'On it — trying that.'; sse({ type: 'sentence', text: ack }); sse({ type: 'done', reply: ack }); return res.end() }
    } catch {}
    const reply = await agentLoop(gatedTranscript, 'app', {
      send:         (m) => { responses.push(String(m)); return Promise.resolve() },
      signal:       AbortSignal.timeout(60000),
      isVoice:      true,
      sourceDevice,
      onStream,
      rich:         vrich,
    })

    // Flush any partial sentence left in the buffer (e.g. no trailing punctuation).
    const tail = sentBuf.trim()
    if (tail) sse({ type: 'sentence', text: tail })

    const finalReply = reply || responses.join('\n') || '✓'
    const t3 = Date.now()
    console.log(`[voice] agentLoop: ${t3 - t2}ms | total: ${t3 - t0}ms`)
    appendChat('assistant', finalReply, vrich.blocks.length ? { blocks: vrich.blocks } : {})
    sse({ type: 'done', reply: finalReply, blocks: vrich.blocks.length ? vrich.blocks : undefined })
    // AUDIT FIX: the SSE socket can die mid-reply (app backgrounded/network blip) — without
    // this the finished answer evaporated. Dead stream → lock-screen push carries it.
    if (sseDead) { try { maybePushReply(finalReply, { source: 'voice', sourceDevice }) } catch {} }
    res.end()
  } catch (e) {
    try { fss.unlinkSync(inPath)  } catch {}
    try { fss.unlinkSync(wavPath) } catch {}
    console.error('[voice] error:', e.message)
    // AUDIT FIX: phones that only render 'sentence'/'done' events never showed the bare
    // 'error' event — a crashed transcription was pure silence. Send a speakable line on
    // every channel + record it in chat so the failure is visible.
    const friendly = "Something glitched on my end — try that once more."
    sse({ type: 'sentence', text: friendly })
    sse({ type: 'error', message: e.message })
    sse({ type: 'done', reply: friendly, transcript: '', failed: true })
    try { appendChat('assistant', `${friendly} (${e.message.slice(0, 60)})`) } catch {}
    res.end()
  }
})

// LLM refinement — rewrites body based on instruction and saves back
app.post('/drafts/:id/refine', auth, async (req, res) => {
  const { prompt } = req.body
  if (!prompt) return res.status(400).json({ error: 'prompt required' })
  const tracker = JSON.parse(await fs.readFile(JOB_TRACKER_PATH, 'utf-8').catch(() => '[]'))
  const entry = tracker.find(e => e.id === req.params.id)
  if (!entry) return res.status(404).json({ error: 'Not found' })

  try {
    const config = JSON.parse(await fs.readFile(JOB_CONFIG_PATH, 'utf-8').catch(() => '{}'))
    const applicant = config.applicant || {}
    const name     = applicant.name     || 'Manvir Singh'
    const phone    = applicant.phone    && !/555|fake|placeholder/i.test(applicant.phone) ? applicant.phone : null
    const github   = applicant.github   ? (applicant.github.startsWith('http') ? applicant.github : 'https://' + applicant.github) : null
    const linkedin = applicant.linkedin ? (applicant.linkedin.startsWith('http') ? applicant.linkedin : 'https://' + applicant.linkedin) : null
    const linkLine = [github && `GitHub: ${github}`, linkedin && `LinkedIn: ${linkedin}`].filter(Boolean).join('  |  ')
    const signatureBlock = [name, phone, linkLine].filter(Boolean).join('\n')

    // Strip the existing sign-off from the body so LLM only sees/edits the prose
    const bodyWithoutSignoff = (entry.body || '')
      .replace(/\n*Best,[\s\S]*$/, '')
      .replace(/\n*Regards,[\s\S]*$/, '')
      .trim()

    const { callLLM } = await import('../agent/callLLM.js')
    const result = await callLLM([
      {
        role: 'system',
        content: `You rewrite cold outreach emails based on user instructions.
- Output the FULL revised email body including greeting and sign-off
- Use ONLY facts present in the current email — never invent phone numbers or personal details
- The sign-off must end exactly with:\nBest,\n${signatureBlock}`,
      },
      {
        role: 'user',
        content: `Current email:
${entry.body || bodyWithoutSignoff}

Instruction: ${prompt}

Rewrite it. Keep the sign-off exactly as: Best,\n${signatureBlock}`,
      },
    ], null, process.env.ANTHROPIC_API_KEY ? 'claude-haiku-4-5-20251001' : MODELS.GEMMA, 0.7)

    const revised = result?.content?.trim() ?? ''
    if (revised.length > 30) {
      const { stripFluff } = await import('../jobDiscovery.js')
      if (process.env.ANTHROPIC_API_KEY) {
        // Claude writes the full email — use as-is, just strip remaining fluff
        entry.body = stripFluff(revised)
      } else {
        // Local model — extract paragraphs and rebuild with real sign-off
        const cleanParagraphs = stripFluff(revised
          .replace(/^Hi\s+[^\n]+\n*/i, '')
          .replace(/\n*(Best|Regards|Sincerely|Cheers),[\s\S]*$/i, '')
          .trim())
        entry.body = `Hi ${entry.company} team,\n\n${cleanParagraphs}\n\nBest,\n${signatureBlock}`
      }
      await fs.writeFile(JOB_TRACKER_PATH, JSON.stringify(tracker, null, 2))
      return res.json({ ok: true, body: entry.body })
    }
    res.status(500).json({ error: 'LLM returned empty response' })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Update draft body/subject
app.patch('/drafts/:id', auth, async (req, res) => {
  const tracker = JSON.parse(await fs.readFile(JOB_TRACKER_PATH, 'utf-8').catch(() => '[]'))
  const entry = tracker.find(e => e.id === req.params.id)
  if (!entry) return res.status(404).json({ error: 'Not found' })
  if (req.body.body    !== undefined) entry.body    = req.body.body
  if (req.body.subject !== undefined) entry.subject = req.body.subject
  await fs.writeFile(JOB_TRACKER_PATH, JSON.stringify(tracker, null, 2))
  res.json({ ok: true, entry })
})

// Per-draft custom attachments
app.post('/drafts/:id/attachments', auth, attachUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' })
  const tracker = JSON.parse(await fs.readFile(JOB_TRACKER_PATH, 'utf-8').catch(() => '[]'))
  const entry = tracker.find(e => e.id === req.params.id)
  if (!entry) { await fs.unlink(req.file.path).catch(() => {}); return res.status(404).json({ error: 'Draft not found' }) }
  // Store in per-draft dir
  const draftDir = path.join(ATTACHMENTS_DIR, 'drafts', req.params.id)
  await fs.mkdir(draftDir, { recursive: true })
  const origName = req.file.originalname || req.file.filename
  const dest = path.join(draftDir, origName)
  await fs.rename(req.file.path, dest)
  const stat = await fs.stat(dest)
  if (!entry.customAttachments) entry.customAttachments = []
  if (!entry.customAttachments.find(a => a.name === origName)) {
    entry.customAttachments.push({ name: origName, path: dest, size: stat.size })
  }
  await fs.writeFile(JOB_TRACKER_PATH, JSON.stringify(tracker, null, 2))
  res.json({ name: origName, size: stat.size, addedAt: stat.birthtime.toISOString() })
})

app.delete('/drafts/:id/attachments/:name', auth, async (req, res) => {
  const tracker = JSON.parse(await fs.readFile(JOB_TRACKER_PATH, 'utf-8').catch(() => '[]'))
  const entry = tracker.find(e => e.id === req.params.id)
  if (!entry) return res.status(404).json({ error: 'Draft not found' })
  const name = path.basename(req.params.name)
  const filePath = path.join(ATTACHMENTS_DIR, 'drafts', req.params.id, name)
  await fs.unlink(filePath).catch(() => {})
  entry.customAttachments = (entry.customAttachments || []).filter(a => a.name !== name)
  await fs.writeFile(JOB_TRACKER_PATH, JSON.stringify(tracker, null, 2))
  res.json({ ok: true })
})

// Global attachment file management
app.get('/jobs/attachments', auth, async (req, res) => {
  await fs.mkdir(ATTACHMENTS_DIR, { recursive: true })
  const files = await fs.readdir(ATTACHMENTS_DIR).catch(() => [])
  const infos = await Promise.all(files.map(async name => {
    const stat = await fs.stat(path.join(ATTACHMENTS_DIR, name)).catch(() => null)
    return stat ? { name, size: stat.size, addedAt: stat.birthtime.toISOString() } : null
  }))
  res.json(infos.filter(Boolean))
})

app.post('/jobs/attachments', auth, attachUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' })
  await fs.mkdir(ATTACHMENTS_DIR, { recursive: true })
  const origName = req.file.originalname || req.file.filename
  const dest = path.join(ATTACHMENTS_DIR, origName)
  await fs.rename(req.file.path, dest)
  const stat = await fs.stat(dest)
  res.json({ name: origName, size: stat.size, addedAt: stat.birthtime.toISOString() })
})

app.delete('/jobs/attachments/:name', auth, async (req, res) => {
  const target = path.join(ATTACHMENTS_DIR, path.basename(req.params.name))
  await fs.unlink(target).catch(() => {})
  res.json({ ok: true })
})

app.post('/approve/:id', auth, async (req, res) => {
  const tracker = JSON.parse(await fs.readFile(JOB_TRACKER_PATH, 'utf-8').catch(() => '[]'))
  const entry = tracker.find(e => e.id === req.params.id)
  if (!entry) return res.status(404).json({ error: 'Entry not found' })
  entry.status = 'approved'
  entry.approvedAt = new Date().toISOString()
  // Merge global attachments + per-draft custom attachments
  const globalFiles = await fs.readdir(ATTACHMENTS_DIR).catch(() => [])
  const globalPaths = globalFiles
    .filter(f => !f.startsWith('.'))  // skip hidden/system files
    .map(f => path.join(ATTACHMENTS_DIR, f))
  const customPaths = (entry.customAttachments || []).map(a => a.path).filter(Boolean)
  entry.attachmentPaths = [...new Set([...globalPaths, ...customPaths])]
  await fs.writeFile(JOB_TRACKER_PATH, JSON.stringify(tracker, null, 2))
  // Actually send the email if to address is known
  if (entry.to && entry.body) {
    try {
      const { sendEmail } = await import('../tools/email.js')
      await sendEmail({
        to: entry.to,
        subject: entry.subject || `Application — ${entry.role} at ${entry.company}`,
        body: entry.body,
        attachmentPaths: entry.attachmentPaths,
      })
      entry.status = 'sent'
      entry.sentAt = new Date().toISOString()
      await fs.writeFile(JOB_TRACKER_PATH, JSON.stringify(tracker, null, 2))
    } catch (e) {
      console.warn('[approve] email send failed:', e.message)
    }
  }
  res.json({ status: entry.status, entry })
})

app.post('/discard/:id', auth, async (req, res) => {
  const tracker = JSON.parse(await fs.readFile(JOB_TRACKER_PATH, 'utf-8').catch(() => '[]'))
  const entry = tracker.find(e => e.id === req.params.id)
  if (!entry) return res.status(404).json({ error: 'Entry not found' })
  entry.status = 'discarded'
  await fs.writeFile(JOB_TRACKER_PATH, JSON.stringify(tracker, null, 2))
  res.json({ status: 'discarded' })
})

app.post('/tracker/:id/status', auth, async (req, res) => {
  const { status } = req.body
  const trackerPath = FILES.OUTREACH_TRACKER
  const tracker = JSON.parse(await fs.readFile(trackerPath, 'utf-8').catch(() => '[]'))
  const entry = tracker.find(e => e.id === req.params.id)
  if (!entry) return res.status(404).json({ error: 'Not found' })
  entry.status = status
  if (status === 'sent') entry.sentAt = new Date().toISOString()
  await fs.writeFile(trackerPath, JSON.stringify(tracker, null, 2))
  res.json({ ok: true })
})

// ── SSE client registry (for device-aware TTS routing) ───────────────────────
const sseClients = new Set()

export function isPhoneConnected() { return sseClients.size > 0 }

// Push a Junior REPLY to the phone's lock screen when the app ISN'T foreground.
// Manvir's rule: foreground (SSE connected) → app shows it, no push; background/closed
// (no SSE) → push so nothing is missed. Only for phone/voice-sourced commands — a
// command typed on the Mac shouldn't buzz the phone.
async function maybePushReply(reply, { source, sourceDevice } = {}) {
  try {
    const txt = String(reply || '').trim()
    if (txt.length < 2) return
    // AUDIT #18: `sseClients.size > 0` counted ZOMBIE sockets (app killed, socket lingering) as
    // "app foreground" and skipped the push — replies vanished. Probe liveness with a real
    // write: a dead socket throws/fails, and then the push must go out.
    if (sseClients.size > 0) {
      let anyAlive = false
      for (const c of sseClients) {
        try { if (!c.writableEnded && c.write(': ping\n\n')) { anyAlive = true; break } } catch {}
      }
      if (anyAlive) return                             // genuinely live app → already shown in-app
      console.log('[push] SSE clients all zombies — pushing anyway')
    }
    const fromPhone = /^iphone/i.test(String(sourceDevice || '')) || source === 'voice' || source === 'phone'
    if (!fromPhone) return                             // Mac-typed command → don't push to phone
    const { sendApnsPush, isApnsConfigured } = await import('../tools/apnsPush.js')
    if (isApnsConfigured()) {
      const r = await sendApnsPush({ title: 'Junior', body: txt.slice(0, 240), data: { kind: 'reply' } })
      if (!r?.ok) console.warn('[push] reply push FAILED:', r?.error || 'unknown')
    }
  } catch (e) { console.warn('[push] maybePushReply error:', e.message) }
}

// Localhost bridge: the SCHEDULER runs in a separate process, so it holds no SSE handles —
// its proactive lines were APNs banners only, never a VOICE. It posts here; a connected phone
// speaks. APNs remains the wake-from-dead fallback the crons already send.
// TRULY local: the socket is loopback AND the request carries NONE of Cloudflare's injected
// headers. The bare remoteAddress check is not enough — cloudflared terminates the public tunnel
// and dials 127.0.0.1, so tunneled internet traffic ALSO looks like 127.0.0.1. Cloudflare stamps
// cf-ray / cf-connecting-ip on everything it proxies and an outside caller can't strip them, so
// their presence means "came through the tunnel" = reject. Same-box callers (scheduler,
// deviceCommands nudge) hit 127.0.0.1 directly and have no such headers.
function isTrulyLocal(req) {
  const ip = req.socket.remoteAddress || ''
  if (!ip.includes('127.0.0.1') && ip !== '::1') return false
  if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['cf-ipcountry'] || req.headers['x-forwarded-for']) return false
  return true
}
app.post('/internal/say', (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  const text = String(req.body?.text || '').slice(0, 300)
  const spoken = speakOnBestDevice(text)
  res.json({ ok: true, spoken })
})

// The Mac ANNOUNCES ITS OWN WAKE (JuniorEar observes NSWorkspace.didWakeNotification and POSTs here).
// Phones then get a silent background push → they kick SSE + fast-repoll instantly instead of waiting out
// their poll cadence. This is the universal fix for "Mac is up but phone shows connecting for 30s+":
// the Mac KNOWS it woke; the phone shouldn't have to poll-discover it. Localhost-only.
let _lastWokeAnnounce = 0
app.post('/internal/mac-woke', async (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  // Debounce: DarkWake/maintenance cycles can fire several didWake in a minute — one announce is enough.
  if (Date.now() - _lastWokeAnnounce < 20000) return res.json({ ok: true, deduped: true })
  _lastWokeAnnounce = Date.now()
  console.log('[mac-woke] wake announced — nudging phones to reconnect')
  // Fire-and-forget: the push can take seconds (direct-APNs timeouts before relay fallback) and the
  // announcer shouldn't wait on it. Silent background push (wake:true → content-available, no banner),
  // body '' so nothing is spoken; kind 'mac_awake' → the phone kicks SSE + fast-polls. All devices.
  import('../tools/apnsPush.js')
    .then(({ sendApnsPush }) => sendApnsPush({ title: '', body: '', data: { kind: 'mac_awake', at: Date.now() }, wake: true, target: 'all' }))
    .then(r => console.log('[mac-woke] phone nudge:', JSON.stringify(r)))
    .catch(e => console.log('[mac-woke] phone nudge failed:', e.message))
  // TUNNEL PROBE: after wake, cloudflared often sits "online" (process alive) with dead edge
  // connections, re-dialing on its own slow backoff — and pm2/supervisor only watch process
  // liveness, so a not-routing tunnel passes every check (audited). Probe the PUBLIC url end-to-end
  // after a settle grace; if it doesn't route, restart the tunnel to force fresh edge connections.
  setTimeout(async () => {
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000)
      const r = await fetch('https://juniordesign.uk/health', { signal: ctl.signal }).catch(() => null)
      clearTimeout(t)
      if (r && r.ok) { console.log('[mac-woke] tunnel routing OK'); return }
      console.log('[mac-woke] tunnel NOT routing after wake — restarting junior-tunnel')
      const { exec } = await import('child_process')
      exec('pm2 restart junior-tunnel', (err) => err && console.log('[mac-woke] tunnel restart failed:', err.message))
    } catch (e) { console.log('[mac-woke] tunnel probe error:', e.message) }
  }, 15000)
  res.json({ ok: true })
})

// Local helpers (JuniorEar) can push a real alert to the phones — e.g. "battery floor hit, Mac going to
// sleep" so unreachability is ANNOUNCED, never discovered. Localhost-only, fire-and-forget.
app.post('/internal/push', (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  const title = String(req.body?.title || 'Junior').slice(0, 80)
  const body  = String(req.body?.body  || '').slice(0, 240)
  if (!body) return res.status(400).json({ error: 'body required' })
  import('../tools/apnsPush.js')
    .then(({ sendApnsPush }) => sendApnsPush({ title, body, target: 'all' }))
    .then(r => console.log('[internal-push]', JSON.stringify(r)))
    .catch(e => console.log('[internal-push] failed:', e.message))
  res.json({ ok: true })
})

// The Mac EAR app (JuniorEar.app) reports its APNs device token here so Junior can target THIS Mac with a
// WAKE push. The token is stored + mirrored to the cloud relay, which is what actually sends the wake push
// (the relay is up even when the Mac is asleep; the Mac's own backend can't send its own wake). Localhost-only.
app.post('/internal/register-mac-push', (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  const token = String(req.body?.token || '').trim()
  if (!/^[0-9a-f]{16,200}$/i.test(token)) return res.status(400).json({ error: 'bad token' })
  try {
    const p = path.join(JUNIOR_HOME, 'mac_push_token.json')
    fss.writeFileSync(p, JSON.stringify({ token, kind: 'mac_ear', bundleId: 'com.manvir.JuniorEar', updatedAt: new Date().toISOString() }))
    console.log(`[mac-push] registered wake token ${token.slice(0, 12)}…`)
  } catch (e) { return res.status(500).json({ error: e.message }) }
  res.json({ ok: true })
})

// Localhost-trusted command endpoint for the Mac ALWAYS-ON EAR (mac_ear). Runs the exact same agent
// brain as /command but needs NO auth token (it's 127.0.0.1-only, same trust model as /internal/say)
// and returns the reply TEXT so the ear speaks it itself THROUGH its echo-cancelling engine (that's what
// makes barge-in work on the reply). isVoice → the lean spoken path. No chat bubble, no double-TTS.
app.post('/internal/command', async (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  const message = String(req.body?.message || '').trim()
  if (!message) return res.json({ reply: '' })
  global._lastCmdAt = Date.now()   // activity stamp — the knowledge warmer only works when Junior is idle
  // ECHO GUARD (2026-07-26): the Mac ear can hear JUNIOR'S OWN WORDS spoken by the PHONE sitting next
  // to it (notification read-alouds, spoken replies) — twice it took commands from them. The backend
  // knows exactly what it told any device to speak (recordSpoken via deliver/tts) — if this "command"
  // is mostly Junior's own recent words, it's an echo, not Manvir. Empty reply = the ear stays silent.
  try {
    const { isEcho } = await import('../voice/echoGuard.js')
    if (isEcho(message)) {
      console.log('[internal/command] echo of Junior\'s own speech — dropped:', message.slice(0, 60))
      try {
        const { appendMessage } = await import('../dashboard/chatStore.js')
        appendMessage('user', message, { source: 'voice', device: 'mac_ear', dropped: 'echo-of-own-speech' })
      } catch {}
      return res.json({ reply: '' })
    }
  } catch {}
  try {
    const agentLoop = await getAgentLoop()
    const responses = []
    const rich = { blocks: [] }
    // Kick the SEMANTIC ROUTER (parallel + cached) — it decides the route. This is the router's first
    // promotion out of shadow: a confident decision (not a regex) picks the content-card kind.
    const routerP = import('../agent/intentRouter.js')
      .then(m => m.classifyIntent(message)).catch(() => null)

    // ── NARRATED-DECK FAST PATH ─────────────────────────────────────────────────────────────────
    // A confident news/explainer/shop intent becomes a self-narrating DECK — the overlay speaks it, so
    // agentLoop's reply would be DISCARDED. So skip agentLoop entirely and go straight to the card: a
    // warm larder hit serves instantly; a miss builds it — and THIS is where the real shop web-explora-
    // tion runs, alone, instead of stacked on top of a wasted ~40s agentLoop. The route comes from the
    // 0ms router-cache peek, or a short bounded wait on the live router. If the card can't be built
    // (larder miss + build fail, or a misroute), we fall through to the normal agentLoop path so the
    // user still gets a real answer — never a dead end.
    try {
      const { peekIntent } = await import('../agent/intentRouter.js')
      let earlyCap = null
      const peek = peekIntent(message)
      if (peek) earlyCap = peek.capability
      else { const r = await Promise.race([routerP, new Promise(res => setTimeout(() => res(null), 2000))]); if (r && r.confidence >= 0.7) earlyCap = r.capability }
      const earlyCat = earlyCap ? classifyMsgKind(message, '', earlyCap) : null
      if (earlyCat === 'news' || earlyCat === 'explainer' || earlyCat === 'shop') {
        const { larderGet, larderPut, larderable } = await import('./larder.js')
        let card = null, fromLarder = false
        const warm = larderable(earlyCat) ? larderGet(earlyCat, message) : null
        if (warm && warm.card) { card = warm.card; fromLarder = true }
        if (!card) {
          const { buildCard } = await import('./cards.js')
          card = await buildCard(earlyCat, message, '', [])
          if (card && larderable(earlyCat)) larderPut(earlyCat, message, { card, reply: '' })
        }
        if (card && (card.news?.length || card.story?.length)) {
          const replyText = (fromLarder && warm.reply) ? warm.reply : deckLeadReply(earlyCat, card)
          try {
            const { appendMessage } = await import('../dashboard/chatStore.js')
            appendMessage('user', message, { source: 'voice', device: 'mac_ear' })
            appendMessage('assistant', replyText, { source: 'voice', device: 'mac_ear', category: earlyCat, card, narrateInUI: true, fromLarder })
          } catch {}
          console.log(`[internal/command] deck fast-path → ${earlyCat}${fromLarder ? ' (warm)' : ' (cold)'}`)
          return res.json({ reply: replyText, ttsPath: null, blocks: [], category: earlyCat, card, narrateInUI: true, fromLarder })
        }
        // card missing → fall through to the normal path below (a real spoken answer)
      }
    } catch (e) { console.warn('[internal/command] deck fast-path:', e.message) }

    const reply = await agentLoop(message, 'app', {
      send: (m) => { responses.push(String(m)); return Promise.resolve() },
      isVoice: true,
      signal: AbortSignal.timeout(90000),
      sourceDevice: 'mac_ear',
      rich,
    })
    const replyText = String(reply || responses.join('\n') || '✓')
    const router = await routerP
    const routerCap = (router && router.confidence >= 0.7) ? router.capability : null
    // STRUCTURED PAYLOAD for the presence overlay (+ app): kind tag + per-kind card. rich.blocks is
    // already populated by the agent. Classified FIRST so TTS can defer to per-item UI narration.
    let category = null, card = null, fromLarder = false
    try {
      category = classifyMsgKind(message, replyText, routerCap)
      // KNOWLEDGE LARDER: for the expensive content kinds (news/explainer/research), a fresh
      // pre-computed result is served INSTANTLY — no live fetch. The Warmer keeps the common ones
      // fresh in the background, so most asks land warm. A miss computes live (cold) and is stored.
      const { larderGet, larderPut, larderable } = await import('./larder.js')
      if (larderable(category)) {
        const warm = larderGet(category, message)
        if (warm && warm.card) { card = warm.card; fromLarder = true }
      }
      if (!card) {
        const { buildCard } = await import('./cards.js')
        card = await buildCard(category, message, replyText, rich.blocks)
        if (card && larderable(category)) larderPut(category, message, { card, reply: replyText })
      }
    } catch (e) { console.warn('[internal/command] card:', e.message) }
    // NEWS / EXPLAINER render as a narrated STORY deck in the presence layer (image+text+link, synced
    // to the visible one). The ear must NOT also speak — the UI owns the voice for these.
    // Any narrated deck (news rows OR a generic story deck: explainer, shop, …) — the overlay owns the
    // voice for these, so the ear stays silent. Shape-based, not a per-category list, so new deck kinds
    // (shop, research) narrate automatically.
    const narrateInUI = !!card?.news?.length || !!card?.story?.length
    // Synthesize the reply in JUNIOR'S OWN voice (Kokoro) → a WAV the ear plays. Skipped for
    // UI-narrated categories (the overlay speaks per item instead — one voice, not two).
    let ttsPath = null
    try {
      const { synthToFile, KOKORO_AVAILABLE } = await import('../tools/ttsServer.js')
      if (!narrateInUI && req.body.kokoro === true && KOKORO_AVAILABLE && replyText && replyText !== '✓') {
        const p = path.join(JUNIOR_HOME, 'ear_reply.wav')
        await synthToFile(replyText.slice(0, 700), p)
        ttsPath = p
      }
    } catch (e) { console.warn('[internal/command] kokoro synth:', e.message) }
    // Chat log — the assistant line CARRIES the riches (blocks/category/card), because chat is how
    // the presence layer and the apps consume turns: without them a voice "show me a picture of X"
    // arrived text-only and the carousel never showed.
    try {
      const { appendMessage } = await import('../dashboard/chatStore.js')
      appendMessage('user', message, { source: 'voice', device: 'mac_ear' })
      if (replyText && replyText !== '✓') {
        const extras = {}
        if (rich.blocks.length) extras.blocks = rich.blocks
        if (category) extras.category = category
        if (card) extras.card = card
        if (narrateInUI) extras.narrateInUI = true
        if (fromLarder) extras.fromLarder = true
        appendMessage('assistant', replyText, { source: 'voice', device: 'mac_ear', ...extras })
      }
    } catch (e) { console.warn('[internal/command] chat log:', e.message) }
    res.json({ reply: replyText, ttsPath, blocks: rich.blocks, category, card, narrateInUI, fromLarder })
  } catch (e) {
    console.warn('[internal/command]', e.message)
    res.status(500).json({ reply: `Error: ${e.message}` })
  }
})

// Localhost bridge: "a command is waiting for you — fetch NOW." Lets the phone's command poll
// run slow (battery) without costing delivery latency: enqueueDeviceCommand pings this, the
// target device's SSE stream gets a nudge, the phone does one immediate fetch. Works from the
// scheduler process too (it holds no SSE handles). No payload rides the nudge — just the poke.
app.post('/internal/nudge', (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  res.json({ ok: true, nudged: nudgeDevice(String(req.body?.deviceId || '')) })
})

// Localhost bridge: the greeting cron (scheduler process, no SSE handles) just rewrote Junior's home
// line because its context changed — broadcast it so a phone on the Home screen re-types it LIVE.
app.post('/internal/greeting-push', (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  const line = String(req.body?.line || '').slice(0, 300)
  res.json({ ok: true, sent: line ? sendToPhone('greeting', { line }) : false })
})

export function nudgeDevice(deviceId) {
  if (sseClients.size === 0) return false
  const line = `event: nudge\ndata: ${JSON.stringify({ type: 'nudge' })}\n\n`
  let sent = false
  for (const res of sseClients) {
    if (deviceId && res._deviceId !== deviceId) continue
    try { res.write(line); sent = true } catch {}
  }
  return sent
}

export function sendToPhone(event, payload) {
  if (sseClients.size === 0) return false
  // NEARBY-VOICE WINDOW: a live 'speak' = the phone is about to talk, possibly right next to the Mac —
  // stamp the window so the Mac ear ignores wakes while Junior's words play from the phone.
  if (event === 'speak' && payload?.text) {
    try {
      const secs = Math.min(20, Math.ceil(String(payload.text).length / 12) + 3)
      fss.writeFileSync(path.join(JUNIOR_DIR, 'phone_speaking.json'), JSON.stringify({ until: Date.now() + secs * 1000 }))
    } catch {}
  }
  const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
  let delivered = 0
  for (const res of sseClients) {
    try { res.write(line); delivered++ }
    catch { try { sseClients.delete(res) } catch {} }   // reap the dead socket so presence stops lying
  }
  return delivered > 0   // false when every client was a zombie → caller falls back to the lock-screen push
}

// ── Spoken proactivity goes to ONE device, never a chorus ────────────────────
// Manvir's rule: the stationary node speaks when he's HOME (a mobile device's area matches
// the stationary's area); otherwise the device he last actually USED; otherwise the 13
// (the X is usually offline when he's out). Clients identify via /stream?deviceId=.
let lastActiveDevice = null
export function noteDeviceActivity(deviceId) {
  if (deviceId && deviceId !== 'unknown') {
    lastActiveDevice = deviceId
    // Persist (throttled) so OTHER processes — the events/scheduler proactive push sender —
    // can target the device he's actually using instead of broadcasting to every phone.
    if (noteDeviceActivity._last !== deviceId || Date.now() - (noteDeviceActivity._at || 0) > 60000) {
      noteDeviceActivity._last = deviceId
      noteDeviceActivity._at = Date.now()
      fs.writeFile(path.join(JUNIOR_HOME, 'last_active_device.json'),
        JSON.stringify({ deviceId, at: new Date().toISOString() })).catch(() => {})
    }
  }
}
export function speakOnBestDevice(text) {
  if (sseClients.size === 0 || !text) return false
  const byId = new Map()
  for (const res of sseClients) byId.set(res._deviceId || 'unknown', res)
  let target = null
  try {
    const act = JSON.parse(fss.readFileSync(FILES.CURRENT_ACTIVITY, 'utf-8'))
    const devs = act?.context?.devices ?? {}
    const stationary = Object.entries(devs).find(([id, d]) =>
      (d.role === 'display' || d.role === 'stationary' || id.includes('6s')) && byId.has(id))
    if (stationary) {
      const home = Object.entries(devs).some(([id, d]) =>
        id !== stationary[0] && d.location?.area && d.location.area === stationary[1].location?.area)
      if (home) target = byId.get(stationary[0])
    }
  } catch {}
  if (!target && lastActiveDevice) target = byId.get(lastActiveDevice)
  if (!target) target = byId.get('iphone_13') || sseClients.values().next().value
  const line = `event: speak\ndata: ${JSON.stringify({ type: 'speak', text })}\n\n`
  try { target.write(line); return true } catch { return false }
}

// Broadcast a plain data: JSON line to all SSE clients (Mac app + iPhone)
export function broadcastSSE(payload) {
  if (sseClients.size === 0) return
  const line = `data: ${JSON.stringify(payload)}\n\n`
  for (const res of sseClients) { try { res.write(line) } catch {} }
}

// ── SSE stream — real-time state push ────────────────────────────────────────
app.get('/stream', auth, async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders()
  res._deviceId = String(req.query.deviceId || 'unknown')   // lets speakOnBestDevice target ONE phone
  sseClients.add(res)

  // AUDIT FIX: drain messages that had NO live channel when they were born (pending_delivery
  // queue) — the phone just reconnected, so deliver them now instead of never.
  try {
    const pd = path.join(JUNIOR_HOME, 'pending_delivery.jsonl')
    const raw = fss.readFileSync(pd, 'utf8').trim()
    if (raw) {
      fss.writeFileSync(pd, '')
      const rows = raw.split('\n').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
        .filter(r => Date.now() - new Date(r.ts).getTime() < 24 * 3600000)   // day-old news is stale
      for (const r of rows.slice(-10)) {
        try { res.write(`event: message\ndata: ${JSON.stringify({ type: 'speak', text: `(from earlier) ${r.text}` })}\n\n`) } catch {}
      }
      if (rows.length) console.log(`[sse] drained ${rows.length} pending deliveries to reconnected phone`)
    }
  } catch {}

  // Forward proactive messages (with buttons) to this SSE client
  const { chatBus } = await import('../dashboard/chatStore.js')
  const onChatMsg = (entry) => {
    try { res.write(`event: message\ndata: ${JSON.stringify({ type: 'message', message: entry })}\n\n`) } catch {}
  }
  chatBus.on('message', onChatMsg)

  const read = () => Promise.all([
    fs.readFile(FILES.CURRENT_STATE,    'utf-8').then(JSON.parse).catch(() => ({})),
    fs.readFile(FILES.CURRENT_ACTIVITY, 'utf-8').then(JSON.parse).catch(() => ({})),
    fs.readFile(FILES.HEALTH_SUMMARY,   'utf-8').then(JSON.parse).catch(() => ({})),
    fs.readFile(FILES.SCREEN_CONTEXT,   'utf-8').then(JSON.parse).catch(() => ({})),
    fs.readFile(FILES.FEED_READ,        'utf-8').then(raw => {
      // Count unread by loading mobile_chat.jsonl inline
      return fs.readFile(FILES.MOBILE_CHAT, 'utf-8').catch(() => '').then(chat => {
        const readIds = new Set(JSON.parse(raw))
        return chat.trim().split('\n').filter(Boolean)
          .map(l => { try { return JSON.parse(l) } catch { return null } })
          .filter(m => m?.role === 'proactive' && !readIds.has(`p_${m.ts}`)).length
      })
    }).catch(() => 0),
  ]).then(([state, activity, health, screen, unreadFeed]) => {
    // Build live context chips
    const chips = []
    if (screen?.app && screen.app !== 'Junior') chips.push({ id: 'screen', label: 'SCREEN', value: screen.app, state: 'live' })
    const liveHealth = activity?.context?.health
    if (liveHealth?.writtenAt) {
      const ageH = (Date.now() - new Date(liveHealth.writtenAt).getTime()) / 3600000
      chips.push({ id: 'health', label: 'HEALTH', value: ageH > 24 ? `${Math.round(ageH/24)}d ago` : 'synced', state: ageH > 24 ? 'stale' : 'live' })
    }
    if (state.system?.batteryLevel != null) chips.push({ id: 'system', label: 'SYSTEM', value: `${Math.round(state.system.batteryLevel * 100)}%`, state: 'live' })
    return { ...state, activity, healthSummary: health, screen, unreadFeed, context: chips }
  })

  let lastSig = ''
  const push = async () => {
    try {
      const data = await read()
      const sig = [
        data.music?.title,
        data.music?.playing,
        data.activity?.now?.what,
        data.activity?.now?.appName,
        data.activity?.now?.sessionMinutes,
        data.activity?.updatedAt,
        data.weather?.temp_C,
        data.system?.batteryLevel,
        data.system?.charging,
        data.screen?.app,
        data.screen?.windowTitle,
        data.activity?.today?.deepWorkMinutes,
        data.unreadFeed,
      ].join('|')
      if (sig !== lastSig) {
        lastSig = sig
        res.write(`data: ${JSON.stringify(data)}\n\n`)
      }
    } catch {}
  }

  await push()
  const timer    = setInterval(push, 2000)
  // Heartbeat every 25s so client detects dead connection after sleep
  const heartbeat = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 25000)

  // Ask iOS app for fresh sensor data on connect and every 5 minutes
  const requestSensor = () => {
    try { res.write(`event: request_sensor_data\ndata: {}\n\n`) } catch {}
  }
  requestSensor()
  const sensorPoll = setInterval(requestSensor, 5 * 60 * 1000)

  // ZOMBIE REAPER: a Mac sleep leaves phone SSE sockets half-open — the 25s ping "writes" into the
  // dead socket's buffer without erroring, so the zombie stays in sseClients, isPhoneConnected()
  // lies true, and lock-screen pushes get SKIPPED (audited). OS-level TCP keepalive probes the peer
  // and errors a half-open socket within ~30s → 'error'/'close' fire → the client is reaped and
  // presence tells the truth again.
  try { req.socket.setKeepAlive(true, 10000) } catch {}
  req.on('error', () => { try { res.end() } catch {} })   // ensures 'close' fires → cleanup below

  req.on('close', () => {
    clearInterval(timer)
    clearInterval(heartbeat)
    clearInterval(sensorPoll)
    chatBus.off('message', onChatMsg)
    sseClients.delete(res)
  })
})

// ── Proactive feed ────────────────────────────────────────────────────────────
// ── Live task card — what Junior is doing RIGHT NOW, with inline Approve/Deny ─
app.get('/livetask/current', auth, async (req, res) => {
  try {
    const { currentTask } = await import('../agent/liveTask.js')
    res.json({ task: currentTask() })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Approval QUEUE — several gates can hang at once; answer any of them later, in any order ──
// GET /approvals → every pending gate (id, title, question, kind, age). POST /approvals/respond
// { id?, verdict, value? } → resolve one (id omitted = newest); { all: 'approve'|'deny' } → all.
app.get('/approvals', auth, async (req, res) => {
  try {
    const { pendingApprovals } = await import('../tools/screen/approvalGate.js')
    const rows = pendingApprovals().map(a => ({
      id: a.id, title: a.title || 'Junior needs your OK', question: a.prompt, kind: a.kind,
      park: !!a.park, ageSec: Math.round((Date.now() - (a.ts || Date.now())) / 1000),
    })).sort((a, b) => b.ageSec - a.ageSec)
    res.json({ approvals: rows })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/approvals/respond', auth, async (req, res) => {
  try {
    const { resolveApproval, pendingApprovals } = await import('../tools/screen/approvalGate.js')
    const b = req.body || {}
    if (b.all === 'approve' || b.all === 'deny') {
      const ids = pendingApprovals().map(a => a.id)
      for (const id of ids) resolveApproval({ id, decision: b.all })
      return res.json({ ok: true, resolved: ids.length, verdict: b.all })
    }
    const verdict = String(b.verdict) === 'deny' ? 'deny' : 'approve'
    const r = resolveApproval({ id: b.id || null, decision: verdict, value: b.value ?? null })
    res.json({ ok: r.ok, id: r.id, verdict })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── DECISIONS CENTER — one persistent queue of EVERYTHING Junior needs from the user ─────────────
// Backs the app's top-right badge + full-page center. Merges (a) blocking screen-approvals (with
// plain-language what/why/impact + payment amount/to/reason) and (b) recorded decisions (choice
// cards, and INPUT cards — "paste your Notion key, press Connect"). Responding executes the real
// action and, when a verify rule exists, confirms against REALITY (is the connector live?) — the
// user sees the true result or the true reason, never a guess.
app.get('/decisions', auth, async (req, res) => {
  try {
    const rows = []
    try {
      const { pendingApprovals } = await import('../tools/screen/approvalGate.js')
      for (const a of pendingApprovals()) {
        rows.push({ id: a.id, source: 'approval', kind: a.kind, title: a.title || 'Junior needs your OK',
          question: a.prompt, what: a.explain?.what || null, why: a.explain?.why || null,
          impact: a.explain?.impact || null, pay: a.pay || null,
          needsValue: ['otp', 'card', 'ask'].includes(a.kind),
          ageSec: Math.round((Date.now() - (a.ts || Date.now())) / 1000) })
      }
    } catch {}
    try {
      const { listDecisions } = await import('../utils/decisions.js')
      for (const d of listDecisions()) {
        rows.push({ id: d.id, source: 'decision', title: d.title, question: d.question, text: d.text || null,
          options: d.options || null, input: d.input ? { placeholder: d.input.placeholder, submitLabel: d.input.submitLabel } : null,
          ageSec: Math.round((Date.now() - d.ts) / 1000) })
      }
    } catch {}
    rows.sort((a, b) => a.ageSec - b.ageSec)
    res.json({ decisions: rows })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/decisions/respond', auth, async (req, res) => {
  try {
    const b = req.body || {}
    if (b.source === 'approval') {
      const { resolveApproval } = await import('../tools/screen/approvalGate.js')
      const verdict = String(b.verdict) === 'deny' ? 'deny' : 'approve'
      const r = resolveApproval({ id: b.id || null, decision: verdict, value: b.value ?? null })
      return res.json({ ok: r.ok, reply: verdict === 'approve' ? 'Approved — continuing.' : 'Okay, not doing that.' })
    }
    const { getDecision, markAnswered } = await import('../utils/decisions.js')
    const d = getDecision(b.id)
    if (!d) return res.status(404).json({ error: 'that one was already handled' })
    // Work out the command this response triggers: a tapped option's command, or the input
    // template with the typed value substituted. A null command = "not now" — just clears.
    let command = null
    if (typeof b.optionIndex === 'number' && d.options?.[b.optionIndex]) command = d.options[b.optionIndex].command
    else if (b.value != null && d.input?.commandTemplate) command = d.input.commandTemplate.replace('{value}', String(b.value).trim())
    if (!command) { markAnswered(b.id, { ok: true, reply: 'dismissed' }); return res.json({ ok: true, reply: 'Okay.' }) }
    const { agentLoop } = await import('../agent/agentLoop.js')
    const reply = await agentLoop(command, 'decisions', { sourceDevice: b.deviceId || 'app', source: 'decisions-center' })
    // REAL confirmation: verify against reality when the card declares how (connector → live probe).
    let ok = true
    if (d.verify?.type === 'connector') {
      try {
        const { listConnectors } = await import('../mcp/connectorManager.js')
        ok = !!(await listConnectors()).installed.find(c => c.name === d.verify.id)?.connected
      } catch { ok = false }
    }
    if (ok) markAnswered(b.id, { ok, reply: String(reply || '').slice(0, 300) })
    res.json({ ok, reply: String(reply || (ok ? 'Done.' : 'That didn\'t work.')).slice(0, 400) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── SCREEN CONTROL — mirror the WHOLE Mac to the phone + drive the real cursor/keyboard. Start/stop.
app.get('/screen/frame.jpg', auth, async (req, res) => {
  try {
    const { latestScreenFrame } = await import('../tools/screen/screenShare.js')
    const f = latestScreenFrame()
    if (!f?.buf) return res.status(404).end()
    res.set('Content-Type', 'image/jpeg'); res.set('Cache-Control', 'no-store'); res.send(f.buf)
  } catch { res.status(500).end() }
})
app.get('/screen/status', auth, async (req, res) => {
  try { const { screenStatus } = await import('../tools/screen/screenShare.js'); res.json(screenStatus()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/start', auth, async (req, res) => {
  try { const { startScreenShare } = await import('../tools/screen/screenShare.js'); res.json(await startScreenShare({ quality: req.body?.quality })) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/quality', auth, async (req, res) => {
  try { const { setScreenQuality } = await import('../tools/screen/screenShare.js'); res.json(setScreenQuality(req.body?.quality)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/stop', auth, async (req, res) => {
  try { const { stopScreenShare } = await import('../tools/screen/screenShare.js'); res.json(stopScreenShare()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/tap', auth, async (req, res) => {
  try { const { screenTap } = await import('../tools/screen/screenShare.js'); const b = req.body || {}; res.json(await screenTap(b.x, b.y, { kind: b.kind })) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/scroll', auth, async (req, res) => {
  try { const { screenScroll } = await import('../tools/screen/screenShare.js'); const b = req.body || {}; res.json(await screenScroll(b.dx || 0, b.dy || 0)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/type', auth, async (req, res) => {
  try { const { screenType } = await import('../tools/screen/screenShare.js'); res.json(await screenType(req.body?.text)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/key', auth, async (req, res) => {
  try { const { screenKey } = await import('../tools/screen/screenShare.js'); res.json(await screenKey(req.body?.combo)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/move', auth, async (req, res) => {   // park the real cursor at a point (no click)
  try { const { screenMove } = await import('../tools/screen/screenShare.js'); const b = req.body || {}; res.json(await screenMove(b.x, b.y)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/screen/browsers', auth, async (_req, res) => {   // installed browsers + the default (for the phone's picker)
  try { const { listBrowsers } = await import('../tools/screen/macApps.js'); res.json(listBrowsers()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/screen/open-app', auth, async (req, res) => {   // launch a real browser, ensure the mirror is running
  try {
    const b = req.body || {}
    const { openBrowser } = await import('../tools/screen/macApps.js')
    const { startScreenShare, screenStatus } = await import('../tools/screen/screenShare.js')
    const r = await openBrowser({ app: b.app, url: b.url, useDefault: b.useDefault })
    if (!screenStatus().active) await startScreenShare({ quality: b.quality })
    res.json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── WEB TASK — "my phone becomes my Mac": a headless browser Junior drives, streamed to the phone
// as JPEG frames; the phone's taps map back to real clicks. MANUAL = few-FPS stream + tap-to-click;
// AUTOPILOT = Junior drives, on-demand stills, stuck→hint. Frame is served binary for low latency.
app.get('/web/frame.jpg', auth, async (req, res) => {
  try {
    const { latestFrame } = await import('../agent/remoteBrowser.js')
    const f = latestFrame()
    if (!f?.buf) return res.status(404).end()
    res.set('Content-Type', 'image/jpeg'); res.set('Cache-Control', 'no-store')
    res.send(f.buf)
  } catch (e) { res.status(500).end() }
})
app.get('/web/session', auth, async (req, res) => {
  try { const { remoteStatus } = await import('../agent/remoteBrowser.js'); res.json(remoteStatus()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/open', auth, async (req, res) => {
  try {
    const { startRemote } = await import('../agent/remoteBrowser.js')
    let url = String(req.body?.url || '').trim()
    if (!url) return res.status(400).json({ error: 'url required' })
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url
    res.json(await startRemote(url, { mode: req.body?.mode === 'autopilot' ? 'autopilot' : 'manual' }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/tap', auth, async (req, res) => {
  try {
    const { remoteTap } = await import('../agent/remoteBrowser.js')
    const b = req.body || {}
    res.json(await remoteTap(b.x, b.y, b.mode === 'hint' ? 'hint' : 'click'))
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/scroll', auth, async (req, res) => {
  try { const { remoteScroll } = await import('../agent/remoteBrowser.js'); res.json(await remoteScroll(Number(req.body?.dy) || 400)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/type', auth, async (req, res) => {
  try { const { remoteType } = await import('../agent/remoteBrowser.js'); res.json(await remoteType(req.body?.text)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/back', auth, async (req, res) => {
  try { const { remoteBack } = await import('../agent/remoteBrowser.js'); res.json(await remoteBack()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/mode', auth, async (req, res) => {
  try { const { setRemoteMode } = await import('../agent/remoteBrowser.js'); res.json(setRemoteMode(req.body?.mode)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/close', auth, async (req, res) => {
  try { const { stopRemote } = await import('../agent/remoteBrowser.js'); await stopRemote(); res.json({ ok: true }) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/web/colour', auth, async (req, res) => {
  try { const { remotePickColour } = await import('../agent/remoteBrowser.js'); res.json(await remotePickColour(req.body?.label)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Parked conversations — the in-app "conversations" list. GET /threads → rows (title, summary,
// turn count, when). GET /threads/:id → the full thread so the app can render it as chat bubbles.
// POST /threads/:id/resume → make it the live topic. DELETE /threads/:id → drop it. ─────────────
app.get('/threads', auth, async (req, res) => {
  try {
    const { listThreads } = await import('../agent/threads.js')
    res.json({ threads: listThreads() })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/threads/:id', auth, async (req, res) => {
  try {
    const { getThread } = await import('../agent/threads.js')
    const t = getThread(req.params.id)
    if (!t) return res.status(404).json({ error: 'no such conversation' })
    res.json({ thread: t })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// Park the LIVE conversation into a resumable thread, directly (no NL parsing). The phone's "New chat"
// button calls this so parking is deterministic — the fuzzy "start a new conversation" command was
// unreliable, leaving Conversations empty (Manvir: "parked convo shows 0 - how?").
app.post('/threads/park', auth, async (req, res) => {
  try {
    const { parkConversation } = await import('../agent/threads.js')
    const t = await parkConversation()
    res.json({ ok: !!t, thread: t ? { id: t.id, title: t.title, turns: t.turns?.length || 0 } : null })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/threads/:id/resume', auth, async (req, res) => {
  try {
    const { getThread, resumeConversation } = await import('../agent/threads.js')
    const t = getThread(req.params.id)
    if (!t) return res.status(404).json({ error: 'no such conversation' })
    const r = await resumeConversation(t.title)   // fuzzy-matches its own title → restores turns
    res.json({ ok: !!r, title: t.title, recap: r?.recap || null })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.delete('/threads/:id', auth, async (req, res) => {
  try {
    const { deleteThread } = await import('../agent/threads.js')
    res.json({ ok: deleteThread(req.params.id) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/livetask/respond', auth, async (req, res) => {
  try {
    // Classic approve/deny PLUS the collaborative-help verdicts (hint/takeover/later/continue). A hint
    // carries free text in `value`; the computerUse loop reads {verdict, value} via waitForResponse.
    const raw = String(req.body?.verdict || 'approve')
    const verdict = ['approve', 'deny', 'takeover', 'later', 'continue', 'hint'].includes(raw) ? raw : 'approve'
    const value = req.body?.value != null ? String(req.body.value) : null
    const lt = await import('../agent/liveTask.js')
    const t = lt.currentTask()
    if (t?.approval && !t.approval.verdict) lt.resolveApproval(t.id, verdict, value)
    // Keep the classic approval gate (sensitive fields / money) in sync only for its approve/deny.
    if (verdict === 'approve' || verdict === 'deny') {
      const { resolveApproval: gateResolve } = await import('../tools/screen/approvalGate.js')
      gateResolve({ decision: verdict })
    }
    res.json({ ok: true, verdict })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Face labeling — name the Photos face clusters from the app ────────────────
// GET /faces/review → clusters awaiting names (+ sample refs). GET .../sample → the image.
// POST /faces/label { cluster, personKey } → enroll every sample as that person.
app.get('/faces/review', auth, async (req, res) => {
  try {
    const base = path.join(JUNIOR_HOME, 'faces', 'review')
    const dirs = (await fs.readdir(base).catch(() => []))
      .filter(d => d.startsWith('cluster_'))
    const clusters = []
    for (const d of dirs) {
      const files = (await fs.readdir(path.join(base, d)).catch(() => []))
        .filter(f => /\.(jpe?g|png|heic)$/i.test(f))
      if (files.length) clusters.push({ cluster: d, samples: files })
    }
    res.json({ clusters })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.get('/faces/review/:cluster/:sample', auth, async (req, res) => {
  try {
    const cluster = path.basename(req.params.cluster)   // basename() = no traversal
    const sample = path.basename(req.params.sample)
    const p = path.join(JUNIOR_HOME, 'faces', 'review', cluster, sample)
    // read directly — express sendFile() denies paths crossing dot-directories (~/.junior)
    const buf = await fs.readFile(p)
    res.type(path.extname(sample).slice(1) || 'jpeg').send(buf)
  } catch (e) { res.status(404).json({ error: e.message }) }
})

// Direct enrollment from the phone's photo picker — the user picks photos of a person in the
// app (Apple exposes no People-album API, so hand-picking is THE reliable path).
app.post('/faces/upload', auth, async (req, res) => {
  try {
    const personKey = String(req.body?.personKey || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    const b64 = String(req.body?.imageBase64 || '')
    if (!personKey || !b64) return res.status(400).json({ error: 'personKey and imageBase64 required' })
    const dir = path.join(JUNIOR_HOME, 'faces', 'uploads', personKey)
    await fs.mkdir(dir, { recursive: true })
    const p = path.join(dir, `pick_${Date.now()}.jpg`)
    await fs.writeFile(p, Buffer.from(b64, 'base64'))
    const { enrollFace } = await import('../family/faceID.js')
    const r = enrollFace(personKey, p)
    console.log(`[faces] phone-pick enrolled ${personKey} (samples now ${r.samples})`)
    res.json({ ok: true, samples: r.samples })
  } catch (e) {
    // no face in the picked photo etc. — tell the app honestly
    res.status(422).json({ error: String(e.message).split('\n')[0] })
  }
})

app.post('/faces/label', auth, async (req, res) => {
  try {
    const cluster = path.basename(String(req.body?.cluster || ''))
    const personKey = String(req.body?.personKey || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    if (!cluster || !personKey) return res.status(400).json({ error: 'cluster and personKey required' })
    const dir = path.join(JUNIOR_HOME, 'faces', 'review', cluster)
    const files = (await fs.readdir(dir).catch(() => [])).filter(f => /\.(jpe?g|png|heic)$/i.test(f))
    if (!files.length) return res.status(404).json({ error: 'cluster empty' })
    const { enrollFace } = await import('../family/faceID.js')
    let enrolled = 0
    for (const f of files) {
      try { enrollFace(personKey, path.join(dir, f)); enrolled++ } catch {}
    }
    // labeled → move the cluster out of review so it doesn't get asked again
    const doneDir = path.join(JUNIOR_HOME, 'faces', 'labeled', `${personKey}_${cluster}`)
    await fs.mkdir(path.dirname(doneDir), { recursive: true })
    await fs.rename(dir, doneDir).catch(() => {})
    console.log(`[faces] labeled ${cluster} as ${personKey} — ${enrolled}/${files.length} enrolled`)
    res.json({ ok: true, enrolled, of: files.length })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Butler page — the "knows the house" dashboard. Cards computed fresh per request; the app
// renders whatever arrives, so new cards ship without an app build.
app.get('/butler', auth, async (req, res) => {
  try {
    const { buildButlerCards } = await import('./butlerCards.js')
    res.json({ cards: await buildButlerCards(), at: new Date().toISOString() })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Tokenless twin of /feed for the Mac ear/presence layer (127.0.0.1 only, same trust as /internal/command).
// Returns the recent PROACTIVE notices in Notice shape so the native overlay can surface everything Junior
// says on its own — morning brief, proactive voice, alerts — as a UI notice, not just spoken.
app.get('/internal/feed', async (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  try {
    const raw = await fs.readFile(FILES.MOBILE_CHAT, 'utf-8').catch(() => '')
    const items = raw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(m => m?.role === 'proactive')
      .slice(-12)
      .map(m => {
        const c = String(m.content || '')
        const dot = c.indexOf('. ')
        const title = (m.title || (dot > 4 && dot < 66 ? c.slice(0, dot) : c.slice(0, 66))).trim()
        const body = (m.title ? c : (dot > 0 ? c.slice(dot + 2) : '')).trim()
        return { id: String(m.id || m.ts || c.slice(0, 48)), app: String(m.topic || m.category || 'Junior'), title, body }
      })
    res.json({ items })
  } catch (e) { res.json({ items: [] }) }
})

// What the user just did on the presence UI (Mac posts each action). Recorded for the brain's
// live context, and deterministic sessions sync off it — closing the video by hand must free the
// bare "pause"/"play" verbs back to music immediately, not 30 minutes later.
app.post('/internal/ui-event', async (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  try {
    const { pushUiEvent } = await import('../agent/uiEvents.js')
    const event = String(req.body?.event || '').trim()
    if (event) {
      console.log(`[ui-event] ${event}${req.body?.detail ? ' ' + req.body.detail : ''}`)
      pushUiEvent(event, String(req.body?.detail || ''))
      if (event === 'video_closed' || event === 'video_ended') globalThis.__videoSessionAt = 0
      if (event === 'video_play_manual') globalThis.__videoSessionAt = Date.now()
    }
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false }) }
})

// Local HD video cache — sendFile handles Range requests natively, AVPlayer seeks freely.
app.get('/videofile/:name', (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  const name = String(req.params.name || '')
  if (!/^[a-f0-9]{12}\.mp4$/.test(name)) return res.status(400).end()
  const fp = path.join(os.homedir(), '.junior', 'video_cache', name)
  if (!fss.existsSync(fp)) return res.status(404).end()
  // dotfiles:'allow' is MANDATORY — the path runs through `.junior`, and sendFile's default
  // ('ignore') 404s any dot-segment. Without it the local HD file was never servable: the Mac's
  // HD-swap HEAD always 404'd (video stuck at 360p) and the cached-file fast path was dead.
  res.sendFile(fp, { dotfiles: 'allow' }, (err) => {
    if (err && !res.headersSent) res.status(err.statusCode || 500).end()
  })
})

// HD video streaming proxy: AVFoundation cannot negotiate with googlevideo directly (its probe
// pattern stalls), but plain ranged GETs work — so the player talks to localhost and we forward
// the ranges. Local-only + host-allowlisted (googlevideo/ytimg), no open proxy.
app.get('/videoproxy', async (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  try {
    const url = Buffer.from(String(req.query.u || ''), 'base64url').toString()
    const host = new URL(url).hostname
    if (!/(\.googlevideo\.com|\.ytimg\.com)$/.test(host)) return res.status(400).json({ error: 'host not allowed' })
    const headers = {}
    if (req.headers.range) headers.Range = req.headers.range
    const upstream = await fetch(url, { headers })
    res.status(upstream.status)
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h)
      if (v) res.setHeader(h, v)
    }
    const { Readable } = await import('stream')
    Readable.fromWeb(upstream.body).pipe(res)
  } catch (e) { try { res.status(502).end() } catch {} }
})

// Running work, for the presence orb's task panel. percent is 0–100 (null = indeterminate/running).
app.get('/internal/tasks', async (req, res) => {
  if (!isTrulyLocal(req)) return res.status(403).json({ error: 'local only' })
  try {
    const [{ currentTask }, { plate }] = await Promise.all([
      import('../agent/liveTask.js'),
      import('../agent/taskBrain.js'),
    ])
    const rows = []
    const seen = new Set()
    const push = (name, percent) => {
      name = String(name || '').trim()
      if (!name) return
      const k = name.toLowerCase()
      if (seen.has(k)) return
      seen.add(k)
      rows.push({ name, percent })
    }
    // 1) The live multi-step task — real step-by-step progress
    const lt = currentTask()
    if (lt && !lt.endedAt) {
      const steps = Array.isArray(lt.steps) ? lt.steps : []
      const done = steps.filter(s => s.done).length
      const pct = lt.approval ? null : (steps.length ? Math.round(done / steps.length * 100) : null)
      push(lt.title, pct)
    }
    // 2) The task-brain plate — background work Junior is juggling
    let p = { active: [], queued: [], parked: [] }
    try { p = plate() || p } catch {}
    for (const t of (p.active || [])) push(t.title || t.goal, null)              // running
    for (const t of (p.queued || [])) push(t.title || t.goal, 0)                 // waiting to start
    for (const t of (p.parked || [])) push((t.title || t.goal || '') + ' (waiting)', null)
    res.json({ tasks: rows.slice(0, 6) })
  } catch (e) { res.json({ tasks: [] }) }
})

app.get('/feed', auth, async (req, res) => {
  try {
    const chatFile      = FILES.MOBILE_CHAT
    const readFile      = FILES.FEED_READ
    const dismissedFile = FILES.FEED_DISMISSED
    const [raw, readRaw, dismissedRaw] = await Promise.all([
      fs.readFile(chatFile, 'utf-8').catch(() => ''),
      fs.readFile(readFile, 'utf-8').catch(() => '[]'),
      fs.readFile(dismissedFile, 'utf-8').catch(() => '[]'),
    ])
    const readIds      = new Set(JSON.parse(readRaw))
    const dismissedIds = new Set(JSON.parse(dismissedRaw))
    const items = raw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(m => m?.role === 'proactive')
      .map(m => {
        const content  = m.content || ''
        const lower    = content.toLowerCase()
        const cat      = (m.category || m.topic || '').toLowerCase().trim()
        // TAG — 4th rewrite, and the reason the first three failed: coarse REGEXES over rich topics
        // ("system health" matched /health/ → tagged as body-HEALTH; "market momentum" matched
        // /market/ → NEWS; morning_brief had no mapping so its CONTENT sniffed as NEWS). Junior's
        // producers use a FINITE topic vocabulary — so map it exactly, topic-first, never guess
        // when the producer already told us. Sniffing exists only for genuinely unlabelled items.
        const TOPIC_DOMAIN = {
          'morning_brief': 'BRIEF', 'world brief': 'BRIEF', 'morning briefing': 'BRIEF', 'evening_recap': 'BRIEF',
          'system health': 'SYSTEM', 'self-heal': 'SYSTEM', 'junior api error': 'SYSTEM', 'auto-explore': 'SYSTEM', 'battery': 'SYSTEM',
          'health': 'HEALTH', 'health/recovery': 'HEALTH', 'recovery strategy': 'HEALTH', 'focus/recovery': 'HEALTH', 'hydration': 'HEALTH', 'workout': 'HEALTH',
          'social': 'SOCIAL', 'social connection': 'SOCIAL', 'social contact': 'SOCIAL', 'social check-in': 'SOCIAL',
          // NOTE: reasoner-invented topics like "Unreplied Messages" are NOT in this table —
          // exact entries outrank the vitals-in-content check, and an HRV nudge mislabelled
          // "Unreplied Messages" must land in HEALTH. Keyword fallback still catches pure
          // social items.
          'owed reply': 'SOCIAL', 'commitment': 'SOCIAL', 'commitment check': 'SOCIAL', 'family': 'FAMILY',
          'focus': 'FOCUS', 'deep_work': 'FOCUS', 'deep work': 'FOCUS', 'focus boost': 'FOCUS',
          'market momentum': 'MONEY', 'money': 'MONEY', 'spend': 'MONEY', 'subscription': 'MONEY',
          'career opportunity': 'CAREER', 'job opportunities': 'CAREER', 'job market': 'CAREER',
          'web task': 'TASK', 'action': 'TASK', 'order': 'TASK', 'task price-watch': 'TASK', 'approval': 'TASK',
          'email': 'EMAIL', 'email notification': 'EMAIL',
          'music': 'MUSIC', 'weather': 'WEATHER', 'news': 'NEWS',
        }
        // 1) exact producer topic  2) topic keywords (reasoner invents free-text topics like
        // "Recovery/Physical Check")  3) content sniff, HEALTH ranked above EMAIL (an HRV nudge
        // that mentions replies is a health item, not mail — the exact mis-tag Manvir hit).
        const byTable = TOPIC_DOMAIN[cat] ?? null
        const byTopicWords = !cat ? null
          : /recovery|hrv|sleep|hydrat|workout|physical|wellness/.test(cat) ? 'HEALTH'
          : /repl(y|ied)|social|contact|friend|family|relation/.test(cat)   ? 'SOCIAL'
          : /brief|recap|digest/.test(cat)                                  ? 'BRIEF'
          : /system|heal|pipeline|repair|error/.test(cat)                   ? 'SYSTEM'
          : /market|invest|trading|nifty|portfolio|price|spend|money/.test(cat) ? 'MONEY'
          : /job|career|intern|placement/.test(cat)                         ? 'CAREER'
          : /news|world|geopolit|politic|conflict/.test(cat)                ? 'NEWS'
          : /focus|productiv/.test(cat)                                     ? 'FOCUS'
          : /calendar|schedule|meeting/.test(cat)                           ? 'CALENDAR'
          : /task|web|order|approval/.test(cat)                             ? 'TASK'
          : /mail/.test(cat)                                                ? 'EMAIL'
          : /music|song/.test(cat)                                          ? 'MUSIC'
          : /weather|temperature|rain/.test(cat)                            ? 'WEATHER'
          : null
        const bySniff =
            /\b(heart rate|hrv|sleep|steps|bpm|calorie|workout|resting|hydrat)\b/.test(lower)            ? 'HEALTH'
          : /\b(draft|your inbox|unread email)\b/.test(lower)                                            ? 'EMAIL'
          : /\b(meeting|stand-?up|on your calendar|your \d{1,2}(?::\d\d)?\s?(am|pm)|agenda)\b/.test(lower)? 'CALENDAR'
          : /\b(reuters|bbc|breaking|announced|election|ceasefire|launched|reportedly|according to|billion|minister|court)\b/.test(lower) ? 'NEWS'
          : /\b(now playing|playlist|album)\b/.test(lower)                                               ? 'MUSIC'
          : /\b(deep work|distracted|focus block)\b/.test(lower)                                         ? 'FOCUS'
          : 'GENERAL'
        // Body vitals in the CONTENT outrank a fuzzy topic-keyword guess (the reasoner titled an
        // HRV nudge "Unreplied Messages" — it's a health item that mentions replies, not social).
        // An exact producer topic still always wins.
        const vitalsInContent = /\b(hrv|heart rate|bpm|resting hr|sleep (was|is|hours)|blood pressure|spo2)\b/.test(lower)
        const domain = byTable || (vitalsInContent ? 'HEALTH' : null) || byTopicWords || bySniff
        // icon + domain drive the phone's per-tag buttons (JuniorDesignV2 feedActions(for domain:)).
        const icon = {
          EMAIL: 'envelope', HEALTH: 'heart', CALENDAR: 'calendar', MUSIC: 'music.note', NEWS: 'newspaper',
          FOCUS: 'brain.head.profile', BRIEF: 'sun.max', SYSTEM: 'wrench.and.screwdriver', SOCIAL: 'person.2',
          FAMILY: 'house', MONEY: 'indianrupeesign.circle', CAREER: 'briefcase', TASK: 'checklist',
          WEATHER: 'cloud.sun', GENERAL: 'bolt',
        }[domain]
        const parts = content.split(/(?<=[.!?])\s+/)
        const title = (parts[0] || content.slice(0, 100)).replace(/[.!?]+$/, '')
        const body  = parts.slice(1).join(' ').trim()
        const id    = `p_${m.ts}`
        return { id, domain, icon, title, body, ts: m.ts, unread: !readIds.has(id), dismissed: dismissedIds.has(id) }
      })
      .filter(m => !m.dismissed)
      .reverse()
    res.json({ items })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/feed/dismiss', auth, async (req, res) => {
  try {
    const { ids } = req.body
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids array required' })
    const dismissedFile = FILES.FEED_DISMISSED
    const existing = new Set(JSON.parse(await fs.readFile(dismissedFile, 'utf-8').catch(() => '[]')))
    ids.forEach(id => existing.add(id))
    await fs.writeFile(dismissedFile, JSON.stringify([...existing]))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/feed/read', auth, async (req, res) => {
  try {
    const { ids } = req.body
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids array required' })
    const readFile = FILES.FEED_READ
    const existing = new Set(JSON.parse(await fs.readFile(readFile, 'utf-8').catch(() => '[]')))
    ids.forEach(id => existing.add(id))
    await fs.writeFile(readFile, JSON.stringify([...existing]))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Chat history ──────────────────────────────────────────────────────────────
// Full history lives in mobile_chat.jsonl (nothing ever deletes it — the old "daily reset"
// was just this endpoint's last-60 window). Default call unchanged for old clients; pass
// ?before=<ts>&limit=N to page backwards through the whole log (hasMore says when to stop).
app.get('/chat', auth, async (req, res) => {
  try {
    const chatFile = FILES.MOBILE_CHAT
    const raw = await fs.readFile(chatFile, 'utf-8').catch(() => '')
    const all = raw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 60, 1), 500)
    const before = String(req.query.before || '')
    // ts strings are ISO — lexicographic compare pages correctly without Date parsing.
    const pool = before ? all.filter(m => m.ts && m.ts < before) : all
    const messages = pool.slice(-limit)
    res.json({ messages, hasMore: pool.length > messages.length, total: all.length })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// DELETE ONE message — from the visible chat AND the model's rolling context (Manvir: a deleted
// message must not pollute Junior's thinking). Matched by exact ts+role; content prefix scrubs the
// state.conversation copy (that store has no ts).
app.delete('/chat/message', auth, async (req, res) => {
  try {
    const { ts, role, content } = req.body || {}
    if (!ts || !role) return res.status(400).json({ error: 'need ts + role' })
    const chatFile = FILES.MOBILE_CHAT
    const raw = await fs.readFile(chatFile, 'utf-8').catch(() => '')
    const lines = raw.trim().split('\n').filter(Boolean)
    const kept = lines.filter(l => {
      try { const m = JSON.parse(l); return !(m.ts === ts && m.role === role) } catch { return true }
    })
    await fs.writeFile(chatFile, kept.length ? kept.join('\n') + '\n' : '')
    // scrub the model context too
    if (content) {
      try {
        const { loadState, saveState } = await import('../agent/state.js')
        const st = loadState()
        const pre = String(content).slice(0, 80)
        st.conversation = (st.conversation || []).filter(m => !(m.role === role && String(m.content || '').startsWith(pre)))
        saveState(st)
      } catch {}
    }
    res.json({ ok: true, removed: lines.length - kept.length })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Clear the DISPLAYED chat, and OPTIONALLY the model's rolling context. Default (?keepContext=1) wipes
// only the visible thread and Junior KEEPS what it remembers — clearing the view shouldn't lobotomise it
// (Manvir: "i didnt knew it will delete the context as well"). Pass keepContext=0 to also make it forget.
app.delete('/chat', auth, async (req, res) => {
  try {
    await fs.writeFile(FILES.MOBILE_CHAT, '')
    const keepContext = req.query.keepContext !== '0' && req.query.keepContext !== 'false'
    if (!keepContext) {
      try {
        const { loadState, saveState } = await import('../agent/state.js')
        const st = loadState()
        st.conversation = []
        saveState(st, null, { clearingConversation: true })
      } catch {}
    }
    res.json({ ok: true, keptContext: keepContext })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Permissions & Preferences ─────────────────────────────────────────────────

const DEFAULT_SCREEN = { mode: 'all', blocked: [], deepReadAll: true }
const DEFAULT_PREFS  = {
  proactive: { morningBriefing: true, preMeeting: true, healthNudge: true, musicContext: false, cooldownMinutes: 30 },
  email:     { tone: 'casual', draftMode: 'confirm' },
  music:     { appleMusic: true, spotify: true, youtubeMusic: true, logThresholdSeconds: 60 },
  context:   { includeHealth: true, includeScreen: true, includeMusic: true, includeSystem: true },
}

app.get('/permissions', auth, async (req, res) => {
  const [screen, prefs, modeRaw] = await Promise.all([
    fs.readFile(FILES.READING_PERMS, 'utf-8').then(JSON.parse).catch(() => DEFAULT_SCREEN),
    fs.readFile(FILES.PREFS,         'utf-8').then(JSON.parse).catch(() => DEFAULT_PREFS),
    fs.readFile(FILES.MODE,                'utf-8').then(JSON.parse).catch(() => ({ mode: 'active' })),
  ])
  // deep-merge prefs with defaults so new keys always present
  const merged = {
    proactive: { ...DEFAULT_PREFS.proactive, ...(prefs.proactive ?? {}) },
    email:     { ...DEFAULT_PREFS.email,     ...(prefs.email     ?? {}) },
    music:     { ...DEFAULT_PREFS.music,     ...(prefs.music     ?? {}) },
    context:   { ...DEFAULT_PREFS.context,   ...(prefs.context   ?? {}) },
  }
  res.json({ screen: { ...DEFAULT_SCREEN, ...screen }, preferences: merged, mode: modeRaw.mode ?? 'active' })
})

app.post('/permissions', auth, async (req, res) => {
  try {
    const { screen, preferences, mode } = req.body
    const writes = []
    if (screen) {
      writes.push(fs.writeFile(
        FILES.READING_PERMS,
        JSON.stringify({ ...DEFAULT_SCREEN, ...screen, updatedAt: new Date().toISOString() }, null, 2)
      ))
    }
    if (preferences) {
      const existing = await fs.readFile(FILES.PREFS, 'utf-8').then(JSON.parse).catch(() => DEFAULT_PREFS)
      const merged = {
        proactive: { ...DEFAULT_PREFS.proactive, ...(existing.proactive ?? {}), ...(preferences.proactive ?? {}) },
        email:     { ...DEFAULT_PREFS.email,     ...(existing.email     ?? {}), ...(preferences.email     ?? {}) },
        music:     { ...DEFAULT_PREFS.music,     ...(existing.music     ?? {}), ...(preferences.music     ?? {}) },
        context:   { ...DEFAULT_PREFS.context,   ...(existing.context   ?? {}), ...(preferences.context   ?? {}) },
      }
      writes.push(fs.writeFile(FILES.PREFS, JSON.stringify({ ...merged, updatedAt: new Date().toISOString() }, null, 2)))
    }
    if (mode) {
      const VALID_MODES = ['active', 'passive', 'private', 'silent']
      const safeMode = VALID_MODES.includes(mode) ? mode : 'active'
      writes.push(fs.writeFile(
        FILES.MODE,
        JSON.stringify({ mode: safeMode, since: new Date().toISOString(), reason: 'app-controls' }, null, 2)
      ))
    }
    await Promise.all(writes)
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Notification queue ────────────────────────────────────────────────────────

const NOTIFY_FILE = FILES.NOTIFICATION_QUEUE

app.get('/notifications', auth, async (req, res) => {
  const since = req.query.since ? parseInt(req.query.since) : 0
  const raw = await fs.readFile(NOTIFY_FILE, 'utf-8').catch(() => '[]')
  let all; try { all = JSON.parse(raw) } catch { all = [] }
  const pending = all.filter(n => !n.delivered && new Date(n.ts).getTime() > since)
  res.json({ notifications: pending })
})

app.post('/notifications/delivered', auth, async (req, res) => {
  const { ids } = req.body
  const raw = await fs.readFile(NOTIFY_FILE, 'utf-8').catch(() => '[]')
  let all; try { all = JSON.parse(raw) } catch { all = [] }
  ids.forEach(id => { const n = all.find(n => n.id === id); if (n) n.delivered = true })
  await fs.writeFile(NOTIFY_FILE, JSON.stringify(all.slice(-200), null, 2))
  res.json({ ok: true })
})

// ── Device command queue ──────────────────────────────────────────────────────
// Phone polls GET /device/commands?deviceId=phone — returns undelivered commands
// and atomically marks them delivered so the same command isn't returned twice.

const DEVICE_CMDS_FILE = FILES.DEVICE_COMMANDS

// Devices self-report presence → Junior delivers to where Manvir actually IS (not guessed from an
// SSE connection the keep-alive holds open). Daemon (jailbroken X) posts lock + frontmost app;
// phones post on foreground/interaction. Body: { deviceId, locked, foregroundApp, lastInteractionMs }
app.post('/device/presence', auth, async (req, res) => {
  try {
    const b = req.body || {}
    const { reportPresence } = await import('../observer/devicePresence.js')
    reportPresence(b.deviceId || b.sourceDevice, { locked: b.locked, foregroundApp: b.foregroundApp, lastInteractionMs: b.lastInteractionMs, onCall: b.onCall })
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Peer-link status telemetry — each phone reports whether its DIRECT links (LAN/MC/relay) actually
// connected, so we can see from the Mac why peer music falls back. Logged + persisted per device.
app.post('/device/peerstatus', auth, async (req, res) => {
  try {
    const s = req.body || {}
    console.log(`[peerstatus] ${s.deviceId}(${s.role}) LAN:${s.local?.connected}["${s.local?.status}"] MC:${s.peer?.connected}["${s.peer?.status}"] relay:${s.relay?.connected}`)
    const file = path.join(JUNIOR_HOME, 'peer_status.json')
    let all = {}; try { all = JSON.parse(await fs.readFile(file, 'utf-8')) } catch {}
    all[s.deviceId] = { ...s, receivedAt: new Date().toISOString() }
    await fs.writeFile(file, JSON.stringify(all, null, 2))
  } catch (e) { console.error('[peerstatus] error:', e.message) }
  res.json({ ok: true })
})

app.get('/device/commands', auth, async (req, res) => {
  const { deviceId } = req.query
  if (!deviceId) return res.status(400).json({ error: 'deviceId required' })
  const raw = await fs.readFile(DEVICE_CMDS_FILE, 'utf-8').catch(() => '[]')
  let all; try { all = JSON.parse(raw) } catch { all = [] }
  const pending = all.filter(c => c.deviceId === deviceId && !c.delivered)
  pending.forEach(c => { const entry = all.find(e => e.id === c.id); if (entry) entry.delivered = true })
  await fs.writeFile(DEVICE_CMDS_FILE, JSON.stringify(all.slice(-500), null, 2))
  res.json({ commands: pending })
})

app.post('/device/commands/ack', auth, async (req, res) => {
  const { deviceId, commandId, result } = req.body
  console.log(`[device/ack] ${deviceId} / ${commandId}: ${result}`)
  res.json({ ok: true })

  // Small ack ring so schedulers can read command RESULTS (e.g. the get-ready cron asks a
  // phone for a live route ETA and picks the answer up here on its next tick).
  try {
    const ACKS = path.join(JUNIOR_DIR, 'command_acks.json')
    let acks = []
    try { acks = JSON.parse(fss.readFileSync(ACKS, 'utf8')) } catch {}
    acks.push({ commandId, deviceId, result, ts: new Date().toISOString() })
    fss.writeFileSync(ACKS, JSON.stringify(acks.slice(-50)))
  } catch {}

  // Phone couldn't find the requested song — notify user via Telegram
  if (typeof result === 'string' && result.startsWith('not_found:')) {
    const songName = result.slice('not_found:'.length)
    const { sendTelegramMessage } = await import('../telegram.js')
    sendTelegramMessage(`🎵 Can't play "${songName}" — it's not in your library. Playing your favorites instead.`).catch(() => {})
  }
})

// ── Phone music reporting ─────────────────────────────────────────────────────

// POST /music/played — phone reports a finished/skipped/partial track play.
// Feeds the SAME song_registry.json as the Mac nowplaying watcher via logPlayEvent.
app.post('/music/played', auth, async (req, res) => {
  try {
    const { title, artist, duration, listenedMs, startElapsed, deviceId,
            mood, lane, query, timeOfDay, dayType, position, timestamp } = req.body || {}
    if (!title || !artist) return res.status(400).json({ error: 'title and artist required' })
    const { logPlayEvent } = await import('../observer/events.js')
    const track = {
      title,
      artist,
      duration:     Number(duration)     || 0,
      listenedMs:   Number(listenedMs)   || 0,
      startElapsed: Number(startElapsed) || 0,
      ts:           timestamp || undefined,   // honor the phone's own event time when sent
      source:       'apple_music',
      // rich per-command context (so Junior reasons over WHY/when, not just what)
      context: { mood: mood ?? null, lane: lane ?? null, query: query ?? null,
                 timeOfDay: timeOfDay ?? null, dayType: dayType ?? null,
                 position: position ?? null, deviceId: deviceId ?? null },
    }
    logPlayEvent(track)
    const listenedSeconds = Math.round(track.listenedMs / 1000)
    const completionPct   = track.duration > 0 ? Math.round((listenedSeconds / track.duration) * 100) : 0
    const action = completionPct >= 80 ? 'completed' : listenedSeconds >= 30 ? 'partial' : 'skipped'
    console.log(`[music/played] ${deviceId ?? 'phone'}: "${title}" — ${action} (${listenedSeconds}s / ${Math.round(track.duration)}s, ${completionPct}%)`)
    res.json({ ok: true, action })
  } catch (err) {
    console.error('[music/played] error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// POST /music/played/batch — phone flushes offline-buffered playback events.
// Dedupes on event.id so a re-flush of the same outbox never double-counts plays.
// Returns ackedIds = every id received (ingested OR already known); phone removes those from outbox.
app.post('/music/played/batch', auth, async (req, res) => {
  try {
    const events = req.body?.events
    if (!Array.isArray(events) || events.length === 0)
      return res.status(400).json({ error: 'events array required' })

    const { logPlayEvent } = await import('../observer/events.js')
    const { hasIngested, markIngested } = await import('../observer/playbackDedup.js')

    let ingested = 0, skipped = 0
    const ackedIds = []

    for (const ev of events) {
      if (!ev.id || !ev.title || !ev.artist) continue
      ackedIds.push(ev.id)   // always ack — even if skipped, phone must clear it
      if (hasIngested(ev.id)) { skipped++; continue }
      logPlayEvent({
        title:        ev.title,
        artist:       ev.artist,
        duration:     Number(ev.duration)     || 0,
        listenedMs:   Number(ev.listenedMs)   || 0,
        startElapsed: Number(ev.startElapsed) || 0,
        // each outbox event carries its OWN ISO timestamp — honoring it keeps an offline
        // session's time-of-day patterns real instead of collapsing into one ingest minute
        ts:           ev.timestamp || ev.ts || undefined,
        source:       'apple_music',
        context: { mood: ev.mood ?? null, lane: ev.lane ?? null, query: ev.query ?? null,
                   timeOfDay: ev.timeOfDay ?? null, dayType: ev.dayType ?? null,
                   position: ev.position ?? null, deviceId: ev.deviceId ?? null },
      })
      markIngested(ev.id)
      ingested++
    }

    console.log(`[music/batch] ingested=${ingested} skipped=${skipped} total=${events.length}`)
    res.json({ ok: true, ingested, skipped, ackedIds })
  } catch (err) {
    console.error('[music/batch] error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// POST /music/nowplaying — phone reports current track + playing state.
// Writes via updateMusic (same function nowplayingWatcher uses) so Junior's
// live state reflects both Mac and phone playback, tagged by deviceId.
app.post('/music/nowplaying', auth, async (req, res) => {
  try {
    const { title, artist, playing, deviceId, since, timestamp } = req.body || {}
    const { updateMusic } = await import('../state/currentState.js')
    updateMusic({
      title:     title  || null,
      artist:    artist || null,
      playing:   !!playing,
      source:    `apple_music:${deviceId ?? 'phone'}`,
      updatedAt: timestamp || new Date().toISOString(),
    })
    // EVENT-DRIVEN device state (kills the cross-device transport lag): the phone fires this the
    // INSTANT playback flips (MP state-change observer), so stamp the per-device nowPlaying + lastSeen
    // FRESH here too — musicNow()/cards read context.devices[id].nowPlaying, which was previously fed
    // ONLY by the 5-min /iphone/sensor push. Now "who's playing" is known within ~1s, so pause/next
    // target the right device immediately.
    const npId = deviceId ?? 'phone'
    if (npId !== 'mac') {
      try {
        let activity = {}
        try { activity = JSON.parse(await fs.readFile(FILES.CURRENT_ACTIVITY, 'utf-8')) } catch {}
        activity.context = activity.context ?? {}
        activity.context.devices = activity.context.devices ?? {}
        const prev = activity.context.devices[npId] ?? {}
        const ts = timestamp || new Date().toISOString()
        activity.context.devices[npId] = {
          ...prev,
          nowPlaying: title
            ? { title, artist: artist ?? null, state: playing ? 'playing' : 'paused', app: prev.nowPlaying?.app ?? 'Music' }
            : null,
          lastSeen: ts,
          online: true,
        }
        activity.updatedAt = ts
        await fs.writeFile(FILES.CURRENT_ACTIVITY, JSON.stringify(activity, null, 2))
        try { upsertDevice(npId, { reachable: true, lastSeen: ts }) } catch {}
      } catch (e) { console.warn('[music/nowplaying] device stamp failed:', e.message) }
    }
    console.log(`[music/nowplaying] ${deviceId ?? 'phone'}: ${playing ? '▶' : '⏸'} ${title ? `"${title}" — ${artist}` : '(nothing)'}`)
    res.json({ ok: true })
  } catch (err) {
    console.error('[music/nowplaying] error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// GET /music/profile — serve current music profile to phone (rebuild if >1h stale)
app.get('/music/profile', auth, async (req, res) => {
  try {
    const { buildMusicProfile } = await import('../music/profileBuilder.js')
    let profile = null
    // Rebuild if stale (>1h) or missing
    try {
      const existing = JSON.parse(fss.readFileSync(FILES.MUSIC_PROFILE, 'utf8'))
      const ageMs = Date.now() - new Date(existing.generatedAt).getTime()
      if (ageMs < 60 * 60 * 1000) profile = existing
    } catch {}
    if (!profile) profile = buildMusicProfile()
    if (!profile) return res.status(404).json({ error: 'not enough data' })
    res.json(profile)
  } catch (err) {
    console.error('[music/profile] error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ── Music taste actions + reads for the Music screen ─────────────────────────
// Keep = explicit like, held as REVERTIBLE state in keptStore (a toggle: tap → kept, tap → unkept).
// It never writes synthetic play events — those pollute play history irreversibly and un-keep
// couldn't undo them. The Apple Music Love now happens PHONE-side via MusicKit ratings (the old
// Mac likeTrack call seeded liked:true + total_plays:1 permanently — removed); the phone reports
// lovedByJunior so un-keep can revert Junior's own Love without ever touching a manual heart.
// Skip = a WEAK signal only — recorded in the skip LEDGER (skipStore), never as a synthetic play;
// the per-mood-lane veto/exoneration is computed at profile-build time, never here.
function playCtx(b = {}) {
  return { timeOfDay: b.timeOfDay, mood: b.mood, lane: b.lane, query: b.query,
           dayType: b.dayType, position: b.position, deviceId: b.deviceId || 'phone' }
}
app.post('/music/keep', auth, async (req, res) => {
  try {
    const b = req.body || {}
    if (!b.song) return res.status(400).json({ error: 'song required' })
    const { isKept, setKept } = await import('../music/keptStore.js')
    // Toggle by default; body may pin the state explicitly with {kept: true|false}
    const next = typeof b.kept === 'boolean' ? b.kept : !isKept(b.song, b.artist)
    // lovedByJunior = the phone set the Apple Music Love as part of this keep → un-keep may
    // remove THAT love (and only that one). Manual hearts are never Junior's to touch.
    setKept(b.song, b.artist, next, { ...playCtx(b), lovedByJunior: !!b.lovedByJunior })
    console.log(`[music/keep] "${b.song}" — ${b.artist || 'unknown artist'} → ${next ? 'kept' : 'unkept'}`)
    if (next && b.mood) {
      // Keep-triggered mood tagging: tag ONLY the lane the song was actually kept in — no LLM
      // bulk-classification into other lanes. Fire-and-forget; existing tags are left alone.
      import('../tools/spotify.js').then(({ loadMoodIndex, updateMoodIndex }) => {
        const idx = loadMoodIndex()
        const normK = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
        const tagged = Object.entries(idx)
          .filter(([k, v]) => !k.startsWith('_') && Array.isArray(v))
          .flatMap(([, arr]) => arr)
          .some(s => normK(s.song + s.artist) === normK(b.song + (b.artist || '')))
        if (!tagged) {
          updateMoodIndex(b.song, b.artist || '', [b.mood], 2)
          console.log(`[music/keep] tagged "${b.song}" → ${b.mood} (kept-in lane only)`)
        }
      }).catch(() => {})
    }
    // Auto-tune live on BOTH keep and unkeep — debounced (rapid toggles coalesce into one rebuild)
    import('../music/profileBuilder.js').then(m => m.requestProfileRebuild()).catch(() => {})
    const { getSongStats } = await import('./musicStats.js')
    res.json({ ok: true, kept: next, stats: getSongStats(b.song, b.artist) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/music/skip', auth, async (req, res) => {
  try {
    const b = req.body || {}
    if (!b.song) return res.status(400).json({ error: 'song required' })
    // Skip LEDGER, not a synthetic play event — real history stays real. Weak/situational;
    // keyed to mood/lane, no veto here (profileBuilder unions this with organic skips).
    try {
      const { addSkip } = await import('../music/skipStore.js')
      addSkip(b.song, b.artist, playCtx(b))
    } catch (e) { console.warn('[music/skip] ledger:', e.message) }
    // Auto-tune live — debounced (rapid skips coalesce into one rebuild)
    import('../music/profileBuilder.js').then(m => m.requestProfileRebuild()).catch(() => {})
    const { getSongStats } = await import('./musicStats.js')
    res.json({ ok: true, skipped: true, note: 'weak signal — a later listen exonerates', stats: getSongStats(b.song, b.artist) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/music/stats', auth, async (req, res) => {
  try {
    const { getSongStats } = await import('./musicStats.js')
    res.json(getSongStats(String(req.query.song || ''), String(req.query.artist || '')))
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/music/why', auth, async (req, res) => {
  try {
    const { whyThis } = await import('./musicStats.js')
    res.json(await whyThis(String(req.query.song || ''), String(req.query.artist || ''),
      { timeOfDay: req.query.timeOfDay, mood: req.query.mood }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Activity Timeline ─────────────────────────────────────────────────────────

const SYSTEM_APPS = new Set(['loginwindow', 'finder', 'dock', 'notificationcenter', 'controlcenter',
  'systempreferences', 'systemsettings', 'spotlight', 'screensaver', 'macs fan control',
  'stats', 'istatmenus', 'bartender', 'alfred', 'raycast', 'launchpad'])

function classifyApp(app, bundleId = '') {
  const b = bundleId.toLowerCase()
  const a = (app ?? '').toLowerCase()
  if (SYSTEM_APPS.has(a) || b.includes('loginwindow') || b.includes('finder') || b.includes('notificationcenter')) return 'system'
  if (b.includes('vscode') || b.includes('xcode') || a === 'code' || a === 'xcode' || b.includes('intellij') || b.includes('android')) return 'coding'
  if (b.includes('terminal') || b.includes('iterm') || a === 'terminal' || a === 'iterm2') return 'terminal'
  if (b.includes('chrome') || b.includes('safari') || b.includes('firefox') || b.includes('arc')) return 'browsing'
  if (b.includes('telegram') || b.includes('whatsapp') || b.includes('messages') || b.includes('slack') || b.includes('discord')) return 'messaging'
  if (b.includes('mail') || b.includes('outlook') || b.includes('spark') || a === 'mail') return 'email'
  if (b.includes('spotify') || b.includes('music') || a === 'music' || a === 'spotify') return 'music'
  if (b.includes('zoom') || b.includes('facetime') || b.includes('meet') || b.includes('teams')) return 'meeting'
  if (b.includes('figma') || b.includes('sketch') || b.includes('canva')) return 'design'
  if (b.includes('notion') || b.includes('obsidian') || b.includes('notes') || b.includes('word') || b.includes('pages')) return 'writing'
  if (b.includes('junior') || a === 'junior') return 'junior'
  return 'other'
}

app.get('/timeline', auth, async (req, res) => {
  try {
    const todayStart = new Date(); todayStart.setHours(0,0,0,0)
    const cutoff = todayStart.getTime()

    // Read focus events
    const focusRaw = await fs.readFile(FILES.FOCUS_EVENTS, 'utf-8').catch(() => '')
    const focusEvents = focusRaw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() >= cutoff && e.event === 'focus_change')
      .sort((a, b) => new Date(a.ts) - new Date(b.ts))

    // Build sessions: group consecutive same-app events, gap > 5min = new session
    const sessions = []
    let cur = null
    for (let i = 0; i < focusEvents.length; i++) {
      const e  = focusEvents[i]
      const ts = new Date(e.ts).getTime()
      const nextTs = focusEvents[i+1] ? new Date(focusEvents[i+1].ts).getTime() : Date.now()
      if (!cur || cur.app !== e.app || (ts - cur.lastTs) > 5 * 60000) {
        if (cur) { cur.endTs = new Date(cur.lastTs + Math.min(nextTs - cur.lastTs, 5*60000)).toISOString() }
        cur = { app: e.app, bundleId: e.bundleId ?? '', startTs: e.ts, lastTs: ts, category: classifyApp(e.app, e.bundleId) }
        sessions.push(cur)
      } else {
        cur.lastTs = ts
      }
    }
    if (cur) cur.endTs = new Date(Math.min(cur.lastTs + 60000, Date.now())).toISOString()

    // Collapse adjacent same-app sessions separated by <2min
    const merged = []
    for (const s of sessions) {
      const prev = merged[merged.length - 1]
      if (prev && prev.app === s.app && (new Date(s.startTs) - new Date(prev.endTs)) < 2*60000) {
        prev.endTs = s.endTs
        prev.lastTs = s.lastTs
      } else {
        merged.push({ ...s })
      }
    }

    // Add duration
    const result = merged
      .map(s => ({
        app: s.app,
        bundleId: s.bundleId,
        category: s.category,
        startTs: s.startTs,
        endTs: s.endTs,
        durationSeconds: Math.round((new Date(s.endTs) - new Date(s.startTs)) / 1000),
      }))
      .filter(s => s.durationSeconds >= 30 && s.category !== 'system')

    // Music overlay from nowplaying
    const npRaw = await fs.readFile(FILES.NOWPLAYING_EVENTS, 'utf-8').catch(() => '')
    const music = npRaw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() >= cutoff && e.isPlaying && e.title)
      .slice(-50)
      .map(e => ({ title: e.title, artist: e.artist, ts: e.ts, source: e.source ?? 'apple_music' }))

    // Category totals for today
    const totals = {}
    for (const s of result) {
      totals[s.category] = (totals[s.category] ?? 0) + s.durationSeconds
    }

    res.json({ sessions: result, music: music.slice(-20), totals })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Memory browser ────────────────────────────────────────────────────────────

app.get('/memory-browser', auth, async (req, res) => {
  try {
    const files = await fs.readdir(MEMORY_DIR).catch(() => [])
    const memories = {}
    for (const f of files.filter(f => f.endsWith('.json'))) {
      const key = f.replace('.json', '')
      try {
        memories[key] = JSON.parse(await fs.readFile(path.join(MEMORY_DIR, f), 'utf-8'))
      } catch {}
    }
    // Synthesized READ-ONLY view of what Junior has LEARNED by observing (behavioral model +
    // habit trends). This data was always being computed but lived outside the facts dir, so the
    // Memory tab never showed it — which read as "Junior isn't learning". Not editable via PUT
    // (not a facts file), and that's correct: it's derived, re-learned every few hours.
    try {
      const bm = JSON.parse(await fs.readFile(path.join(JUNIOR_DIR, 'memory', 'behavioral_model.json'), 'utf-8'))
      const learned = {}
      if (bm.currentPhase)             learned.current_phase = { value: bm.currentPhase, source: 'observed' }
      if (bm.sleep?.typicalWakeTime)   learned.typical_wake_time  = { value: bm.sleep.typicalWakeTime, source: 'observed' }
      if (bm.sleep?.typicalSleepTime)  learned.typical_sleep_time = { value: bm.sleep.typicalSleepTime, source: 'observed' }
      if (bm.work?.typicalStartTime)   learned.work_pattern = {
        value: `starts ~${bm.work.typicalStartTime}, ends ~${bm.work.typicalEndTime || '?'}, avg session ${bm.work.avgSessionLengthMinutes || '?'} min`,
        peak_focus_hours: (bm.work.peakFocusHours || []).map(h => `${h}:00`).join(', '),
        productive_apps: (bm.work.productiveApps || []).join(', '),
        source: 'observed',
      }
      if (bm.health?.avgRestingHR)     learned.health_baseline = {
        value: `resting HR ${bm.health.avgRestingHR} bpm, HRV ${bm.health.avgHRV} ms, ~${bm.health.avgDailySteps} steps/day`,
        most_common_workout: bm.health.mostCommonWorkout || '',
        source: 'observed',
      }
      if (bm.music?.topArtists?.length) learned.music_taste = {
        value: bm.music.topArtists.slice(0, 5).join(', '),
        by_time_of_day: `morning ${bm.music.morningGenre || '?'} · afternoon ${bm.music.afternoonGenre || '?'} · evening ${bm.music.eveningGenre || '?'}`,
        source: 'observed',
      }
      if (bm.lastUpdated) learned.last_learned = { value: bm.lastUpdated.slice(0, 16).replace('T', ' '), source: 'learning pass (every 4h)' }
      if (Object.keys(learned).length) memories.learned_behaviour = learned
    } catch {}
    try {
      const ht = JSON.parse(await fs.readFile(path.join(JUNIOR_DIR, 'habit_trends.json'), 'utf-8'))
      const trends = {}
      for (const [name, m] of Object.entries(ht.metrics || {})) {
        if (m?.avg7 == null) continue
        const dir = m.trend > 5 ? '↑ rising' : m.trend < -5 ? '↓ falling' : '→ steady'
        trends[name] = { value: `${dir} — 7-day avg ${m.avg7} vs 30-day ${m.avg30} (${m.trend > 0 ? '+' : ''}${m.trend}%)`, source: `observed over ${ht.daysAnalyzed} days` }
      }
      for (const r of (Array.isArray(ht.recommendations) ? ht.recommendations : []).slice(0, 3)) {
        const txt = typeof r === 'string' ? r : (r?.action || r?.text || r?.recommendation || JSON.stringify(r))
        trends[`tip_${Object.keys(trends).length}`] = { value: txt, source: `habit analysis${r?.area ? ` · ${r.area}` : ''}` }
      }
      if (Object.keys(trends).length) memories.habit_trends = trends
    } catch {}
    // Music profile — the full listening model (1200+ real play events) lived only in
    // ~/.junior/music_profile.json where the Memory tab couldn't see it. Read-only, derived.
    try {
      const prof = JSON.parse(await fs.readFile(path.join(JUNIOR_DIR, 'music_profile.json'), 'utf-8'))
      const music = {}
      const top = Object.entries(prof.artistAffinity || {})
        .filter(([, v]) => v.plays >= 3)
        // plays-weighted, skip-discounted — raw score ranks a 5-play always-completed
        // artist above a 58-play favourite, which reads wrong as "favourites"
        .sort((a, b) => (b[1].plays * (1 - (b[1].skipRate || 0))) - (a[1].plays * (1 - (a[1].skipRate || 0))))
        .slice(0, 8)
      if (top.length) music.favourite_artists = {
        value: top.map(([a, v]) => `${a} (${v.plays} plays${v.skipRate > 0.4 ? ', skips a lot' : ''})`).join(' · '),
        source: 'observed listening',
      }
      const topSongs = (prof.topSongs || []).slice(0, 8)
      if (topSongs.length) music.most_played_songs = {
        // topSongs is recency-ranked now; surface lastPlayed so "favourite" reads as CURRENT
        // taste ("Coffee, last played yesterday") instead of a months-dead binge.
        value: topSongs.map(s => `${s.title} — ${s.artist} (${s.plays}×${s.lastPlayed ? `, last ${s.lastPlayed}` : ''})`).join(' · '),
        source: 'observed listening (recency-weighted)',
      }
      const sig = prof.moodSignals || {}
      const domMood = obj => Object.entries(obj || {}).filter(([k]) => k !== '_untagged')
        .sort((a, b) => b[1] - a[1])[0]?.[0]
      const byTime = ['morning', 'afternoon', 'evening', 'night']
        .map(t => sig[t] ? `${t}: ${domMood(sig[t]) || '?'}` : null).filter(Boolean).join(' · ')
      if (byTime) music.mood_by_time_of_day = { value: byTime, source: 'observed listening' }
      if (prof.avgSongsPerDay) music.listening_volume = {
        value: `~${prof.avgSongsPerDay} songs/day, peak hour ${prof.peakListeningHour}:00`,
        source: 'observed listening',
      }
      const skipped = (prof.recentSkips || []).slice(0, 6).map(k => k.split('::')[0]).join(' · ')
      if (skipped) music.recently_skipped = { value: skipped, source: 'last 7 days' }
      if (prof.dataQuality) music.data_basis = {
        value: `${prof.dataQuality.totalEvents} plays across ${prof.dataQuality.artistsCovered} artists (${prof.dataQuality.dateRange})`,
        source: 'music_profile.json',
      }
      if (Object.keys(music).length) memories.music_profile = music
    } catch {}
    // Lifestyle — the day ledger: what he did today (+ trends once enough days accumulate).
    try {
      const { readDayLedger, todayIST, ledgerTrends, buildDayLedger } = await import('../observer/dayLedger.js')
      const today = readDayLedger(todayIST()) || buildDayLedger()
      const y = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
      const yest = readDayLedger(y)
      const life = {}
      if (today?.summaryText) life.today = { value: today.summaryText, source: 'day ledger (live)' }
      if (yest?.summaryText) life.yesterday = { value: yest.summaryText, source: 'day ledger' }
      const t = ledgerTrends()
      if (t.comparable) {
        const { renderTrendStory } = await import('../observer/dayLedger.js')
        const story = renderTrendStory(t)
        if (story) life.week_vs_last_week = { value: story, source: `day ledgers (${t.daysTracked} days)` }
      } else if (t.daysTracked) {
        life.trends = { value: `collecting — ${t.daysTracked} day(s) of ledgers so far, need ~10 for week-vs-week`, source: 'day ledger' }
      }
      if (Object.keys(life).length) memories.lifestyle = life
    } catch {}
    // Watching — shows/videos from the watch watcher (Netflix/YouTube/Prime sessions on the Mac).
    try {
      const lines = (await fs.readFile(path.join(JUNIOR_DIR, 'watch_history.jsonl'), 'utf-8'))
        .trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      if (lines.length) {
        const watch = {}
        const byTitle = {}
        let totalMin = 0
        for (const w of lines) {
          totalMin += w.minutes || 0
          if (w.title) {
            const t = byTitle[w.title] ||= { minutes: 0, platform: w.platform, last: '' }
            t.minutes += w.minutes || 0
            if ((w.endedAt || '') > t.last) t.last = w.endedAt || ''
          }
        }
        const topWatched = Object.entries(byTitle).sort((a, b) => b[1].minutes - a[1].minutes).slice(0, 8)
        if (topWatched.length) watch.recently_watched = {
          value: topWatched.map(([t, v]) => `${t} (${v.platform}, ${Math.round(v.minutes)} min)`).join(' · '),
          source: 'observed on Mac',
        }
        watch.watch_time = {
          value: `${Math.round(totalMin / 60)}h tracked across ${lines.length} sessions`,
          source: 'watch_history.jsonl',
        }
        memories.watching = watch
      }
    } catch {}

    // ── Memory change ledger — "what did Junior learn lately?" ────────────────
    // The memory MOVES daily (watching, music taste, habits) but the tab rendered the same
    // category tiles forever, which read as "nothing is being learned". Diff every entry's
    // value against the last snapshot; changes append to a ledger the app shows up top.
    try {
      const snapFile = path.join(JUNIOR_DIR, 'memory_browser_snapshot.json')
      const logFile  = path.join(JUNIOR_DIR, 'memory_changelog.jsonl')
      let prev = {}
      try { prev = JSON.parse(await fs.readFile(snapFile, 'utf-8')) } catch {}
      const cur = {}
      const changes = []
      // Live-ticker values (today's activity timeline etc.) change every call — they're status,
      // not learning, and would drown the ledger.
      const VOLATILE = new Set(['lifestyle.today', 'working.now', 'schedule.today', 'watching.watch_time'])
      // Bookkeeping keys inside values (last_updated, expires_at, confidence…) refresh without
      // the CONTENT changing — raw-JSON compare logged the same "change" on every call (the
      // schedule.routine phantom). Strip them before diffing; humanize objects for the card.
      const TS_KEY = /^(last_updated|updated_at|expires_at|asof|ts|timestamp|checked_at|computed_at|source|confidence|ttl_days)$/i
      const stripTs = (o) => {
        if (Array.isArray(o)) return o.map(stripTs)
        if (o && typeof o === 'object') {
          const r = {}
          for (const [k2, x] of Object.entries(o)) { if (!TS_KEY.test(k2)) r[k2] = stripTs(x) }
          return r
        }
        return o
      }
      const humanize = (v) => {
        if (v === null || typeof v !== 'object') return String(v)
        if (v.value !== undefined) return String(v.value)
        const parts = []
        const walk = (o, pre) => {
          for (const [k2, x] of Object.entries(o)) {
            if (TS_KEY.test(k2) || parts.length >= 6) continue
            if (x && typeof x === 'object' && !Array.isArray(x)) walk(x, k2)
            else parts.push(`${pre ? pre + ' ' : ''}${k2}: ${Array.isArray(x) ? x.join(', ') : x}`)
          }
        }
        walk(v, '')
        return parts.join(' · ') || JSON.stringify(stripTs(v))
      }
      for (const [cat, entries] of Object.entries(memories)) {
        if (!entries || typeof entries !== 'object') continue
        for (const [k, v] of Object.entries(entries)) {
          const id = `${cat}.${k}`
          if (VOLATILE.has(id)) continue
          const val = typeof v === 'object'
            ? (v?.value !== undefined ? String(v.value) : JSON.stringify(stripTs(v)))
            : String(v)
          cur[id] = val
          if (prev[id] !== undefined && prev[id] !== val) {
            changes.push({ ts: new Date().toISOString(), category: cat, key: k,
                           summary: humanize(v).slice(0, 140) })
          } else if (prev[id] === undefined && Object.keys(prev).length) {
            changes.push({ ts: new Date().toISOString(), category: cat, key: k,
                           summary: `new: ${humanize(v).slice(0, 130)}` })
          }
        }
      }
      if (changes.length) {
        await fs.appendFile(logFile, changes.map(c => JSON.stringify(c)).join('\n') + '\n')
        console.log(`[memory] ${changes.length} change(s) learned: ${changes.slice(0, 3).map(c => `${c.category}.${c.key}`).join(', ')}${changes.length > 3 ? '…' : ''}`)
      }
      await fs.writeFile(snapFile, JSON.stringify(cur))
      // Serve the last 7 days of changes (newest first, capped) alongside the categories.
      const cutoff = Date.now() - 7 * 24 * 3600_000
      const recent = (await fs.readFile(logFile, 'utf-8').catch(() => ''))
        .trim().split('\n').filter(Boolean)
        .map(l => { try { return JSON.parse(l) } catch { return null } })
        .filter(c => c && new Date(c.ts).getTime() > cutoff)
        .slice(-25).reverse()
      // dict-shaped so the phone's [String: [String: AnyCodable]] decode stays valid
      memories._changes = { items: recent }
    } catch (e) { console.warn('[memory-browser] changelog error:', e.message) }

    res.json(memories)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Controls — the master switchboard (same registry the chat gate flips) ──────
// GET → registry + current values (the app renders these as toggles);
// POST {key, value} → flip a switch. Chat commands and app buttons stay in sync
// because both go through src/config/controls.js.
app.get('/controls', auth, async (req, res) => {
  try {
    const { REGISTRY, getControl, excludedChats, newsExcludeWords } = await import('../config/controls.js')
    res.json({
      controls: REGISTRY.map(r => ({ key: r.key, desc: r.desc, value: getControl(r.key) })),
      excludedChats: excludedChats(),
      newsExcludeWords: newsExcludeWords(),
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/controls', auth, async (req, res) => {
  try {
    const { key, value } = req.body || {}
    const { REGISTRY, setControl, getControl } = await import('../config/controls.js')
    if (!REGISTRY.find(r => r.key === key)) return res.status(400).json({ error: 'unknown control' })
    setControl(key, !!value)
    res.json({ key, value: getControl(key) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Personas: the app's persona picker + custom-builder + download drive these ──
app.get('/personas', auth, async (req, res) => {
  try {
    const { loadPersonas, getActivePersonaId, TRAIT_OPTIONS } = await import('../config/personas.js')
    const all = loadPersonas()
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null
    res.json({
      active: getActivePersonaId(deviceId),    // this device's persona (or the global default)
      globalActive: getActivePersonaId(),
      personas: Object.values(all).map(p => ({
        id: p.id, name: p.name, description: p.description, builtin: !!p.builtin,
        honorific: p.honorific, formality: p.formality, wit: p.wit, verbosity: p.verbosity, register: p.register, adaptive: !!p.adaptive,
      })),
      traitOptions: TRAIT_OPTIONS,   // the custom-builder's dropdowns
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/personas/active', auth, async (req, res) => {
  try {
    const { setActivePersona } = await import('../config/personas.js')
    // deviceId present → set THIS device's persona; absent → the global default.
    const r = setActivePersona(String(req.body?.id || ''), req.body?.deviceId ? String(req.body.deviceId) : null)
    res.status(r.ok ? 200 : 400).json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// Create/overwrite a custom persona (the builder), or import a downloaded persona JSON.
app.post('/personas', auth, async (req, res) => {
  try {
    const { saveCustomPersona } = await import('../config/personas.js')
    const r = saveCustomPersona(req.body || {})
    res.status(r.ok ? 200 : 400).json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.delete('/personas/:id', auth, async (req, res) => {
  try {
    const { deleteCustomPersona } = await import('../config/personas.js')
    const r = deleteCustomPersona(req.params.id)
    res.status(r.ok ? 200 : 400).json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Trust ledger: "what Junior did today & why" (drives the app's Ledger screen) ──
app.get('/trust-ledger', auth, async (req, res) => {
  try {
    const { buildTrustLedger } = await import('./trustLedger.js')
    res.json(buildTrustLedger({ limit: req.query.limit ? Number(req.query.limit) : 40 }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Stocks: proxies the local tradebot API into one phone payload (drives the Stocks screen) ──
app.get('/stocks', auth, async (req, res) => {
  try {
    const { buildStocks } = await import('../stocks.js')
    res.json(await buildStocks(req.query.system || 'longterm', req.query.symbol || null))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Kill switch (halt/resume) — the one real trading control. Forwards to the tradebot.
app.post('/stocks/halt', auth, async (req, res) => {
  try {
    const { haltTradebot } = await import('../stocks.js')
    res.json(await haltTradebot())
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.post('/stocks/resume', auth, async (req, res) => {
  try {
    const { resumeTradebot } = await import('../stocks.js')
    res.json(await resumeTradebot())
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Place a PAPER order ({symbol, side:"BUY"|"SELL", qty}). Real trading stays server-locked in the
// tradebot; this only ever routes to the paper broker (returns FILLED / REJECTED with a reason).
app.post('/stocks/order', auth, async (req, res) => {
  try {
    const { placeOrder } = await import('../stocks.js')
    const { symbol, side, qty } = req.body || {}
    if (!symbol || !side || !qty) return res.status(400).json({ ok: false, error: 'symbol, side, qty required' })
    res.json(await placeOrder({ symbol, side, qty }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Today's schedule: today's macOS Calendar events (cached; drives the Today screen) ──
app.get('/today/schedule', auth, async (req, res) => {
  try {
    const { todaySchedule } = await import('./todaySchedule.js')
    res.json({ schedule: todaySchedule() })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Omni-search: one query across memory + timeline + chat + music, on-device ──
app.get('/omni-search', auth, async (req, res) => {
  try {
    const { omniSearch } = await import('./omniSearch.js')
    res.json(omniSearch(String(req.query.q || ''), { limit: req.query.limit ? Number(req.query.limit) : 12 }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.put('/memory-browser/:key', auth, async (req, res) => {
  try {
    const key = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    if (!key) return res.status(400).json({ error: 'Invalid key' })
    const fpath = path.join(MEMORY_DIR, `${key}.json`)
    // Only allow overwriting existing files
    const files = await fs.readdir(MEMORY_DIR).catch(() => [])
    if (!files.includes(`${key}.json`)) return res.status(403).json({ error: 'Cannot create new memory files via API' })
    await fs.writeFile(fpath, JSON.stringify(req.body, null, 2))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.delete('/memory-browser/:key/:field', auth, async (req, res) => {
  try {
    const key   = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const field = req.params.field
    const fpath = path.join(MEMORY_DIR, `${key}.json`)
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8'))
    delete data[field]
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.put('/memory-browser/:key/:field', auth, async (req, res) => {
  const { key, field } = req.params
  const { value, subField } = req.body
  const filePath = path.join(MEMORY_DIR, `${key}.json`)
  try {
    const data = JSON.parse(await fs.readFile(filePath, 'utf-8').catch(() => '{}'))
    const existing = data[field]
    if (subField) {
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        data[field] = { ...existing, [subField]: value, last_updated: new Date().toISOString().slice(0,19).replace('T',' ') }
      }
    } else {
      // Always replace the field directly with whatever the user typed
      data[field] = value
    }
    await fs.writeFile(filePath, JSON.stringify(data, null, 2))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Profile (synthesised view of how Junior sees the user) ────────────────────

app.get('/profile', auth, async (req, res) => {
  try {
    const readJson = async (filePath) => {
      try { return JSON.parse(await fs.readFile(filePath, 'utf-8')) } catch { return {} }
    }
    const [personal, people, preferences, behaviour, schedule, goals, behavModel, healthSummary] = await Promise.all([
      readJson(path.join(MEMORY_DIR, 'personal.json')),
      readJson(path.join(MEMORY_DIR, 'people.json')),
      readJson(path.join(MEMORY_DIR, 'preferences.json')),
      readJson(path.join(MEMORY_DIR, 'behaviour.json')),
      readJson(path.join(MEMORY_DIR, 'schedule.json')),
      readJson(path.join(MEMORY_DIR, 'goals.json')),
      readJson(FILES.BEHAVIORAL_MODEL),
      readJson(FILES.HEALTH_SUMMARY),
    ])

    const extract = (obj, key) => {
      const v = obj[key]
      if (!v) return null
      if (typeof v === 'string') return v
      if (typeof v === 'object') {
        const skip = new Set(['last_updated','source','confidence','updatedAt','ttl_days','expires_at'])
        const vals = Object.entries(v).filter(([k]) => !skip.has(k)).map(([, val]) => val)
        return vals.length === 1 ? String(vals[0]) : (v.value ?? v.city ?? v.field_of_study ?? String(vals[0]) ?? null)
      }
      return null
    }

    // Identity
    const identity = {
      location:    extract(personal, 'location') || null,
      education:   extract(personal, 'education') || null,
      employer:    extract(personal, 'employer') || null,
    }

    // Work patterns from behavioral model
    const w = behavModel?.work || {}
    const work = {
      peakHours:       w.peakFocusHours?.length ? w.peakFocusHours : null,
      windowStart:     w.typicalStartTime || null,
      windowEnd:       w.typicalEndTime || null,
      avgSessionMins:  w.avgSessionLengthMinutes || null,
      productiveApps:  w.productiveApps || [],
      distractionNote: w.distractionPattern || null,
      dataQuality:     behavModel?.dataQuality || null,
    }

    // Sleep
    const s = behavModel?.sleep || {}
    const slp = schedule?.sleep || {}
    const sleep = {
      note:      slp.note || null,
      sleepTime: s.typicalSleepTime || slp.typical_sleep_time || null,
      wakeTime:  s.typicalWakeTime || null,
      avgHours:  s.avgDurationMinutes ? Math.round(s.avgDurationMinutes / 6) / 10 : null,
    }

    // Taste
    const m = behavModel?.music || {}
    const taste = {
      food:       preferences.food?.value || null,
      sport:      preferences.hobbies?.sports || null,
      movies:     preferences.movie?.value || null,
      musicGenre: preferences.music?.genre || null,
      topArtists: m.topArtists?.slice(0, 5) || [],
      moodByTime: {
        morning:   m.morningGenre || null,
        afternoon: m.afternoonGenre || null,
        evening:   m.eveningGenre || null,
        night:     m.nightGenre || null,
      },
      avgSongsPerDay: m.avgSongsPerDay || null,
    }

    // Health baseline — prefer behavioral_model, fall back to health_summary.json
    const h  = behavModel?.health || {}
    const hs = healthSummary || {}
    const health = {
      avgRestingHR:    h.avgRestingHR       || hs.allTimeAvgRestingHR || null,
      avgHRV:          h.avgHRV             || hs.allTimeAvgHRV       || null,
      avgSteps:        h.avgDailySteps      || hs.allTimeAvgSteps     || null,
      mostCommonWorkout: h.mostCommonWorkout || hs.mostCommonWorkout   || null,
      daysTracked:     h.totalDaysTracked   || hs.totalDays           || null,
    }

    // Goals
    const goalsList = []
    if (goals.career?.target_salary) goalsList.push({ label: 'Target salary', value: goals.career.target_salary })

    // Skip meta keys when exposing raw fields
    const SKIP_PERSON_KEYS = new Set(['source','confidence','first_seen','last_seen','last_updated',
      'last_tone','platform','chat_sources','display_name','name','recent_topics',
      'relationship_strength','tags','phone','reminders','pinned','notes_pad'])

    // People — sorted by recency, with full raw field data
    const peopleList = Object.entries(people)
      .filter(([k]) => !k.startsWith('_'))
      .map(([key, p]) => {
        // Build raw fields: everything that isn't system metadata
        const rawFields = {}
        for (const [k, v] of Object.entries(p)) {
          if (!SKIP_PERSON_KEYS.has(k)) rawFields[k] = v
        }
        return {
          key,
          name:               p.name || p.display_name || (key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ')),
          relation:           p.relation || (p.works_at ? `Works at ${p.works_at}` : null),
          communicationStyle: p.communication_style || null,
          howAddressed:       p.how_addressed || null,
          note:               p.note || p.description || null,
          context:            p.context || null,
          commonTopics:       p.common_topics || [],
          lastSeen:           p.last_seen || p.last_updated || null,
          lastTone:           p.last_tone || null,
          platform:           p.platform || p.chat_sources?.[0] || null,
          lastTopic:          (p.recent_topics || []).filter(Boolean).slice(-1)[0]?.slice(0, 200) || null,
          relationshipStrength: p.relationship_strength || null,
          tags:               Array.isArray(p.tags) ? p.tags : (p.tags ? [p.tags] : []),
          phone:              p.phone || null,
          reminders:          Array.isArray(p.reminders) ? p.reminders : [],
          pinned:             p.pinned === true,
          notesPad:           Array.isArray(p.notes_pad) ? p.notes_pad : [],
          rawFields,
        }
      })
      // Pinned people first, then by recency
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return (b.lastSeen || '') > (a.lastSeen || '') ? 1 : -1
      })

    res.json({ identity, work, sleep, taste, health, goals: goalsList, people: peopleList })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Field path → {file, key, sub} for direct writes
const PROFILE_FIELD_MAP = {
  'identity.location':   { file: 'personal',     key: 'location',   sub: 'city' },
  'identity.education':  { file: 'personal',     key: 'education',  sub: 'field_of_study' },
  'identity.employer':   { file: 'personal',     key: 'employer',   sub: 'value' },
  'sleep.note':          { file: 'schedule',     key: 'sleep',      sub: 'note' },
  'sleep.sleepTime':     { file: 'schedule',     key: 'sleep',      sub: 'typical_sleep_time' },
  'taste.food':          { file: 'preferences',  key: 'food',       sub: 'value' },
  'taste.movies':        { file: 'preferences',  key: 'movie',      sub: 'value' },
  'taste.musicGenre':    { file: 'preferences',  key: 'music',      sub: 'genre' },
  'goals.targetSalary':  { file: 'goals',        key: 'career',     sub: 'target_salary' },
}

// ── Direct profile field edit (write straight to JSON, no LLM) ────────────────

app.put('/profile/field', auth, async (req, res) => {
  try {
    const { path: fieldPath, value, personKey, personField } = req.body
    if (!value && value !== '') return res.status(400).json({ error: 'value required' })

    // People editing: section=people, key=personKey, field=personField
    if (personKey && personField) {
      const fpath = path.join(MEMORY_DIR, 'people.json')
      const data = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
      if (!data[personKey]) return res.status(404).json({ error: 'Person not found' })
      // tags field: store as array, accept comma-separated string or array
      let coercedValue = value
      if (personField === 'tags') {
        coercedValue = typeof value === 'string'
          ? value.split(',').map(t => t.trim()).filter(Boolean)
          : (Array.isArray(value) ? value : [])
      }
      data[personKey] = { ...data[personKey], [personField]: coercedValue, last_updated: new Date().toISOString().slice(0,10) }
      await fs.writeFile(fpath, JSON.stringify(data, null, 2))
      return res.json({ ok: true })
    }

    const mapping = PROFILE_FIELD_MAP[fieldPath]
    if (!mapping) return res.status(400).json({ error: `Unknown field path: ${fieldPath}` })
    const fpath = path.join(MEMORY_DIR, `${mapping.file}.json`)
    const data = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    const existing = data[mapping.key] ?? {}
    data[mapping.key] = typeof existing === 'object' && !Array.isArray(existing)
      ? { ...existing, [mapping.sub]: value, last_updated: new Date().toISOString().slice(0,10) }
      : value
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Delete a profile field ─────────────────────────────────────────────────────

app.delete('/profile/field', auth, async (req, res) => {
  try {
    const { path: fieldPath, personKey, personField } = req.body
    if (personKey && personField) {
      const fpath = path.join(MEMORY_DIR, 'people.json')
      const data = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
      if (data[personKey]) {
        delete data[personKey][personField]
        await fs.writeFile(fpath, JSON.stringify(data, null, 2))
      }
      return res.json({ ok: true })
    }
    const mapping = PROFILE_FIELD_MAP[fieldPath]
    if (!mapping) return res.status(400).json({ error: `Unknown field path: ${fieldPath}` })
    const fpath = path.join(MEMORY_DIR, `${mapping.file}.json`)
    const data = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    const existing = data[mapping.key]
    if (typeof existing === 'object' && existing?.[mapping.sub] !== undefined) {
      delete data[mapping.key][mapping.sub]
    } else {
      delete data[mapping.key]
    }
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Person: delete entire entry ───────────────────────────────────────────────

app.delete('/profile/person/:key', auth, async (req, res) => {
  try {
    const key   = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    delete data[key]
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Person: LLM-extract fields from natural language ──────────────────────────

app.post('/profile/person/:key/llm', auth, async (req, res) => {
  try {
    const key  = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const { text } = req.body
    if (!text?.trim()) return res.status(400).json({ error: 'text required' })

    const { callLLM } = await import('../agent/callLLM.js')
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    const current = data[key] ?? {}

    // Strip system keys before sending to LLM
    const systemKeys = new Set(['source','confidence','first_seen','last_seen','last_updated','last_tone','platform','chat_sources','recent_topics','name','display_name'])
    const visibleCurrent = Object.fromEntries(Object.entries(current).filter(([k]) => !systemKeys.has(k)))

    const prompt = `Extract structured facts about a person from the user's description. Return ONLY valid JSON — no explanation, no markdown.

Current known data:
${JSON.stringify(visibleCurrent, null, 2)}

User says: "${text.trim()}"

Rules:
- Use snake_case keys (e.g. works_at, lives_in, relation, context, note, communication_style, how_addressed, common_topics, phone, education, upcoming_plans, nickname, personality, last_interaction)
- relationship_strength: one of "close_friend", "acquaintance", "family", "colleague" — infer from what the user says
- tags: array of short labels like ["college", "work", "family", "gym"] — infer from context
- phone: phone number string if mentioned
- reminders: array of strings like ["Follow up about job offer", "Check if trip is booked"] — only if user explicitly asks to be reminded
- common_topics and tags must be arrays of strings
- Merge with existing data — only include fields that were mentioned or clarified
- If the user corrects an existing field, update it
- Return ONLY the fields to add/update as a flat JSON object`

    const resp = await callLLM([{ role: 'user', content: prompt }], null, MODELS.GEMMA, 0.2)
    const raw = (resp.content || '').replace(/```json|```/g, '').trim()
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}')
    if (start === -1 || end === -1) return res.status(422).json({ error: 'LLM returned no JSON' })
    const extracted = JSON.parse(raw.slice(start, end + 1))

    data[key] = { ...current, ...extracted, last_updated: new Date().toISOString().slice(0, 10) }
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true, fields: extracted })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Person reminders ──────────────────────────────────────────────────────────

app.post('/profile/person/:key/reminder', auth, async (req, res) => {
  try {
    const key  = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const { text } = req.body
    if (!text?.trim()) return res.status(400).json({ error: 'text required' })
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    if (!data[key]) return res.status(404).json({ error: 'Person not found' })
    if (!Array.isArray(data[key].reminders)) data[key].reminders = []
    data[key].reminders.push(text.trim())
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true, reminders: data[key].reminders })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.delete('/profile/person/:key/reminder/:idx', auth, async (req, res) => {
  try {
    const key = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const idx = parseInt(req.params.idx, 10)
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    if (!data[key]?.reminders?.[idx] === undefined) return res.status(404).json({ error: 'Not found' })
    data[key].reminders.splice(idx, 1)
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true, reminders: data[key].reminders })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Person: create manually ───────────────────────────────────────────────────

app.post('/profile/person', auth, async (req, res) => {
  try {
    const { name, relation, phone } = req.body
    if (!name?.trim()) return res.status(400).json({ error: 'name required' })
    const key = name.trim().toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 20)
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    if (data[key]) return res.status(409).json({ error: `Key "${key}" already exists` })
    data[key] = {
      name: name.trim(),
      source: 'manual',
      first_seen: new Date().toISOString(),
      last_updated: new Date().toISOString().slice(0, 10),
      ...(relation ? { relation } : {}),
      ...(phone    ? { phone }    : {}),
    }
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true, key })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Person: merge two entries ─────────────────────────────────────────────────

app.post('/profile/person/:key/merge/:otherKey', auth, async (req, res) => {
  try {
    const key      = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const otherKey = req.params.otherKey.replace(/[^a-z0-9_-]/gi, '')
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    if (!data[key] || !data[otherKey]) return res.status(404).json({ error: 'One or both persons not found' })
    const primary   = data[key]
    const secondary = data[otherKey]
    // Merge: primary wins for scalar fields; arrays are concatenated and deduped
    const merged = { ...secondary, ...primary }
    for (const arrKey of ['recent_topics','tags','reminders','notes_pad','common_topics','chat_sources']) {
      const a = Array.isArray(primary[arrKey])   ? primary[arrKey]   : []
      const b = Array.isArray(secondary[arrKey]) ? secondary[arrKey] : []
      const combined = [...a, ...b.filter(v => !a.includes(v))]
      if (combined.length) merged[arrKey] = combined
    }
    merged.last_updated = new Date().toISOString().slice(0, 10)
    data[key] = merged
    delete data[otherKey]
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Person: notes pad ─────────────────────────────────────────────────────────

app.post('/profile/person/:key/note', auth, async (req, res) => {
  try {
    const key = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const { text } = req.body
    if (!text?.trim()) return res.status(400).json({ error: 'text required' })
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    if (!data[key]) return res.status(404).json({ error: 'Person not found' })
    if (!Array.isArray(data[key].notes_pad)) data[key].notes_pad = []
    data[key].notes_pad.unshift({ text: text.trim(), date: new Date().toISOString().slice(0, 10) })
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true, notesPad: data[key].notes_pad })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.delete('/profile/person/:key/note/:idx', auth, async (req, res) => {
  try {
    const key = req.params.key.replace(/[^a-z0-9_-]/gi, '')
    const idx = parseInt(req.params.idx, 10)
    const fpath = path.join(MEMORY_DIR, 'people.json')
    const data  = JSON.parse(await fs.readFile(fpath, 'utf-8').catch(() => '{}'))
    if (!data[key]?.notes_pad) return res.status(404).json({ error: 'Not found' })
    data[key].notes_pad.splice(idx, 1)
    await fs.writeFile(fpath, JSON.stringify(data, null, 2))
    res.json({ ok: true, notesPad: data[key].notes_pad })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Stats ─────────────────────────────────────────────────────────────────────

app.get('/stats', auth, async (req, res) => {
  try {
    const todayStart = new Date(); todayStart.setHours(0,0,0,0)
    const weekStart  = new Date(Date.now() - 7 * 86400000)
    const cutoffToday = todayStart.getTime()
    const cutoffWeek  = weekStart.getTime()

    // Focus events for app usage today
    const focusRaw = await fs.readFile(FILES.FOCUS_EVENTS, 'utf-8').catch(() => '')
    const focusToday = focusRaw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() >= cutoffToday && e.event === 'focus_change')

    // App usage minutes today
    const appDuration = {}
    for (let i = 0; i < focusToday.length; i++) {
      const e = focusToday[i]
      const next = focusToday[i+1]
      const dur = next ? Math.min((new Date(next.ts) - new Date(e.ts)) / 60000, 5) : 1
      appDuration[e.app] = (appDuration[e.app] ?? 0) + dur
    }
    const topApps = Object.entries(appDuration)
      .filter(([app]) => !SYSTEM_APPS.has(app.toLowerCase()))
      .sort((a,b) => b[1]-a[1]).slice(0,8).map(([app, mins]) => ({ app, mins: Math.round(mins) }))

    // Category breakdown today
    const catDuration = {}
    for (const [app, mins] of Object.entries(appDuration)) {
      const cat = classifyApp(app, focusToday.find(e => e.app === app)?.bundleId ?? '')
      catDuration[cat] = (catDuration[cat] ?? 0) + mins
    }

    // Music: top artists today from nowplaying
    const npRaw = await fs.readFile(FILES.NOWPLAYING_EVENTS, 'utf-8').catch(() => '')
    const npToday = npRaw.trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() >= cutoffToday && e.title)
    const artistCount = {}
    for (const e of npToday) {
      if (e.artist) artistCount[e.artist] = (artistCount[e.artist] ?? 0) + 1
    }
    const topArtists = Object.entries(artistCount).sort((a,b) => b[1]-a[1]).slice(0,5).map(([artist, plays]) => ({ artist, plays }))

    // Activity summary
    const activity = await fs.readFile(FILES.CURRENT_ACTIVITY, 'utf-8').then(JSON.parse).catch(() => ({}))
    const health   = await fs.readFile(FILES.HEALTH_SUMMARY,   'utf-8').then(JSON.parse).catch(() => ({}))

    res.json({
      today: {
        deepWorkMinutes: activity.today?.deepWorkMinutes ?? 0,
        productivityScore: activity.today?.productivityScore ?? null,
        topApps,
        categories: catDuration,
        trackCount: new Set(npToday.filter(e => e.isPlaying).map(e => `${e.title}__${e.artist}`)).size,
        topArtists,
      },
      health: {
        heartRate:      health.heartRate ?? null,
        hrv:            health.hrv ?? null,
        steps:          health.steps ?? null,
        activeCalories: health.activeCalories ?? null,
        writtenAt:      health.writtenAt ?? null,
      }
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── iPhone native app sensor push ────────────────────────────────────────────
// POST /iphone/sensor — receives health + location + battery from native iOS app
// Replaces the old Shortcuts+iCloud path. Writes to current_activity.json and
// health_snapshot.json so icloudWatcher / stateSynthesizer pick it up immediately.

app.post('/iphone/sensor', auth, async (req, res) => {
  try {
    const { health, location, battery, sampledAt, storage, nowPlaying, workouts } = req.body || {}
    const deviceId   = req.body.device_id || req.body.device || req.body.sourceDevice || req.body.deviceId || 'iphone_unknown'
    const deviceRole = req.body.role || 'unknown'
    const heartbeat  = !!req.body.heartbeat
    const now = new Date().toISOString()

    // Read once, write once — avoid race condition on context.health vs context.iphone
    let activity
    try { activity = JSON.parse(await fs.readFile(FILES.CURRENT_ACTIVITY, 'utf-8')) } catch { activity = {} }
    activity.context = activity.context ?? {}

    if (health) {
      // Per-field merge: only overwrite a field when the incoming value is non-null.
      // Payload with only steps (Watch off) must not clobber stored HR/HRV from when Watch was worn.
      // _fieldAt[field] = timestamp when that field last arrived non-null.
      const HEALTH_FIELDS = ['heartRate', 'restingHR', 'hrv', 'steps', 'activeCalories', 'bloodOxygen']
      const existing = activity.context.health ?? {}
      const fieldAt  = { ...(existing._fieldAt ?? {}) }
      const sampleTs = sampledAt ?? now
      const snap     = { ...existing, writtenAt: sampleTs }

      for (const field of HEALTH_FIELDS) {
        const incoming = health[field]
        if (incoming != null) {
          snap[field] = incoming
          // Prefer the real HealthKit endDate sent by iOS (field_at) over the push timestamp
          fieldAt[field] = health[`${field}_at`] ?? sampleTs
        }
        // null/absent → keep existing[field] and existing fieldAt[field] unchanged
      }
      // Sleep data (non-quantity type — store as nested object)
      if (health.sleep && typeof health.sleep === 'object') {
        snap.sleep = health.sleep
        fieldAt.sleep = health.sleep?.endTime ?? sampleTs
      }
      snap._fieldAt = fieldAt

      activity.context.health = snap
      // ATOMIC write (temp + rename): sensor posts arrive rapidly and concurrent fs.writeFile calls
      // were interleaving → a shorter write left stale trailing bytes → corrupt JSON → the reasoner
      // silently read {} and lost all health awareness. Rename is atomic, so a reader never sees a
      // half-written or mixed file, and the last writer wins cleanly.
      {
        const dst = path.join(JUNIOR_HOME, 'health_snapshot.json')
        const tmp = `${dst}.${process.pid}.tmp`
        await fs.writeFile(tmp, JSON.stringify(snap, null, 2))
        await fs.rename(tmp, dst)
      }

      // Unify: call updateHealth so current_state.json reflects live sensor data.
      // Previously only the dead icloudWatcher path called this.
      try {
        const { updateHealth } = await import('../state/currentState.js')
        updateHealth(snap)
      } catch {}

      // Aggregate into the DAILY history (health_history.json) that the Mac app + habit system read.
      // Previously only the dead icloudWatcher wrote this, so the app showed "no health data" even
      // while live pushes arrived. Upsert today's entry: latest HR/HRV/restingHR, max steps, sleep.
      try {
        const HH_FILE = path.join(JUNIOR_HOME, 'health_history.json')
        let hist = {}
        try { hist = JSON.parse(await fs.readFile(HH_FILE, 'utf-8')) } catch {}
        const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
        const d = hist[day] ?? {}
        if (snap.heartRate != null)     d.avgHR = snap.heartRate
        if (snap.restingHR != null)     d.restingHR = snap.restingHR
        if (snap.hrv != null)           d.hrv = snap.hrv
        if (snap.steps != null)         d.steps = Math.max(d.steps ?? 0, snap.steps)   // steps accumulate over the day
        if (snap.activeCalories != null) d.activeCalories = Math.max(d.activeCalories ?? 0, snap.activeCalories)
        if (snap.bloodOxygen != null)   d.bloodOxygen = snap.bloodOxygen
        // SLEEP is keyed by its own WAKE-DAY (the local day the main session ends). A live push at, say,
        // 1 AM reports LAST night, whose wake-day is yesterday — NOT the server's calendar "today". Writing
        // it to hist[wakeDay] keeps the live snapshot on the same row the backfill heals, so they never
        // fight and yesterday's sleep never lands on today's row. INVARIANT: sleepMinutes === sum(sessions).
        const sumSessions = (ss) => Array.isArray(ss) ? Math.round(ss.reduce((s, x) => s + (Number(x.minutes) || 0), 0)) : null
        if (snap.sleep && typeof snap.sleep === 'object') {
          const sleepDay = (typeof snap.sleep.wakeDay === 'string' && snap.sleep.wakeDay) || day
          const sd = (sleepDay === day) ? d : (hist[sleepDay] ?? {})   // when it's today, write onto d itself
          const liveHasSessions = Array.isArray(snap.sleep.sessions) && snap.sleep.sessions.length
          if (liveHasSessions) {
            sd.sleepSessions = snap.sleep.sessions
            sd.sleepCount    = snap.sleep.sessionCount ?? snap.sleep.sessions.length
            sd.sleepMinutes  = sumSessions(snap.sleep.sessions)
          } else if (Array.isArray(sd.sleepSessions) && sd.sleepSessions.length) {
            sd.sleepMinutes  = sumSessions(sd.sleepSessions)          // session truth wins over a bare live sum
          } else if (snap.sleep.asleepMinutes != null) {
            sd.sleepMinutes  = snap.sleep.asleepMinutes
          }
          // Only move the headline window when this push actually carries sessions (don't let a bare push
          // stamp a wrong start/end over healed session data).
          if (liveHasSessions || sd.sleepStart == null) {
            if (snap.sleep.startTime) sd.sleepStart = snap.sleep.startTime
            if (snap.sleep.endTime)   sd.sleepEnd   = snap.sleep.endTime
          }
          if (snap.sleep.source)     sd.sleepSource     = snap.sleep.source
          if (snap.sleep.confidence) sd.sleepConfidence = snap.sleep.confidence
          if (typeof snap.sleep.measured === 'boolean') sd.sleepMeasured = snap.sleep.measured
          if (sleepDay !== day) { sd.updatedAt = new Date().toISOString(); hist[sleepDay] = sd }
        }
        d.updatedAt = new Date().toISOString()
        hist[day] = d

        // SLEEP BACKFILL — last 14 nights from HealthKit once a day, session-aware = source of truth for past
        // nights: OVERWRITE to heal old merged data. Each night written to its own wake-day (n.date).
        if (Array.isArray(health.sleepHistory)) {
          for (const n of health.sleepHistory.slice(0, 31)) {
            if (!n?.date || n.asleepMinutes == null) continue
            const e = hist[n.date] ?? {}
            const hasSessions    = Array.isArray(n.sessions) && n.sessions.length
            const rowHasSessions = Array.isArray(e.sleepSessions) && e.sleepSessions.length
            if (!hasSessions && rowHasSessions) {
              // Bare (older-build) backfill entry, but this row already holds real per-session data →
              // keep session truth; a plain asleepMinutes must not clobber it (mirrors the live-path defense).
              e.sleepMinutes = sumSessions(e.sleepSessions)
              e.updatedAt = new Date().toISOString()
              hist[n.date] = e
            } else if (e.sleepMinutes == null || hasSessions || !rowHasSessions) {
              e.sleepMinutes = hasSessions ? sumSessions(n.sessions) : n.asleepMinutes
              if (n.startTime) e.sleepStart = n.startTime
              if (n.endTime)   e.sleepEnd   = n.endTime
              if (hasSessions)            e.sleepSessions = n.sessions      // [{start,end,minutes}] real per-session
              if (n.sessionCount != null) e.sleepCount    = n.sessionCount
              if (n.source)     e.sleepSource     = n.source
              if (n.confidence) e.sleepConfidence = n.confidence
              if (typeof n.measured === 'boolean') e.sleepMeasured = n.measured
              e.updatedAt = new Date().toISOString()
              hist[n.date] = e
            }
          }
        }
        await fs.writeFile(HH_FILE, JSON.stringify(hist, null, 2))
      } catch {}
    }

    // WORKOUTS — the phone sends recent HealthKit workouts; merge into workouts.json
    // (id-keyed, newest first, cap 40) so the workout card/answer has real sessions.
    if (Array.isArray(workouts) && workouts.length) {
      try {
        const WK_FILE = path.join(JUNIOR_HOME, 'workouts.json')
        let existing = []
        try { existing = JSON.parse(await fs.readFile(WK_FILE, 'utf-8')) } catch {}
        const byId = new Map(existing.map(w => [w.id || w.start, w]))
        for (const w of workouts) {
          const id = w.id || w.start
          if (!id) continue
          byId.set(id, { id, type: w.type, start: w.start, durationMinutes: w.durationMinutes,
                         calories: w.calories, distanceKm: w.distanceKm, avgHR: w.avgHR })
        }
        const merged = [...byId.values()].sort((a, b) => new Date(b.start) - new Date(a.start)).slice(0, 40)
        await fs.writeFile(WK_FILE, JSON.stringify(merged, null, 2))
      } catch (e) { console.warn('[workouts]', e.message) }
    }

    // Device-keyed storage — supports multiple phones posting simultaneously.
    // Backward-compat: activity.context.iphone stays as alias for iphone_x / first portable.
    if (location || battery || heartbeat || storage || nowPlaying) {
      const sampleTs = sampledAt ?? now
      activity.context.devices = activity.context.devices ?? {}
      const existing = activity.context.devices[deviceId] ?? {}
      activity.context.devices[deviceId] = {
        role: deviceRole,
        location: location
          ? { lat: location.lat, lon: location.lon, area: location.area ?? null,
              district: location.district ?? null, available: true }
          : (existing.location ?? null),
        battery: battery
          ? { level: battery.level, charging: battery.charging ?? false, lowPower: battery.lowPower ?? false }
          : (existing.battery ?? null),
        // per-device system stats + local player, for the all-devices cards
        storage: storage
          ? { freeGB: storage.freeGB, totalGB: storage.totalGB ?? null }
          : (existing.storage ?? null),
        nowPlaying: nowPlaying
          ? { title: nowPlaying.title, artist: nowPlaying.artist ?? null, state: nowPlaying.state ?? 'playing', app: nowPlaying.app ?? 'Music' }
          : (existing.nowPlaying ?? null),
        lastSeen: sampleTs,
        lastHeartbeat: heartbeat ? sampleTs : (existing.lastHeartbeat ?? null),
        online: true,
      }

      // Mark any device whose last heartbeat (or lastSeen) is >1800s old as offline
      const nowMs = Date.now()
      for (const [id, dev] of Object.entries(activity.context.devices)) {
        if (id === deviceId) continue
        const ref = dev.lastHeartbeat ?? dev.lastSeen
        if (ref && (nowMs - new Date(ref).getTime()) > 1800000) {
          activity.context.devices[id] = { ...dev, online: false }
        }
      }

      // Keep legacy alias so existing readers (stateSynthesizer, systemPrompt) don't break
      activity.context.iphone = activity.context.devices['iphone_x']
        ?? Object.values(activity.context.devices).find(d => d.role === 'portable')
        ?? null
    }

    activity.updatedAt = now
    await fs.writeFile(FILES.CURRENT_ACTIVITY, JSON.stringify(activity, null, 2))

    // Keep device registry in sync — stamps reachable=true and lastSeen each check-in.
    upsertDevice(deviceId, { reachable: true, lastSeen: now })

    // Propagate freshest device location → world_state.json top-level location block
    if (location) {
      try {
        const { syncLocationFromDevices } = await import('../state/currentState.js')
        syncLocationFromDevices()
      } catch (e) { console.warn('[api] syncLocationFromDevices failed:', e.message) }
    }

    // Handle messages from X device (WhatsApp + iMessage via daemon)
    const messages = req.body.messages
    if (messages) {
      const waMessages = (messages.whatsapp && messages.whatsapp.length > 0)
        ? messages.whatsapp : null
      const smsMessages = (messages.imessage && messages.imessage.length > 0)
        ? messages.imessage : null

      if (waMessages) {
        console.log(`[api] X WhatsApp: ${waMessages.length} new messages`)
        const waLines = waMessages.map(m => JSON.stringify({
          source: 'whatsapp_x', ...m, receivedAt: now
        })).join('\n')
        fss.appendFileSync(path.join(JUNIOR_HOME, 'x_messages.jsonl'), waLines + '\n')
      }

      if (smsMessages) {
        console.log(`[api] X iMessage: ${smsMessages.length} new messages`)
        const smsLines = smsMessages.map(m => JSON.stringify({
          source: 'imessage_x', ...m, receivedAt: now
        })).join('\n')
        fss.appendFileSync(path.join(JUNIOR_HOME, 'x_messages.jsonl'), smsLines + '\n')
      }

      if (waMessages || smsMessages) {
        import('../messaging/index.js').then(({ runRealtimeReader }) => {
          runRealtimeReader().catch(e => console.warn('[messageReader]', e.message))
        })
      }
    }

    // Append raw event for debugging / future ML. deviceId + simulated are REQUIRED here: the battery
    // watcher scans this stream and used to take the newest battery reading from ANY device, hardcoding
    // name:"iPhone" — so the iOS SIMULATOR's permanent 0% masqueraded as the real phone and nagged
    // "iPhone at 0%. Plug in your iPhone." while the real phone was at 35%. Attributing every event lets
    // the watcher skip simulators and key its cooldown per real device.
    const isSim = /sim|simulator|emulator|fake|test/i.test(String(deviceId))
    const entry = { type: 'sensor', deviceId, simulated: isSim, health: health ?? null, location: location ?? null,
      battery: battery ?? null, sampledAt: sampledAt ?? now, ts: now }
    await fs.appendFile(path.join(JUNIOR_HOME, 'mobile_events.jsonl'), JSON.stringify(entry) + '\n')

    // Feed place-learning — this live stream is the ONLY GPS source now (legacy shortcut
    // pings are dead), and without this call known_places/location routine never learn.
    if (location) {
      import('../observer/mobileEvents.js')
        .then(m => m.ingestSensorLocation(entry))
        .catch(() => {})
    }

    console.log(`[api] POST /iphone/sensor [${deviceId}] — HR:${health?.heartRate ?? '?'} steps:${health?.steps ?? '?'} loc:${location?.area ?? '?'}${heartbeat ? ' heartbeat' : ''}`)
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── APNs token registration ───────────────────────────────────────────────────
// POST /iphone/apns-token — iPhone app sends its push token on launch
// Server stores it; proactiveEngine reads it to send push notifications.

const APNS_TOKEN_FILE = path.join(JUNIOR_HOME, 'apns_token.json')

app.post('/iphone/apns-token', auth, async (req, res) => {
  const { token, env, deviceId } = req.body || {}
  if (!token) return res.status(400).json({ error: 'token required' })
  // Keep a list of ALL devices' tokens (multi-phone), de-duped by token. Top-level token/env stays
  // pointed at the most recent registration for backward-compatible readers.
  let data = {}
  try { data = JSON.parse(await fs.readFile(APNS_TOKEN_FILE, 'utf-8')) } catch {}
  const tokens = Array.isArray(data.tokens)
    ? data.tokens
    : (data.token ? [{ token: data.token, env: data.env, deviceId: data.deviceId, updatedAt: data.updatedAt }] : [])
  const now = new Date().toISOString()
  const existing = tokens.find(t => t.token === token)
  if (existing) { existing.env = env ?? existing.env ?? 'production'; existing.deviceId = deviceId ?? existing.deviceId; existing.updatedAt = now }
  else tokens.push({ token, env: env ?? 'production', deviceId: deviceId ?? null, updatedAt: now })
  await fs.writeFile(APNS_TOKEN_FILE, JSON.stringify({ token, env: env ?? 'production', deviceId: deviceId ?? null, updatedAt: now, tokens }, null, 2))
  console.log(`[api] APNs token registered (${env ?? 'production'}${deviceId ? ', ' + deviceId : ''}) — ${tokens.length} device(s) total`)
  res.json({ ok: true, devices: tokens.length })
})

// GET /iphone/apns-token — internal use by proactiveEngine
app.get('/iphone/apns-token', auth, async (req, res) => {
  try { res.json(JSON.parse(await fs.readFile(APNS_TOKEN_FILE, 'utf-8'))) }
  catch { res.status(404).json({ error: 'no token' }) }
})

// GET /iphone/mac-wake-token — the phone caches the Mac EAR app's APNs token WHILE THE MAC IS AWAKE, so
// when the Mac is later asleep the phone can POST it to the relay's /wake-mac (over cellular, direct to
// Cloudflare) to poke the Mac awake. The token is stable across sleeps, so a cache-once is enough.
app.get('/iphone/mac-wake-token', auth, async (req, res) => {
  try {
    const d = JSON.parse(await fs.readFile(path.join(JUNIOR_HOME, 'mac_push_token.json'), 'utf-8'))
    if (!d?.token) return res.status(404).json({ error: 'mac ear not registered yet' })
    // production:false → sandbox, matching JuniorEar.entitlements aps-environment=development.
    res.json({ token: d.token, topic: d.bundleId || 'com.manvir.JuniorEar', production: false, updatedAt: d.updatedAt })
  } catch { res.status(404).json({ error: 'mac ear not registered yet' }) }
})

// ── Health ────────────────────────────────────────────────────────────────────
// Vocabulary for the phone's speech recognizers — Siri-style personalisation: Siri understands
// "Punjab To Sohna by Dulla" because iOS injects the user's music library + contacts into its
// recognizer. This gives Junior the same: his real artists, song titles and people, served to the
// phone which feeds them into BOTH engines (Whisper prompt + SFSpeech contextualStrings).
app.get('/voice/vocab', auth, async (req, res) => {
  try {
    const artists = [], songs = [], people = []
    const addArtist = (a) => {
      // Split collab credits ("Karan Aujla & Ikky") — recognizers want individual names.
      for (const part of String(a).split(/\s*[&,]\s*|\s+(?:feat|ft)\.?\s+/i)) {
        const name = part.trim()
        if (name && name.length > 1 && !artists.includes(name)) artists.push(name)
      }
    }
    const addSong = (t) => {
      const title = String(t).replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim()
      if (title && title.length > 2 && !/^E\d+\b/i.test(title) && !songs.includes(title)) songs.push(title)
    }
    try {
      const prof = JSON.parse(await fs.readFile(path.join(JUNIOR_DIR, 'music_profile.json'), 'utf-8'))
      for (const a of Object.keys(prof.artistAffinity || {})) addArtist(a)
      for (const s of prof.topSongs || []) { if (s?.title) addSong(s.title); if (s?.artist) addArtist(s.artist) }
    } catch {}
    try {
      const reg = JSON.parse(await fs.readFile(path.join(JUNIOR_DIR, 'song_registry.json'), 'utf-8'))
      const byPlays = (Array.isArray(reg) ? reg : [])
        .filter(s => s?.song)
        .sort((a, b) => (b.preference?.totalPlays || 0) - (a.preference?.totalPlays || 0))
      for (const s of byPlays) {
        addSong(s.song)
        if (s.artist) addArtist(s.artist)
        if (songs.length >= 150) break
      }
    } catch {}
    try {
      const ppl = JSON.parse(await fs.readFile(path.join(MEMORY_DIR, 'people.json'), 'utf-8'))
      for (const p of Object.values(ppl)) {
        const n = p?.name || p?.how_addressed
        if (n && !people.includes(n)) people.push(n)
      }
    } catch {}
    res.json({ artists: artists.slice(0, 120), songs: songs.slice(0, 150), people: people.slice(0, 40) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Voice training data collection ───────────────────────────────────────────
// The path to "train Junior on MY voice/accent/vocab": fine-tuning Whisper needs paired
// (audio, correct text) samples. Two feeders:
//   • scripted — the phone's Voice Training screen: he reads prompts we generate from HIS real
//     vocab; the prompt text IS the ground truth (highest-quality data).
//   • live — every normal voice command's clip + transcript, uploaded fire-and-forget.
// Same corpus retrains the JuniorWake model (the "Junior" prompts) later.
const SAMPLES_DIR = path.join(JUNIOR_DIR, 'voice_training')

app.post('/voice/sample', auth, upload.single('audio'), async (req, res) => {
  try { const { getControl } = await import('../config/controls.js'); if (!getControl('voice.sampleUpload')) return res.json({ ok: false, reason: 'disabled' }) } catch {}
  try {
    if (!req.file) return res.status(400).json({ error: 'no audio' })
    await fs.mkdir(SAMPLES_DIR, { recursive: true })
    const ts  = Date.now()
    const wav = path.join(SAMPLES_DIR, `${ts}.wav`)
    await fs.rename(req.file.path, wav)
    const entry = {
      ts,
      file: `${ts}.wav`,
      kind: String(req.body.kind || 'live'),            // scripted | live | wake | ambient
      prompt: String(req.body.prompt || ''),            // scripted ground-truth text (romanized)
      gurmukhi: String(req.body.gurmukhi || ''),        // native-script twin (Punjabi pair set)
      transcript: String(req.body.transcript || ''),    // what STT produced (live samples)
      source: String(req.body.source || ''),            // mac | groq | onDevice
      device: String(req.body.device || ''),
    }
    await fs.appendFile(path.join(SAMPLES_DIR, 'samples.jsonl'), JSON.stringify(entry) + '\n')
    const count = (await fs.readFile(path.join(SAMPLES_DIR, 'samples.jsonl'), 'utf-8')).trim().split('\n').length
    res.json({ ok: true, count })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Punjabi PAIR set (his idea, and the right one): proper Gurmukhi lines he reads natively +
// exact romanization as the training label. Both scripts stored per clip — perfect ground
// truth, no ad-hoc romanization guesses, no auto-label garbage. Romanization follows how HE
// actually types (kal, mainu, vaje, laga de, kinni...).
const PUNJABI_PAIRS = [
  // ── music (his artists) ──
  { g: 'ਜੂਨੀਅਰ, ਅਰਜਨ ਢਿੱਲੋਂ ਦਾ ਨਵਾਂ ਗਾਣਾ ਲਗਾ ਦੇ', r: 'Junior, Arjan Dhillon da navan gaana laga de' },
  { g: 'ਸਿੱਧੂ ਮੂਸੇ ਵਾਲੇ ਦੇ ਪੁਰਾਣੇ ਗਾਣੇ ਚਲਾ', r: 'Sidhu Moose Wale de purane gaane chala' },
  { g: 'ਜੂਨੀਅਰ, ਕਰਨ ਔਜਲੇ ਦਾ ਬੁਆਏਫ੍ਰੈਂਡ ਲਗਾ', r: 'Junior, Karan Aujle da Boyfriend laga' },
  { g: 'ਅਮਰਿੰਦਰ ਗਿੱਲ ਦੇ ਰੋਮਾਂਟਿਕ ਗਾਣੇ ਲਗਾ ਦੇ', r: 'Amrinder Gill de romantic gaane laga de' },
  { g: 'ਦੁੱਲਾ ਦਾ ਪੰਜਾਬ ਤੋਂ ਸੋਹਣਾ ਚਲਾ ਦੇ', r: 'Dulla da Punjab Toh Sohna chala de' },
  { g: 'ਇਹ ਗਾਣਾ ਬੰਦ ਕਰ, ਅਗਲਾ ਲਗਾ', r: 'eh gaana band kar, agla laga' },
  { g: 'ਪਿਛਲਾ ਗਾਣਾ ਦੁਬਾਰਾ ਲਗਾ ਦੇ ਯਾਰ', r: 'pichla gaana dubara laga de yaar' },
  { g: 'ਆਵਾਜ਼ ਥੋੜ੍ਹੀ ਵਧਾ ਦੇ ਜੂਨੀਅਰ', r: 'awaaz thodi vadha de Junior' },
  { g: 'ਆਵਾਜ਼ ਘਟਾ ਦੇ, ਬਹੁਤ ਉੱਚੀ ਆ', r: 'awaaz ghata de, bahut uchi aa' },
  { g: 'ਕੋਈ ਵਧੀਆ ਜਿਹਾ ਗਾਣਾ ਲਗਾ ਅੱਜ ਦੇ ਮੂਡ ਦਾ', r: 'koi vadiya jeha gaana laga ajj de mood da' },
  { g: 'ਦਿਲਜੀਤ ਦਾ ਕੋਈ ਪੁਰਾਣਾ ਗਾਣਾ ਸੁਣਾ', r: 'Diljit da koi purana gaana suna' },
  { g: 'ਗਾਣਾ ਰੋਕ ਦੇ, ਫੋਨ ਆ ਰਿਹਾ', r: 'gaana rok de, phone aa reha' },
  // ── reminders & time ──
  { g: 'ਕੱਲ੍ਹ ਸਵੇਰੇ ਸੱਤ ਵਜੇ ਮੈਨੂੰ ਜਗਾ ਦੇਈਂ', r: 'kal savere satt vaje mainu jaga deen' },
  { g: 'ਸਾਢੇ ਨੌਂ ਵਜੇ ਕਲਾਸ ਹੈ, ਯਾਦ ਕਰਵਾ ਦੇਈਂ', r: 'saade nau vaje class hai, yaad karva deen' },
  { g: 'ਪੰਜ ਵਜੇ ਮੰਮੀ ਨੂੰ ਫੋਨ ਕਰਨਾ, ਭੁੱਲ ਨਾ ਜਾਵਾਂ', r: 'panj vaje mammi nu phone karna, bhull na javan' },
  { g: 'ਦਸ ਮਿੰਟ ਦਾ ਟਾਈਮਰ ਲਗਾ ਦੇ', r: 'das mint da timer laga de' },
  { g: 'ਪੌਣੇ ਚਾਰ ਵਜੇ ਮੀਟਿੰਗ ਹੈ ਮੇਰੀ', r: 'paune chaar vaje meeting hai meri' },
  { g: 'ਸਵਾ ਛੇ ਵਜੇ ਜਿਮ ਜਾਣਾ ਯਾਦ ਕਰਵਾਈਂ', r: 'sava chhe vaje gym jaana yaad karvayin' },
  { g: 'ਕਿੰਨੇ ਵੱਜੇ ਨੇ ਹੁਣ', r: 'kinne vajje ne hun' },
  { g: 'ਅੱਜ ਕਿਹੜਾ ਦਿਨ ਹੈ', r: 'ajj kehda din hai' },
  { g: 'ਐਤਵਾਰ ਨੂੰ ਪਿੰਡ ਜਾਣਾ, ਸ਼ਨੀਵਾਰ ਯਾਦ ਕਰਵਾ ਦੇਈਂ', r: 'aitvaar nu pind jaana, shanivaar yaad karva deen' },
  // ── weather / battery / system ──
  { g: 'ਅੱਜ ਮੌਸਮ ਕਿਹੋ ਜਿਹਾ ਰਹੇਗਾ', r: 'ajj mausam keho jeha rahega' },
  { g: 'ਕੱਲ੍ਹ ਮੀਂਹ ਪਵੇਗਾ ਕਿ ਨਹੀਂ', r: 'kal meenh pavega ki nahin' },
  { g: 'ਬੈਟਰੀ ਕਿੰਨੀ ਬਚੀ ਹੈ ਫੋਨ ਦੀ', r: 'battery kinni bachi hai phone di' },
  { g: 'ਲੈਪਟਾਪ ਦੀ ਬੈਟਰੀ ਵੀ ਦੱਸ ਦੇ', r: 'laptop di battery vi dass de' },
  { g: 'ਬ੍ਰਾਈਟਨੈੱਸ ਘਟਾ ਦੇ ਥੋੜ੍ਹੀ, ਅੱਖਾਂ ਦੁਖਦੀਆਂ', r: 'brightness ghata de thodi, akhaan dukhdiyan' },
  { g: 'ਵਾਈਫਾਈ ਬੰਦ ਕਰ ਦੇ ਜੂਨੀਅਰ', r: 'wifi band kar de Junior' },
  { g: 'ਡੂ ਨਾਟ ਡਿਸਟਰਬ ਲਗਾ ਦੇ ਰਾਤ ਨੌਂ ਵਜੇ ਤੱਕ', r: 'do not disturb laga de raat nau vaje tak' },
  // ── messages & people ──
  { g: 'ਹਰਮੰਦਰ ਭਾਜੀ ਨੂੰ ਮੈਸੇਜ ਕਰ ਕਿ ਮੈਂ ਲੇਟ ਆਵਾਂਗਾ', r: 'Harmander bhaji nu message kar ki main late aavanga' },
  { g: 'ਮਨਜੋਤ ਨੂੰ ਪੁੱਛ ਕੱਲ੍ਹ ਫ੍ਰੀ ਹੈ ਕਿ ਨਹੀਂ', r: 'Manjot nu puchh kal free hai ki nahin' },
  { g: 'ਕਰਮ ਨੂੰ ਵਟਸਐਪ ਕਰ ਦੇ ਕਿ ਕੰਮ ਹੋ ਗਿਆ', r: 'Karam nu WhatsApp kar de ki kamm ho gaya' },
  { g: 'ਮੰਮੀ ਦਾ ਕੋਈ ਮੈਸੇਜ ਆਇਆ ਅੱਜ', r: 'mammi da koi message aaya ajj' },
  { g: 'ਮੇਰੀ ਲੋਕੇਸ਼ਨ ਭੇਜ ਦੇ ਕਰਮ ਨੂੰ', r: 'meri location bhej de Karam nu' },
  // ── health / day / questions ──
  { g: 'ਅੱਜ ਮੈਂ ਕਿੰਨੇ ਕਦਮ ਤੁਰਿਆ', r: 'ajj main kinne kadam turya' },
  { g: 'ਰਾਤ ਨੀਂਦ ਕਿਹੋ ਜਿਹੀ ਆਈ ਮੇਰੀ', r: 'raat neend keho jehi aayi meri' },
  { g: 'ਮੇਰਾ ਹਾਰਟ ਰੇਟ ਕੀ ਚੱਲ ਰਿਹਾ ਹੁਣ', r: 'mera heart rate ki chall reha hun' },
  { g: 'ਅੱਜ ਦਾ ਦਿਨ ਕਿਵੇਂ ਰਿਹਾ ਮੇਰਾ, ਦੱਸ ਜ਼ਰਾ', r: 'ajj da din kiven reha mera, dass zara' },
  { g: 'ਇਸ ਹਫ਼ਤੇ ਮੈਂ ਕਿੰਨਾ ਕੰਮ ਕੀਤਾ', r: 'es hafte main kinna kamm keeta' },
  { g: 'ਮੇਰਾ ਅਗਲਾ ਇਵੈਂਟ ਕਿਹੜਾ ਹੈ', r: 'mera agla event kehda hai' },
  { g: 'ਅੱਜ ਦੀਆਂ ਖ਼ਬਰਾਂ ਦੱਸ, ਟੈੱਕ ਵਾਲੀਆਂ ਖ਼ਾਸ ਕਰਕੇ', r: 'ajj diyan khabran dass, tech waliyan khaas karke' },
  // ── tasks / research / shopping ──
  { g: 'ਬੰਗਲੌਰ ਵਿੱਚ ਏਆਈ ਇੰਜੀਨੀਅਰ ਦੀਆਂ ਨੌਕਰੀਆਂ ਲੱਭ', r: 'Bangalore vich AI engineer diyan naukriyan labh' },
  { g: 'ਐਮਾਜ਼ੌਨ ਤੋਂ ਇੱਕ ਚਾਰਜਰ ਆਰਡਰ ਕਰਨਾ ਮੈਂ', r: 'Amazon ton ikk charger order karna main' },
  { g: 'ਇਸ ਕੰਪਨੀ ਬਾਰੇ ਰਿਸਰਚ ਕਰਕੇ ਦੱਸ ਮੈਨੂੰ', r: 'es company bare research karke dass mainu' },
  { g: 'ਕੋਈ ਵਧੀਆ ਵੈੱਜ ਰੈਸਟੋਰੈਂਟ ਲੱਭ ਨੇੜੇ ਜਿਹੇ', r: 'koi vadiya veg restaurant labh nede jehe' },
  { g: 'ਬਿਟਕੌਇਨ ਦਾ ਰੇਟ ਕੀ ਚੱਲ ਰਿਹਾ ਅੱਜਕੱਲ੍ਹ', r: 'bitcoin da rate ki chall reha ajjkal' },
  { g: 'ਡਾਲਰ ਦਾ ਰੇਟ ਦੱਸ ਰੁਪਏ ਵਿੱਚ', r: 'dollar da rate dass rupaye vich' },
  // ── natural conversation ──
  { g: 'ਯਾਰ ਅੱਜ ਥੱਕ ਗਿਆ ਮੈਂ ਬਹੁਤ', r: 'yaar ajj thakk gaya main bahut' },
  { g: 'ਚੱਲ ਕੋਈ ਗੱਲ ਨਹੀਂ, ਕੱਲ੍ਹ ਦੇਖਾਂਗੇ', r: 'chal koi gall nahin, kal dekhange' },
  { g: 'ਤੂੰ ਦੱਸ ਜੂਨੀਅਰ, ਕੀ ਕਰੀਏ ਹੁਣ', r: 'tu dass Junior, ki kariye hun' },
  { g: 'ਇਹ ਕੰਮ ਨਹੀਂ ਹੋਇਆ ਹਾਲੇ, ਦੁਬਾਰਾ ਕਰ', r: 'eh kamm nahin hoya hale, dubara kar' },
  { g: 'ਬਹੁਤ ਵਧੀਆ, ਇਹੀ ਚਾਹੀਦਾ ਸੀ ਮੈਨੂੰ', r: 'bahut vadiya, ehi chahida si mainu' },
  { g: 'ਨਹੀਂ ਯਾਰ, ਇਹ ਗਲਤ ਹੈ, ਠੀਕ ਕਰ ਇਹਨੂੰ', r: 'nahin yaar, eh galat hai, theek kar ehnu' },
  { g: 'ਮੇਰਾ ਨਾਮ ਕੀ ਹੈ ਦੱਸ ਜ਼ਰਾ', r: 'mera naam ki hai dass zara' },
  { g: 'ਮੈਂ ਕੌਣ ਹਾਂ ਤੇ ਕਿੱਥੇ ਰਹਿੰਦਾ ਹਾਂ', r: 'main kaun haan te kithe rehnda haan' },
  { g: 'ਚੰਗਾ ਫਿਰ, ਗੁੱਡ ਨਾਈਟ ਜੂਨੀਅਰ', r: 'changa fir, good night Junior' },
]

// Phone learning backup — the taste/skip/context stores live in the app's UserDefaults and were
// silently WIPED by every reinstall, so Junior never accumulated taste. Phones mirror the blobs
// here on background and restore them on a fresh install. Tiny JSON files keyed by device+key.
const PHONE_BACKUP_DIR = path.join(JUNIOR_HOME, 'phone_backup')
const backupSafe = s => String(s).replace(/[^a-zA-Z0-9_-]/g, '_')
app.post('/phone/backup', auth, async (req, res) => {
  try {
    const { device, key, data } = req.body || {}
    if (!device || !key || data === undefined) return res.status(400).json({ error: 'device, key, data required' })
    await fs.mkdir(PHONE_BACKUP_DIR, { recursive: true })
    await fs.writeFile(path.join(PHONE_BACKUP_DIR, `${backupSafe(device)}__${backupSafe(key)}.json`),
                       JSON.stringify(data))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
app.get('/phone/backup', auth, async (req, res) => {
  try {
    const p = path.join(PHONE_BACKUP_DIR, `${backupSafe(req.query.device)}__${backupSafe(req.query.key)}.json`)
    res.json({ ok: true, data: JSON.parse(await fs.readFile(p, 'utf-8')) })
  } catch { res.json({ ok: false }) }
})

// Wake-word session: JuniorWake needs ACOUSTIC variety (distance, energy, background),
// not sentence variety — each line pairs what to say with how to say it. The two
// "Junior at the END" groups target the co-articulated 'de Junior' misses measured
// in the v4 held-out eval.
const WAKE_PROMPTS = [
  { say: 'Junior', how: 'Phone in hand — normal voice' },
  { say: 'Junior', how: 'Phone in hand — normal voice' },
  { say: 'Junior', how: 'Phone in hand — normal voice' },
  { say: 'hey Junior', how: 'Phone in hand — normal voice' },
  { say: 'hey Junior', how: 'Phone in hand — normal voice' },
  { say: 'Junior', how: 'Phone in hand — quiet, soft voice' },
  { say: 'Junior', how: 'Phone in hand — quiet, soft voice' },
  { say: 'hey Junior', how: 'Phone in hand — quiet, soft voice' },
  { say: 'Junior', how: 'Phone in hand — fast and lazy' },
  { say: 'Junior', how: 'Phone in hand — fast and lazy' },
  { say: 'Junior?', how: 'Phone in hand — like a question' },
  { say: 'Junior', how: 'About 1 metre away — normal voice' },
  { say: 'Junior', how: 'About 1 metre away — normal voice' },
  { say: 'Junior', how: 'About 1 metre away — normal voice' },
  { say: 'hey Junior', how: 'About 1 metre away — normal voice' },
  { say: 'hey Junior', how: 'About 1 metre away — normal voice' },
  { say: 'o Junior', how: 'About 1 metre away — casual' },
  { say: 'Junior', how: 'Across the room — call out LOUD' },
  { say: 'Junior', how: 'Across the room — call out LOUD' },
  { say: 'Junior', how: 'Across the room — call out LOUD' },
  { say: 'Junior', how: 'Across the room — call out LOUD' },
  { say: 'hey Junior', how: 'Across the room — call out LOUD' },
  { say: 'hey Junior', how: 'Across the room — call out LOUD' },
  { say: 'Junior', how: 'Across the room — normal voice, no shouting' },
  { say: 'Junior', how: 'Across the room — normal voice, no shouting' },
  { say: 'Junior', how: 'Play music on a speaker first — 1 metre, normal voice' },
  { say: 'Junior', how: 'Music still playing — 1 metre, normal voice' },
  { say: 'Junior', how: 'Music still playing — 1 metre, normal voice' },
  { say: 'hey Junior', how: 'Music still playing — 1 metre, normal voice' },
  { say: 'hey Junior', how: 'Music still playing — 1 metre, normal voice' },
  { say: 'Junior', how: 'Music still playing — across the room, call out' },
  { say: 'Junior', how: 'Music still playing — across the room, call out' },
  { say: 'Junior', how: 'Music still playing — across the room, call out' },
  { say: 'Junior', how: 'Lying down — lazy mumble' },
  { say: 'Junior', how: 'Lying down — lazy mumble' },
  { say: 'Junior, agla gaana', how: 'Normal voice — NO pause after Junior' },
  { say: 'Junior, agla gaana', how: 'Fast — run the words together' },
  { say: 'Junior, gaana band kar', how: 'Fast — run the words together' },
  { say: 'gaana laga de Junior', how: 'Normal voice — Junior at the END, no pause' },
  { say: 'gaana laga de Junior', how: 'Fast — Junior at the END, run it together' },
  { say: 'awaaz vadha de Junior', how: 'Across the room — Junior at the END' },
]

// Prompts for the scripted recording session, generated from HIS real music + command domains.
// Deterministic order so a session can be resumed by index.
app.get('/voice/training-prompts', auth, async (req, res) => {
  try {
    // set=wake → the wake-word session (acoustic-variety clips for JuniorWake retraining).
    // Lines live in an EDITABLE file, seeded once — same scheme as the Punjabi pairs.
    if (req.query.set === 'wake') {
      const wakeFile = path.join(SAMPLES_DIR, 'wake_prompts.json')
      let wake = WAKE_PROMPTS
      try {
        wake = JSON.parse(await fs.readFile(wakeFile, 'utf-8'))
      } catch {
        try {
          await fs.mkdir(SAMPLES_DIR, { recursive: true })
          await fs.writeFile(wakeFile, JSON.stringify(WAKE_PROMPTS, null, 2))
        } catch {}
      }
      return res.json({ wake: wake.filter(w => w?.say && w?.how) })
    }
    // set=punjabi → the Gurmukhi/romanized PAIR session (he reads the Gurmukhi; the romanized
    // twin is the training label; both are stored). Lines live in an EDITABLE file — Manvir
    // reviews/deletes/adds his own real Punjabi there; the built-in list only seeds it once.
    if (req.query.set === 'punjabi') {
      const pairsFile = path.join(SAMPLES_DIR, 'punjabi_pairs.json')
      let pairs = PUNJABI_PAIRS
      try {
        pairs = JSON.parse(await fs.readFile(pairsFile, 'utf-8'))
      } catch {
        try {
          await fs.mkdir(SAMPLES_DIR, { recursive: true })
          await fs.writeFile(pairsFile, JSON.stringify(PUNJABI_PAIRS, null, 2))
        } catch {}
      }
      return res.json({ pairs: pairs.filter(p => p?.g && p?.r) })
    }
    const prompts = []
    // 1. Wake word — these clips also retrain JuniorWake on his real voice.
    prompts.push(...Array(6).fill('Junior'))
    prompts.push('Junior?', 'Junior!', 'Hey Junior', 'Ok Junior',
      'Junior, agla gaana', 'Junior, gaana band karo', 'Junior, kal nau baje yaad dilana')
    // 2. His actual music — "play X by Y" in the phrasings he really uses. Music names are the
    //    highest-value tokens: this is exactly what stock Whisper keeps mangling.
    try {
      const { loadMusicVocab } = await import('../features/media/musicVocab.js')
      const { artists, songs } = loadMusicVocab()
      const phrasings = [
        (s, a) => `play ${s} by ${a}`,
        (s, a) => `Junior, ${s} chalao`,
        (s, a) => `${s} laga de bhai`,
        (s, a) => `Junior, play ${s} by ${a}`,
        (s, a) => `${s} da gaana laga de Junior`,
        (s, a) => `le ${s} laga ${a} da`,
      ]
      const topSongs = songs.slice(0, 60)
      topSongs.forEach((s, i) => {
        const a = artists[i % Math.max(1, Math.min(artists.length, 30))] || ''
        prompts.push(phrasings[i % phrasings.length](s, a))
      })
      for (const a of artists.slice(0, 20)) prompts.push(`Junior, ${a} de gaane lagao`)
    } catch {}
    // 3. Command domains — English, Hinglish, Punjabi (the real daily mix). Times/numbers are
    //    deliberately heavy: reminders live and die on them.
    prompts.push(
      'Junior, kal nau baje meri class hai, yaad dilana',
      'remind me to call Karam at 6 pm',
      'battery kinni hai',
      'kal ka mausam kaisa rahega',
      'Junior, volume thoda badha do',
      'agla gaana chala de yaar',
      'pichla gaana laga',
      'gaana band karo Junior',
      'what is my heart rate today',
      'Junior, mainu Amazon te charger order karna hai',
      'aaj shaam nu mainu yaad karvai ki maa nu call karna',
      'Junior, ik reminder set kar do panj vaje da',
      'send a message to Harmander bhaji',
      'Junior, screen di brightness ghata de',
      'kinne baje ne Junior',
      'mera agla event kihda hai',
      'Junior, wifi band kar de',
      'is week da focus time kinna si',
      'Junior, ajj da din kiwe raha',
      'thoda romantic gaane lagao Junior',
      'saade panj vaje da alarm laga de',
      'pauney chaar vaje meeting hai, yaad karva dena',
      'dus minute baad mainu paani peen di yaad karva',
      'Junior, das vaje sona hai ajj',
      'sava chhe vaje gym jaana hai',
      'remind me tomorrow at half past seven in the morning',
      'set a timer for twenty five minutes',
      'Junior, agle Monday nu interview hai, do din pehla yaad karvai',
      'kinni battery bachi hai phone di',
      'Junior, mera sleep score ki si last night',
      'aaj kinne kadam turya main',
      'Junior, Chandigarh da mausam dass',
      'Nawanshahr vich meeh pavega kal',
      'Junior, ik email draft kar HR nu internship bare',
      'WhatsApp te Manjot nu message kar ki main late aavanga',
      'Junior, YouTube te lo-fi study music laga',
      'Spotify te podcast chala koi vadiya',
      'Apple Music te new Punjabi releases dikha',
      'Junior, shuffle kar de saare gaane',
      'volume adha kar de',
      'mute kar de Junior',
      'Junior, ajj da schedule ki hai mera',
      'is hafte kihre din free haan main',
      'Junior, meri location share kar Karam naal',
      'ghar kinni door hai hun',
      'Junior, screenshot le ke bhej mainu',
      'laptop di battery vi dass dena',
      'Junior, focus mode on kar do ghante layi',
      'do not disturb laga de raat nau vaje tak',
      'Junior, kal subah uthde saar mainu brief dena',
      'news dass ajj di, tech wali khaas karke',
      'Junior, bitcoin da price ki chal reha',
      'dollar da rate dass rupaye vich',
      'Junior, ik job search kar Bangalore vich AI engineer di',
      'mainu fresher jobs labh de remote wale',
      'Junior, is company bare research kar ke dass',
      'restaurant labh vadiya jeha veg wala nede',
    )
    // 4. Freestyle — his own Punjabi, natural and unscripted (longer clips, real prosody).
    //    Labeled at training time by large-v3, then reviewed — see whisper_finetune/README.
    prompts.push(
      'FREESTYLE: apne ajj de din bare 20-30 second Punjabi vich bolo — jo vi man aave',
      'FREESTYLE: Junior nu Punjabi vich koi vi 3-4 commands deo, apne style vich',
      'FREESTYLE: apne favourite gaane te artist bare Punjabi vich doss, 20 second',
      'FREESTYLE: jo cheez Junior toh chahide aa, oh Punjabi vich samjhao 20-30 second',
      'FREESTYLE: apni family ya dost bare kuch vi bolo Punjabi vich, 20 second',
    )
    res.json({ prompts })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// health carries the Mac's hardware address so the phone can Wake-on-LAN it later
// (phone stores it while the Mac is awake; uses it when the Mac goes dark).
let _macAddr = null
import('child_process').then(cp => {
  try { _macAddr = cp.execSync("ifconfig en0 | awk '/ether/{print $2}'", { encoding: 'utf8' }).trim() || null } catch {}
}).catch(() => {})
app.get('/health', (req, res) => res.json({ status: 'ok', ts: new Date().toISOString(), macAddress: _macAddr }))

// ── Upload / request error handler ──────────────────────────────────────────────
// Multipart uploads (voice PTT, image/file attachments) ride a flaky phone↔cloudflared
// link. When the client cancels or the connection drops mid-body, busboy throws
// 'Unexpected end of form' and multer forwards it here via next(err). Without a handler,
// Express's finalhandler dumps the full stack to stderr on every aborted upload — benign
// noise the behavior monitor keeps flagging as a recurring error. Swallow those to a clean
// 400 + one concise line; let anything genuinely unexpected fall through unchanged.
app.use((err, req, res, next) => {
  const uploadAborted = err instanceof multer.MulterError ||
    err?.message === 'Unexpected end of form' || err?.message === 'Request aborted' ||
    err?.code === 'ECONNRESET' || err?.code === 'ECONNABORTED'
  if (uploadAborted) {
    console.warn(`[api] upload interrupted (${req.method} ${req.path}): ${err.message}`)
    if (!res.headersSent) res.status(400).json({ error: 'Upload interrupted' })
    else try { res.end() } catch {}
    return
  }
  return next(err)
})

// ── Junior's TASK BRAIN worker — the heartbeat that pursues queued/parked work when there's room ──
// Lives in the API process only (one instance; it holds the agentLoop + SSE + deliver). Every 15s it
// resumes parked tasks whose blocker cleared and starts the top-priority queued ones (≤3 at once, one
// heavy 'browser' task at a time). Consequential steps still hit the approval gate → the approval queue.
async function taskBrainRunner(task) {
  try {
    const agentLoop = await getAgentLoop()
    const reply = await agentLoop(task.goal, 'taskbrain', { source: 'taskbrain' })
    const { completeTask } = await import('../agent/taskBrain.js')
    completeTask(task.id, { ok: true, result: String(reply || '').slice(0, 400) })
    try {
      const { deliver } = await import('../utils/deliver.js')
      await deliver(`✓ Done — ${task.goal}\n${String(reply || '').slice(0, 300)}`, { topic: 'task', title: '🧠 Junior' })
    } catch {}
    try { sendToPhone('task', { kind: 'done' }) } catch {}
  } catch (e) {
    const { parkTask, completeTask } = await import('../agent/taskBrain.js')
    if ((task.attempts || 0) >= 3) completeTask(task.id, { ok: false, result: String(e.message).slice(0, 120) })
    else parkTask(task.id, { type: 'time', until: Date.now() + 60000, note: `retry: ${String(e.message).slice(0, 60)}` })
  }
}
function startTaskBrain() {
  const RESOURCE_RE = /\b(order|buy|shop|checkout|book|website|open .*\.(?:com|in)|browse|add to cart|purchase|log ?in to)\b/i
  setInterval(async () => {
    try {
      const { tick } = await import('../agent/taskBrain.js')
      const { pendingApprovals } = await import('../tools/screen/approvalGate.js')
      const pendingIds = new Set(pendingApprovals().map(a => a.id))
      await tick(taskBrainRunner, {
        approvalDone: (ref) => !pendingIds.has(ref),                       // gate resolved → resume
        resourceForGoal: (goal) => RESOURCE_RE.test(goal) ? 'browser' : null,
      })
    } catch (e) { console.warn('[taskBrain] tick error:', e.message) }
  }, 15000)
  console.log('[taskBrain] worker started (15s heartbeat)')
}

const PORT = process.env.JUNIOR_PORT || 4521
app.listen(PORT, () => {
  console.log(`[api] Junior API running on port ${PORT}`)
  ensureRegistryExists()
  startRelayHeartbeat()
  drainRelayQueue()
  startTaskBrain()
  import('./warmer.js').then(m => m.startWarmer()).catch(e => console.warn('[warmer] start:', e.message))

  // ORPHAN-BROWSER REAPER — a pm2 restart kills the process that held the shop browser's handle,
  // but the Chrome child survives: an about:blank window squatting on the screen for hours (found
  // live 2026-07-20). On boot, if no shop session is actually mid-flight, kill anything still on
  // the shop-exclusive profile dir.
  setTimeout(async () => {
    try {
      const S = await import('../agent/shopSession.js')
      const active = S.getActive?.()
      if (!active || active.done) {
        const { execSync } = await import('child_process')
        execSync(`pkill -f "user-data-dir=${process.env.HOME}/.junior/browser" 2>/dev/null || true`, { shell: '/bin/bash' })
        console.log('[api] shop-browser reaper: cleared any orphaned windows')
      }
    } catch {}
  }, 5000)

  // Connect to configured MCP servers (~/.junior/mcp_servers.json), then warm the tool-selection
  // embeddings so the first agentic query is fast.
  import('../mcp/mcpClient.js').then(async ({ initMcp, getMcpToolDefs }) => {
    await initMcp().catch(e => console.error('[mcp] init error:', e.message))
    try {
      const { warmToolEmbeddings } = await import('../agent/toolSelector.js')
      const { tools } = await import('../tools/index.js')
      const n = await warmToolEmbeddings([...tools, ...getMcpToolDefs()])
      console.log(`[toolSelector] warmed ${n} tool embeddings`)
    } catch (e) { console.error('[toolSelector] warm error:', e.message) }
  })

  // Build music profile on startup (async, non-blocking)
  setTimeout(async () => {
    try {
      const { buildMusicProfile } = await import('../music/profileBuilder.js')
      buildMusicProfile()
    } catch (e) { console.warn('[api] music profile build error:', e.message) }
  }, 5000)

  // Pre-warm the gemma-4 brain (the model that handles almost every turn). With keep_alive 10m it
  // unloads after idle, so the first request of a fresh session cold-loads it (~5s) — exactly the
  // latency the user feels. A startup ping loads it immediately; the periodic keep-warm below
  // re-pings before the 10m window lapses so an active user never hits a cold load.
  const GEMMA = MODELS.GEMMA
  const pingGemma = async (tag) => {
    try {
      // LOAD-ONLY ping (empty messages): refreshes keep_alive without generating — a real "hi"
      // generation evicted the chat prompt's KV cache every 9min, forcing a FULL ~3400-token
      // re-prefill (~2-4s) on every turn (measured 2026-07-05). Never send tokens here.
      await fetch(OLLAMA_URL + '/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: GEMMA, messages: [], keep_alive: '10m' }),
        signal: AbortSignal.timeout(30000),
      })
      console.log(`[brain] gemma-4 ${tag}`)
    } catch (e) { console.warn(`[brain] gemma-4 ${tag} failed:`, e.message) }
  }
  setTimeout(() => pingGemma('pre-warmed — brain ready'), 6000)
  // Keep gemma hot so there's never a cold-load on a real request (Manvir wants it ready).
  setInterval(() => pingGemma('keep-warm'), 9 * 60 * 1000)   // re-warm just inside the 10m keep_alive

  // ── WhatsApp SESSION watchdog — the semantic health check the self-healer lacked. The bridge
  // PROCESS stays "online" while its web session dies (ready:false), and the re-link QR printed only
  // to the pm2 log — it looped invisibly for two days once. Now: session down + QR available →
  // DELIVER the QR image to the app chat (+push) so Manvir can save + scan from anywhere. 6h rate-limit.
  const waWatch = async () => {
    try {
      const st = await fetch('http://127.0.0.1:3850/status', { signal: AbortSignal.timeout(5000) }).then(r => r.json()).catch(() => null)
      if (!st || st.ready) return
      const fss = await import('fs'); const os = await import('os')
      const qrPath = `${os.homedir()}/.junior/wa_qr.png`
      if (!fss.existsSync(qrPath)) return                       // no fresh QR yet (client still booting)
      if (Date.now() - fss.statSync(qrPath).mtimeMs > 10 * 60 * 1000) return  // stale QR — don't send a dead code
      const last = +(global._waQrNotifiedAt || 0)
      if (Date.now() - last < 6 * 60 * 60 * 1000) return
      global._waQrNotifiedAt = Date.now()
      // ASK, don't assume (Manvir: QR needs a screen in front of you; the pairing CODE works from
      // anywhere — "Link with phone number"). Buttons deliver whichever he picks, in THIS chat —
      // WhatsApp itself is the thing that's down.
      const msg = `⚠️ WhatsApp's web session has disconnected — it needs a re-link. Want the QR or a pairing code? (Code works from anywhere: WhatsApp ▸ Linked Devices ▸ "Link with phone number" — no screen needed in front of you.)`
      const askBlocks = [{ type: 'question', question: 'How do you want to re-link WhatsApp?', options: [
        { label: 'Pairing code', command: 'send me the whatsapp pairing code' },
        { label: 'QR image',     command: 'send me the whatsapp qr' },
      ] }]
      try {
        appendChat('assistant', msg, { blocks: askBlocks, category: 'system' })
      try {
        const { recordDecision } = await import('../utils/decisions.js')
        recordDecision({ title: 'WhatsApp needs a re-link', question: 'How do you want to re-link WhatsApp?',
          text: 'Its web session disconnected — one tap brings your messages back.',
          options: askBlocks[0].options })
      } catch {}
        sendToPhone('llm_done', { reply: msg, blocks: askBlocks })
      } catch {}
      try { maybePushReply('WhatsApp disconnected — open Junior chat and pick QR or pairing code to re-link.', { source: 'health', sourceDevice: 'mac' }) } catch {}
      console.log('[wa-watchdog] session down → QR/code choice delivered to app chat')
    } catch (e) { console.log('[wa-watchdog] check failed:', e.message) }
  }
  setTimeout(waWatch, 60 * 1000)
  setInterval(waWatch, 10 * 60 * 1000)

  // Pre-warm Kokoro TTS so the first spoken reply doesn't pay the ~1.9s model load.
  setTimeout(async () => {
    try { const { warmTts } = await import('../tools/ttsServer.js'); warmTts() } catch {}
  }, 7000)

  // NOTE: no qwen pre-warm. Junior runs ONE local brain (gemma-4) for chat, voice, tools and
  // reasoning — keeping a second 6.6GB model resident was wasted RAM. All subsystems now import
  // MODELS.GEMMA from constants.js, so there is no second model to warm.
})

// ── Cloudflare Relay heartbeat + drain ───────────────────────────────────────

const RELAY_URL    = process.env.RELAY_URL    // e.g. https://junior-relay.YOUR-SUBDOMAIN.workers.dev
const RELAY_SECRET = process.env.RELAY_SECRET // shared secret, set in .env + wrangler secret

let _relayAuthNotified = 0
async function relayFetch(path, method = 'GET', body = null) {
  if (!RELAY_URL || !RELAY_SECRET) return null
  try {
    const res = await fetch(`${RELAY_URL}${path}`, {
      method,
      headers: { 'x-relay-secret': RELAY_SECRET, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    })
    // A rotated/mismatched RELAY_SECRET makes the worker 401 — which used to be swallowed as a plain
    // null, silently killing the offline phone→Mac path with NO error and NO notice. Make it LOUD:
    // log every time, tell Manvir at most once / 6h with the exact reconcile steps.
    if (res.status === 401 || res.status === 403) {
      console.error(`[relay] auth rejected (${res.status}) — this Mac's RELAY_SECRET doesn't match the worker's`)
      const now = Date.now()
      if (now - _relayAuthNotified > 6 * 3600_000) {
        _relayAuthNotified = now
        try {
          const { deliver } = await import('../utils/deliver.js')
          await deliver(
            `I've lost the secure line that reaches your phone when you're away from home — the shared key on this Mac no longer matches the relay's. Until it's fixed, away-from-home messages won't get through. (Admin fix: set the same RELAY_SECRET in .env and the relay worker, then restart me.)`,
            { topic: 'system health', title: 'Junior · connection' })
        } catch {}
      }
      return null
    }
    return res.ok ? await res.json() : null
  } catch { return null }
}

async function drainRelayQueue() {
  const data = await relayFetch('/drain')
  if (!data?.messages?.length) return
  console.log(`[relay] draining ${data.messages.length} queued message(s)`)
  for (const item of data.messages) {
    try {
      const { agentLoop } = await import('../agent/agentLoop.js')
      const reply = await agentLoop(item.text, 'relay', { sourceDevice: 'relay', source: 'relay', ts: item.ts })
      console.log(`[relay] processed queued: "${item.text.slice(0, 60)}"`)
      // Push reply to phone if connected
      if (reply) speakOnBestDevice(reply)
    } catch (e) {
      console.error('[relay] drain error:', e.message)
    }
  }
}

function startRelayHeartbeat() {
  if (!RELAY_URL || !RELAY_SECRET) return
  const beat = async () => {
    const data = await relayFetch('/heartbeat', 'POST')
    if (data?.buffered?.length) {
      console.log(`[relay] heartbeat: ${data.buffered.length} buffered message(s), draining`)
      for (const item of data.buffered) {
        try {
          const { agentLoop } = await import('../agent/agentLoop.js')
          const reply = await agentLoop(item.text, 'relay', { sourceDevice: 'relay', source: 'relay', ts: item.ts })
          if (reply) speakOnBestDevice(reply)
        } catch (e) { console.error('[relay] buffered msg error:', e.message) }
      }
    }
  }
  beat()
  setInterval(beat, 2 * 60 * 1000)
  console.log('[relay] heartbeat started — pinging every 2 min')
}

export default app
