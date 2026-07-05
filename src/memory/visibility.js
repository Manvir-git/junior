import fs from 'fs'
import path from 'path'
import os from 'os'

const X_MESSAGES_FILE = path.join(os.homedir(), '.junior', 'x_messages.jsonl')
const PEOPLE_FILE     = path.join(os.homedir(), '.junior', 'memory', 'people.json')

// Maps x_messages 'source' field values to logical channel names
const SOURCE_TO_CHANNEL = {
  whatsapp_x:   'whatsapp',
  whatsapp_web: 'whatsapp',
  imessage_x:   'imessage',
  telegram_x:   'telegram',
  email:        'email',
}

// Channels we structurally cannot observe regardless of what the sources say
const NEVER_VISIBLE = new Set(['instagram', 'calls', 'in_person'])

// ── Live source detection — channels active in last 7 days ────────────────────

let _liveChannelsCache     = null
let _liveChannelsCacheTs   = 0
const LIVE_CACHE_TTL = 5 * 60 * 1000

function detectLiveChannels() {
  if (_liveChannelsCache && (Date.now() - _liveChannelsCacheTs) < LIVE_CACHE_TTL) {
    return _liveChannelsCache
  }

  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
  const activeChannels = new Set(['email'])  // email always assumed visible

  try {
    const lines = fs.readFileSync(X_MESSAGES_FILE, 'utf8').trim().split('\n').filter(Boolean)
    for (const line of lines.slice(-2000)) {
      try {
        const m = JSON.parse(line)
        const ts = new Date(m.receivedAt || m.ts || 0).getTime()
        if (ts > cutoff && m.source) {
          const ch = SOURCE_TO_CHANNEL[m.source]
          if (ch) activeChannels.add(ch)
        }
      } catch {}
    }
  } catch {}

  const result = {}
  for (const ch of [...activeChannels]) result[ch] = true
  for (const ch of NEVER_VISIBLE) result[ch] = false

  _liveChannelsCache   = result
  _liveChannelsCacheTs = Date.now()
  return result
}

// Public snapshot — static-looking but computed from recent messages
export const VISIBLE_CHANNELS = new Proxy({}, {
  get(_, key) { return detectLiveChannels()[key] ?? false },
})

// ── Person matching helpers ───────────────────────────────────────────────────

function toKey(name) {
  return (name || '').toLowerCase()
    .replace(/[^a-z0-9]/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '')
}

function personInMessage(personKey, m) {
  if (!personKey || personKey.length < 3) return false
  const chatKey   = toKey(m.chatName   || '')
  const senderKey = toKey(m.senderName || '')
  const match = (a, b) => a.length >= 3 && b.length >= 3 && (a === b || a.includes(b) || b.includes(a))
  return match(personKey, chatKey) || match(personKey, senderKey)
}

// ── Channel coverage — learned from message history ───────────────────────────

const _coverageCache = new Map()
const COVERAGE_TTL   = 5 * 60 * 1000

export function channelCoverage(personKey) {
  const cached = _coverageCache.get(personKey)
  if (cached && (Date.now() - cached.ts) < COVERAGE_TTL) return cached.result

  const liveChannels = detectLiveChannels()
  const cutoff60     = Date.now() - 60 * 24 * 60 * 60 * 1000
  const byChannel    = {}
  let totalSeen = 0

  try {
    const lines = fs.readFileSync(X_MESSAGES_FILE, 'utf8').trim().split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const m = JSON.parse(line)
        const ts = new Date(m.receivedAt || m.ts || 0).getTime()
        if (ts < cutoff60) continue
        if (!personInMessage(personKey, m)) continue
        const channel = SOURCE_TO_CHANNEL[m.source] || m.source || 'unknown'
        byChannel[channel] = (byChannel[channel] || 0) + 1
        totalSeen++
      } catch {}
    }
  } catch {}

  let visibleCount = 0
  for (const [ch, count] of Object.entries(byChannel)) {
    if (liveChannels[ch]) visibleCount += count
  }

  const visibleShare      = totalSeen > 0 ? visibleCount / totalSeen : 0
  const sampleConfidence  = totalSeen < 10 ? 'low' : totalSeen < 50 ? 'med' : 'high'

  // Per-channel fractions
  const channelFracs = {}
  for (const [ch, count] of Object.entries(byChannel)) {
    channelFracs[ch] = +(count / Math.max(totalSeen, 1)).toFixed(3)
  }
  // Zero out all known live channels that had no messages (so callers can see gaps)
  for (const ch of Object.keys(liveChannels)) {
    if (!(ch in channelFracs)) channelFracs[ch] = 0
  }

  const result = { ...channelFracs, visibleShare: +visibleShare.toFixed(3), totalSeen, sampleConfidence }
  _coverageCache.set(personKey, { result, ts: Date.now() })
  return result
}

// ── The gate every tracker calls ──────────────────────────────────────────────

export function claimConfidence(personKey) {
  // primary_channel override in people.json — manual wins over computation
  try {
    const people = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'))
    const person = people[personKey]
    if (person?.primary_channel) {
      const liveChannels = detectLiveChannels()
      if (!liveChannels[person.primary_channel]) return 'suppress'
    }
  } catch {}

  const c = channelCoverage(personKey)
  if (c.sampleConfidence === 'low')   return 'suppress'   // not enough data to judge
  if (c.visibleShare >= 0.7)          return 'confident'
  if (c.visibleShare >= 0.3)          return 'hedge'
  return 'suppress'  // mostly invisible channels
}
