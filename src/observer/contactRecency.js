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

// Names that are NOT a real person to track: the user himself, channels/newsletters, spam.
const SKIP_NAME_RE = /^(manvir|manvir singh|me|you)$|newsletter|offcampus|jobs? for|job alert|updates?$|broadcast|notification/i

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
