// Semantic memory — Junior's vector recall (Manvir: "even 1000 questions later Junior should
// fetch my birthday… anything I say is a learning source").
//
// Every remembered item is embedded (nomic-embed-text, local via ollama — same model the
// proactive dedup already uses) and stored in ~/.junior/memory/semantic.jsonl. recall() embeds
// the question and returns the closest memories by cosine — MEANING-based, not keyword: "when
// do I turn 30" finds "born on 16 January 2004" without sharing a single word.
//
// This complements (not replaces) the fact store: facts stay the structured truth; this layer
// makes EVERYTHING findable, including raw things he said that never became a fact.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { homedir } from 'os'
import { OLLAMA_URL } from '../constants.js'

const STORE = path.join(homedir(), '.junior', 'memory', 'semantic.jsonl')

// Exported so the knowledge model (knowledgeIndex/knowledgeSynthesizer) reuses the SAME local
// nomic-embed-text embeddings + cosine — one embedding space across all of Junior's semantic layers.
export async function embed(text) {
  const r = await fetch(OLLAMA_URL + '/api/embeddings', {
    method: 'POST',
    body: JSON.stringify({ model: 'nomic-embed-text', prompt: String(text).slice(0, 2000) }),
    signal: AbortSignal.timeout(15000),
  })
  const j = await r.json()
  if (!Array.isArray(j.embedding)) throw new Error('no embedding returned')
  return j.embedding
}

export const cos = (a, b) => {
  if (!a || !b || a.length !== b.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1)
}

// In-memory index, loaded once, appended on remember (file is the durable truth).
// Reload when the file grows — each pm2 process kept a FOREVER-cache, so memories written by one
// process were invisible to the others until restart (audit low). Cheap mtime check per access.
let _index = null, _loadedMtime = 0
function loadIndex() {
  let mtime = 0
  try { mtime = fs.statSync(STORE).mtimeMs } catch {}
  if (_index && mtime === _loadedMtime) return _index
  _index = []; _loadedMtime = mtime
  try {
    for (const line of fs.readFileSync(STORE, 'utf8').split('\n')) {
      if (!line) continue
      try { _index.push(JSON.parse(line)) } catch {}   // torn/partial lines skipped, never fatal
    }
  } catch {}
  return _index
}

const hashOf = text => crypto.createHash('sha1').update(String(text).toLowerCase().trim()).digest('hex').slice(0, 16)

// Growth bound (audit: ~1MB/day unbounded, sync-loaded on the hot path). Past the cap, compact by
// dropping the OLDEST utterances first — facts are kept (they're the distilled truth; utterances are
// the raw feed). Rewrites atomically via a unique temp.
const MAX_ENTRIES = 20000
function compactIfNeeded(idx) {
  if (idx.length <= MAX_ENTRIES) return idx
  const facts = idx.filter(e => e.kind === 'fact')
  const rest = idx.filter(e => e.kind !== 'fact').sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
  const keep = [...rest.slice(rest.length - (MAX_ENTRIES - facts.length)), ...facts]
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
  const tmp = `${STORE}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, keep.map(e => JSON.stringify(e)).join('\n') + '\n')
  fs.renameSync(tmp, STORE)
  console.log(`[semantic] compacted ${idx.length} → ${keep.length} entries (facts kept)`)
  _index = keep; _loadedMtime = fs.statSync(STORE).mtimeMs
  return keep
}

/// Remember one item. Idempotent by content hash. kind: 'fact' | 'utterance' | 'event'
const CREDENTIAL_RX = /\b(password|passwd|passcode|pin|otp|cvv|cvc)\b\s*(?:is|was|[:=])?\s*\S+|\b(?:\d[ -]?){13,19}\b/i
export async function remember(text, { kind = 'utterance', source = 'user' } = {}) {
  const t = String(text).trim()
  if (t.length < 8) return false
  if (CREDENTIAL_RX.test(t)) { console.warn('[semantic] refused credential-shaped memory'); return false }   // secrets never become recallable memory (audit #37)
  const h = hashOf(t)
  const idx = loadIndex()
  if (idx.some(e => e.h === h)) return false
  const vec = await embed(t)
  const entry = { h, text: t.slice(0, 500), kind, source, ts: new Date().toISOString(), vec }
  idx.push(entry)
  fs.mkdirSync(path.dirname(STORE), { recursive: true })
  fs.appendFileSync(STORE, JSON.stringify(entry) + '\n')
  try { _loadedMtime = fs.statSync(STORE).mtimeMs } catch {}
  compactIfNeeded(idx)
  return true
}

/// Top-k memories relevant to the query (cosine ≥ minSim). Fast: pure in-memory dot products.
/// FACTS outrank raw utterances at equal similarity (audit #17: the question-echo "He said: fetch my
/// birthday" outscored the actual birthday fact), and fresher entries win ties among utterances.
export async function recall(query, { k = 4, minSim = 0.62 } = {}) {
  const idx = loadIndex()
  if (!idx.length) return []
  const qv = await embed(query)
  return idx
    .map(e => ({ text: e.text, kind: e.kind, ts: e.ts, sim: cos(qv, e.vec) }))
    .filter(e => e.sim >= minSim)
    .map(e => ({ ...e, score: e.sim + (e.kind === 'fact' ? 0.06 : 0) }))
    .sort((a, b) => b.score - a.score || String(b.ts).localeCompare(String(a.ts)))
    .slice(0, k)
}

/// One-time/backfill: index every existing fact so old knowledge is semantically findable.
export async function indexFacts() {
  const dir = path.join(homedir(), '.junior', 'memory', 'facts')
  let added = 0
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'index.json')) {
    let obj
    try { obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { continue }
    const cat = f.replace('.json', '')
    for (const [key, v] of Object.entries(obj)) {
      const val = typeof v === 'object' && v !== null ? (v.value ?? v.displayName ?? JSON.stringify(v).slice(0, 200)) : v
      if (!val) continue
      const line = `${cat}.${key}: ${val}`
      try { if (await remember(line, { kind: 'fact', source: cat })) added++ } catch {}
    }
  }
  console.log(`[semantic] fact backfill — ${added} new entries (index total ${loadIndex().length})`)
  return added
}
