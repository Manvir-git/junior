// Instagram DM capture — persists every DM thread Junior READS into a durable ledger, so
// Instagram finally counts in "who do I talk to the most" (it was the one channel with zero
// persisted history: the DM engine reads the live screen and used to forget everything).
//
// Capture is a side effect of reading — no extra IG automation, no timestamps invented:
// IG's DOM gives no per-message times, so each message carries the time Junior SAW it
// (firstSeenAt). Dedup is content-based per contact, so re-reading a thread adds nothing.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { homedir } from 'os'

const LEDGER = path.join(homedir(), '.junior', 'ig_messages.jsonl')

function keyOf(person, m) {
  return crypto.createHash('sha1')
    .update(`${String(person).toLowerCase()}|${m.direction}|${String(m.text).slice(0, 200)}`)
    .digest('hex').slice(0, 16)
}

let _seen = null
function seenSet() {
  if (_seen) return _seen
  _seen = new Set()
  try {
    for (const l of fs.readFileSync(LEDGER, 'utf8').split('\n')) {
      if (!l) continue
      try { _seen.add(JSON.parse(l).dedup) } catch {}
    }
  } catch {}
  return _seen
}

// messages: [{text, direction:'in'|'out', id?}] from the geometry thread reader
export function persistIgThread(person, messages) {
  if (!person || !Array.isArray(messages) || !messages.length) return 0
  const seen = seenSet()
  let added = 0
  const now = new Date().toISOString()
  const lines = []
  for (const m of messages) {
    if (!m?.text || m.text === '[media]') continue
    const dedup = keyOf(person, m)
    if (seen.has(dedup)) continue
    seen.add(dedup)
    lines.push(JSON.stringify({
      firstSeenAt: now, source: 'instagram', chatName: person,
      text: String(m.text).slice(0, 300), isFromMe: m.direction === 'out', dedup,
    }))
    added++
  }
  if (lines.length) { try { fs.appendFileSync(LEDGER, lines.join('\n') + '\n') } catch {} }
  if (added) console.log(`[ig-capture] ${person}: +${added} message(s) persisted`)
  return added
}
