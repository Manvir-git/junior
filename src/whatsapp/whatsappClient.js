import pkg from 'whatsapp-web.js'
const { Client, LocalAuth } = pkg
import qrcode from 'qrcode-terminal'
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'

// ── Singleton client ──────────────────────────────────────────────────────────
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: '.wwebjs_auth' }),
  authTimeoutMs: 120000,
  qrTimeoutMs: 0,
  puppeteer: {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    // Puppeteer's default protocolTimeout is 180s. This Mac runs Ollama + ~10 pm2
    // services, so the initial Page.navigate to web.whatsapp.com can exceed that under
    // load → "ProtocolError: Page.navigate timed out", which crashed init and restart-
    // looped (the exact 6× the behavior monitor caught). Give CDP commands more room.
    protocolTimeout: 300000,
  },
})

// ── Event registries ──────────────────────────────────────────────────────────
const _messageHandlers     = []
const _messageSentHandlers = []
const _readyHandlers       = []
const _disconnectedHandlers = []

export function onMessage(cb)      { _messageHandlers.push(cb) }
export function onMessageSent(cb)  { _messageSentHandlers.push(cb) }
export function onReady(cb)        { _readyHandlers.push(cb) }
export function onDisconnected(cb) { _disconnectedHandlers.push(cb) }

function fire(handlers, ...args) {
  for (const h of handlers) h(...args).catch(e => console.error('[whatsapp] handler error:', e.message))
}

// ── Client events ─────────────────────────────────────────────────────────────
client.on('loading_screen', (percent, message) => {
  console.log('[whatsapp] loading:', percent, message)
})

client.on('qr', (qr) => {
  console.log('[whatsapp] scan QR to connect:')
  qrcode.generate(qr, { small: true })
  // ALSO render the QR as a PNG the api can DELIVER to the user's chat. The terminal QR looped
  // invisibly for TWO DAYS once (Jul 4–6) — a QR nobody can see is a QR nobody scans.
  ;(async () => {
    try {
      const QR = await import('qrcode')
      const { homedir } = await import('os')
      const path = `${homedir()}/.junior/wa_qr.png`
      await QR.toFile(path, qr, { width: 480, margin: 2 })
      console.log(`[whatsapp] QR also saved to ${path} (for delivery to the app chat)`)
    } catch (e) { console.log('[whatsapp] QR png render failed:', e.message) }
  })()
})

client.on('ready', async () => {
  const info = client.info
  console.log(`[whatsapp] ready — connected as ${info?.pushname || info?.wid?.user || 'unknown'}`)
  // session healthy → stale QR must not linger (the watchdog reads its mtime as "needs scan")
  try { const { unlinkSync } = await import('fs'); const { homedir } = await import('os'); unlinkSync(`${homedir()}/.junior/wa_qr.png`) } catch {}
  fire(_readyHandlers)
})

client.on('message', async (message) => {
  if (message.from === 'status@broadcast' || message.id?.remote === 'status@broadcast') return
  if (!message.body || message.body.trim() === '') return
  if (!message._data?.notifyName && message.from.includes('@lid')) return
  const name = message._data?.notifyName || message.from
  console.log(`[whatsapp] message from ${name}: ${message.body.slice(0, 50)}`)
  fire(_messageHandlers, message)
})

client.on('message_create', async (message) => {
  if (!message.fromMe) return
  const to = message._data?.to || message.to || ''
  console.log(`[whatsapp] sent to ${to}: ${message.body.slice(0, 50)}`)
  fire(_messageSentHandlers, message)
})

let _destroying = false
client.on('disconnected', async (reason) => {
  if (_destroying) return
  console.log('[whatsapp] disconnected — reconnecting...')
  fire(_disconnectedHandlers, reason)
  setTimeout(() => client.initialize(), 5000)
})

client.on('auth_failure', (msg) => {
  console.error('[whatsapp] auth failure:', msg)
})

// ── Zombie watchdog ────────────────────────────────────────────────────────────
// The client sat "connected" for 2 days (Jul 2→4) while capturing NOTHING — the
// 'disconnected' event never fired, so the reconnect logic never ran, and every
// downstream layer (summaries, people model, commitments) starved. Two checks:
//   1. getState() !== CONNECTED (or hangs)  → reinitialize
//   2. state says CONNECTED but zero events for 6h → puppeteer page is a zombie
//      → reinitialize anyway (LocalAuth re-links without a QR scan)
let _lastEventAt = Date.now()
const _stamp = () => { _lastEventAt = Date.now() }
client.on('message', _stamp)
client.on('message_create', _stamp)
client.on('message_ack', _stamp)
client.on('change_state', _stamp)

