// skipStore.js — the skip LEDGER: explicit skip taps recorded as their own signal, never as
// synthetic play events injected into song_registry (real history stays real). Skip = a WEAK,
// situational signal (Manvir's rule) — the per-mood-lane veto/exoneration math lives in
// profileBuilder, which reads this ledger UNION the organic behavioral skips it derives from
// real play events. A later completed listen exonerates; nothing here is a hard exclusion.
// Consumers: /music/skip (append), musicStats (skip counts), profileBuilder (veto + recentSkips).
import fs from 'fs'
import path from 'path'
import os from 'os'

const FILE = path.join(os.homedir(), '.junior', 'music_skips.json')
const MAX_ENTRIES = 1000   // ledger cap — oldest fall off, recency is what matters

function readLedger() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    return Array.isArray(data) ? data : []
  } catch { return [] }
}

// Atomic write (tmp + rename) so a crash mid-write never corrupts the ledger.
function writeLedger(ledger) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  const tmp = `${FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2))
  fs.renameSync(tmp, FILE)
}

export function addSkip(song, artist, ctx = {}) {
  const ledger = readLedger()
  ledger.push({
    song:    String(song   || '').trim(),
    artist:  String(artist || '').trim(),
    ts:      new Date().toISOString(),
    context: ctx || {},
  })
  writeLedger(ledger.length > MAX_ENTRIES ? ledger.slice(-MAX_ENTRIES) : ledger)
}

export function listSkips() {
  return readLedger()
}

// Skips within the last N hours (default 7 days — the same window the organic recentSkips uses).
export function recentSkips(hours = 7 * 24) {
  const cutoff = Date.now() - hours * 3600 * 1000
  return readLedger().filter(s => {
    const t = new Date(s.ts).getTime()
    return Number.isFinite(t) && t > cutoff
  })
}
