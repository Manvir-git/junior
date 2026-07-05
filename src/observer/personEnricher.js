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
function writePeople(p) { const t = PEOPLE_FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(p, null, 2)); fs.renameSync(t, PEOPLE_FILE) }

function loadSummaries(personKey) {
  try {
    return fs.readFileSync(join(SUMMARIES_DIR, `${personKey}.jsonl`), 'utf8')
      .trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

// Distil all of one person's conversations into a deep profile (merged with what's known).
export async function enrichPerson(personKey) {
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

  const existing = {
    facts: person.facts || [], interests: person.interests || [], expertise: person.expertise || [],
    openLoops: person.openLoops || [], memories: person.memories || [],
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
 "openLoops": ["pending/unresolved things — a promise, a plan, a question awaiting follow-up"],
 "summary": "3-4 sentence rich portrait of who they are to Manvir"
}
Keep lists tight (max ~12 each), most important first. Merge with what's already known; deduplicate.`

  const out = parseJSON(await callGemma(prompt), null)
  if (!out) return { ok: false, reason: 'distill failed' }

  person.facts      = (out.facts || []).slice(0, 15)
  person.interests  = (out.interests || []).slice(0, 12)
  person.expertise  = (out.expertise || []).slice(0, 12)
  person.memories   = (out.memories || []).slice(0, 15)
  person.openLoops  = (out.openLoops || []).slice(0, 10)
  person.deep_summary = out.summary || person.deep_summary || ''
  person.enrichedAt = new Date().toISOString()
  person.enriched_from_conversations = summaries.length

  people[personKey] = person
  writePeople(people)
  return { ok: true, key: personKey, facts: person.facts.length, memories: person.memories.length }
}

// Enrich everyone who has conversation history. Returns counts. Run nightly or on-demand.
export async function enrichAllPeople({ limit = 100, onProgress = () => {} } = {}) {
  let files = []
  try { files = fs.readdirSync(SUMMARIES_DIR).filter(f => f.endsWith('.jsonl') && !f.startsWith('_')) } catch {}
  const results = []
  for (const f of files.slice(0, limit)) {
    const key = f.replace('.jsonl', '')
    try { const r = await enrichPerson(key); if (r.ok) { results.push(r); onProgress('enriched', r) } } catch {}
  }
  return { enriched: results.length, people: results.map(r => r.key) }
}
