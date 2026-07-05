// The CANDIDATE QUEUE — the SENSE stage of Junior's unified proactive pipeline.
//
// Junior's event-driven senses (activitySynthesizer, icloudWatcher, hooks) used to speak DIRECTLY
// via deliver(), colliding with the scheduled proactiveReasoner — three voices, one thin dedup, so it
// nagged and repeated. Now those senses drop typed CANDIDATES here instead of speaking. The
// proactiveReasoner is the ONE brain that drains this queue, folds the candidates into its full-
// context judgment, and decides ONCE — with a single anti-fixation ledger + value bar — whether any
// of it is genuinely worth voicing. A candidate is something Junior COULD bring up; never a promise
// that it will.
//
// File-backed JSONL so it works across PM2 processes (junior-events enqueues; junior-scheduler, where
// the reasoner runs, drains). Drain is atomic-ish via rename so an enqueue racing a drain isn't lost.
import { readFileSync, writeFileSync, appendFileSync, renameSync, unlinkSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const FILE = join(homedir(), '.junior', 'proactive_candidates.jsonl')
const TTL_MS = 30 * 60 * 1000   // a candidate older than 30 min is stale — the moment it described passed
const MAX = 12

// Drop a candidate. shape: { type, subject, text, salience(0-1), evidence, source }
export function enqueueCandidate(c = {}) {
  if (!c || (!c.text && !c.subject)) return
  const rec = {
    type: c.type || 'observation',
    subject: String(c.subject || '').slice(0, 120),
    text: String(c.text || '').slice(0, 600),
    salience: typeof c.salience === 'number' ? Math.max(0, Math.min(1, c.salience)) : 0.5,
    evidence: String(c.evidence || '').slice(0, 300),
    source: c.source || 'unknown',
    ts: Date.now(),
  }
  try { appendFileSync(FILE, JSON.stringify(rec) + '\n') } catch {}
}

function parseFresh(raw) {
  const now = Date.now()
  return raw.trim().split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean).filter(c => now - c.ts < TTL_MS)
}

// Read fresh candidates AND clear the queue (the reasoner consumes them each run it actually reflects).
// Highest-salience first, capped. Atomic-ish: rename first so a concurrent enqueue lands in a new file.
export function drainCandidates() {
  const tmp = FILE + '.draining'
  let raw = ''
  try { renameSync(FILE, tmp); raw = readFileSync(tmp, 'utf8'); unlinkSync(tmp) } catch { return [] }
  return parseFresh(raw).sort((a, b) => (b.salience || 0) - (a.salience || 0)).slice(0, MAX)
}

// Read without clearing — for the change-gate (a new candidate = something happened = worth a look)
// and for urgency checks.
export function peekCandidates() {
  try { return parseFresh(readFileSync(FILE, 'utf8')) } catch { return [] }
}