let _reviving = false
let _reviveFails = 0
let _unpairedSince = 0

function killOrphanChromium() {
  // The orphan Chromium does NOT die with our process group (verified live: zombies held the
  // profile lock across pm2 restarts for DAYS). Killing it + clearing Singleton locks BEFORE
  // re-initialising is what prevents the "browser is already running" deadlock in the first
  // place — the old code only did this AFTER 3 failed revives, so every revive cycle first
  // collided with the orphan, burned a restart, and looped (237 restarts observed 2026-07-18).
  try {
    execSync('pkill -f "wwebjs_auth" 2>/dev/null; sleep 1', { shell: '/bin/bash' })
    execSync('rm -f .wwebjs_auth/session/Singleton* 2>/dev/null')
  } catch {}
}

async function reviveClient(reason) {
  if (_reviving || _destroying) return
  _reviving = true
  console.warn(`[whatsapp] watchdog: ${reason} — reinitializing client`)

  // UNPAIRED means the phone genuinely un-linked this session — no amount of reinitializing
  // reconnects it without a fresh QR scan. Hammering initialize() just restart-loops (and told
  // the user nothing). Surface a QR-needed signal ONCE and back off hard instead of looping.
  if (/state=UNPAIRED/i.test(reason)) {
    if (!_unpairedSince) {
      _unpairedSince = Date.now()
      console.error('[whatsapp] session is UNPAIRED — a QR re-link is required; not restart-looping. Emitting qr-needed.')
      try { fire(_disconnectedHandlers, 'UNPAIRED') } catch {}
    }
    _reviving = false
    return   // the qr event handler (below) delivers the QR to chat; watchdog will re-check later
  }

  killOrphanChromium()
  try { await client.destroy() } catch {}
  await new Promise(r => setTimeout(r, 3000))
  try {
    await client.initialize()
    _reviveFails = 0
    _unpairedSince = 0
  } catch (e) {
    console.error('[whatsapp] revive failed:', e.message)
    _reviveFails++
    // DETERMINISTIC SELF-FIX for the revive deadlock: "browser is already running" means destroy()
    // failed to kill our own Chromium, and no amount of in-process retrying can ever succeed — the
    // watchdog looped this exact failure for TWO DAYS (Jul 4–6) while Junior told the user a QR
    // rescan was needed (it wasn't; the session was valid). A process exit is the one reliable
    // cleanup: pm2 restarts us fresh, the orphan dies with the process group, LocalAuth re-links
    // with no QR. Exit after 3 consecutive failures or on the known-fatal message.
    if (_reviveFails >= 3 || /browser is already running/i.test(e.message)) {
      console.error(`[whatsapp] revive is deadlocked (${_reviveFails} fails) — killing orphan Chromium + exiting for a clean pm2 restart`)
      // The orphan Chromium does NOT die with our process group (verified live: zombies held the
      // profile lock across pm2 restarts for DAYS). Kill every process using our user-data-dir
      // explicitly, then clear the Singleton locks — THIS is what makes the session persistent.
      try {
        const { execSync } = await import('child_process')
        execSync('pkill -f "wwebjs_auth" 2>/dev/null; sleep 1', { shell: '/bin/bash' })
        execSync('rm -f .wwebjs_auth/session/Singleton* 2>/dev/null')
      } catch {}
      process.exit(1)
    }
  }
  _lastEventAt = Date.now()
  _reviving = false
}

setInterval(async () => {
  if (_destroying || _reviving) return
  let state = null
  try {
    state = await Promise.race([
      client.getState(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('getState timeout')), 15000)),
    ])
  } catch (e) {
    return reviveClient(`getState failed (${e.message})`)
  }
  if (state !== 'CONNECTED') return reviveClient(`state=${state}`)
  if (Date.now() - _lastEventAt > 6 * 3600 * 1000) {
    return reviveClient('connected but silent for 6h (zombie)')
  }
}, 10 * 60 * 1000)

