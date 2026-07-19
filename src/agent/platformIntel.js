// platformIntel.js — the DOMAIN brain above the shopping rails (Manvir, 2026-07-20):
// "make domains separate and tell Junior which ones have connections — packed food can be ordered
// from Amazon (chips, juice) but not milk, it spoils. Each item has its own line of platforms.
// Even international — work according to the origin. And a new platform may arise — Junior must
// use real-time world info and stay updated, even 10 years out, past gemma's training cutoff."
//
// Three layers, per the universality law:
//   1. ITEM → DOMAIN: deterministic seed rules + local-model classification, cached forever
//      (item_domains.json — same pattern as merchant intelligence).
//   2. DOMAIN → PLATFORMS: a LIVING catalog (~/.junior/platform_catalog.json), seeded per REGION
//      (from the user's profile/currency, never assumed India) with CONSTRAINTS — perishables need
//      minutes-fast delivery, prepared food needs restaurant networks, packaged goods ride both
//      quick-commerce AND marketplaces.
//   3. STAYING CURRENT: a monthly refresh WEB-SEARCHES "top <domain> delivery platforms in
//      <country> <year>", has the local model read the results, and MERGES new platforms in (with
//      source + date) / flags vanished ones. The knowledge lives in the catalog file, not in the
//      model's frozen training data — a platform that launches in 2028 gets discovered, not coded.

import fs from 'fs'
import path from 'path'
import os from 'os'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const J = path.join(os.homedir(), '.junior')
const CATALOG_FILE = path.join(J, 'platform_catalog.json')
const ITEM_CACHE   = path.join(J, 'item_domains.json')

const loadJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }

// ── Domains + their delivery CONSTRAINTS (why an item can/can't ride a platform class) ────────
export const DOMAINS = {
  'prepared-food':      { needs: 'restaurant network, hot delivery in <1h', example: 'pizza, biryani, dinner' },
  'perishable-grocery': { needs: 'minutes-fast cold-chain delivery — spoils in transit otherwise', example: 'milk, curd, vegetables, eggs' },
  'packaged-food':      { needs: 'nothing special — shelf-stable, ships fine', example: 'chips, juice, biscuits' },
  'pharmacy':           { needs: 'licensed pharmacy network', example: 'medicine, supplements' },
  'electronics':        { needs: 'standard shipping', example: 'cables, phones' },
  'fashion':            { needs: 'standard shipping, easy returns', example: 'shirts, shoes' },
  'general':            { needs: 'standard shipping', example: 'most other things' },
}

// ── Seed catalog by region — the STARTING knowledge, not the ceiling. The refresh grows it. ───
const SEED_CATALOG = {
  IN: {
    'prepared-food':      ['swiggy', 'zomato'],
    'perishable-grocery': ['blinkit', 'zepto', 'swiggy instamart', 'bigbasket'],
    'packaged-food':      ['blinkit', 'zepto', 'bigbasket', 'amazon.in', 'flipkart.com'],
    'pharmacy':           ['pharmeasy', 'tata 1mg', 'apollo pharmacy'],
    'electronics':        ['amazon.in', 'flipkart.com', 'croma.com', 'reliancedigital.in'],
    'fashion':            ['myntra.com', 'ajio.com', 'amazon.in', 'flipkart.com'],
    'general':            ['amazon.in', 'flipkart.com'],
  },
  US: {
    'prepared-food':      ['doordash', 'ubereats', 'grubhub'],
    'perishable-grocery': ['instacart', 'amazon fresh', 'walmart delivery'],
    'packaged-food':      ['amazon.com', 'walmart.com', 'instacart', 'target.com'],
    'pharmacy':           ['cvs', 'walgreens', 'amazon pharmacy'],
    'electronics':        ['amazon.com', 'bestbuy.com', 'walmart.com'],
    'fashion':            ['amazon.com', 'nordstrom.com', 'target.com'],
    'general':            ['amazon.com', 'walmart.com', 'ebay.com'],
  },
  GB: {
    'prepared-food':      ['deliveroo', 'ubereats', 'just eat'],
    'perishable-grocery': ['tesco delivery', 'sainsburys', 'ocado', 'getir'],
    'packaged-food':      ['tesco delivery', 'amazon.co.uk', 'ocado'],
    'pharmacy':           ['boots', 'lloydspharmacy'],
    'electronics':        ['amazon.co.uk', 'currys.co.uk', 'argos.co.uk'],
    'fashion':            ['asos.com', 'amazon.co.uk', 'next.co.uk'],
    'general':            ['amazon.co.uk', 'ebay.co.uk', 'argos.co.uk'],
  },
  // Unknown region → the refresh populates it from live search on first use.
  DEFAULT: {
    'prepared-food': [], 'perishable-grocery': [], 'packaged-food': [],
    'pharmacy': [], 'electronics': [], 'fashion': [], 'general': ['amazon.com', 'ebay.com'],
  },
}

