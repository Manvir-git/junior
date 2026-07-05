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

// Gather + cross-validate info on a topic. Returns a confidence-graded verdict.
export async function getValidatedInfo(topic) {
  const hits = await webSearch(topic, 12)
  if (!Array.isArray(hits) || !hits.length) return { topic, confidence: 'none', summary: 'No sources found.', sources: [] }

  // Tag each hit by credibility; prefer trusted for the deep read.
  const tagged = hits.map(h => ({ ...h, tier: sourceTier(h.url) }))
  const order = tagged.sort((a, b) => ({ trusted: 0, unknown: 1, sensational: 2 }[a.tier] - { trusted: 0, unknown: 1, sensational: 2 }[b.tier]))

  // Read up to 4 pages, preferring trusted/unknown over sensational.
  const toRead = order.filter(h => h.tier !== 'sensational').slice(0, 4)
  const pages = await Promise.all(toRead.map(async h => {
    const p = await fetchPage(h.url, 2500).catch(() => null)
    return p && p.text && !p.error ? { url: h.url, tier: h.tier, title: h.title, text: p.text.slice(0, 1600) } : null
  }))
  const evidence = pages.filter(Boolean)

  const trustedCount = evidence.filter(e => e.tier === 'trusted').length
  const sourceList = tagged.map(h => `[${h.tier}] ${h.title} — ${h.url}`).join('\n')
  const body = evidence.map(e => `── (${e.tier}) ${e.title}\n${e.text}`).join('\n\n')

  const prompt = `You are Junior, verifying information carefully. NEVER trust a single source. Indian sensationalist TV news (Times Now, Republic, Zee, Aaj Tak, News18, ABP, etc.) is UNRELIABLE — discount it heavily; it can never be the sole basis for a claim.
Topic: "${topic}"

Sources found (with credibility tier):
${sourceList}

Content from the credible sources read:
${body || '(none readable)'}

Assess ONLY what is actually corroborated. Output JSON:
{
 "summary": "what is reliably true about this topic, in 2-4 sentences — stick to what credible sources actually support",
 "confidence": "high | medium | low | unverified",   // high only if multiple CREDIBLE independent sources agree
 "corroborated": true/false,                          // confirmed by 2+ credible sources?
 "caution": "any caveat — e.g. 'only sensationalist sources claim X, treat as unverified' — or empty"
}`
  const out = parseJSON(await callGemma(prompt), { summary: '', confidence: 'unverified', corroborated: false, caution: '' })
  return {
    topic,
    summary: out.summary || '',
    confidence: out.confidence || 'unverified',
    corroborated: !!out.corroborated && trustedCount >= 1,
    caution: out.caution || '',
    trustedSources: evidence.filter(e => e.tier === 'trusted').map(e => e.url),
    allSources: tagged.slice(0, 8).map(h => ({ url: h.url, tier: h.tier })),
  }
}
