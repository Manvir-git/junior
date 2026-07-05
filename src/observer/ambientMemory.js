/**
 * ambientMemory.js — the pendant pattern (Limitless), using hardware he already owns.
 *
 * When ambient.memory is ON (default OFF — strictly opt-in), speech that reaches the
 * Mac but is NOT a command — the stuff the wake/broadcast gates currently discard —
 * gets kept instead: room conversation near the X, TV-adjacent talk, spoken thoughts.
 * Searchable later: "what was said about the trip?"
 *
 *   ~/.junior/ambient_log.jsonl — {ts, device, text}
 *
 * HONEST LIMIT (until the next phone build): the 13's always-on discards wakeless
 * audio ON-DEVICE by design, so today's ambient capture comes from transcripts that
 * already reach the Mac (the X's raw-audio path + gate rejects). Full room coverage
 * needs one flag in the phone app to forward ambient transcripts when this control
 * is on — flagged for the next deploy.
 *
 * Speaker labels: v1 stores none (diarization needs a heavier model); "who said it"
 * comes later. Retention 30 days, same scrub rules as screen memory.
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'ambient_log.jsonl')
const KEEP_DAYS = 30

let _ctl = null
import('../config/controls.js').then(m => { _ctl = m }).catch(() => {})

export function ambientOn() {
  try { return _ctl ? _ctl.getControl('ambient.memory') : false } catch { return false }
}

export function appendAmbient({ device = 'unknown', text = '' } = {}) {
  if (!ambientOn()) return false
  const t = String(text).trim()
  if (t.length < 12) return false                     // fragments aren't memories
  if (/^(hmm+|haan+|ok(ay)?|acha+|yes|no)$/i.test(t)) return false
  try {
    fs.appendFileSync(FILE, JSON.stringify({ ts: new Date().toISOString(), device, text: t.slice(0, 400) }) + '\n')
    return true
  } catch { return false }
}

export function searchAmbient(query, { max = 5 } = {}) {
  const STOP = new Set(['what', 'did', 'was', 'said', 'say', 'about', 'the', 'who', 'when', 'kaha', 'tell', 'me', 'conversation'])
  const terms = String(query).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !STOP.has(w))
  if (!terms.length) return []
  let lines = []
  try { lines = fs.readFileSync(FILE, 'utf8').trim().split('\n') } catch { return [] }
  const cutoff = Date.now() - KEEP_DAYS * 86400000
  const hits = []
  for (let i = lines.length - 1; i >= 0; i--) {
    let e; try { e = JSON.parse(lines[i]) } catch { continue }
    if (new Date(e.ts).getTime() < cutoff) break
    const hay = e.text.toLowerCase()
    let score = 0
    for (const t of terms) if (hay.includes(t)) score++
    if (score > 0) hits.push({ ...e, _score: score / terms.length })
  }
  hits.sort((a, b) => b._score - a._score || b.ts.localeCompare(a.ts))
  return hits.slice(0, max)
}
