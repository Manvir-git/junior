// Single dedup chokepoint for ALL proactive speech. Junior has TWO proactive systems —
// proactiveReasoner (scheduled, LLM) and proactiveEngine (event-driven) — that don't share state,
// so they double-speak. Every proactive message flows through deliver(); this lets deliver() drop a
// message that's semantically too close to anything Junior already said recently, no matter WHICH
// system produced it. File-backed so it works across processes (events vs scheduler vs api).
//
// 2026-07-12 rework (the "same news every day" bug): the window was ONE HOUR with 20 entries, so
// yesterday's job-market story sailed back in every morning reworded, and "reply to Harmander"
// arrived 8 times under 8 invented topic labels. Now: 72h semantic memory, per-SUBJECT fatigue
// (one nudge per person/story per day), and per-CATEGORY daily caps so one theme can't own the day.
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { OLLAMA_URL } from '../constants.js'

const FILE = join(homedir(), '.junior', 'delivered_recent.json')
const WINDOW_MS = 72 * 60 * 60 * 1000
const DUP_SAME_DAY = 0.82           // cosine ≥ this within 24h = same thing reworded
const DUP_MULTI_DAY = 0.86          // stricter across days — only true re-runs of the same story
const MAX = 80

// One theme must not own the day, whatever topic label the LLM invents. Canonical categories are
// derived from topic+text KEYWORDS (labels like "Owed Reply"/"Harmander ping"/"Pending message"
// all land in `comms`). Caps are per rolling 24h.
const CATEGORY_RULES = [
  ['comms',    /\b(repl(y|ies)|ping(ed)?|message[ds]?|texted|whatsapp|unanswered|owed|pending)\b/i],
  ['career',   /\b(job|hiring|career|intern|lpa|salary|recruit|market update|linkedin|resume)\b/i],
  ['market',   /\b(nifty|sensex|stock|price|crypto|bitcoin|market|portfolio|momentum|fund)\b/i],
  ['health',   /\b(hrv|steps|sleep|recovery|workout|hydrat|wellbeing|rest|movement|body)\b/i],
  ['news',     /\b(news|breaking|report(ed)?|announc|launch|develop(ment)?|according to)\b/i],
  ['system',   /\b(pipeline|battery|charging|update available|backup|disk|sync|junior)\b/i],
]
const CATEGORY_CAPS = { comms: 3, career: 2, market: 3, health: 2, news: 3, system: 2, other: 3 }

export function categoryOf(topic, text) {
  const hay = `${topic || ''} ${text || ''}`
  for (const [cat, re] of CATEGORY_RULES) if (re.test(hay)) return cat
  return 'other'
}

// Subject keys: the concrete person/thing a message is about. Capitalized name runs (skipping the
// leading "Hey Manvir" address) — "Harmander"/"Harmander Bhaji"/"Navjot" all key cleanly.
const STOPWORDS = new Set(['hey', 'manvir', 'junior', 'i', 'the', 'a', 'an', 'if', 'since', 'want', 'but'])
export function subjectsOf(text) {
  const subs = new Set()
  const names = String(text || '').matchAll(/\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)\b/g)
  for (const m of names) {
    const s = m[1].toLowerCase()
    if (!STOPWORDS.has(s.split(' ')[0])) subs.add(s.split(' ')[0])
  }
  return [...subs].slice(0, 6)
}

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()
const load = () => { try { return JSON.parse(readFileSync(FILE, 'utf8')) } catch { return [] } }
function save(list) { try { writeFileSync(FILE, JSON.stringify(list.slice(-MAX))) } catch {} }

async function embed(text) {
  try {
    const r = await fetch(OLLAMA_URL + '/api/embeddings', { method: 'POST', body: JSON.stringify({ model: 'nomic-embed-text', prompt: text }), signal: AbortSignal.timeout(10000) })
    return (await r.json()).embedding || []
  } catch { return [] }
}
function cosine(a, b) {
  if (!a?.length || a.length !== b?.length) return 0
  let d = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return d / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9)
}

// True if this message duplicates something delivered recently: exact within 72h, reworded (0.82)
// within 24h, or a re-run of the same story (0.86) across the whole 72h window.
export async function isDuplicateDelivery(text) {
  const now = Date.now()
  const recent = load().filter(e => now - e.ts < WINDOW_MS)
  if (!recent.length) return false
  const t = norm(text)
  if (recent.some(e => norm(e.text) === t)) return true   // exact, no embed needed
  const cand = await embed(t)
  if (!cand.length) return false
  for (const e of recent) {
    const ev = e.emb?.length ? e.emb : await embed(norm(e.text))
    const sim = cosine(cand, ev)
    const sameDay = now - e.ts < 24 * 60 * 60 * 1000
    if (sim >= (sameDay ? DUP_SAME_DAY : DUP_MULTI_DAY)) return true
  }
  return false
}

// Fatigue gate — returns a reason string when blocked, null when clear:
//  · same SUBJECT (person/story key) already delivered in the last 24h → blocked
//  · CATEGORY hit its daily cap → blocked
// Transactional messages (deliver() decides) skip this entirely.
export function deliveryFatigue(topic, text) {
  const now = Date.now()
  const day = load().filter(e => now - e.ts < 24 * 60 * 60 * 1000)
  if (!day.length) return null
  const cat = categoryOf(topic, text)
  const catCount = day.filter(e => e.cat === cat).length
  if (catCount >= (CATEGORY_CAPS[cat] ?? 3)) return `category "${cat}" at daily cap (${catCount})`
  const subs = subjectsOf(text)
  if (subs.length) {
    for (const e of day) {
      const hit = (e.subs || []).find(s => subs.includes(s))
      if (hit) return `subject "${hit}" already nudged today`
    }
  }
  return null
}

export async function recordDelivery(text, topic = '') {
  const now = Date.now()
  const list = load().filter(e => now - e.ts < WINDOW_MS)
  list.push({ text: norm(text), emb: await embed(norm(text)), ts: now,
              cat: categoryOf(topic, text), subs: subjectsOf(text) })
  save(list)
}
