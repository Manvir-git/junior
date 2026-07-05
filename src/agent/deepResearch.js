// deepResearch.js — Junior's "go actually deep" engine.
//
// Not a single search + summarize. It: (1) plans several ANGLES beyond the obvious, (2) searches
// across the open web AND community sources (reddit / forums / hacker news / q&a), (3) reads many
// pages, (4) extracts notable claims per-source (map), (5) cross-references them (reduce) so each
// finding is labelled VERIFIED (independently corroborated by credible sources) or UNVERIFIED
// (single/community/low-credibility) WITH where it came from, and (6) surfaces angles the user hasn't
// explored yet — deliberately NOT repeating what's already on their screen.
//
// Designed to run in the BACKGROUND and deliver when ready (see startDeepResearch), because going
// deep takes minutes. Built on webSearch (multi-backend) + validatedWeb's credibility tiers.

import fs from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'
import { webSearch, fetchPage } from '../tools/webSearch.js'
import { sourceTier } from '../tools/validatedWeb.js'
import { callLLM } from './callLLM.js'
import { MODEL_MAP } from './router.js'

// Community / opinion sources get their own tier — valuable for real experience, but NOT "verified".
function tierOf(url) {
  const u = (url || '').toLowerCase()
  // "community" = real people's input / opinion — the RIGHT source for feedback-driven queries
  // (restaurants, clothing, shoes, products). Includes the open social web + review platforms.
  if (/reddit\.|news\.ycombinator|\bycombinator|quora\.|stackexchange|stackoverflow|\.forum|community\.|discourse|medium\.com|substack|tripadvisor|yelp\.|trustpilot|glassdoor|youtube\.com|twitter\.com|x\.com/.test(u)) return 'community'
  return sourceTier(url)   // trusted | sensational | unknown
}
function domainOf(url) { try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url } }

async function llm(messages, { temp = 0.3, model = MODEL_MAP.normal } = {}) {
  const out = await callLLM(messages, null, model, temp)
  return typeof out === 'string' ? out : (out?.content || '')
}
function parseJSON(raw, fb) { try { const m = raw.match(/[[{][\s\S]*[}\]]/); return m ? JSON.parse(m[0]) : fb } catch { return fb } }

// 1) Plan diverse angles — beyond the obvious, including community + criticism, minus what's known.
async function planQueries(topic, known, angles = 6, kind = 'general') {
  const guidance = kind === 'recommend'
    ? `Produce ${angles} DIVERSE web-search queries to find SPECIFIC NAMED options for this request, from MANY angles so we get the full picture — not just the obvious "best of" list. Cover:
- editorial guides (timeout, eater, guardian, wirecutter, rtings, cnet)
- community picks & real experience (reddit, quora, forums)
- review platforms (tripadvisor, yelp, trustpilot, google reviews)
- "hidden gems / underrated / local favourite"
- "what to avoid / overrated / worst"
- "vs alternatives / compared"
- specific sub-facets of the request (e.g. the actual dish/feature, price tier, the exact use-case)
Aim for real NAMES and real opinions/dishes.`
    : `Produce ${angles} web-search queries that go BEYOND the obvious — comparisons, real-world experience, criticism/limitations, lesser-known facts, recent developments, plus at least TWO community queries (reddit / forums / hacker news) and ONE "limitations or criticism" query.`
  const raw = await llm([
    { role: 'system', content: 'You plan DEEP web research. Return ONLY JSON.' },
    { role: 'user', content: `Topic / request: "${topic}".
The user already knows / is already looking at: ${known ? known.slice(0, 500) : '(unknown)'}.

${guidance}

CRITICAL — preserve the user's EXACT constraints in every query; never substitute or relax them:
- location, cuisine, budget, brand, dates, quantity must stay.
- "vegetarian" is NOT "vegan" (vegetarian allows dairy/eggs). Keep the user's exact word.
JSON: {"queries":["...","..."]}` },
  ], { temp: 0.5 })
  const parsed = parseJSON(raw, null)
  let qs = Array.isArray(parsed?.queries) ? parsed.queries.filter(q => typeof q === 'string' && q.length > 2) : []
  // Guarantee coverage even if the model was lazy — tailored to the query kind. Recommendation/opinion
  // queries lean on people's input, so force social + review sources (reddit/quora/tripadvisor/yelp).
  if (kind === 'recommend') qs.push(`best ${topic}`, `${topic} reddit`, `${topic} reviews`, `${topic} tripadvisor yelp`, `underrated ${topic}`, `${topic} overrated avoid`, `top ${topic} guide`)
  else qs.push(`${topic} reddit experience`, `${topic} limitations criticism`, `${topic} best recommendations`)
  return [...new Set(qs)].slice(0, angles + 7)
}

