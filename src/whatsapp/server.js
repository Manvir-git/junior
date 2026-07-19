import '../utils/processGuard.js'
import express from 'express'
import path from 'path'
import os from 'os'
import fs from 'fs'

import {
  onReady,
  onDisconnected,
  onMessageSent,
  getChatHistory,
  sendMessage,
  getClient,
  getWhatsappOtp,
  getWhatsappChatsDebug,
} from './whatsappClient.js'

import { initContactsResolver, resolveContactName } from './contactsResolver.js'
import { appendToSession } from './sessionManager.js'

// Registers onMessage/onMessageSent handlers for session tracking + x_messages.jsonl
import './messageHandler.js'

const app = express()
app.use(express.json())

const PORT = 3850

let isReady = false
let connectedAs = null

// ── Health / Status ──────────────────────────────────────────────────────────

app.get('/status', (req, res) => {
  res.json({
    ready: isReady,
    connectedAs,
    uptime: process.uptime(),
  })
})

// ── OTP over WhatsApp (Junior's third sense for hands-free login) ─────────────
// Uber & many services send the login code via WhatsApp, not just SMS. otpReader polls this so a
// login completes whichever channel the code lands on.
app.get('/otp', async (req, res) => {
  if (!isReady) return res.status(503).json({ error: 'not connected' })
  try {
    const maxAgeSec = parseInt(req.query.maxAge) || 240
    const hint = req.query.hint || ''
    const hit = await getWhatsappOtp({ maxAgeSec, hint })
    res.json(hit || { code: null })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.get('/otp-debug', async (req, res) => {
  if (!isReady) return res.status(503).json({ error: 'not connected' })
  try { res.json(await getWhatsappChatsDebug(parseInt(req.query.n) || 15)) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Get chat history by chatId ───────────────────────────────────────────────

app.get('/history/:chatId', async (req, res) => {
  if (!isReady) return res.status(503).json({ error: 'not connected' })

  const { chatId } = req.params
  const limit = parseInt(req.query.limit) || 30

  try {
    const messages = await getChatHistory(chatId, limit)
    const formatted = messages
      .filter(m => m.body?.trim())
      .map(m => ({
        from:      m.fromMe ? 'Me' : (resolveContactName(m.from) || m._data?.notifyName || m.from),
        text:      m.body,
        timestamp: m.timestamp * 1000,
        time:      new Date(m.timestamp * 1000).toLocaleTimeString('en-IN', {
                     hour: '2-digit', minute: '2-digit',
                     hour12: true, timeZone: 'Asia/Kolkata',
                   }),
        isFromMe:  m.fromMe,
        chatId:    m.from,
      }))
    res.json({ messages: formatted, count: formatted.length })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Get chat history by contact name ────────────────────────────────────────

app.get('/history-by-name/:name', async (req, res) => {
  if (!isReady) return res.status(503).json({ error: 'not connected' })

  const { name } = req.params
  const limit = parseInt(req.query.limit) || 30

  try {
    const sessionsDir = path.join(os.homedir(), '.junior', 'sessions')
    const files = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json'))
    const sessions = files.map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8')) }
      catch { return null }
    }).filter(Boolean)

    let match = sessions.find(s =>
      s.chatName?.toLowerCase().includes(name.toLowerCase()) ||
      name.toLowerCase().includes(s.chatName?.toLowerCase() || ''))

    let chatId   = match?.chatId
    let chatName = match?.chatName

    // FIX 2: Session miss → search live WhatsApp chat list
    if (!chatId) {
      const client = getClient()
      const chats  = await client.getChats()
      const live   = chats.find(c =>
        c.name?.toLowerCase().includes(name.toLowerCase()) ||
        name.toLowerCase().includes(c.name?.toLowerCase() || ''))
      if (!live) return res.status(404).json({ error: 'chat not found', name })
      chatId   = live.id._serialized
      chatName = live.name
    }

    const messages = await getChatHistory(chatId, limit)
    const formatted = messages
      .filter(m => m.body?.trim())
      .map(m => ({
        from:      m.fromMe ? 'Me' : (resolveContactName(m.from) || chatName),
        text:      m.body,
        timestamp: m.timestamp * 1000,
        time:      new Date(m.timestamp * 1000).toLocaleTimeString('en-IN', {
                     hour: '2-digit', minute: '2-digit',
                     hour12: true, timeZone: 'Asia/Kolkata',
                   }),
        isFromMe:  m.fromMe,
        chatId,
        chatName,
      }))
    res.json({ messages: formatted, count: formatted.length, chatName })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Send message ─────────────────────────────────────────────────────────────

// PAIRING CODE re-link (the QR alternative): WhatsApp ▸ Linked Devices ▸ "Link with phone number"
// takes an 8-char code — no second screen needed, works when the user is away from the Mac.
app.get('/pair-code', async (req, res) => {
  try {
    const phone = String(req.query.phone || '').replace(/\D/g, '')
    if (phone.length < 10) return res.status(400).json({ error: 'need ?phone=+91…' })
    const client = getClient()
    const code = await client.requestPairingCode(phone)
    res.json({ code })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Number for a name from the LIVE chat list — WhatsApp chat ids literally carry it (<number>@c.us).
// This is how "save Rohan's number from whatsapp" works without touching Contacts at all.
app.get('/contact/:name', async (req, res) => {
  try {
    const name = String(req.params.name || '').toLowerCase()
    const client = getClient()
    const chats = await client.getChats()
    const hit = chats.find(c => !c.isGroup && c.name && (
      c.name.toLowerCase() === name || c.name.toLowerCase().includes(name) || name.includes(c.name.toLowerCase())))
    if (!hit) return res.status(404).json({ error: 'no chat with that name', name })
    const number = String(hit.id._serialized || '').replace(/@.*$/, '')
    res.json({ chatName: hit.name, number: number.startsWith('+') ? number : '+' + number })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Download a chat's recent media (images/videos/docs) → ~/Downloads/junior_saved. Honest counts only.
app.get('/download-media/:name', async (req, res) => {
  try {
    const name = String(req.params.name || '').toLowerCase()
    const limit = Math.min(parseInt(req.query.limit, 10) || 10, 25)
    const client = getClient()
    const chats = await client.getChats()
    const hit = chats.find(c => c.name && (c.name.toLowerCase().includes(name) || name.includes(c.name.toLowerCase())))
    if (!hit) return res.status(404).json({ error: 'chat not found', name })
    const msgs = await hit.fetchMessages({ limit: 60 })
    const os = await import('os'); const path = await import('path'); const fs = await import('fs')
    const out = path.join(os.homedir(), 'Downloads', 'junior_saved')
    fs.mkdirSync(out, { recursive: true })
    const saved = []
    for (const m of msgs.filter(m => m.hasMedia).slice(-limit).reverse()) {
      try {
        const media = await m.downloadMedia()
        if (!media?.data) continue
        const ext = (media.mimetype || '').split('/')[1]?.split(';')[0] || 'bin'
        const f = path.join(out, `wa_${hit.name.replace(/\W+/g, '_')}_${m.timestamp}.${ext}`)
        fs.writeFileSync(f, Buffer.from(media.data, 'base64'))
        saved.push(f)
      } catch {}
      if (saved.length >= limit) break
    }
    res.json({ chatName: hit.name, saved })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/send', async (req, res) => {
  if (!isReady) return res.status(503).json({ error: 'not connected' })
  const { chatId, text } = req.body
  if (!chatId || !text) return res.status(400).json({ error: 'chatId and text required' })
  try {
    await sendMessage(chatId, text)
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── List active sessions ─────────────────────────────────────────────────────

app.get('/sessions', (req, res) => {
  try {
    const sessionsDir = path.join(os.homedir(), '.junior', 'sessions')
    const files = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json'))
    const sessions = files.map(f => {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'))
        return {
          personKey:    s.personKey,
          chatName:     s.chatName,
          chatId:       s.chatId,
          lastActive:   s.lastActive,
          messageCount: s.messageCount,
        }
      } catch { return null }
    }).filter(Boolean)
    sessions.sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive))
    res.json({ sessions })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Closure detection — outgoing messages close contact_gap loops ────────────

onMessageSent(async (message) => {
  try {
    const chatJid  = message._data?.to || message.to || ''
    const name     = resolveContactName(chatJid) || message._data?.notifyName || chatJid
    const personKey = name.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '')
    if (!personKey) return
    const { checkClosure } = await import('../memory/closureMatcher.js')
    checkClosure({ kind: 'outgoing_message', person: personKey, text: message.body, ts: new Date().toISOString() }).catch(() => {})
  } catch {}
})

// ── Lifecycle handlers ───────────────────────────────────────────────────────

onReady(async () => {
  isReady = true
  connectedAs = getClient().info?.pushname || 'Manvir'
  console.log(`[wa-server] ✅ connected as ${connectedAs}`)
})

onDisconnected(async (reason) => {
  isReady = false
  console.log('[wa-server] disconnected:', reason)
})

// ── Start ────────────────────────────────────────────────────────────────────

console.log('[wa-server] initializing contacts...')
await initContactsResolver()

app.listen(PORT, () => {
  console.log(`[wa-server] HTTP server on port ${PORT}`)
  console.log(`[wa-server] GET  /status`)
  console.log(`[wa-server] GET  /history/:chatId`)
  console.log(`[wa-server] GET  /history-by-name/:name`)
  console.log(`[wa-server] POST /send`)
  console.log(`[wa-server] GET  /sessions`)
})
