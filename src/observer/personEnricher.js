// Person deep-profile synthesizer.
//
// The thin people.json captures relationship + a one-line note, but the REAL knowledge of a
// person (the 74 facts about Karam buried in raw conversation summaries) was never distilled.
// This reads ALL of a person's conversation summaries and builds a deep, accumulating profile:
//   • facts        — durable truths ("builds Sage", "senior engineer at X", "preps DSA by understanding")
//   • memories     — notable moments with dates
//   • interests    — what they care about
//   • expertise    — what they're good at / advise on
//   • openLoops    — pending things (a referral promised, a plan discussed)
//   • recentTopics — what's been on their mind lately
//
// Result: when you say "gift for Karam", Junior actually KNOWS Karam.

import fs from 'fs'
import http from 'http'
import { join } from 'path'
import { homedir } from 'os'
import { MODELS } from '../constants.js'
import { writeJsonAtomic } from '../utils/atomicWrite.js'
import { OLLAMA_URL } from '../constants.js'

const JUNIOR = join(homedir(), '.junior')
const PEOPLE_FILE = join(JUNIOR, 'memory', 'people.json')
const SUMMARIES_DIR = join(JUNIOR, 'summaries', 'people')
const MODEL = MODELS.GEMMA

function callGemma(prompt, json = true) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, prompt, stream: false, think: false, keep_alive: '10m', ...(json ? { format: 'json' } : {}) })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { reject(new Error('parse')) } }) })
    req.setTimeout(150000, () => { req.destroy(); reject(new Error('timeout')) })
    req.on('error', reject); req.write(body); req.end()
  })
}
function parseJSON(raw, fb) { try { const m = raw.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : fb } catch { return fb } }
function readPeople() { try { return JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8')) } catch { return {} } }
function writePeople(p) { writeJsonAtomic(PEOPLE_FILE, p) }   // unique tmp + .bak — fixed '.tmp' raced with the sweep/resolver (audit #15/#22)

function loadSummaries(personKey) {
  // A person's summaries may live under ALIAS keys (e.g. profile 'karam', file 'karam_chd.jsonl' —
  // person_aliases maps rawKey→canonical). Without resolving aliases, the canonical person looks like
  // they have "no summaries" and can never be re-enriched — one face of the fragmentation problem.
  const keys = new Set([personKey])
  try {
    const aliases = JSON.parse(fs.readFileSync(join(homedir(), '.junior', 'memory', 'person_aliases.json'), 'utf8'))
    for (const [raw, canonical] of Object.entries(aliases)) if (canonical === personKey) keys.add(raw)
  } catch {}
  const rows = []
  for (const k of keys) {
    try {
      rows.push(...fs.readFileSync(join(SUMMARIES_DIR, `${k}.jsonl`), 'utf8')
        .trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean))
    } catch {}
  }
  return rows.sort((a, b) => String(a.startedAt || a.savedAt || '').localeCompare(String(b.startedAt || b.savedAt || '')))
}

// Distil all of one person's conversations into a deep profile (merged with what's known).
// Always enriches the CANONICAL person: a raw alias key (karam_chd) resolves to its canonical (karam)
// FIRST — the nightly pass used to enrich raw filename keys, so canonical people were never enriched
// and every deleted alias entry was recreated each night (audit #6).
export async function enrichPerson(personKey) {
  try {
    const aliases = JSON.parse(fs.readFileSync(join(homedir(), '.junior', 'memory', 'person_aliases.json'), 'utf8'))
    if (aliases[personKey]) personKey = aliases[personKey]
  } catch {}
  const summaries = loadSummaries(personKey)
  if (summaries.length < 1) return { ok: false, reason: 'no summaries' }

  const people = readPeople()
  const person = people[personKey] || { name: personKey.replace(/_/g, ' '), key: personKey }

  // Compact the raw material: dated facts + signals (cap to keep context bounded).
  const material = summaries.slice(-40).map(s => {
    const date = (s.startedAt || s.savedAt || '').slice(0, 10)
    const facts = (s.keyInfo || []).join('; ')
    return `[${date}] topic: ${s.topic || '?'}. ${facts}${s.relationshipSignal ? ` (signal: ${s.relationshipSignal})` : ''}`
  }).join('\n')

  // NOTE: openLoops deliberately NOT in `existing` — the "merge, don't lose this" instruction was
  // making the model resurrect months-dead loops forever ("still waiting on your OA" from January).
  // Facts/memories are durable and merge; LOOPS must re-earn their place from recent evidence each run.
  const existing = {
    facts: person.facts || [], interests: person.interests || [], expertise: person.expertise || [],
    memories: person.memories || [],
  }

  const prompt = `You are Junior, building a DEEP profile of a person Manvir knows, from their real conversation history.
Person: ${person.name || personKey}
Relationship: ${person.relationship_type || 'unknown'}

What Junior already knows (merge + dedupe, don't lose this):
${JSON.stringify(existing)}

Conversation history (dated):
${material}

Distil EVERYTHING durable and useful into a deep profile. Be specific and concrete. Output JSON:
{
 "facts": ["durable truths about THIS person — their work, situation, skills, life — not about Manvir"],
 "interests": ["what they care about / topics they engage on"],
 "expertise": ["what they're knowledgeable about / give advice on"],
 "memories": [{"date":"YYYY-MM-DD","note":"a notable specific moment or thing they did/said"}],
 "openLoops": ["STRICT RECENCY RULE — only pending things evidenced in conversations dated within the last 30 days of ${new Date().toISOString().slice(0, 10)} (today). Anything pending months ago and not mentioned since is presumed resolved — do NOT include it. Empty list is the correct answer if nothing recent is pending."],
 "summary": "3-4 sentence rich portrait of who they are to Manvir"
}
Keep lists tight (max ~12 each), most important first. Merge with what's already known; deduplicate.`

  const out = parseJSON(await callGemma(prompt), null)
  if (!out) return { ok: false, reason: 'distill failed' }

  // Coerce + validate the model's output (audit #11: a non-array or a "no loops found" sentence was
  // stored verbatim as data). Arrays only; strings only; junk/meta sentences dropped.
  const strArr = (v, n) => (Array.isArray(v) ? v : []).filter(x => typeof x === 'string' && x.trim().length > 2 && !/^(none|n\/a|nothing|no \w+ (found|identified|available))/i.test(x.trim())).slice(0, n)
  person.facts      = strArr(out.facts, 15)
  person.interests  = strArr(out.interests, 12)
  person.expertise  = strArr(out.expertise, 12)
  person.memories   = (Array.isArray(out.memories) ? out.memories : []).filter(m => m && typeof m === 'object' && typeof m.note === 'string' && m.note.length > 3).slice(0, 15)
  // Deterministic staleness backstop (the model is told recent-only, but a 4B can't be trusted with
  // that alone): drop any loop that itself references a month/year older than ~45 days, and birth-stamp
  // survivors (openLoopsMeta) with the newest summary date so lifecycleSweep can age them out.
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
  const referencesOldDate = (text) => {
    const t = String(text).toLowerCase()
    // "January 2026" style
    let m = t.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{4})\b/)
    if (m) { const ref = new Date(Number(m[2]), MONTHS.indexOf(m[1]), 15); if ((Date.now() - ref.getTime()) / 86400000 > 45) return true }
    // ISO "2026-01-14" style (gemma echoes summary dates verbatim — audit #8 found these slipping through)
    m = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/)
    if (m) { const ref = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])); if (Number.isFinite(ref.getTime()) && (Date.now() - ref.getTime()) / 86400000 > 45) return true }
    // junk meta-statements gemma emits when there are NO loops ("no open loops found", "nothing pending")
    if (/\b(no\s+(open\s+)?loops?|nothing\s+(is\s+)?pending|none\s+(found|identified|at this time))\b/.test(t)) return true
    return false
  }
  const newestSummaryDate = summaries.map(s => s.startedAt || s.savedAt || '').filter(Boolean).sort().pop() || new Date().toISOString()
  const recentlyClosed = new Set((person.closedLoops || []).filter(c => (Date.now() - Date.parse(c.closedAt || 0)) / 86400000 < 45).map(c => String(c.loop).toLowerCase().trim()))
  person.openLoops = (Array.isArray(out.openLoops) ? out.openLoops : []).filter(l => typeof l === 'string' && !referencesOldDate(l))
    .filter(l => !recentlyClosed.has(String(l).toLowerCase().trim()))   // don't resurrect what the sweep just closed (audit #29)
    .slice(0, 10)
  person.openLoopsMeta = Object.fromEntries(person.openLoops.map(l => [l, person.openLoopsMeta?.[l] || newestSummaryDate]))
  person.deep_summary = out.summary || person.deep_summary || ''
  person.enrichedAt = new Date().toISOString()
  person.enriched_from_conversations = summaries.length

  // RE-READ before write: the gemma call above holds this function open for up to 150s — writing the
  // stale whole-store snapshot back would silently revert every concurrent write from other processes
  // (audit #21: the sweep's closures were being reverted nightly). Fresh read + single-key merge
  // shrinks the lost-update window from minutes to microseconds.
  const fresh = readPeople()
  fresh[personKey] = person
  writePeople(fresh)
  return { ok: true, key: personKey, facts: person.facts.length, memories: person.memories.length }
}