// 2+3) Search every angle, dedup, tier, and pick a diverse read set — spread across BOTH tiers and
// DOMAINS so we cross-check many independent sites (not 5 pages of one site → nothing gets verified).
async function gatherSources(queries, maxRead) {
  const seen = new Set()
  const hits = []
  const batches = await Promise.all(queries.map(q => webSearch(q, 8).catch(() => [])))
  for (const batch of batches) {
    // webSearch returns {error} (not an array) when every backend fails — skip, don't crash.
    if (!Array.isArray(batch)) continue
    for (const h of batch) {
      if (!h.url?.startsWith('http') || seen.has(h.url)) continue
      seen.add(h.url)
      hits.push({ ...h, tier: tierOf(h.url), domain: domainOf(h.url) })
    }
  }
  const byTier = t => hits.filter(h => h.tier === t)
  const pools = [byTier('community'), byTier('trusted'), byTier('unknown'), byTier('sensational')]
  const picks = []
  const domainCount = {}
  const CAP = 2                 // ≤2 pages per domain → forces breadth across independent sites
  let i = 0, guard = 0
  while (picks.length < maxRead && pools.some(p => p.length) && guard++ < 800) {
    const pool = pools[i % pools.length]; i++
    if (!pool.length) continue
    const h = pool.shift()
    if ((domainCount[h.domain] || 0) >= CAP) continue
    domainCount[h.domain] = (domainCount[h.domain] || 0) + 1
    picks.push(h)
  }
  return { picks, allHits: hits }
}

// 4) MAP: extract the notable/non-obvious claims from one source, tied to its domain + tier.
async function extractClaims(page, topic) {
  const raw = await llm([
    { role: 'system', content: 'Extract only what THIS source actually says. Return ONLY JSON.' },
    { role: 'user', content: `Topic: "${topic}". Source: ${page.domain} (${page.tier}).
From the content below, pull the 2-4 most NOTABLE or non-obvious claims/facts about the topic. Ignore boilerplate. Each claim must be something this page actually states.
Content:
${(page.text || '').slice(0, 1800)}
JSON: {"claims":["short factual claim", "..."]}` },
  ], { temp: 0.2 })
  const parsed = parseJSON(raw, { claims: [] })
  return (parsed.claims || []).filter(c => typeof c === 'string' && c.length > 8)
    .map(c => ({ claim: c, domain: page.domain, tier: page.tier, url: page.url }))
}

// 4b) MAP for RECOMMENDATION queries (restaurants/places/products): pull NAMED items + what they're
// famous for + signature dishes/features. This is what "find me restaurants…" actually needs — names,
// not abstract trends. For food/places, listicle sites (TimeOut, Guardian) + Reddit ARE the authority.
async function extractPlaces(page, topic) {
  const raw = await llm([
    { role: 'system', content: 'Extract SPECIFIC NAMED places/items with real detail. Return ONLY JSON.' },
    { role: 'user', content: `Request: "${topic}". Source: ${page.domain}.
List every specific NAMED place/restaurant/product on this page that fits the request. Skip generic advice/trends. For each, capture as much CONCRETE detail as the page gives:
- the exact SIGNATURE dishes / model names (real names, not "their pasta")
- any actual OPINION/quote people use about it ("best X in the city", "worth the queue", "overrated")
- price/range and overall sentiment if stated.
Content:
${(page.text || '').slice(0, 7000)}
JSON: {"items":[{"name":"exact name","area":"neighbourhood/city if given","knownFor":"why notable","dishes":["specific dish/model"],"quotes":["short real phrase from the page"],"price":"if stated","sentiment":"loved|mixed|criticized"}]}` },
  ], { temp: 0.2 })
  const parsed = parseJSON(raw, { items: [] })
  return (parsed.items || [])
    .filter(it => it && typeof it.name === 'string' && it.name.length > 1 && it.name.length < 80)
    .map(it => ({ ...it, domain: page.domain, url: page.url }))
}