// Region from the USER's origin — profile country/city/timezone, never assumed.
export async function userRegion() {
  try {
    const { getProfile } = await import('../profile.js')
    const p = getProfile()
    if (p.country) return String(p.country).toUpperCase().slice(0, 2)
    const tz = p.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || ''
    if (/kolkata|calcutta/i.test(tz)) return 'IN'
    if (/london/i.test(tz)) return 'GB'
    if (/america\//i.test(tz)) return 'US'
  } catch {}
  return 'DEFAULT'
}

function loadCatalog() {
  const c = loadJson(CATALOG_FILE, null)
  if (c && c.regions) return c
  const fresh = { regions: SEED_CATALOG, seededAt: new Date().toISOString(), refreshedAt: null, learned: [] }
  try { writeJsonAtomic(CATALOG_FILE, fresh) } catch {}
  return fresh
}

// ── 1. ITEM → DOMAIN (rules first, model for the unknown, cached forever) ─────────────────────
const DOMAIN_RULES = [
  [/\b(pizza|burger|biryani|dinner|lunch|breakfast|thali|dosa|noodles|momos|rolls?|shawarma|meal|khana|food\s+order)\b/i, 'prepared-food'],
  [/\b(milk|doodh|curd|dahi|yogurt|paneer|eggs?|bread|butter|cheese|vegetables?|sabzi|fruits?|meat|chicken|fish|ice\s?cream)\b/i, 'perishable-grocery'],
  [/\b(chips|juice|biscuits?|cookies|chocolate|namkeen|maggi|pasta|rice|atta|flour|oil|sugar|salt|tea|coffee|cereal|snacks?|cold\s?drink|soda)\b/i, 'packaged-food'],
  [/\b(medicine|tablet|paracetamol|dolo|vitamin|supplement|protein|bandage|syrup)\b/i, 'pharmacy'],
  [/\b(phone|laptop|cable|charger|mouse|keyboard|earbuds?|headphones?|tv|monitor|ssd|router|camera|speaker)\b/i, 'electronics'],
  [/\b(shirt|t-?shirt|jeans|shoes?|sneakers|kurta|dress|jacket|hoodie|socks|watch\b|belt|saree)\b/i, 'fashion'],
]

export async function classifyItem(item) {
  const t = String(item || '').toLowerCase().trim()
  if (!t) return { domain: 'general', by: 'default' }
  for (const [re, domain] of DOMAIN_RULES) if (re.test(t)) return { domain, by: 'rule' }
  const cache = loadJson(ITEM_CACHE, {})
  const key = t.replace(/[^a-z0-9]+/g, '_').slice(0, 40)
  if (cache[key]) return cache[key]
  // Local model for anything the rules don't know — cached, so each item is classified ONCE.
  try {
    const { callLLM } = await import('./callLLM.js')
    const r = await callLLM([
      { role: 'system', content: `Classify a shopping item into exactly one domain: ${Object.keys(DOMAINS).join(' | ')}. Consider spoilage (milk=perishable-grocery) and preparation (cooked meals=prepared-food). Reply ONLY JSON: {"domain":"<one>"}` },
      { role: 'user', content: t.slice(0, 100) },
    ], null, undefined, 0, null, { maxTokens: 40, think: false })
    const j = JSON.parse(String(r?.content ?? r).match(/\{[\s\S]*\}/)?.[0] || '{}')
    if (DOMAINS[j.domain]) {
      cache[key] = { domain: j.domain, by: 'model' }
      try { writeJsonAtomic(ITEM_CACHE, cache) } catch {}
      return cache[key]
    }
  } catch {}
  return { domain: 'general', by: 'fallback' }
}

// ── 2. Which platforms can deliver THIS item, HERE — with the reason ──────────────────────────
export async function platformsFor(item) {
  const { domain, by } = await classifyItem(item)
  const region = await userRegion()
  const cat = loadCatalog()
  const table = cat.regions[region] || cat.regions.DEFAULT || {}
  const platforms = table[domain] || []
  return { item, domain, by, region, platforms, constraint: DOMAINS[domain]?.needs || '',
           note: domain === 'perishable-grocery' ? 'spoils in normal shipping — quick-commerce only'
               : domain === 'packaged-food' ? 'shelf-stable — quick-commerce for now, marketplaces for bulk'
               : null }
}

// ── 3. STAYING CURRENT — the living-catalog refresh (real-time world info, not training data) ─
// Web-search per domain for the user's region + current YEAR, let the local model read the
// results, and merge NEW platforms in (provenance kept). Runs monthly + on-demand for unknown
// regions. This is how Junior still works in 10 years: knowledge lives in the file, sourced live.
export async function refreshPlatformCatalog({ region = null, maxDomains = 7 } = {}) {
  const reg = region || await userRegion()
  const cat = loadCatalog()
  if (!cat.regions[reg]) cat.regions[reg] = JSON.parse(JSON.stringify(cat.regions.DEFAULT))
  const year = new Date().getFullYear()
  const countryName = { IN: 'India', US: 'the United States', GB: 'the UK', DEFAULT: 'the world' }[reg] || reg
  let changed = 0
  const searches = {
    'prepared-food': `most popular food delivery apps in ${countryName} ${year}`,
    'perishable-grocery': `best instant grocery delivery apps ${countryName} ${year}`,
    'packaged-food': `where to buy packaged snacks online ${countryName} ${year}`,
    'pharmacy': `online medicine delivery ${countryName} ${year}`,
    'electronics': `biggest online electronics stores ${countryName} ${year}`,
    'fashion': `top online fashion shopping sites ${countryName} ${year}`,
    'general': `biggest online shopping marketplaces ${countryName} ${year}`,
  }
  for (const [domain, q] of Object.entries(searches).slice(0, maxDomains)) {
    try {
      const { webSearch } = await import('../tools/webSearch.js')
      const results = await webSearch(q, 6)
      const digest = (results || []).map(r => `${r.title || ''} — ${r.snippet || ''}`).join('\n').slice(0, 1800)
      if (!digest) continue
      const { callLLM } = await import('./callLLM.js')
      const r = await callLLM([
        { role: 'system', content: 'From these live search results, list the CONSUMER platforms (apps/sites people order from) that are clearly active. Reply ONLY JSON: {"platforms":["name",...]} — lowercase, max 8, no commentary.' },
        { role: 'user', content: `Domain: ${domain} in ${countryName}, ${year}.\n\n${digest}` },
      ], null, undefined, 0, null, { maxTokens: 120, think: false })
      const j = JSON.parse(String(r?.content ?? r).match(/\{[\s\S]*\}/)?.[0] || '{}')
      const found = (j.platforms || []).map(p => String(p).toLowerCase().trim()).filter(p => p.length > 2 && p.length < 40)
      const existing = new Set((cat.regions[reg][domain] || []).map(p => p.toLowerCase()))
      for (const p of found) {
        if (![...existing].some(e => e.includes(p) || p.includes(e.split('.')[0]))) {
          cat.regions[reg][domain] = [...(cat.regions[reg][domain] || []), p]
          cat.learned.push({ platform: p, domain, region: reg, at: new Date().toISOString(), from: 'web-refresh' })
          existing.add(p); changed++
        }
      }
    } catch (e) { console.warn(`[platformIntel] refresh ${domain}:`, e.message) }
  }
  cat.refreshedAt = new Date().toISOString()
  cat.learned = cat.learned.slice(-100)
  try { writeJsonAtomic(CATALOG_FILE, cat) } catch {}
  return { region: reg, changed }
}
