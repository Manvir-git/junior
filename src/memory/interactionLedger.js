import fs from 'fs'
import path from 'path'
import os from 'os'

const LEDGER_FILE = path.join(os.homedir(), '.junior', 'interaction_ledger.jsonl')
const MAX_CACHE   = 2000
const DAY_MS      = 24 * 60 * 60 * 1000

export const GLOBAL_SPACING_MS = 30 * 60 * 1000

let _cache       = []
let _cacheLoaded = false

function loadCache() {
  if (_cacheLoaded) return
  _cacheLoaded = true
  try {
    const lines = fs.readFileSync(LEDGER_FILE, 'utf8').trim().split('\n').filter(Boolean)
    for (const line of lines) {
      try { _cache.push(JSON.parse(line)) } catch {}
    }
    if (_cache.length > MAX_CACHE) _cache = _cache.slice(-MAX_CACHE)
  } catch {}
}

export function logInteraction(entry) {
  loadCache()
  const record = { ts: new Date().toISOString(), ...entry }
  try {
    fs.mkdirSync(path.dirname(LEDGER_FILE), { recursive: true })
    fs.appendFileSync(LEDGER_FILE, JSON.stringify(record) + '\n')
  } catch {}
  _cache.push(record)
  if (_cache.length > MAX_CACHE) _cache = _cache.slice(-MAX_CACHE)
  return record
}

export function lastEntry(topicKey) {
  loadCache()
  for (let i = _cache.length - 1; i >= 0; i--) {
    if (_cache[i].topicKey === topicKey) return _cache[i]
  }
  return null
}

export function wasDeliveredWithin(topicKey, ms) {
  const entry = lastEntry(topicKey)
  if (!entry) return false
  return (Date.now() - new Date(entry.ts).getTime()) < ms
}

export function recordFeedback(topicKey, feedback) {
  return logInteraction({ type: 'feedback', topicKey, feedback })
}

// Returns fraction of deliveries for this triggerType that had 'ignored'/'dismissed' feedback,
// or no positive feedback (acted_on/edited) within 24h. Returns 0 if fewer than 3 deliveries.
export function ignoreRate(triggerType) {
  loadCache()
  // Only count deliveries old enough that the feedback window has closed AND recent enough to
  // still describe him (14-day horizon). Without the horizon a bad week muted a theme forever:
  // nothing delivered → nothing to engage with → rate frozen high → permanent silence.
  const HORIZON_MS = 14 * DAY_MS
  const deliveries = _cache.filter(e =>
    e.type === 'proactive' &&
    e.triggerType === triggerType &&
    (Date.now() - new Date(e.ts).getTime()) > DAY_MS &&
    (Date.now() - new Date(e.ts).getTime()) < HORIZON_MS
  )
  if (deliveries.length < 3) return 0

  let ignored = 0
  for (const delivery of deliveries) {
    const deliveryTs = new Date(delivery.ts).getTime()
    const positiveFeedback = _cache.find(e =>
      e.type === 'feedback' &&
      e.topicKey === delivery.topicKey &&
      new Date(e.ts).getTime() > deliveryTs &&
      new Date(e.ts).getTime() - deliveryTs < DAY_MS &&
      (e.feedback === 'acted_on' || e.feedback === 'edited')
    )
    if (!positiveFeedback) ignored++
  }
  return ignored / deliveries.length
}

export function lastProactiveTs() {
  loadCache()
  for (let i = _cache.length - 1; i >= 0; i--) {
    if (_cache[i].type === 'proactive') return _cache[i].ts
  }
  return null
}

// The most recent proactive delivery (with its topicKey) — so an engagement signal (Manvir replying
// or acting soon after) can be attributed back to the exact message he responded to.
export function lastProactiveEntry() {
  loadCache()
  for (let i = _cache.length - 1; i >= 0; i--) {
    if (_cache[i].type === 'proactive') return _cache[i]
  }
  return null
}

// Returns proactive entries with no later closure or feedback for the same topicKey
export function getOpenItems(maxAgeDays = 14) {
  loadCache()
  const cutoff = Date.now() - maxAgeDays * DAY_MS
  const open = []
  for (const entry of _cache) {
    if (entry.type !== 'proactive') continue
    const deliveryTs = new Date(entry.ts).getTime()
    if (deliveryTs < cutoff) continue
    const isClosed = _cache.some(e =>
      e.topicKey === entry.topicKey &&
      (e.type === 'closure' || e.type === 'feedback') &&
      new Date(e.ts).getTime() > deliveryTs
    )
    if (!isClosed) open.push(entry)
  }
  return open
}

// Mark proactive entries older than 48h with no closure/feedback as 'ignored'.
// Called on a schedule so ignoreRate() has real signal.
export function markStaleAsIgnored() {
  loadCache()
  const staleCutoff = Date.now() - 2 * DAY_MS
  for (const entry of _cache) {
    if (entry.type !== 'proactive') continue
    const deliveryTs = new Date(entry.ts).getTime()
    if (deliveryTs > staleCutoff) continue  // too recent

    const laterEntries = _cache.filter(e =>
      e.topicKey === entry.topicKey && new Date(e.ts).getTime() > deliveryTs
    )
    const hasPositive = laterEntries.some(e =>
      e.type === 'closure' ||
      (e.type === 'feedback' && (e.feedback === 'acted_on' || e.feedback === 'edited'))
    )
    if (hasPositive) continue

    const alreadyIgnored = laterEntries.some(e =>
      e.type === 'feedback' && e.feedback === 'ignored'
    )
    if (alreadyIgnored) continue

    recordFeedback(entry.topicKey, 'ignored')
  }
}