// 6b) REDUCE for RECOMMENDATIONS: a concrete RANKED shortlist of real named places with signature
// dishes — no "verified vs unverified by trusted source" framing (wrong for food/places). Confidence =
// how many independent sources named it. Honors constraints (vegetarian ≠ vegan, cuisine, area).
async function synthesizeRecommend(topic, items, known) {
  // Aggregate everything per named item: dishes, quotes, price, sentiment, and which sources named it.
  // Sources vary the same name ("The Clove Club" / "Clove Club" / "Holy Carrot Spitalfields" /
  // "Holy Carrot") — merge by containment so corroboration counts across those variants.
  const norm = s => s.toLowerCase().replace(/^the /, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const byName = new Map()
  for (const it of items) {
    let key = norm(it.name)
    if (!key) continue
    if (!byName.has(key)) {
      for (const k of byName.keys()) {
        if (k.length >= 5 && key.length >= 5 && (k.includes(key) || key.includes(k))) { key = k; break }
      }
    }
    const g = byName.get(key) || { name: it.name, areas: new Set(), knownFor: [], dishes: new Set(), quotes: new Set(), prices: new Set(), domains: new Set() }
    if (it.area) g.areas.add(it.area)
    if (it.knownFor) g.knownFor.push(it.knownFor)
    for (const d of (it.dishes || [])) if (d) g.dishes.add(d)
    for (const q of (it.quotes || [])) if (q) g.quotes.add(q)
    if (it.price) g.prices.add(it.price)
    g.domains.add(it.domain)
    byName.set(key, g)
  }
  const ranked = [...byName.values()].sort((a, b) => b.domains.size - a.domains.size)
  const dossier = ranked.slice(0, 30).map(g =>
    `● ${g.name}${g.areas.size ? ` (${[...g.areas][0]})` : ''} | sources(${g.domains.size}): ${[...g.domains].join(', ')}` +
    ` | known for: ${g.knownFor.slice(0, 2).join('; ') || '—'}` +
    ` | dishes: ${[...g.dishes].slice(0, 5).join(', ') || '—'}` +
    ` | quotes: ${[...g.quotes].slice(0, 3).join(' / ') || '—'}` +
    ` | price: ${[...g.prices][0] || '—'}`
  ).join('\n')

  return await llm([
    { role: 'system', content: 'You are Junior giving Manvir the FULL, useful picture after scouring the web — real names, real dishes, real opinions. Never vague trends. Comprehensive but well-organised.' },
    { role: 'user', content: `Request: "${topic}".
${known ? `He's already seen: ${known.slice(0, 300)} — go beyond that.\n` : ''}
Here is the aggregated dossier of every named option found, with the sources that named each, plus dishes/quotes/price:
${dossier || '(none found)'}

Give him EVERYTHING useful, organised like this markdown:

## 🏆 Top picks (verified — named by 2+ independent sources)
For each: **Name** (area) — why it's loved, the specific must-try dishes, and a real quote/opinion if there is one. Add "(verified — domainA, domainB)".

## 👀 Also worth it (single-source — not verified, but real)
Shorter entries for every other real named option — name, area, one line, "(not verified — domain)". Include ALL of them; don't drop names.

## 💡 Notes
Anything useful: price ranges, what to avoid/overrated, booking tips, or the best gaps to check next (name the sites).

Rules:
- Real named options and real dishes/quotes ONLY.
- Honor constraints EXACTLY: vegetarian is NOT vegan — flag vegan-only spots; keep cuisine + location + budget.
- Most-corroborated first. Include the long tail — the point is completeness.` },
  ], { temp: 0.4 })
}

// 6) REDUCE: cross-reference claims → verified vs unverified WITH sources, and surface unexplored angles.
async function synthesize(topic, claims, known) {
  const evidence = claims.map(c => `- [${c.tier}] (${c.domain}) ${c.claim}`).join('\n')
  const messages = [
    { role: 'system', content: 'You are Junior, briefing Manvir after DEEP research. Be thorough, specific, and honest about certainty. Use plain, warm, teacher-like language.' },
    { role: 'user', content: `Topic: "${topic}".
Manvir is ALREADY looking at / already knows: ${known ? known.slice(0, 500) : '(nothing specific)'} — do NOT just repeat that; give him what he HASN'T seen.

Here are the findings pulled from many sources, each with its source domain:
${evidence}

Give Manvir EVERYTHING useful you found — but clearly split into two buckets. Simple rule: something is VERIFIED only if 2+ INDEPENDENT sources say the same thing; otherwise it's NOT verified (still share it, just labelled). Use this exact markdown:

## ✅ Verified
Facts 2+ independent sources agree on. Each: the fact, then "(verified — domain1, domain2)".

## ⚠️ Not verified
Everything from a single source or not corroborated — SHARE IT ANYWAY (it's often still right), just be honest. Each: the point, then "(not verified — domain)".

Rules:
- Deliver the actual substance (real names, numbers, dates) — not vague trends.
- NEVER put a single-source claim under Verified.
- Honor the user's EXACT constraints (location, cuisine, budget, brand, dates); "vegetarian" is NOT "vegan" — flag any mismatched source.
- If almost nothing is corroborated, that's fine — a big "Not verified" list is still useful; just say so.` },
  ]
  // Whole deep pipeline stays on the FAST model. Running 12B for synth alongside the E4B extract calls
  // means BOTH models sit resident (~13GB) on a machine with ~29% RAM free → memory pressure → ollama
  // thrashes and 120s calls time out. E4B produces solid provenance-tagged briefings on its own; one
  // resident model = no swap = stable. (Revisit 12B only if RAM headroom grows.)
  return await llm(messages, { temp: 0.35, model: MODEL_MAP.normal })
}

// Full pipeline. kind='recommend' for find-me-restaurants/places/products (names + dishes, ranked),
// else 'general' (fact briefing with provenance). onProgress(stage) for observability.
export async function deepResearch(topic, { known = '', maxRead = 8, angles = 6, kind = 'general', onProgress = () => {} } = {}) {
  onProgress('planning')
  const queries = await planQueries(topic, known, angles, kind)
  onProgress(`searching ${queries.length} angles`)
  const { picks, allHits } = await gatherSources(queries, maxRead)
  if (!picks.length) return { topic, briefing: null, sources: [], stats: { read: 0, sources: 0 } }

  const readPages = async list => (await Promise.all(list.map(async h => {
    // Recommend pages are listicles naming 15-20 options — a short cap sees only the first 2-3,
    // which kills cross-source corroboration (nothing gets named twice → nothing "verified").
    const p = await fetchPage(h.url, kind === 'recommend' ? 7500 : 2600).catch(() => null)
    return p?.text && !p.error ? { ...h, text: p.text } : null
  }))).filter(Boolean)

  onProgress(`reading ${picks.length} sources`)
  let readable = await readPages(picks)
  // Many sites block scraping → top up from the remaining hits until we have enough readable pages.
  if (readable.length < 3) {
    const more = allHits.filter(h => !picks.includes(h)).slice(0, maxRead)
    if (more.length) readable = [...readable, ...await readPages(more)]
  }

  // ── RECOMMENDATION path: extract NAMED places/items → ranked shortlist with dishes ──
  if (kind === 'recommend') {
    onProgress('extracting named places')
    let items = (await Promise.all(readable.map(p => extractPlaces(p, topic).catch(() => [])))).flat()
    // Snippet fallback so we still surface names even if pages blocked scraping.
    if (items.length < 3) {
      const snips = allHits.filter(h => h.snippet && h.snippet.length > 20).slice(0, 12)
        .map(h => ({ text: h.snippet, domain: h.domain, url: h.url }))
      const extra = (await Promise.all(snips.map(p => extractPlaces(p, topic).catch(() => [])))).flat()
      items = [...items, ...extra]
    }
    onProgress('ranking + writing')
    const briefing = await synthesizeRecommend(topic, items, known)
    const sources = (readable.length ? readable : allHits.slice(0, 10)).map(p => ({ domain: p.domain, tier: p.tier, url: p.url, title: p.title }))
    return { topic, briefing, sources, stats: { queries: queries.length, read: readable.length, items: items.length, kind } }
  }

  onProgress('extracting claims')
  let claims = (await Promise.all(readable.map(p => extractClaims(p, topic).catch(() => [])))).flat()
  // Last-resort: if nothing was readable/extractable, fall back to the search SNIPPETS so a deep run
  // never comes back empty — clearly still tiered so provenance stays honest.
  if (!claims.length) {
    claims = allHits.filter(h => h.snippet && h.snippet.length > 20).slice(0, 12)
      .map(h => ({ claim: h.snippet, domain: h.domain, tier: h.tier, url: h.url }))
  }
  if (!claims.length) return { topic, briefing: null, sources: allHits.slice(0, 10), stats: { read: readable.length, sources: 0 } }

  onProgress('cross-referencing + writing')
  const briefing = await synthesize(topic, claims, known)

  const sources = (readable.length ? readable : allHits.slice(0, 10)).map(p => ({ domain: p.domain, tier: p.tier, url: p.url, title: p.title }))
  return {
    topic,
    briefing,
    sources,
    stats: { queries: queries.length, read: readable.length, claims: claims.length,
             trusted: sources.filter(s => s.tier === 'trusted').length,
             community: sources.filter(s => s.tier === 'community').length },
  }
}

// What Manvir is already looking at — so deep research can EXCLUDE it and surface the unexplored.
export function getScreenKnown() {
  try { return JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'screen_context.json'), 'utf8')).windowTitle || '' }
  catch { return '' }
}

function sourcesFooter(sources, stats) {
  const dom = t => [...new Set(sources.filter(s => s.tier === t).map(s => s.domain))]
  const lines = [`— from ${stats.read} sources across ${stats.queries || 'several'} angles —`]
  if (dom('trusted').length)   lines.push(`✅ verified sources: ${dom('trusted').join(', ')}`)
  if (dom('community').length) lines.push(`💬 community/opinion: ${dom('community').join(', ')}`)
  const other = [...dom('unknown'), ...dom('sensational')]
  if (other.length) lines.push(`◦ other (unverified): ${other.join(', ')}`)
  return lines.join('\n')
}

// A single local ollama can't serve several deep jobs at once — each job fires many parallel E4B
// calls (extract per page), and concurrent jobs saturate ollama until calls time out.
// So deep jobs run STRICTLY ONE AT A TIME through this queue. Extra requests wait their turn.
let _deepBusy = false
const _deepQueue = []
async function _drainDeep() {
  if (_deepBusy) return
  _deepBusy = true
  while (_deepQueue.length) {
    const job = _deepQueue.shift()
    try { await job() } catch (e) { console.error('[deep] job failed:', e.message) }
  }
  _deepBusy = false
}

// ASYNC "send when ready": queue a deep-research job, keep the loop moving, and DELIVER the briefing the
// moment it's done. Records an honest promise up front (backed by a real queued job, not a hollow "in a
// bit") and stashes the result so "what did you find on X" recalls it.
export async function startDeepResearch(topic, { known = '', exhaustive = false, kind = 'general' } = {}) {
  const { loadWC, saveWC, recordPromise, recordResult } = await import('./workingContext.js')
  const action = `deep research: ${topic}`
  // Exhaustive ("deep search" / "everything") = scour the web: many more angles, read far more sources.
  const depth = exhaustive ? { maxRead: 22, angles: 12 } : { maxRead: 8, angles: 6 }
  try { const wc = loadWC(); recordPromise(wc, { text: `researching ${topic} deeply`, action, topic, taskId: `deep_${Date.now()}` }); saveWC(wc) } catch {}

  _deepQueue.push(async () => {
    const r = await deepResearch(topic, { known: known || getScreenKnown(), ...depth, kind, onProgress: s => console.log(`[deep] ${topic}: ${s}`) })
    const { deliver } = await import('../utils/deliver.js')
    if (!r.briefing) {
      await deliver(`I dug into "${topic}" but couldn't pull solid sources together — want me to come at it a different way?`, { topic: 'deep-research', title: '🔎 Junior' })
      return
    }
    const full = `${r.briefing}\n\n${sourcesFooter(r.sources, r.stats)}`
    try { const wc = loadWC(); recordResult(wc, { topic, action, summary: full }); saveWC(wc) } catch {}
    await deliver(`Done — deep dive on ${topic}:\n\n${full}`, { topic: 'deep-research', title: '🔎 Junior' })
  })
  _drainDeep()   // fire-and-forget; runs jobs sequentially

  return { started: true, queued: _deepQueue.length }
}
