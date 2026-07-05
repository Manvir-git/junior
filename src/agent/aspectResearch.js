// aspectResearch.js — "know the space FIRST, then search every angle."
//
// Manvir's spec (2026-07-03, his restaurant example): a real info request has ASPECTS — for a
// restaurant ask that's names, signature dishes, reviews, areas, timings, veg-friendliness; for a
// jobs ask it's actual openings, companies, salaries, skills. The old research gate ran ONE search
// on the raw message and synthesized whatever came back — which is why "jobs" returned trends
// instead of substance. This pipeline:
//   1. PLAN    — one fast LLM call decomposes the ask into 3-6 concrete aspects, each with a
//                tailored search query (constraints preserved verbatim: veg ≠ vegan, city, budget).
//   2. SEARCH  — all aspect queries in parallel (snippets — fast, no page fetches).
//   3. SYNTH   — one structured answer organized BY ASPECT, real names/numbers/links only,
//                every claim labelled (verified — domain1, domain2) or (not verified — domain).
// ~10-20s total: the sweet spot between the old shallow gate and the minutes-long deepResearch.
// The reply ends by offering the full deep dive (page reads, community sources) for when he wants it.

import { webSearch } from '../tools/webSearch.js'
import { callLLM } from './callLLM.js'
import { MODEL_MAP } from './router.js'

function parseJSON(raw, fb) {
  try { const m = String(raw).match(/[[{][\s\S]*[}\]]/); return m ? JSON.parse(m[0]) : fb } catch { return fb }
}
const domainOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return u } }

async function llm(messages, temp = 0.3) {
  const out = await callLLM(messages, null, MODEL_MAP.normal, temp)
  return typeof out === 'string' ? out : (out?.content || '')
}

// 1) Decompose the ask into the aspects a domain expert would check.
async function planAspects(ask, maxAspects) {
  const raw = await llm([
    { role: 'system', content: 'You decompose information requests into the concrete ASPECTS an expert would research. Return ONLY JSON.' },
    { role: 'user', content: `Request: "${ask}"

Think: what SPACE is this request in, and what are the ${maxAspects} concrete aspects that together give the FULL picture? Each aspect gets one focused web-search query.

Examples of aspect thinking:
- restaurant request → specific named restaurants; signature dishes people rave about; reviews/ratings; areas & booking/timings
- job request → actual current openings with links; which companies are hiring; salary ranges; skills demanded
- product request → top specific models; real-world reviews/complaints; prices & where to buy; alternatives

CRITICAL: preserve the user's EXACT constraints in every query (city, vegetarian ≠ vegan, budget, dates, brand — never relax or substitute them).

JSON: {"space":"one-line what this request is really about","aspects":[{"name":"short aspect label","query":"focused search query"}]}` },
  ], 0.4)
  const parsed = parseJSON(raw, null)
  const aspects = (parsed?.aspects || []).filter(a => a?.name && a?.query).slice(0, maxAspects)
  return { space: parsed?.space || ask, aspects: aspects.length ? aspects : [{ name: 'answer', query: ask }] }
}

export async function aspectResearch(ask, { maxAspects = 5, perAspect = 6, onStep = null } = {}) {
  const t0 = Date.now()
  await onStep?.('mapping the space…')
  const { space, aspects } = await planAspects(ask, maxAspects)
  console.log(`[aspect] "${ask.slice(0, 50)}" → space: ${space} | aspects: ${aspects.map(a => a.name).join(', ')}`)
  await onStep?.(`researching: ${aspects.map(a => a.name).join(' · ')}`)

  // 2) all aspect searches in parallel
  const results = await Promise.all(aspects.map(async a => {
    const hits = (await webSearch(a.query, perAspect).catch(() => [])).filter(h => h?.snippet)
    await onStep?.(`✓ ${a.name} (${hits.length} sources)`)
    return { ...a, hits }
  }))
  const searched = results.reduce((n, r) => n + r.hits.length, 0)
  if (!searched) return { reply: null, searched: 0 }

  // 3) synthesize by aspect, provenance-labelled
  const evidence = results.map(r =>
    `### ${r.name} (query: ${r.query})\n` +
    r.hits.map(h => `- (${domainOf(h.url)}) ${h.title}: ${h.snippet}\n  ${h.url}`).join('\n')
  ).join('\n\n')

  await onStep?.('writing the briefing…')
  const reply = await llm([
    { role: 'system', content: 'You are Junior, briefing Manvir after researching every aspect of his request. Concrete substance only — real names, numbers, prices, links. Honest about certainty. Plain warm language.' },
    { role: 'user', content: `His request: "${ask}"
The space: ${space}

Live search evidence, grouped by aspect (each line shows its source domain):
${evidence.slice(0, 9000)}

Write the FULL picture, organized with a short section per aspect (use the aspect names as ## headers with a fitting emoji). Rules:
- Real names / dishes / companies / numbers / links from the evidence — never vague trends.
- Label EVERY substantive claim: "(verified — domain1, domain2)" if 2+ independent domains support it, otherwise "(not verified — domain)". Share unverified things anyway — just be honest.
- Honor his exact constraints (vegetarian is NOT vegan; keep city/budget/dates as stated).
- Include the useful links inline so he can act.
- End with ONE line offering: "Want me to go deep on this? I'll read the actual pages + reddit and send a full verified briefing."` },
  ], 0.35)

  console.log(`[aspect] done in ${Math.round((Date.now() - t0) / 1000)}s — ${searched} results across ${aspects.length} aspects`)
  return { reply, searched, aspects: aspects.map(a => a.name) }
}
