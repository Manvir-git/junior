// Standing price watches — the "always with me" half of purchase intelligence.
//
// Every serious purchase inquiry auto-creates a watch (Manvir's decision 2026-07-12: "auto-create,
// tell me it did"). Junior then re-checks the price twice a day and pings ONLY on real movement
// (≥5% drop below the best seen) or when a major India sale window is about to open — the two
// moments "best time to buy" advice actually becomes actionable.
//
// Deterministic by design: the sale calendar is code, the drop rule is code; no LLM in the loop.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const WATCH_FILE = join(homedir(), '.junior', 'price_watches.json')
const MAX_WATCHES = 10
const EXPIRY_DAYS = 45
const DROP_PCT = 0.05

const load = () => { try { return JSON.parse(fs.readFileSync(WATCH_FILE, 'utf8')) } catch { return { watches: [] } } }
const save = (s) => { try { fs.writeFileSync(WATCH_FILE, JSON.stringify(s, null, 2)) } catch {} }
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()

// ── India sale calendar (recurring windows; dates are the reliable annual pattern) ───────────
const INDIA_SALES = [
  { name: 'Republic Day sales',            m: 1,  d: 24, len: 4 },
  { name: 'Summer sales (Amazon/Flipkart)', m: 5,  d: 1,  len: 7 },
  { name: 'Prime Day / mid-year sales',    m: 7,  d: 14, len: 4 },
  { name: 'Independence Day sales',        m: 8,  d: 12, len: 5 },
  { name: 'Big Billion Days / Great Indian Festival', m: 10, d: 1, len: 10 },
  { name: 'Diwali sales',                  m: 10, d: 25, len: 12 },
  { name: 'Year-end sales',                m: 12, d: 26, len: 6 },
]

// Next sale window from `now` → { name, startsAt, daysAway, active }.
export function nextSaleWindow(now = new Date()) {
  const y = now.getFullYear()
  let best = null
  for (const yy of [y, y + 1]) {
    for (const s of INDIA_SALES) {
      const start = new Date(yy, s.m - 1, s.d)
      const end = new Date(yy, s.m - 1, s.d + s.len)
      if (end < now) continue
      const daysAway = Math.max(0, Math.round((start - now) / 86400e3))
      const cand = { name: s.name, startsAt: start.toISOString().slice(0, 10), daysAway, active: start <= now && now <= end }
      if (!best || daysAway < best.daysAway) best = cand
    }
    if (best) break
  }
  return best
}

// One human line of timing advice for a purchase verdict.
export function saleTimingLine(now = new Date()) {
  const w = nextSaleWindow(now)
  if (!w) return ''
  if (w.active) return `${w.name} are ON right now — good moment to buy.`
  if (w.daysAway <= 21) return `${w.name} start around ${w.startsAt} (~${w.daysAway} days) — worth waiting if you're not in a hurry.`
  return `No major sale window soon (next: ${w.name}, ${w.startsAt}) — if the price is fair, no reason to wait.`
}

// ── Watch CRUD ────────────────────────────────────────────────────────────────
export function addWatch({ product, price = null, site = null, url = null }) {
  if (!product || norm(product).length < 3) return null
  const s = load()
  const key = norm(product)
  const existing = s.watches.find(w => w.key === key)
  if (existing) { existing.expiresAt = new Date(Date.now() + EXPIRY_DAYS * 86400e3).toISOString(); save(s); return existing }
  const w = {
    key, product: String(product).slice(0, 80),
    bestPrice: price, bestSite: site, url,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + EXPIRY_DAYS * 86400e3).toISOString(),
    saleAlerted: {}, lastCheck: null,
  }
  s.watches.unshift(w)
  s.watches = s.watches.slice(0, MAX_WATCHES)
  save(s)
  return w
}

export function listWatches() { return load().watches.filter(w => new Date(w.expiresAt) > new Date()) }

// "stop watching the apple watch" → drops matching watches; returns what was removed.
export function removeWatchMatching(text) {
  const s = load()
  const t = norm(text)
  const words = new Set(t.split(' ').filter(w => w.length > 2))
  const removed = s.watches.filter(w => {
    const kw = w.key.split(' ').filter(x => x.length > 2)
    // Long titles ("Apple Watch SE 2nd gen 40mm") must match on the words a human would say
    // ("apple watch") — two significant hits suffice; single-word products need their one word.
    return kw.length && kw.filter(x => words.has(x)).length >= Math.min(2, kw.length)
  })
  if (removed.length) { s.watches = s.watches.filter(w => !removed.includes(w)); save(s) }
  return removed
}

// ── The tick — scheduler runs this twice a day ────────────────────────────────
// Cheap price probe: search "<product> price", harvest ₹ figures from titles/snippets of
// marketplace hits. Coarse but honest — a real 5%+ drop in the min shows up here.
const MARKET = /amazon\.|flipkart\.|croma\.|reliancedigital\.|vijaysales\.|tatacliq\./i
function priceFrom(str) {
  const hits = String(str || '').match(/₹\s?([\d,]{4,})|rs\.?\s?([\d,]{4,})/gi) || []
  const nums = hits.map(h => parseInt(h.replace(/[^\d]/g, ''), 10)).filter(n => n >= 500 && n < 10_000_000)
  return nums.length ? Math.min(...nums) : null
}

export async function tickWatches() {
  const s = load()
  const now = new Date()
  const active = s.watches.filter(w => new Date(w.expiresAt) > now)
  if (!active.length) return { checked: 0, pinged: 0 }
  const { webSearch } = await import('../tools/webSearch.js')
  const { deliver } = await import('../utils/deliver.js')
  let pinged = 0

  for (const w of active) {
    w.lastCheck = now.toISOString()
    let hits = []
    try { hits = await webSearch(`${w.product} price India`, 10) } catch {}
    const marketHits = (hits || []).filter(h => MARKET.test(h.url || ''))
    const prices = marketHits.map(h => ({ p: priceFrom(`${h.title} ${h.snippet}`), site: (h.url.match(/https?:\/\/(?:www\.)?([^/]+)/) || [])[1] })).filter(x => x.p)
    if (prices.length) {
      const min = prices.reduce((a, b) => (a.p <= b.p ? a : b))
      if (w.bestPrice == null) { w.bestPrice = min.p; w.bestSite = min.site }
      else if (min.p < w.bestPrice * (1 - DROP_PCT)) {
        const was = w.bestPrice
        w.bestPrice = min.p; w.bestSite = min.site
        await deliver(
          `Price drop on the ${w.product}: ₹${min.p.toLocaleString('en-IN')} on ${min.site} (was ₹${was.toLocaleString('en-IN')}). Want me to open it?`,
          { topic: 'task price-watch', title: 'Junior · price watch' }
        ).catch(() => {})
        pinged++
      }
    }
    // Sale-window heads-up: once per window, 7 days out or when it opens.
    const win = nextSaleWindow(now)
    if (win && (win.active || win.daysAway <= 7) && !w.saleAlerted[win.name]) {
      w.saleAlerted[win.name] = now.toISOString()
      await deliver(
        win.active
          ? `${win.name} are live — good window for the ${w.product}${w.bestPrice ? ` (best seen: ₹${w.bestPrice.toLocaleString('en-IN')})` : ''}.`
          : `${win.name} start ${win.startsAt} — if you still want the ${w.product}, that's the window to buy.`,
        { topic: 'task price-watch', title: 'Junior · price watch' }
      ).catch(() => {})
      pinged++
    }
  }
  save(s)
  return { checked: active.length, pinged }
}
