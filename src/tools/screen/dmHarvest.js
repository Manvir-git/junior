// MULTI-SOURCE STYLE HARVEST — Manvir: "read my chats and learn the words, from wherever — iMessage,
// WhatsApp, Insta, anywhere". Junior already reads iMessage (that's how it pulls OTPs, otpReader.js), so we
// mine HIS SENT messages there — thousands of real texts — into the style fingerprint ([[dm-style]]):
// GLOBAL (his overall spellings/typos, applies everywhere) + PER-CHAT (how he writes to each contact). No
// hardcoded vocabulary — the words come entirely from his own history. IG threads are harvested live by the
// reader; this backfills the big offline sources.

import { execFileSync } from 'child_process'
import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { textFromAttributedBody } from '../otpReader.js'
import { learnFromTexts } from './dmStyle.js'

// WhatsApp CHAT EXPORT harvest — the reliable WhatsApp path (the live whatsapp-web.js client's getChats is
// broken/deadlocked for this session, a known internals mismatch). Reads an exported `_chat.txt`, pulls out
// HIS messages (sender matching /manvir/), and learns them — his Punjabi-friend Hinglish, the variety the
// English-heavy iMessage lacked. Privacy: only aggregate word-counts stored. Never learns the contact's side.
const WA_LINE_RE = /^\[(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?)\]\s+(.+?):\s+([\s\S]*)$/i
const WA_JUNK = /omitted|end-to-end encrypted|https?:\/\/|Waiting for this message|was deleted|You deleted|changed the|added you|null/i
export async function harvestWhatsAppExport(txtPath, { profile = true } = {}) {
  let raw
  try { raw = fs.readFileSync(txtPath, 'utf8') } catch (e) { return { ok: false, source: 'wa-export', error: String(e.message) } }
  const msgs = []; let cur = null
  for (const line of raw.split('\n')) {
    const m = line.match(WA_LINE_RE)
    if (m) { if (cur) msgs.push(cur); cur = { sender: m[3].trim(), text: m[4].trim() } }
    else if (cur && line.trim()) cur.text += ' ' + line.trim()
  }
  if (cur) msgs.push(cur)
  const counts = {}; for (const m of msgs) counts[m.sender] = (counts[m.sender] || 0) + 1
  const manvir = Object.keys(counts).find(s => /manvir/i.test(s))
  if (!manvir) return { ok: false, source: 'wa-export', error: 'no /manvir/ sender', senders: Object.keys(counts).slice(0, 4) }
  const contact = Object.keys(counts).find(s => s !== manvir) || 'wa'
  const clean = msgs.filter(m => m.text && !WA_JUNK.test(m.text))
  const mine = clean.filter(m => m.sender === manvir).map(m => m.text)
  if (!mine.length) return { ok: false, source: 'wa-export', error: 'no messages from you' }
  // Key by FIRST NAME (normalized) so the same person's WhatsApp + Instagram lexicons/profile merge.
  const key = String(contact).trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 40) || 'wa'
  learnFromTexts(mine, key)               // aggregate word-counts (style)
  // + a per-chat CONTEXT PROFILE from BOTH sides (a summary, not the transcript) so replies stay on-topic.
  let profileText = null
  if (profile) {
    try {
      // DEEP profile — the offline export can afford the hierarchical whole-chat pass (understands the person
      // + bond + history + emotional register, not just the topic).
      const { generateDeepProfile } = await import('./dmMemory.js')
      profileText = await generateDeepProfile(key, clean.map(m => ({ direction: m.sender === manvir ? 'out' : 'in', text: m.text })))
    } catch {}
  }
  return { ok: true, source: 'wa-export', messages: mine.length, contact, chatKey: key, profile: !!profileText }
}

const IMSG_DB = join(homedir(), 'Library/Messages/chat.db')

