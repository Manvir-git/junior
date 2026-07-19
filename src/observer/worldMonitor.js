// Continuous world-monitoring — Junior keeps the world on Manvir's fingertips, in real time.
//
// Manvir's ask: "junior keeps things that affect me on fingertips all the time and in real time,
// and tells me too, so i keep knowledge of the world on whats going on — validated and verified only,
// it includes political, technical... and keeps searching for other infos too so junior stays sharp...
// validating is mandatory."
//
// How it works:
//  1. A WATCHLIST of topics is derived from what Junior knows about Manvir (his field, projects,
//     goals, places, things he wants to buy) PLUS a base set of world-awareness lanes (global +
//     India/Punjab politics, AI/tech, his career field, markets). Persisted so it can be edited.
//  2. On each tick we scan a ROTATING SLICE of the watchlist (cheap, spread over the day) through
//     getValidatedInfo() — so EVERYTHING surfaced is cross-checked against credible sources and
//     sensationalist Indian TV news is discounted. Validation is not optional.
//  3. We diff each topic against what we last knew. A materially NEW, credible development becomes a
//     "fresh" item in world_feed.json — which the proactive reasoner reads and tells Manvir about.
//
// Cost control: it's all local (qwen + DDG, no paid API). We cap topics per tick and rotate, so a
// full sweep happens across the day without hammering anything.

import fs from 'fs'
import { FILES } from '../constants.js'
import { getValidatedInfo } from '../tools/validatedWeb.js'

const PER_TICK = 4            // topics scanned per tick (rotates through the list)
const FRESH_KEEP = 30         // rolling cap on fresh items kept for the reasoner
const RESCAN_MIN_H = 5        // don't rescan the same topic more often than this

function readJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }
function writeJson(p, v) { try { fs.writeFileSync(p, JSON.stringify(v, null, 2)) } catch {} }

// ── Watchlist ─────────────────────────────────────────────────────────────────
// Base lanes everyone wants Junior sharp on, blended with Manvir-specific topics mined from memory.
const BASE_LANES = [
  // Global lanes — split into concrete beats because the single vague "major world news"
  // query kept returning junk aggregators that failed validation → zero global coverage.
  // Naming credible outlets in the query pulls their actual coverage into the results.
  { key: 'world-geopolitics', query: 'Reuters BBC top international news today', cat: 'world' },
  { key: 'world-conflicts',   query: 'major conflict war escalation ceasefire news today', cat: 'world' },
  { key: 'global-economy',    query: 'global markets economy oil prices fed news today', cat: 'world' },
  { key: 'world-big-moves',   query: 'major global announcement summit election result this week', cat: 'world' },
  // India + local
  { key: 'india-politics',  query: 'India national news today politics policy', cat: 'india' },
  { key: 'punjab',          query: 'Punjab India news today', cat: 'india' },
  { key: 'india-economy',   query: 'India economy markets rupee news this week', cat: 'markets' },
  // Tech + science + career
  { key: 'ai-frontier',     query: 'latest AI model release LLM news this week', cat: 'tech' },
  { key: 'tech-industry',   query: 'major technology industry news this week', cat: 'tech' },
  { key: 'tech-jobs-india', query: 'India tech hiring software engineer jobs market news', cat: 'career' },
  { key: 'science',         query: 'notable science discovery news this week', cat: 'science' },
]

// Pull Manvir-specific topics from what Junior already knows about him.
function deriveManvirTopics() {
  const mem = readJson(FILES.JUNIOR_MEMORY ?? '', {}) || {}
  const prof = readJson(FILES.MANVIR_PROFILE ?? '', {}) || {}
  const out = []
  const add = (key, query, cat) => { if (query && query.trim().length > 4) out.push({ key, query: query.trim(), cat }) }

  // Active projects → news in their space
  for (const p of (prof.active_projects || []).slice(0, 4)) {
    add('project:' + String(p).toLowerCase().slice(0, 24), `${p} news updates`, 'project')
  }
  // Career goal → field movement
  for (const g of (mem.goals || [])) {
    if (g?.value) add('goal:' + String(g.label || 'goal'), `${g.value} ${g.label || ''} India tech career news`, 'career')
  }
  // Things he wants to buy → price/launch movement (validated, so no fake "deal" hype)
  for (const it of (prof.purchase_interests || []).slice(0, 5)) {
    const t = String(it).slice(0, 40)
    if (/buy|watch|phone|laptop|machine|fridge|tv|bicycle|car|price/i.test(t)) add('buy:' + t.toLowerCase().slice(0, 24), `${t} price India latest`, 'price')
  }
  // Where he is → local relevance (weather/safety/events)
  const loc = mem.identity?.location || mem.identity?.hometown
  if (loc) add('local:' + String(loc).toLowerCase().slice(0, 20), `${loc} Punjab local news weather`, 'local')

  return out
}

