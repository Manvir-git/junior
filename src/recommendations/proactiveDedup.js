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

// FACT FINGERPRINT — the deterministic "what information does this carry" layer (Manvir's model:
// whatever Junior speaks is logged; before speaking again, check if the INFO was already given,
// and repeat only when something material changed). Facts = numbers (with units/currency) +
// significant words. Same subject + same facts = same info; a changed number/new entity = delta.
const FILLER = new Set(['hey', 'manvir', 'the', 'a', 'an', 'and', 'or', 'but', 'if', 'since', 'while',
  'you', 'your', 'yours', 'just', 'now', 'right', 'about', 'want', 'me', 'to', 'for', 'of', 'in',
  'on', 'at', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'its', 'this', 'that', 'with', 'so',
  'dont', 'don', 'let', 'know', 'saw', 'seeing', 'noticed', 'some', 'something', 'worth', 'knowing'])
export function factsOf(text) {
  const t = String(text || '').toLowerCase()
  const nums = new Set((t.match(/[₹$€]?\d[\d,.]*\s*(?:%|percent|lpa|cr|crore|lakh|k\b|gb|hours?|min(?:ute)?s?|days?)?/g) || []).map(s => s.replace(/[\s,]/g, '')))
  const words = new Set(t.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w.length > 3 && !FILLER.has(w)))
  return { nums: [...nums], words: [...words] }
}

// Overlap of significant words between two fact sets (0..1 vs the smaller set).
// Exported: behaviorMonitor.js reuses it to detect repeats that ESCAPED these gates.
export function wordOverlap(a, b) {
  const A = new Set(a), B = new Set(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const w of A) if (B.has(w)) hit++
  return hit / Math.min(A.size, B.size)
}

// Does candidate carry a material DELTA over a previous delivery about the same thing?
// Deterministic: any NEW number (value moved / fresh figure), or explicit again/update markers.
const AGAIN_RE = /\b(again|another|second time|once more|update[d]?|now at|just now|new message|re-?pinged)\b/i
export function hasDelta(prevEntry, candText) {
  const cand = factsOf(candText)
  const prevNums = new Set(prevEntry.facts?.nums || [])
  if (cand.nums.some(n => !prevNums.has(n))) return 'new number'
  if (AGAIN_RE.test(candText)) return 'explicit again/update'
  return null
}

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
//  · same SUBJECT (person/story key) already delivered in the last 24h → blocked,
//    UNLESS the candidate carries a material DELTA (a number moved, an explicit again/update)
//    — same info twice = shut up; changed info = worth telling. Deterministic, zero latency.
//  · CATEGORY hit its daily cap → blocked (delta does not override caps — variety wins).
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
      if (hit) {
        const delta = hasDelta(e, text)
        if (delta) { console.log(`[dedup] subject "${hit}" repeat ALLOWED — ${delta}`); return null }
        return `subject "${hit}" already nudged today, nothing new`
      }
    }
  }
  // No named subject matched — fall back to INFORMATION identity (Manvir's rule generalized):
  // a same-category message whose significant words overlap a today-entry heavily and which
  // carries no new number is the same info again ("battery at 40%" twice) → stay quiet.
  const cand = factsOf(text)
  for (const e of day) {
    if (e.cat !== cat || !e.facts) continue
    if (wordOverlap(cand.words, e.facts.words) >= 0.6 &&
        !cand.nums.some(n => !(e.facts.nums || []).includes(n))) {
      return `same ${cat} info already given today, nothing new`
    }
  }
  return null
}

// "Whatever Junior speaks gets logged" includes CHAT replies: if he just asked about something
// in conversation, a proactive message repeating that same info minutes later is noise. Pull the
// last few assistant turns (<4h) into the dedup corpus — read-only, file tail, no latency.
import { FILES } from '../constants.js'
function recentChatSaid(candText) {
  try {
    const raw = readFileSync(FILES.MOBILE_CHAT, 'utf8')
    const cutoff = Date.now() - 4 * 60 * 60 * 1000
    const turns = raw.trim().split('\n').slice(-40)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(m => m && m.role === 'assistant' && m.ts && new Date(m.ts).getTime() > cutoff)
    if (!turns.length) return null
    const cand = factsOf(candText)
    for (const m of turns) {
      const prev = factsOf(m.content)
      // Same significant content AND no new numbers → he was just told this in chat.
      if (wordOverlap(cand.words, prev.words) >= 0.6 &&
          !cand.nums.some(n => !prev.nums.includes(n))) {
        return `covered in chat at ${String(m.ts).slice(11, 16)}`
      }
    }
  } catch {}
  return null
}
export function alreadyToldInChat(text) { return recentChatSaid(text) }

export async function recordDelivery(text, topic = '') {
  const now = Date.now()
  const list = load().filter(e => now - e.ts < WINDOW_MS)
  list.push({ text: norm(text), emb: await embed(norm(text)), ts: now,
              cat: categoryOf(topic, text), subs: subjectsOf(text), facts: factsOf(text) })
  save(list)
}