// Enrich everyone who has conversation history. Returns counts. Run nightly or on-demand.
// Fixed (audit #6/#7): resolve every filename through the alias map to its CANONICAL person and dedupe
// (karam_chd + karam = one enrichment), skip obvious non-people (phone-number keys, status/broadcast),
// and order by summary-file freshness so the most-active people always enrich first — with the freshness
// sort, the `limit` window ROTATES with real activity instead of permanently starving the same 41 tail
// keys (alphabetical order starved several family members to zero facts forever).
export async function enrichAllPeople({ limit = 100, onProgress = () => {} } = {}) {
  let files = []
  try { files = fs.readdirSync(SUMMARIES_DIR).filter(f => f.endsWith('.jsonl') && !f.startsWith('_')) } catch {}
  let aliases = {}
  try { aliases = JSON.parse(fs.readFileSync(join(homedir(), '.junior', 'memory', 'person_aliases.json'), 'utf8')) } catch {}
  const isNonPerson = k => /^\+?\d[\d_]*$/.test(k) || /(^|_)(status|broadcast|group|updates?|noreply|otp)(_|$)/.test(k)
  const candidates = new Map()   // canonical key → newest summary mtime
  for (const f of files) {
    const raw = f.replace('.jsonl', '')
    if (isNonPerson(raw)) continue
    const canonical = aliases[raw] || raw
    let mtime = 0
    try { mtime = fs.statSync(join(SUMMARIES_DIR, f)).mtimeMs } catch {}
    if (!candidates.has(canonical) || mtime > candidates.get(canonical)) candidates.set(canonical, mtime)
  }
  const ordered = [...candidates.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
  const results = []
  for (const key of ordered.slice(0, limit)) {
    try { const r = await enrichPerson(key); if (r.ok) { results.push(r); onProgress('enriched', r) } } catch {}
  }
  return { enriched: results.length, people: results.map(r => r.key) }
}
