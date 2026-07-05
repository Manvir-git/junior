// Single dedup chokepoint for ALL proactive speech. Junior has TWO proactive systems —
// proactiveReasoner (scheduled, LLM) and proactiveEngine (event-driven) — that don't share state,
// so they double-speak. Every proactive message flows through deliver(); this lets deliver() drop a
// message that's semantically too close to anything Junior already said recently, no matter WHICH
// system produced it. File-backed so it works across processes (events vs scheduler vs api).
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { OLLAMA_URL } from '../constants.js'

const FILE = join(homedir(), '.junior', 'delivered_recent.json')
const WINDOW_MS = 60 * 60 * 1000   // an hour — don't repeat the same point within it
const DUP = 0.82                    // cosine ≥ this = same thing reworded
const MAX = 20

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

// True if this message duplicates something delivered in the last hour (exact OR reworded).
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
    if (cosine(cand, ev) >= DUP) return true
  }
  return false
}

export async function recordDelivery(text) {
  const now = Date.now()
  const list = load().filter(e => now - e.ts < WINDOW_MS)
  list.push({ text: norm(text), emb: await embed(norm(text)), ts: now })
  save(list)
}
