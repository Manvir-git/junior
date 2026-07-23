import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { EventEmitter } from 'events'

const CHAT_FILE   = path.join(homedir(), '.junior', 'mobile_chat.jsonl')
// Junior's OWN outbound messages — junior_messages.jsonl. For months these were appended to
// notifications.jsonl, the file that belongs to the PHONE/MAC notification CAPTURE: 616 of
// Junior's messages masqueraded as "captured notifications" while zero real ones landed
// (decode bug), poisoning any who-notified-me analysis. Never share those files again.
const NOTIFY_FILE = path.join(homedir(), '.junior', 'junior_messages.jsonl')

// In-process bus — server endpoints subscribe; writes broadcast to all SSE clients
export const chatBus = new EventEmitter()
chatBus.setMaxListeners(50)

// Notification bus — proactive messages, alerts, summaries
export const notifyBus = new EventEmitter()
notifyBus.setMaxListeners(50)

export function pushNotification(text, topic = 'general', title = 'Junior') {
  const entry = { text, topic, title, ts: new Date().toISOString(), read: false }
  try { fs.appendFileSync(NOTIFY_FILE, JSON.stringify(entry) + '\n') } catch {}
  notifyBus.emit('notification', entry)
  return entry
}

export function loadNotifications(limit = 50) {
  try {
    return fs.readFileSync(NOTIFY_FILE, 'utf8').trim().split('\n')
      .filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean).slice(-limit).reverse()
  } catch { return [] }
}

let _lastAppend = { content: '', at: 0 }
export function appendMessage(role, content, meta = {}) {
  // FEED DEDUP (Manvir: "Junior speaks 2 times"): the same reply can arrive twice back-to-back — a handler
  // deliver()s it (→ 'proactive') and the command path also logs it (→ 'assistant') — showing two identical
  // bubbles. Drop the second (never a real 'user' repeat; tight window; exact match).
  const now = Date.now()
  if (content && role !== 'user' && content === _lastAppend.content && (now - _lastAppend.at) < 15000) {
    return { role, content, ts: new Date().toISOString(), deduped: true }
  }
  _lastAppend = { content, at: now }
  const entry = {
    role,
    content,
    ts: new Date().toISOString(),
    ...meta,
  }
  try { fs.appendFileSync(CHAT_FILE, JSON.stringify(entry) + '\n') } catch {}
  // Only broadcast proactive messages via SSE — user/assistant/tool are handled
  // by the HTTP response directly, broadcasting causes duplicate bubbles.
  if (role === 'proactive') chatBus.emit('message', entry)
  return entry
}

export function loadHistory(limit = 60) {
  try {
    const lines = fs.readFileSync(CHAT_FILE, 'utf8').trim().split('\n').filter(Boolean)
    const all = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)

    // Dedup: collapse consecutive messages with identical content+role
    const deduped = []
    for (const msg of all) {
      const prev = deduped[deduped.length - 1]
      if (prev && prev.role === msg.role && prev.content === msg.content) continue
      deduped.push(msg)
    }
    return deduped.slice(-limit)
  } catch { return [] }
}
