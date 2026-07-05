import { onMessage, onMessageSent } from './whatsappClient.js'
import { runRealtimeReader } from '../messaging/index.js'
import { initContactsResolver, resolveContactName } from './contactsResolver.js'
import { getOrCreateSession, appendToSession } from './sessionManager.js'
import { recordContact } from '../observer/contactRecency.js'
import fs from 'fs'
import path from 'path'
import os from 'os'

initContactsResolver()

function normalizePersonKey(name) {
  return name.toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/__+/g, '_')
    .replace(/^_|_$/g, '')
}

const X_MESSAGES_FILE = path.join(os.homedir(), '.junior', 'x_messages.jsonl')

function appendMessage(entry) {
  try {
    fs.appendFileSync(X_MESSAGES_FILE, JSON.stringify(entry) + '\n')
  } catch (e) {
    console.error('[whatsapp] failed to write x_messages.jsonl:', e.message)
  }
}

onMessage(async (message) => {
  const chatJid = message.from

  // Skip status broadcasts and empty messages
  if (chatJid === 'status@broadcast' || message.id?.remote === 'status@broadcast') return
  if (!message.body || message.body.trim() === '') return

  const body    = message.body
  const isGroup = chatJid.includes('@g.us')

  const savedName  = resolveContactName(chatJid)
  const contact    = await message.getContact()
  const resolvedName = savedName || contact.name || contact.pushname || null

  // Skip unknown LID contacts with no saved name
  if (!resolvedName && chatJid.includes('@lid') && !message._data?.notifyName) return

  const name = resolvedName || contact.number || chatJid

  const personKey = normalizePersonKey(name)
  appendToSession(personKey, {
    from:      name,
    text:      body,
    time:      new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false }),
    timestamp: Date.now(),
    isFromMe:  false,
  })
  getOrCreateSession(chatJid, name).catch(() => {})

  const entry = {
    source:     'whatsapp_web',
    text:       body,
    isFromMe:   false,
    timestamp:  new Date(message.timestamp * 1000).toISOString(),
    senderName: name,
    chatJid,
    chatName:   name,
    isGroup,
    receivedAt: new Date().toISOString(),
  }

  appendMessage(entry)
  // PRESENT signal: "who pinged you" — they messaged you just now.
  recordContact(name, { fromMe: false, preview: body, source: 'whatsapp', isGroup })
  console.log(`[whatsapp] ← ${name}: ${body.slice(0, 60)}`)

  runRealtimeReader().catch(() => {})
})

onMessageSent(async (message) => {
  const chatJid = message._data?.to || message.to || ''
  const body    = message.body

  const savedName = resolveContactName(chatJid)
  const chat      = await message.getChat()
  const name      = savedName || chat.name || chatJid

  const personKey = normalizePersonKey(name)
  appendToSession(personKey, {
    from:      'Me',
    text:      body,
    time:      new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false }),
    timestamp: Date.now(),
    isFromMe:  true,
  })

  const entry = {
    source:     'whatsapp_web',
    text:       body,
    isFromMe:   true,
    timestamp:  new Date(message.timestamp * 1000).toISOString(),
    senderName: 'Manvir',
    chatJid,
    chatName:   name,
    isGroup:    chatJid.includes('@g.us'),
    receivedAt: new Date().toISOString(),
  }

  appendMessage(entry)
  // PRESENT signal: you reached out to them (for "you last messaged X N days ago").
  recordContact(name, { fromMe: true, preview: body, source: 'whatsapp', isGroup: chatJid.includes('@g.us') })
  console.log(`[whatsapp] → ${name}: ${body.slice(0, 60)}`)
})
