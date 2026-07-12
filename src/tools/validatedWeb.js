// Validated web layer — Junior's "trust filter" on the internet.
//
// Manvir's rule: most Indian TV news is sensationalist bluff. Never act on a single source,
// never trust sensationalist channels. So for anything that matters (news, safety, events,
// price claims), Junior gathers across MANY sources, weights them by credibility, and only
// treats something as TRUE when independent CREDIBLE sources corroborate it.

import { webSearch, fetchPage } from './webSearch.js'
import http from 'http'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const MODEL = MODELS.GEMMA

// Credible / primary sources — wire agencies, papers of record, and official .gov bodies.
const TRUSTED = [
  'reuters.com', 'apnews.com', 'bbc.com', 'bbc.co.uk', 'aljazeera.com', 'theguardian.com',
  'thehindu.com', 'indianexpress.com', 'scroll.in', 'thewire.in', 'livemint.com', 'business-standard.com',
  '.gov.in', 'imd.gov.in', 'mausam.imd.gov.in', 'ndma.gov.in', 'pib.gov.in', 'who.int', 'mea.gov.in',
]
// Sensationalist / low-reliability — heavily discounted, never sufficient on their own.
const SENSATIONAL = [
  'timesnownews.com', 'republicworld.com', 'zeenews', 'aajtak', 'news18.com', 'abplive.com',
  'opindia.com', 'india.com', 'oneindia.com', 'jagran.com', 'amarujala.com', 'tv9', 'dnaindia.com',
]

export function sourceTier(url) {
  const u = (url || '').toLowerCase()
  if (TRUSTED.some(d => u.includes(d))) return 'trusted'
  if (SENSATIONAL.some(d => u.includes(d))) return 'sensational'
  return 'unknown'
}

function callGemma(prompt, json = true) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, prompt, stream: false, think: false, keep_alive: '10m', ...(json ? { format: 'json' } : {}) })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { reject(new Error('parse')) } }) })
    req.setTimeout(120000, () => { req.destroy(); reject(new Error('timeout')) })
    req.on('error', reject); req.write(body); req.end()
  })
}
function parseJSON(raw, fb) { try { const m = raw.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : fb } catch { return fb } }

// A homepage / section root is headline soup — 1600 chars of nav fragments is what produced the
// "credible sources report various developments" mush. Real articles live on deeper paths.
function isArticleUrl(u) {
  try {
    const p = new URL(u).pathname.replace(/\/+$/, '')
    const segs = p.split('/').filter(Boolean)
    return segs.length >= 2 || p.length > 30
  } catch { return false }
}

// Gather + cross-validate info on a topic. Returns STORIES — specific, dated, corroborated events —
// not a topic essay. The old prompt asked "what is reliably true about this topic in 2-4 sentences",
// and for lane queries like "top international news today" the honest answer to that question IS
// vague mush ("sources report various developments"). Asking for concrete stories with names,
// numbers and dates is what makes the feed worth delivering.
export async function getValidatedInfo(topic) {
  const hits = await webSearch(topic, 12)
  if (!Array.isArray(hits) || !hits.length) return { topic, confidence: 'none', summary: 'No sources found.', stories: [], sources: [] }

  // Tag each hit by credibility; prefer trusted for the deep read.
  const tagged = hits.map(h => ({ ...h, tier: sourceTier(h.url) }))
  const order = tagged.sort((a, b) => ({ trusted: 0, unknown: 1, sensational: 2 }[a.tier] - { trusted: 0, unknown: 1, sensational: 2 }[b.tier]))

  // Read up to 4 pages: never sensational, ARTICLES before homepages within each tier.
  const readable = order.filter(h => h.tier !== 'sensational')
  const toRead = [...readable.filter(h => isArticleUrl(h.url)), ...readable.filter(h => !isArticleUrl(h.url))].slice(0, 4)
  const pages = await Promise.all(toRead.map(async h => {
    const p = await fetchPage(h.url, 2500).catch(() => null)
    return p && p.text && !p.error ? { url: h.url, tier: h.tier, title: h.title, text: p.text.slice(0, 2200) } : null
  }))
  const evidence = pages.filter(Boolean)

  const trustedCount = evidence.filter(e => e.tier === 'trusted').length
  const sourceList = tagged.map(h => `[${h.tier}] ${h.title} — ${h.url}`).join('\n')
  const body = evidence.map(e => `── (${e.tier}) ${e.title}\n${e.text}`).join('\n\n')
  const today = new Date().toDateString()

  const prompt = `You are Junior, a careful news analyst. Today is ${today}. NEVER trust a single source. Indian sensationalist TV news (Times Now, Republic, Zee, Aaj Tak, News18, ABP, etc.) is UNRELIABLE — discount it heavily; it can never be the sole basis for a claim.
Topic: "${topic}"

Sources found (with credibility tier):
${sourceList}

Content from the credible sources read:
${body || '(none readable)'}

Extract the SPECIFIC news stories in this content. Output JSON:
{
 "stories": [
   {"headline": "≤12 words, the actual event",
    "what": "1-2 sentences with the SPECIFIC facts: who, what, numbers, places",
    "when": "the story's date if stated, else 'recent'"}
 ],
 "confidence": "high | medium | low | unverified",   // high only if multiple CREDIBLE independent sources agree
 "corroborated": true/false,                          // core story confirmed by 2+ credible sources?
 "caution": "any caveat — or empty"
}
HARD RULES:
- Up to 3 stories, most important first. A story = a concrete EVENT (something happened), never a theme.
- DROP anything older than ~7 days or clearly undated evergreen content.
- DROP generic meta-statements ("sources report developments", "various updates") — every story must name WHO and WHAT.
- Nothing recent and specific in the content → "stories": [].`
  const out = parseJSON(await callGemma(prompt), { stories: [], confidence: 'unverified', corroborated: false, caution: '' })
  const stories = (Array.isArray(out.stories) ? out.stories : [])
    .filter(s => s && s.headline && s.what)
    .filter(s => !/^(the |various |multiple )?(provided|available|sources?|reports?)\b/i.test(String(s.headline)))
    .slice(0, 3)
  // summary stays for existing consumers — now built FROM the stories, headline-led.
  const summary = stories.map(s => `${s.headline} — ${s.what}`).join(' ▪ ')
  return {
    topic,
    stories,
    summary,
    confidence: stories.length ? (out.confidence || 'unverified') : 'none',
    corroborated: !!out.corroborated && trustedCount >= 1,
    caution: out.caution || '',
    trustedSources: evidence.filter(e => e.tier === 'trusted').map(e => e.url),
    allSources: tagged.slice(0, 8).map(h => ({ url: h.url, tier: h.tier })),
  }
}
