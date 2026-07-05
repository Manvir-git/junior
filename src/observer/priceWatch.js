/**
 * priceWatch.js — memory-triggered proactivity, lane 1: things he wants to buy.
 *
 * The Vellum pattern: Junior reaches out when something in MEMORY becomes relevant,
 * not only when the world changes. "i want to buy X" → tracked in ~/.junior/wants.json;
 * a daily sweep pulls current ₹ prices from the web (median of snippet prices — heuristic,
 * labeled as approximate) and speaks up on a real drop (≥10% under the recorded baseline).
 *
 * Second lane: gentle resurfacing — a want untouched for 2+ weeks gets ONE reminder
 * through the proactive queue ("still want the X? I'm watching it at ~₹Y") and then
 * stays quiet unless the price moves. Controlled by proactive.priceWatch.
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'wants.json')

function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return { wants: [] } } }
function save(d) {
  try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(d, null, 2)); fs.renameSync(FILE + '.tmp', FILE) } catch {}
}

export function addWant(what) {
  const d = load()
  const w = String(what).trim()
  if (!w || w.length < 3) return null
  const key = w.toLowerCase()
  if (d.wants.some(x => x.key === key)) return d.wants.find(x => x.key === key)
  const entry = { key, what: w, addedAt: new Date().toISOString(), baseline: null, lastPrice: null, lastCheck: 0, resurfacedAt: null }
  d.wants.push(entry)
  save(d)
  console.log(`[price-watch] tracking: ${w}`)
  return entry
}

export function removeWant(what) {
  const d = load()
  const key = String(what).trim().toLowerCase()
  const before = d.wants.length
  d.wants = d.wants.filter(x => !(x.key.includes(key) || key.includes(x.key)))
  save(d)
  return before - d.wants.length
}

export function listWants() { return load().wants }

// ── Price extraction — median of ₹ figures found in search snippets ────────────
function extractPrices(results) {
  const prices = []
  for (const r of results) {
    const hay = `${r.title} ${r.snippet || ''}`
    for (const m of hay.matchAll(/(?:₹|rs\.?\s?|inr\s?)\s?([\d,]{3,10})/gi)) {
      const p = parseInt(m[1].replace(/,/g, ''), 10)
      if (p >= 100 && p <= 10000000) prices.push(p)
    }
  }
  if (prices.length < 2) return null
  prices.sort((a, b) => a - b)
  // trim obvious outliers (accessories at 1/10th, bundles at 10x)
  const med = prices[Math.floor(prices.length / 2)]
  const sane = prices.filter(p => p > med / 4 && p < med * 4)
  return sane[Math.floor(sane.length / 2)] ?? med
}

// Daily sweep: rotate through wants (max 3 per run — search backends are rate-touchy).
export async function checkPrices() {
  try {
    const { getControl } = await import('../config/controls.js')
    if (!getControl('proactive.priceWatch') || !getControl('proactive.all')) return
  } catch {}
  const d = load()
  if (!d.wants.length) return
  const due = d.wants.sort((a, b) => (a.lastCheck || 0) - (b.lastCheck || 0)).slice(0, 3)
  const { webSearch } = await import('../tools/webSearch.js')
  const { deliver } = await import('../utils/deliver.js')

  for (const w of due) {
    w.lastCheck = Date.now()
    let results = []
    try { results = await webSearch(`${w.what} price India buy`, 6) } catch {}
    const price = extractPrices(results)
    if (!price) continue
    w.lastPrice = price
    if (!w.baseline) {
      w.baseline = { price, at: new Date().toISOString() }
      console.log(`[price-watch] baseline for "${w.what}": ~₹${price}`)
      continue
    }
    if (price <= w.baseline.price * 0.9) {
      const dropPct = Math.round((1 - price / w.baseline.price) * 100)
      await deliver(
        `Price drop on something you wanted: ${w.what} is around ₹${price.toLocaleString('en-IN')} now — about ${dropPct}% under the ₹${w.baseline.price.toLocaleString('en-IN')} I first saw. Want me to pull the best listings?`,
        { topic: 'order deal', title: 'Junior · deal' }
      )
      w.baseline = { price, at: new Date().toISOString() }   // reset so we alert on the NEXT drop, not daily
    } else if (price >= w.baseline.price * 1.25) {
      w.baseline = { price, at: new Date().toISOString() }   // market moved up — rebase quietly
    }
  }
  save(d)
}

// Gentle resurfacing: a want he hasn't mentioned in 14+ days gets ONE nudge through the
// proactive queue (the one brain decides when/if to say it), then goes quiet.
export async function resurfaceWants() {
  try {
    const { getControl } = await import('../config/controls.js')
    if (!getControl('proactive.priceWatch') || !getControl('proactive.all')) return
  } catch {}
  const d = load()
  const now = Date.now()
  for (const w of d.wants) {
    if (w.resurfacedAt) continue
    if (now - new Date(w.addedAt).getTime() < 14 * 86400000) continue
    w.resurfacedAt = new Date().toISOString()
    try {
      const { enqueueCandidate } = await import('../recommendations/proactiveQueue.js')
      enqueueCandidate({
        type: 'memory_resurface',
        subject: `still wants: ${w.what}`,
        text: `Two weeks ago he said he wants ${w.what}${w.lastPrice ? ` — currently around ₹${w.lastPrice.toLocaleString('en-IN')}` : ''}. Worth one gentle check-in (buy it / keep watching / drop it).`,
        salience: 0.55,
        source: 'price-watch',
      })
    } catch {}
  }
  save(d)
}
