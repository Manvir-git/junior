// conversationMiner — makes memory GROW. The realtime extractor only fires on the current message
// and rarely catches facts buried in command-style chat. This periodically reviews recent
// conversation and pulls out durable facts Manvir stated, then writes them through the SAME
// validation the rest of the system uses, so nothing garbage gets in.
//
// Bulletproofing:
//  - Only mines messages newer than the last run (state file) → no reprocessing, idempotent.
//  - Skips commands / questions / confirmations (nothing memorable there).
//  - Every extracted fact passes validateFact and is de-duplicated against existing values.
//  - Writes with source:'conversation', confidence 0.8, TTL — lower trust, expires, app-reviewable.

import fs from 'fs'
import path from 'path'
import http from 'http'
import { homedir } from 'os'
import { writeFact, validateFact } from './factMemory.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const CHAT_FILE  = path.join(homedir(), '.junior', 'mobile_chat.jsonl')
const STATE_FILE = path.join(homedir(), '.junior', 'memory', 'miner_state.json')
const FACTS_DIR  = path.join(homedir(), '.junior', 'memory', 'facts')
const MODEL = MODELS.GEMMA
const MAX_MSGS = 25

// Same gates the realtime extractor uses — don't mine commands/questions.
const IS_COMMAND  = /^(open|play|send|email|remind|search|find|get|check|show|fetch|start|stop|create|make|set|turn|read|write|delete|close|quit|kill|list|add|update|download|upload|run|launch|navigate|call|book|schedule|move|copy|save|pause|next|previous|volume|mute|reply|forward|share|skip)\b/i
const IS_QUESTION = /^(what|who|when|where|why|how|is|are|can|do|does|did|will|would|should|could|tell me|whats|what's)\b/i

function readState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return { lastMinedTs: 0 } } }
function writeState(s) { try { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)) } catch {} }

function readFactFile(cat) { try { return JSON.parse(fs.readFileSync(path.join(FACTS_DIR, cat + '.json'), 'utf8')) } catch { return {} } }
function existingValueText(cat, key) {
  const e = readFactFile(cat)[String(key).toLowerCase()]
  if (!e) return null
  if (typeof e === 'string') return e
  if (typeof e.value === 'string') return e.value
  return JSON.stringify(e)
}

function callOllama(messages) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, messages, stream: false })
    const req = http.request(OLLAMA_URL + '/api/chat',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).message?.content || '[]') } catch { reject(new Error('parse')) } }) })
    req.setTimeout(120000, () => { req.destroy(); reject(new Error('timeout')) })
    req.on('error', reject); req.write(body); req.end()
  })
}
function parseFacts(raw) {
  const cleaned = (raw || '').replace(/```json|```/g, '').trim()
  try { const p = JSON.parse(cleaned); return Array.isArray(p) ? p : [] }
  catch { const m = cleaned.match(/\[[\s\S]*\]/); try { return m ? JSON.parse(m[0]) : [] } catch { return [] } }
}

const EXTRACT_SYSTEM = `You extract DURABLE personal facts about Manvir from his chat messages — things still true in 6 months. Return ONLY a JSON array, no prose.

Use these categories and lowercase_underscore keys (be consistent):
- personal: name, age, employer, education, address, location, hometown, linkedin, github, email, phone, friend_name
- preferences: favourite_food, favourite_colour, favourite_editor, favourite_movie, favourite_sport, hobbies, interface_preference
- behaviour: sleep_pattern, music_habits, display_setting
- goals: career
- people: key = personname_field (e.g. "karam_location")

STRICT rules:
- ONLY facts the user clearly STATED about himself or people. No guesses.
- Skip commands, questions, one-time/temporary things, moods, dates/times-as-events.
- If a statement is negative ("I don't like X"), do NOT store X as a preference.
- If nothing durable, return [].

Each item: {"category":"...","key":"...","value":"..."}`

// PURE: given message texts, return the validated facts the LLM extracts (no writes, no dedup).
// Exported so the extraction quality can be tested in isolation.
export async function extractFactsFromConversation(texts) {
  const clean = (texts || []).map(t => String(t).replace(/^\[voice\]\s*/, '').trim())
    .filter(t => t.length >= 8 && !IS_COMMAND.test(t) && !IS_QUESTION.test(t))
  if (!clean.length) return []
  const convo = clean.slice(-MAX_MSGS).map(t => `- ${t}`).join('\n')
  let facts   // null = LLM failure (caller must NOT advance the watermark); [] = genuinely nothing
  try {
    facts = parseFacts(await callOllama([
      { role: 'system', content: EXTRACT_SYSTEM },
      { role: 'user', content: `Messages from Manvir:\n${convo}\n\nReturn the JSON array of durable facts.` },
    ]))
  } catch { return null }   // LLM failure ≠ "no facts" — caller must NOT advance the watermark (audit #6)
  const out = []
  for (const f of facts) {
    if (!f || !f.category || !f.key || f.value === undefined || f.value === null) continue
    const category = String(f.category).toLowerCase().trim()
    const key = String(f.key).toLowerCase().trim()
    const value = typeof f.value === 'string' ? f.value.trim() : f.value
    if (!validateFact(key, value)) continue
    // Booleans / bare flags are never durable stated facts — the extractor once wrote
    // "karam_contact": true into people.json. Facts must carry real string content.
    if (typeof value !== 'string' || !value || /^(true|false)$/i.test(value)) continue
    // people keys MUST follow personname_field ("karam_location"). A bare field name means the
    // extractor mis-filed a fact about Manvir under people (it once stored "location": "london"
    // there from research chat) — drop it rather than pollute the people store.
    if (category === 'people' && !key.includes('_')) continue
    out.push({ category, key, value })
  }
  return out
}

// Mine recent conversation for facts. Returns { scanned, extracted, written, skipped }.
export async function mineConversationFacts({ force = false } = {}) {
  let lines
  try { lines = fs.readFileSync(CHAT_FILE, 'utf8').trim().split('\n') } catch { return { scanned: 0, written: 0 } }
  const state = readState()
  const since = force ? 0 : (state.lastMinedTs || 0)

  const msgs = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const userMsgs = msgs.filter(m => m.role === 'user' && new Date(m.ts).getTime() > since)
    .map(m => ({ text: (m.content || '').replace(/^\[voice\]\s*/, '').trim(), ts: m.ts }))
    .filter(m => m.text.length >= 8 && !IS_COMMAND.test(m.text) && !IS_QUESTION.test(m.text))

  // advance the watermark to the newest message we saw regardless of whether anything was extracted
  const newestTs = userMsgs.length ? Math.max(...userMsgs.map(m => new Date(m.ts).getTime())) : since
  const batch = userMsgs.slice(-MAX_MSGS)
  if (!batch.length) { writeState({ lastMinedTs: newestTs }); return { scanned: 0, written: 0 } }

  const facts = await extractFactsFromConversation(batch.map(m => m.text))
  if (facts === null) { console.warn('[miner] extraction failed — watermark NOT advanced, will retry'); return { scanned: batch.length, failed: true } }

  let written = 0, skipped = 0
  for (const { category, key, value } of facts) {
    // de-dup: skip if the same value is already stored
    const cur = existingValueText(category, key)
    if (cur && String(cur).toLowerCase() === String(value).toLowerCase()) { skipped++; continue }
    try { writeFact(category, key, value, { source: 'conversation', confidence: 0.8 }); written++ }
    catch { skipped++ }
  }

  writeState({ lastMinedTs: newestTs, lastRun: new Date().toISOString(), lastWritten: written })
  return { scanned: batch.length, extracted: facts.length, written, skipped }
}
