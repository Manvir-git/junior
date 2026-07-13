// siteMemory — what Junior has LEARNED about a website, so it doesn't re-explore the same UI every time.
//
// Manvir's rule: "same UI → use prior knowledge (fast, deterministic); different UI → explore (the gemma
// loop) and then remember. As Junior learns enough, it does things itself." So per domain we cache the
// concrete things that WORKED — the add-to-cart selector, the variant-widget style, the search strategy —
// keyed by hostname. A learned selector is TRIED FIRST; only if it (and the known defaults) miss do we
// fall back to exploration, and whatever works then is written back here.
//
// Stored at ~/.junior/site_memory.json: { "amazon.in": { addToCartSel, variantWidget, updatedAt, hits } }

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'site_memory.json')

const readAll = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } }
const writeAll = (m) => { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(m, null, 2)) } catch {} }

export function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' }
}

export function getSite(domain) {
  if (!domain) return null
  return readAll()[domain] || null
}

// Per-STEP learning — every action (search, open, pick variant, add-to-cart, checkout…) records the
// selector that worked AND the UI signature it worked on, keyed by a step name. Manvir: "dynamic
// determinism isn't just about sizes — it's every step." getStep returns what was learned for a step.
export function getStep(domain, key) {
  return getSite(domain)?.steps?.[key] || null
}
export function recordStep(domain, key, patch = {}) {
  if (!domain || !key) return
  const m = readAll()
  const cur = m[domain] || { hits: 0, steps: {} }
  cur.steps = cur.steps || {}
  cur.steps[key] = { ...(cur.steps[key] || {}), ...patch, updatedAt: Date.now() }
  cur.hits = (cur.hits || 0) + 1
  cur.updatedAt = Date.now()
  m[domain] = cur
  writeAll(m)
  return cur.steps[key]
}

// Record what worked (merge). Bumps a hit counter so we can see how "learned" a site is.
export function recordSite(domain, patch = {}) {
  if (!domain) return
  const m = readAll()
  const cur = m[domain] || { hits: 0 }
  m[domain] = { ...cur, ...patch, hits: (cur.hits || 0) + 1, updatedAt: Date.now() }
  writeAll(m)
  return m[domain]
}

// How similar are two UI structure fingerprints (sets of stable element ids) — Jaccard overlap 0..1.
// A learned path is ONLY trusted when the current page still looks like the one Junior learned on; a
// redesign (Amazon's or any site's) drops the overlap, so Junior knows to re-explore instead of trusting
// stale selectors. This is what keeps the learning honest across UI updates.
export function uiSimilarity(a = [], b = []) {
  if (!a.length || !b.length) return 0
  const A = new Set(a), B = new Set(b)
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return inter / (A.size + B.size - inter)
}
export const UI_MATCH = 0.6   // ≥60% shared structure = "same UI"; below = treat as changed, re-explore.
