// Contact recency ledger — the source of truth for "who pinged you / who you talked to, when".
// Every inbound and outbound message updates this. Decoupled from the (fragmented) people
// models on purpose: no name-matching, no schema mismatch — just a fast recency map that the
// world_state synthesizer reads to populate peopleActiveToday (a core PRESENT signal).

import fs from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'

const FILE = join(JUNIOR_DIR, 'contact_recency.json')

function read() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} }
}
function write(data) {
  try {
    const tmp = FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
    fs.renameSync(tmp, FILE)
  } catch {}
}

function keyOf(name) {
  return String(name || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown'
}

// Names that are NOT a real person to track: the user themselves, channels/newsletters, spam.
// The user's own name comes from the profile config — never hardcoded (Junior is a product).
import { ownerName } from '../profile.js'
function skipName(name) {
  const n = String(name).trim()
  const own = ownerName()
  if (own && own !== 'the user') {
    const first = own.split(/\s+/)[0]
    if (n.toLowerCase() === own.toLowerCase() || n.toLowerCase() === first.toLowerCase()) return true
  }
  return /^(me|you)$|newsletter|offcampus|jobs? for|job alert|updates?$|broadcast|notification/i.test(n)
}
const SKIP_NAME_RE = { test: skipName }   // drop-in for the old regex's .test() call sites

// Record a message touch. fromMe=false → they pinged you; fromMe=true → you reached out.
export function recordContact(name, { fromMe = false, preview = '', source = 'whatsapp', isGroup = false, at = null } = {}) {
  if (!name || isGroup) return
  if (SKIP_NAME_RE.test(String(name).trim())) return
  const data = read()
  const key  = keyOf(name)
  // `at` = the real message time (e.g. iMessage's own timestamp) so "pinged you X ago" is accurate,
  // not just when the observer happened to ingest it. Defaults to now for live streams (WhatsApp).
  const ts   = at ? new Date(at).toISOString() : new Date().toISOString()
  const prev = data[key] || {}
  // Never let an OLDER message overwrite a newer recorded contact (batch ingestion can be out of order).
  const prevInbound = prev.lastInboundAt ? new Date(prev.lastInboundAt).getTime() : 0
  const keepInbound = !fromMe && new Date(ts).getTime() < prevInbound
  data[key] = {
    name,
    source,
    lastContactAt:   new Date(ts).getTime() > new Date(prev.lastContactAt ?? 0).getTime() ? ts : (prev.lastContactAt ?? ts),
    lastDirection:   fromMe ? 'sent' : 'received',
    // lastInbound = last time THEY messaged you (what "who pinged you" needs)
    lastInboundAt:   fromMe ? (prev.lastInboundAt ?? null) : (keepInbound ? prev.lastInboundAt : ts),
    lastPreview:     preview ? String(preview).slice(0, 80) : (prev.lastPreview ?? null),
    msgCount24h:     withinDay(prev.lastContactAt) ? (prev.msgCount24h ?? 0) + 1 : 1,
  }
  write(data)
}

function withinDay(iso) {
  return iso && (Date.now() - new Date(iso).getTime()) < 24 * 3600000
}

// People active in the last `hours` — sorted most-recent first. Used by world_state.
export function getActiveContacts(hours = 24) {
  const data = read()
  const cutoff = Date.now() - hours * 3600000
  const out = []
  for (const [key, c] of Object.entries(data)) {
    const t = c.lastContactAt ? new Date(c.lastContactAt).getTime() : 0
    if (t < cutoff) continue
    out.push({
      name:          c.name ?? key.replace(/_/g, ' '),
      lastContactAt: c.lastContactAt,
      lastInboundAt: c.lastInboundAt ?? null,
      pingedYou:     !!c.lastInboundAt && (Date.now() - new Date(c.lastInboundAt).getTime()) < hours * 3600000,
      minsAgo:       Math.round((Date.now() - t) / 60000),
      preview:       c.lastPreview ?? null,
      msgCount24h:   c.msgCount24h ?? 1,
    })
  }
  out.sort((a, b) => new Date(b.lastContactAt) - new Date(a.lastContactAt))
  return out
}

// "Who does the user talk to the most" — EVERY communication channel merged into one ledger
// per person, over a trailing window:
//   • messages — x_messages.jsonl (WhatsApp Web + iMessage capture; chatName/isFromMe/isGroup/ts)
//   • calls    — call_log.jsonl (phone/FaceTime from the Mac CallHistory DB; direction/seconds)
//   • instagram — no persisted DM stream yet (the IG loop reads the live screen); the channels
//     field is ready for it the day a capture exists.
// Ranked by total interactions (a call counts like a message — it IS talking). 1:1 chats only;
// groups excluded. Receive-only entries with zero calls = broadcast/channel noise, dropped.
// contact_recency's msgCount24h is a rolling streak counter, useless for ranking.
export function getTopContacts(days = 30, n = 8) {
  const cutoff = Date.now() - days * 86400000
  const byKey = {}
  const touch = name => {
    const k = String(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    if (!byKey[k]) byKey[k] = { name, msgs: 0, calls: 0, talkMins: 0, sent: 0, received: 0, lastAt: 0, channels: new Set() }
    return byKey[k]
  }

  try {
    const raw = fs.readFileSync(join(JUNIOR_DIR, 'x_messages.jsonl'), 'utf8')
    for (const line of raw.split('\n')) {
      if (!line) continue
      let m
      try { m = JSON.parse(line) } catch { continue }
      if (m.isGroup) continue
      const name = m.chatName ?? m.contact
      if (!name || SKIP_NAME_RE.test(String(name).trim())) continue
      const ts = new Date(m.timestamp ?? m.receivedAt ?? 0).getTime()
      if (!ts || ts < cutoff) continue
      const e = touch(name)
      e.msgs++
      if (m.isFromMe) e.sent++; else e.received++
      if (ts > e.lastAt) e.lastAt = ts
      e.channels.add(m.source === 'imessage' ? 'imessage' : 'whatsapp')
    }
  } catch {}

  // Instagram DMs — captured whenever Junior reads a thread (ig_messages.jsonl, dedup'd at
  // write time; firstSeenAt = when Junior saw it, IG's DOM has no real timestamps)
  try {
    const raw = fs.readFileSync(join(JUNIOR_DIR, 'ig_messages.jsonl'), 'utf8')
    for (const line of raw.split('\n')) {
      if (!line) continue
      let m
      try { m = JSON.parse(line) } catch { continue }
      const name = m.chatName
      if (!name || SKIP_NAME_RE.test(String(name).trim())) continue
      const ts = new Date(m.firstSeenAt ?? 0).getTime()
      if (!ts || ts < cutoff) continue
      const e = touch(name)
      e.msgs++
      if (m.isFromMe) e.sent++; else e.received++
      if (ts > e.lastAt) e.lastAt = ts
      e.channels.add('instagram')
    }
  } catch {}

  try {
    const raw = fs.readFileSync(join(JUNIOR_DIR, 'call_log.jsonl'), 'utf8')
    const seenCall = new Set()
    for (const line of raw.split('\n')) {
      if (!line) continue
      let c
      try { c = JSON.parse(line) } catch { continue }
      const name = c.name
      if (!name || SKIP_NAME_RE.test(String(name).trim())) continue
      const ts = new Date(c.ts ?? 0).getTime()
      if (!ts || ts < cutoff) continue
      const dedup = `${name}::${c.ts}`          // restart replays left a few duplicate rows
      if (seenCall.has(dedup)) continue
      seenCall.add(dedup)
      const e = touch(name)
      e.calls++
      if (c.answered) e.talkMins += (c.seconds || 0) / 60
      if (c.direction === 'outgoing') e.sent++; else e.received++
      if (ts > e.lastAt) e.lastAt = ts
      e.channels.add('call')
    }
  } catch {}

  return Object.values(byKey)
    .filter(e => e.calls > 0 || e.sent > 0)   // calls are inherently personal; msg-only needs him participating
    .map(e => ({ ...e, interactions: e.msgs + e.calls, talkMins: Math.round(e.talkMins) }))
    .sort((a, b) => b.interactions - a.interactions)
    .slice(0, n)
    .map(e => ({ ...e, lastAt: new Date(e.lastAt).toISOString(), channels: [...e.channels] }))
}