// Harvest his SENT iMessages, grouped by contact handle. Big chats become per-chat lexicons; every message
// feeds the global one. Body lives in attributedBody on modern macOS (text column is NULL) — decoded via the
// same helper otpReader uses. `nameFor(handle)` optional → map a phone/email to a name so the per-chat
// lexicon keys match how you'd refer to them elsewhere ("amrit" not "+1732…").
export function harvestIMessage({ maxMessages = 20000, minPerChat = 15, nameFor = null } = {}) {
  let raw
  try {
    const sql = `SELECT h.id, COALESCE(m.text,''), COALESCE(hex(m.attributedBody),'') `
      + `FROM message m JOIN handle h ON m.handle_id=h.ROWID `
      + `WHERE m.is_from_me=1 ORDER BY m.date DESC LIMIT ${maxMessages}`
    raw = execFileSync('sqlite3', ['-readonly', '-separator', '\x1f', IMSG_DB, sql], { encoding: 'utf8', timeout: 30000, maxBuffer: 128 * 1024 * 1024 })
  } catch (e) {
    return { ok: false, source: 'imessage', error: 'iMessage DB unreadable — grant Full Disk Access. (' + String(e.message || e).slice(0, 80) + ')' }
  }
  const byChat = {}
  for (const line of raw.split('\n')) {
    if (!line) continue
    const parts = line.split('\x1f')
    const handle = parts[0]
    const text = (parts[1] && parts[1].trim()) ? parts[1] : textFromAttributedBody(parts[2] || '')
    if (!text || !handle) continue
    ;(byChat[handle] = byChat[handle] || []).push(text)
  }
  let chats = 0, total = 0
  for (const [handle, texts] of Object.entries(byChat)) {
    total += texts.length
    if (texts.length >= minPerChat) {
      const key = (nameFor && nameFor(handle)) || handle       // resolved name if available, else the handle
      learnFromTexts(texts, key)                               // per-chat (+ global, inside learnFromTexts)
      chats++
    } else {
      learnFromTexts(texts, null)                              // small chat → global only
    }
  }
  return { ok: true, source: 'imessage', messages: total, chats, handles: Object.keys(byChat).length }
}

// WhatsApp harvest runs INSIDE the junior-whatsapp process (it holds the single whatsapp-web session — a
// second connection from here would conflict). See `harvestWhatsAppSent` + the once-a-day on-ready hook in
// src/whatsapp/whatsappClient.js. Nothing to run from this module.

// Instagram: walk his DM inbox via the reader and learn his SENT messages per thread. Needs Chrome logged
// into IG (drives the real browser); per-chat so his Punjabi-friend spellings land in per-chat lexicons.
// Slow (~seconds/thread) — run when at the Mac. Privacy: only aggregate word-counts stored.
export async function harvestInstagram({ windowId = null, maxThreads = 25 } = {}) {
  const { scanInbox, readThread } = await import('./igDmLoop.js')
  const { learnFromMessages } = await import('./dmStyle.js')
  const { mac } = await import('./macControl.js')
  const winClause = windowId ? `(first window whose id is ${windowId})` : 'front window'
  const nav = async (u) => { try { await execFileSync('osascript', ['-e', `tell application "Google Chrome" to set URL of active tab of ${winClause} to "${u}"`], { timeout: 8000 }) } catch {}; await new Promise(r => setTimeout(r, 2800)) }
  await nav('https://www.instagram.com/direct/inbox/'); await mac.activate('Google Chrome')
  const inbox = await scanInbox(windowId)
  if (!inbox || inbox.error || !(inbox.threads && inbox.threads.length)) return { ok: false, source: 'instagram', error: 'inbox unreadable — is Chrome logged into Instagram?' }
  let total = 0, done = 0
  for (const th of inbox.threads.slice(0, maxThreads)) {
    try {
      const url = th.href.indexOf('http') === 0 ? th.href : ('https://www.instagram.com' + th.href)
      await nav(url); await mac.activate('Google Chrome')
      const p = await readThread(windowId)
      if (p.error || !p.ok) continue
      total += learnFromMessages(p.messages, th.name || 'ig'); done++
    } catch {}
  }
  return { ok: true, source: 'instagram', messages: total, chats: done }
}
