// larder.js — Junior's KNOWLEDGE LARDER: a decaying store of pre-computed, deck-ready results.
//
// The two-tier trick that dissolves the quality-vs-speed tension: a WARM path (already fetched,
// cross-checked, high quality → served instantly) and a COLD path (computed live, fast, quality may
// vary). Expensive results (news fetch + article ledes + images, a Wikipedia explainer with images)
// are cached here keyed by (category, normalized command). A repeat ask is instant; a Warmer keeps
// the common ones fresh in the background. Decay is per-content-type + LRU so it never piles up.
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { homedir } from 'os'

const DIR = path.join(homedir(), '.junior', 'larder')
fs.mkdirSync(DIR, { recursive: true })

// How long a result stays "fresh" by content type — news decays in minutes, an encyclopedia entry in
// weeks. A slightly-stale warm hit is still served instantly AND refreshed in the background.
const TTL = {
  news: 20 * 60e3,
  explainer: 10 * 24 * 3600e3,
  weather: 45 * 60e3,
  research: 6 * 3600e3,
  shop: 3 * 3600e3,      // prices/stock drift — a few hours, then re-explore
  default: 60 * 60e3,
}
const MAX_ENTRIES = 200

const norm = s => String(s).toLowerCase().trim().replace(/[?.!]+$/, '').replace(/\s+/g, ' ')
const keyOf = (category, cmd) => `${category}|${norm(cmd)}`
const fileFor = key => path.join(DIR, crypto.createHash('sha1').update(key).digest('hex').slice(0, 16) + '.json')

/// A fresh warm hit, or null. `stale` (past TTL but present) callers may serve-then-refresh.
export function larderGet(category, cmd, { allowStale = false } = {}) {
  try {
    const f = fileFor(keyOf(category, cmd))
    if (!fs.existsSync(f)) return null
    const e = JSON.parse(fs.readFileSync(f, 'utf8'))
    const ttl = TTL[category] ?? TTL.default
    const age = Date.now() - e.at
    e.stale = age > ttl
    if (e.stale && !allowStale) return null
    e.lastAccessed = Date.now(); e.hits = (e.hits || 0) + 1
    try { fs.writeFileSync(f, JSON.stringify(e)) } catch {}
    return e   // { card, reply, at, stale, provenance:'warm', ... }
  } catch { return null }
}

/// Does a FRESH entry exist? (Read-only — does not bump LRU/hits; for the Warmer's skip check.)
export function larderHas(category, cmd) {
  try {
    const f = fileFor(keyOf(category, cmd))
    if (!fs.existsSync(f)) return false
    const e = JSON.parse(fs.readFileSync(f, 'utf8'))
    return (Date.now() - e.at) <= (TTL[category] ?? TTL.default)
  } catch { return false }
}

/// Store a computed result (the expensive card + its spoken reply) for next time.
export function larderPut(category, cmd, { card, reply }) {
  if (!card && !reply) return
  try {
    fs.writeFileSync(fileFor(keyOf(category, cmd)), JSON.stringify({
      category, cmd: norm(cmd), card: card || null, reply: reply || '',
      at: Date.now(), lastAccessed: Date.now(), hits: 0, provenance: 'warm',
    }))
    prune()
  } catch {}
}

/// Evict the expired, then the least-recently-used beyond the cap, so the larder never piles up.
function prune() {
  try {
    const now = Date.now()
    const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json')).map(f => {
      const p = path.join(DIR, f)
      try { const e = JSON.parse(fs.readFileSync(p, 'utf8')); return { p, e } } catch { return { p, e: null } }
    })
    const live = []
    for (const { p, e } of files) {
      const dead = !e || (now - e.at) > 3 * (TTL[e.category] ?? TTL.default)   // long-expired → gone
      if (dead) { try { fs.unlinkSync(p) } catch {} } else live.push({ p, e })
    }
    if (live.length > MAX_ENTRIES) {
      live.sort((a, b) => (a.e.lastAccessed || 0) - (b.e.lastAccessed || 0))
      for (const { p } of live.slice(0, live.length - MAX_ENTRIES)) { try { fs.unlinkSync(p) } catch {} }
    }
  } catch {}
}

/// Is this category worth larder-ing? (Only the expensive, cacheable content kinds.)
export function larderable(category) {
  return category === 'news' || category === 'explainer' || category === 'research' || category === 'shop'
}