// Build (or refresh) the watchlist file. Merges base lanes + derived topics, preserves any
// user/Junior-added custom topics and per-topic lastScan timestamps.
export function buildWatchlist() {
  const existing = readJson(FILES.WORLD_WATCHLIST, null)
  const prevByKey = {}
  if (existing?.topics) for (const t of existing.topics) prevByKey[t.key] = t

  const derived = deriveManvirTopics()
  const merged = []
  const seen = new Set()
  let careerCount = 0
  for (const t of [...BASE_LANES, ...derived, ...(existing?.custom || [])]) {
    if (seen.has(t.key)) continue
    // Career drift guard: memory-derived goals kept multiplying career topics (goal:career,
    // goal:career-aspiration, project:myntra, on top of the tech-jobs lane) — 5 of 13 slots
    // were jobs, which starved every other lane. Two career-cat topics max.
    if (t.cat === 'career' && ++careerCount > 2) continue
    seen.add(t.key)
    merged.push({ ...t, lastScan: prevByKey[t.key]?.lastScan || 0 })
  }
  const wl = { updatedAt: new Date().toISOString(), topics: merged, custom: existing?.custom || [] }
  writeJson(FILES.WORLD_WATCHLIST, wl)
  return wl
}

// Pick the PER_TICK most-stale topics that are due for a rescan.
// Controls: topics he muted ("no political news") aren't even scanned.
function pickDue(wl, now) {
  let allowed = () => true
  try { const c = requireControls(); allowed = c.newsTopicAllowed } catch {}
  return wl.topics
    .filter(t => allowed(t))
    .filter(t => now - (t.lastScan || 0) > RESCAN_MIN_H * 3600_000)
    .sort((a, b) => (a.lastScan || 0) - (b.lastScan || 0))
    .slice(0, PER_TICK)
}

// sync-ish controls loader (worldMonitor is imported dynamically everywhere; a one-time
// cached dynamic import keeps this file's functions synchronous)
let _controls = null
function requireControls() { return _controls }
import('../config/controls.js').then(m => { _controls = m }).catch(() => {})

// Cheap novelty check: is the new validated summary a MATERIAL change vs what we last knew?
// Uses token-overlap — no extra LLM call. (The reasoner makes the final "is it worth telling" call.)
function isMaterballyNew(prev, next) {
  if (!prev) return true
  const norm = s => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3))
  const a = norm(prev), b = norm(next)
  if (!b.size) return false
  let common = 0
  for (const w of b) if (a.has(w)) common++
  const overlap = common / b.size
  return overlap < 0.7   // <70% of the new summary's content was already known → material change
}

// ── Scan ────────────────────────────────────────────────────────────────────
export async function scanWorld({ force = false } = {}) {
  const wl = buildWatchlist()
  const now = Date.now()
  const due = force ? wl.topics.slice(0, PER_TICK) : pickDue(wl, now)
  if (!due.length) return { scanned: 0, fresh: 0 }

  const feed = readJson(FILES.WORLD_FEED, null) || { topics: {}, fresh: [] }
  feed.topics = feed.topics || {}
  feed.fresh = feed.fresh || []
  let freshCount = 0

  for (const topic of due) {
    let info
    try { info = await getValidatedInfo(topic.query) } catch { info = null }
    // mark scanned regardless, so a flaky topic doesn't monopolise every tick
    const wlTopic = wl.topics.find(t => t.key === topic.key); if (wlTopic) wlTopic.lastScan = now

    // STORY gate: getValidatedInfo now returns concrete stories (headline + facts). A scan with
    // no stories is a failed scan — storing topic-essay mush is what filled the feed with
    // "credible sources report various developments" for weeks. Nothing vague gets stored.
    if (!info || !info.summary || !info.stories?.length) continue
    // Validation gate: never store/surface unverified or sensational-only claims.
    if (info.confidence === 'unverified' || info.confidence === 'none') continue

    const prev = feed.topics[topic.key]
    const material = isMaterballyNew(prev?.summary, info.summary)
    feed.topics[topic.key] = {
      cat: topic.cat,
      query: topic.query,
      summary: info.summary,
      stories: info.stories,
      confidence: info.confidence,
      corroborated: !!info.corroborated,
      caution: info.caution || '',
      trustedSources: info.trustedSources || [],
      updatedAt: new Date().toISOString(),
    }

    // Surface as fresh only if it's a new, credible development. Prefer corroborated, but allow
    // medium-confidence single-credible-source items through with a soft tag.
    if (material && info.confidence !== 'low') {
      feed.fresh.unshift({
        key: topic.key,
        cat: topic.cat,
        headline: info.stories[0]?.headline || '',
        summary: info.summary,
        stories: info.stories,
        confidence: info.confidence,
        corroborated: !!info.corroborated,
        caution: info.caution || '',
        sources: (info.trustedSources || []).slice(0, 3),
        at: new Date().toISOString(),
        surfaced: false,
      })
      freshCount++
    }
  }

  feed.fresh = feed.fresh.slice(0, FRESH_KEEP)
  feed.updatedAt = new Date().toISOString()
  writeJson(FILES.WORLD_FEED, feed)
  writeJson(FILES.WORLD_WATCHLIST, wl)  // persist updated lastScan
  // ADAPT from the stream (no cron — the news Junior already reads IS the trigger): anything NEW
  // in the fresh items gets noticed → investigated (reviews/availability, live web) → integrated
  // into the living knowledge (platform catalog / world_knowledge). Fire-and-forget.
  if (freshCount) {
    import('../agent/worldAdapt.js').then(m => m.adaptFromWorld(feed.fresh))
      .then(r => { if (r && (r.noticed || r.integrated)) console.log(`[world-adapt] noticed ${r.noticed}, investigated ${r.investigated}, integrated ${r.integrated}`) })
      .catch(() => {})
  }
  return { scanned: due.length, fresh: freshCount }
}