// ── Graceful shutdown — Chrome dies with the process ──────────────────────────
async function shutdown() {
  _destroying = true
  try { await client.destroy() } catch {}
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT',  shutdown)

// ── Actions ───────────────────────────────────────────────────────────────────
export async function sendMessage(chatId, text) {
  const chat = await client.getChatById(chatId)
  const msg = await chat.sendMessage(text)
  console.log(`[whatsapp] sent to ${chatId}: ${text.slice(0, 50)}`)
  return msg
}

export async function injectDraft(chatId, text) {
  await client.pupPage.evaluate(async (id, txt) => {
    const chat = await window.WWebJS.getChat(id)
    window.Store.Cmd.openChatAt(chat)
    const input = document.querySelector('[data-tab="10"] [contenteditable="true"]') ||
                  document.querySelector('[contenteditable="true"][data-lexical-editor]')
    if (input) {
      input.focus()
      document.execCommand('insertText', false, txt)
    }
  }, chatId, text)
  console.log(`[whatsapp] draft injected for ${chatId}: ${text.slice(0, 50)}`)
}

export async function getChat(chatId) {
  return client.getChatById(chatId)
}

export async function getChatHistory(chatId, limit = 20) {
  const chat = await client.getChatById(chatId)
  return chat.fetchMessages({ limit })
}

export async function searchMessages(query) {
  return client.searchMessages(query)
}

// Read a fresh one-time code that arrived over WhatsApp. Services like Uber send OTPs via WhatsApp
// too (Uber literally says "a code by text or Whatsapp") — so this is one of Junior's senses for
// finishing HIS login. Scans the most-recent chats' latest message for a code that landed within
// maxAgeSec; `hint` (e.g. "uber") biases toward the matching sender. Fast: uses each chat's already
// -loaded lastMessage, no per-chat history fetch.
const _OTP_A = /(?:otp|code|verification|one[-\s]?time|passcode|pin|is)\D{0,12}(\d{4,8})\b/i
const _OTP_B = /\b(\d{4,8})\D{0,20}(?:otp|code|verification|one[-\s]?time|passcode)/i
// Services send OTPs as WhatsApp Business "authentication template" messages, where `.body` is often
// EMPTY and the real text sits in _data. Pull text from every place it can live.
function msgText(m) {
  if (!m) return ''
  const d = m._data || {}
  return m.body || d.body || d.caption || m.caption
    || d.hydratedTemplate?.hydratedContentText || d.hydratedContentText
    || d.matchedText || d.description || d.title || ''
}
export async function getWhatsappOtp({ maxAgeSec = 240, hint = '' } = {}) {
  const nowSec = Date.now() / 1000
  const h = String(hint || '').toLowerCase()
  let chats = []
  try { chats = await client.getChats() } catch { return null }
  // getChats() is NOT in recency order — sort by the actual last-message time, then scan the freshest
  // inbound ones. A just-arrived OTP is always the newest message in its chat, so this catches it
  // wherever WhatsApp filed the chat.
  const recent = chats
    .filter(c => c.lastMessage && !c.lastMessage.fromMe && (nowSec - (c.lastMessage.timestamp || 0) <= maxAgeSec))
    .sort((a, b) => (b.lastMessage.timestamp || 0) - (a.lastMessage.timestamp || 0))
    .slice(0, 25)
  const hits = []
  for (const chat of recent) {
    let text = msgText(chat.lastMessage)
    // Empty body on the freshest chats (business templates) → fetch the last few messages, which
    // carry the decoded template text.
    if (!text) { try { const ms = await chat.fetchMessages({ limit: 2 }); for (const m of ms.reverse()) { const t = msgText(m); if (t) { text = t; break } } } catch {} }
    const mm = text.match(_OTP_A) || text.match(_OTP_B)
    if (mm) hits.push({ code: mm[1], ts: chat.lastMessage.timestamp || 0, name: (chat.name || '').toLowerCase(), text: text.slice(0, 140) })
  }
  if (!hits.length) return null
  hits.sort((a, b) => b.ts - a.ts)                                   // newest first
  if (h) hits.sort((a, b) => (b.name.includes(h) ? 1 : 0) - (a.name.includes(h) ? 1 : 0))   // hinted sender wins
  return { code: hits[0].code, source: 'whatsapp', text: hits[0].text }
}

export function getClient() {
  return client
}

// Debug: top chats + their last message (name, age, body preview) — to verify OTP reading.
export async function getWhatsappChatsDebug(n = 15) {
  const nowSec = Date.now() / 1000
  let chats = []
  try { chats = await client.getChats() } catch (e) { return { error: e.message } }
  return {
    total: chats.length,
    top: chats
      .filter(c => c.lastMessage)
      .sort((a, b) => (b.lastMessage.timestamp || 0) - (a.lastMessage.timestamp || 0))
      .slice(0, n)
      .map(c => {
        const m = c.lastMessage
        return { name: c.name || c.id?._serialized || '', ageSec: Math.round(nowSec - (m.timestamp || 0)), fromMe: m?.fromMe ?? null, type: m?.type || '', body: (m?.body || '').slice(0, 60), text: msgText(m).slice(0, 80) }
      }),
  }
}

// ── STYLE HARVEST ─────────────────────────────────────────────────────────────
// Mine HIS sent WhatsApp messages into the style fingerprint ([[dm-style]]). WhatsApp is where he texts his
// Punjabi friends, so it's FAR richer in Hinglish/Punjabi words + spellings + structure than his English-
// heavy iMessage — exactly the variety the fingerprint was missing (Manvir: "use insta+whatsapp too, more
// data = more variety of words"). PRIVACY: only aggregate word-counts are stored (learnFromTexts), never
// any message text. Bounded (top 1:1 chats, capped per chat); groups skipped (multi-author noise).
export async function harvestWhatsAppSent({ maxChats = 40, perChat = 400 } = {}) {
  // getChats() throws (minified "r") when the WWeb Store isn't healthy (a known wweb.js/WhatsApp-Web
  // internals mismatch — see the module's revive logic). Try a couple of times, then give up quietly; the
  // harvest is a nice-to-have and must NEVER add load to a flaky session.
  let chats = null
  for (let a = 0; a < 3 && !chats; a++) {
    try { const c = await client.getChats(); if (c && c.length) chats = c } catch {}
    if (!chats) await new Promise(r => setTimeout(r, 4000))
  }
  if (!chats) return { ok: false, error: 'getChats unavailable (wweb store not healthy)' }
  let learnFromTexts
  try { ({ learnFromTexts } = await import('../tools/screen/dmStyle.js')) } catch (e) { return { ok: false, error: 'dmStyle: ' + e.message } }
  const picked = chats
    .filter(c => !c.isGroup && c.lastMessage)
    .sort((a, b) => (b.lastMessage.timestamp || 0) - (a.lastMessage.timestamp || 0))
    .slice(0, maxChats)
  let total = 0, done = 0
  for (const chat of picked) {
    let msgs = []
    try { msgs = await chat.fetchMessages({ limit: perChat }) } catch { continue }
    const mine = msgs.filter(m => m.fromMe).map(m => msgText(m)).filter(t => t && !/https?:\/\//.test(t))
    if (mine.length) { learnFromTexts(mine, String(chat.name || chat.id?._serialized || '').toLowerCase().slice(0, 48)); total += mine.length; done++ }
  }
  return { ok: true, source: 'whatsapp', messages: total, chats: done }
}

// On connect, enrich the fingerprint from WhatsApp once a day (timestamp-guarded), a few seconds after
// ready so it never slows startup or OTP reads.
onReady(async () => {
  try {
    const stamp = path.join(process.env.HOME || '.', '.junior', 'wa_style_harvest.json')
    let last = 0
    try { last = JSON.parse(fs.readFileSync(stamp, 'utf8')).ts || 0 } catch {}
    if (Date.now() - last < 20 * 60 * 60 * 1000) return
    setTimeout(async () => {
      try {
        const r = await harvestWhatsAppSent()
        console.log('[whatsapp] style harvest:', JSON.stringify(r))
      } catch (e) { console.error('[whatsapp] style harvest error:', e.message) }
      // ALWAYS stamp (success or fail) → at most one attempt per 20h, so a broken Store is never hammered.
      try { fs.mkdirSync(path.join(process.env.HOME || '.', '.junior'), { recursive: true }); fs.writeFileSync(stamp, JSON.stringify({ ts: Date.now() })) } catch {}
    }, 25000)
  } catch {}
})

// ── Initialize ────────────────────────────────────────────────────────────────
// Clear stale Chrome singleton locks before launching. If a previous browser was killed without a
// clean shutdown (crash, OOM-kill, or someone pkill'd it), these locks survive and the next launch
// fails with "browser is already running" → the client gets stuck on a zombie session that loads
// but stops firing 'message' events (the 40h-stale ingestion bug). Removing them is safe — they're
// just process locks; the WhatsApp auth lives elsewhere in the profile, so no QR re-scan.
try {
  const lockDir = path.join('.wwebjs_auth', 'session')
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { fs.rmSync(path.join(lockDir, f), { force: true }) } catch {}
  }
} catch {}

console.log('[whatsapp] initializing...')
client.initialize().catch(e => {
  if (e === undefined || e === null) {
    // Frame navigation cancelled the inject() promise — the internal
    // framenavigated handler will re-run inject() and fire 'ready' on its own
    console.log('[whatsapp] nav during init — waiting for framenavigated recovery...')
    return
  }
  console.error('[whatsapp] init failed:', e)
  process.exit(1)
})