// ── Read side — for the proactive reasoner ────────────────────────────────────
// Returns fresh, validated developments Junior hasn't yet told Manvir about.
export function getFreshWorld({ max = 5, markSurfaced = false } = {}) {
  const feed = readJson(FILES.WORLD_FEED, null)
  if (!feed?.fresh?.length) return []
  const items = feed.fresh.filter(f => !f.surfaced).slice(0, max)
  if (markSurfaced && items.length) {
    const keys = new Set(items.map(i => i.key + i.at))
    for (const f of feed.fresh) if (keys.has(f.key + f.at)) f.surfaced = true
    writeJson(FILES.WORLD_FEED, feed)
  }
  return items
}

// ── Deterministic news picker (the "intelligence" is HERE, in code — not a model call) ──────────
// Ranks unsurfaced, validated items so the reasoner draws on DIVERSE, relevant news instead of
// fixating on one category (the "only ever job-market news" bug). Pure JS: novelty × interest ×
// freshness × category-rotation. No LLM needed — this is where accumulation beats a big model.
// world raised 0.95 → 1.3 (his ask: "not just national — global news that's worth knowing");
// career lowered — it already owns a whole separate digest lane.
const INTEREST_WEIGHTS = { tech: 1.35, world: 1.3, project: 1.25, science: 1.15, india: 1.0, markets: 1.0, career: 0.8, local: 0.8 }

// Categories Junior surfaced most recently — so we heavily down-rank repeating one (kills career-bias).
function recentSurfacedCats(feed) { return Array.isArray(feed?.recentCats) ? feed.recentCats : [] }

export function getRankedWorld({ max = 5 } = {}) {
  const feed = readJson(FILES.WORLD_FEED, null)
  if (!feed?.fresh?.length) return []
  const recent = recentSurfacedCats(feed)
  const now = Date.now()
  // Controls: muted topics drop out of ranking too (covers items scanned before the mute)
  let allowed = () => true
  try { const c = requireControls(); if (c) allowed = t => c.newsTopicAllowed({ key: t.key, query: t.summary, cat: t.cat }) } catch {}
  const scored = feed.fresh.filter(f => !f.surfaced && allowed(f)).map(f => {
    const ageH      = (now - new Date(f.at).getTime()) / 3.6e6
    const freshness = Math.max(0.3, 1 - ageH / 72)              // decays over ~3 days
    const interest  = INTEREST_WEIGHTS[f.cat] ?? 1
    const corrob    = f.corroborated ? 1.15 : 1
    // rotation: strongly penalise a category we JUST surfaced, softer for one surfaced a bit ago
    const rot = recent[0] === f.cat ? 0.3 : recent.includes(f.cat) ? 0.65 : 1
    return { ...f, _score: +(interest * freshness * corrob * rot).toFixed(3) }
  }).sort((a, b) => b._score - a._score)
  // enforce diversity in the returned set — at most one item per category
  const seen = new Set(); const out = []
  for (const s of scored) { if (seen.has(s.cat)) continue; seen.add(s.cat); out.push(s); if (out.length >= max) break }
  return out
}

// Record which categories were just surfaced (rotation memory) + mark those items done.
export function markWorldSurfaced(items = []) {
  if (!items.length) return
  const feed = readJson(FILES.WORLD_FEED, null); if (!feed?.fresh) return
  const keys = new Set(items.map(i => i.key + i.at))
  for (const f of feed.fresh) if (keys.has(f.key + f.at)) f.surfaced = true
  const cats = items.map(i => i.cat).filter(Boolean)
  feed.recentCats = [...cats, ...(feed.recentCats || [])].slice(0, 4)   // remember last ~4 categories
  writeJson(FILES.WORLD_FEED, feed)
}

// A compact, always-available snapshot of what Junior currently knows about the world
// (latest validated summary per topic) — for context/briefings.
export function getWorldSnapshot({ max = 8 } = {}) {
  const feed = readJson(FILES.WORLD_FEED, null)
  if (!feed?.topics) return []
  return Object.entries(feed.topics)
    .sort((a, b) => new Date(b[1].updatedAt) - new Date(a[1].updatedAt))
    .slice(0, max)
    .map(([key, t]) => ({ key, cat: t.cat, summary: t.summary, confidence: t.confidence, updatedAt: t.updatedAt }))
}
