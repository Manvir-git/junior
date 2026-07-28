// RAG knowledge base — ingest the user's own documents (notes, md, txt) so Junior can answer
// FROM them, not just the web or its training. Chunk → embed (local nomic-embed-text) → cosine
// retrieve top-k. No cloud. Exposed to the agent as the searchKnowledge tool.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { writeJsonAtomic } from '../utils/atomicWrite.js'
import { join, basename } from 'path'
import { homedir } from 'os'
import { OLLAMA_URL } from '../constants.js'

const DIR = join(homedir(), '.junior', 'knowledge')
const INDEX = join(DIR, 'index.json')
const EMBED_URL = OLLAMA_URL + '/api/embeddings'
const EMBED_MODEL = 'nomic-embed-text'

function load() { try { return JSON.parse(readFileSync(INDEX, 'utf8')) } catch { return { chunks: [] } } }
function save(idx) { mkdirSync(DIR, { recursive: true }); writeJsonAtomic(INDEX, JSON.stringify(idx)) }   // atomic — a crash mid-write wiped the whole KB (audit)

async function embed(text) {
  const r = await fetch(EMBED_URL, { method: 'POST', body: JSON.stringify({ model: EMBED_MODEL, prompt: text }), signal: AbortSignal.timeout(10000) })
  if (!r.ok) throw new Error('embed HTTP ' + r.status)   // a down embedder must FAIL, not return [] (audit #18)
  return (await r.json()).embedding || []
}
function cosine(a, b) {
  if (!a?.length || a.length !== b?.length) return 0
  let d = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return d / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9)
}
function chunk(text, size = 900, overlap = 150) {
  const out = []
  for (let i = 0; i < text.length; i += size - overlap) out.push(text.slice(i, i + size).trim())
  return out.filter(c => c.length > 40)
}

// Ingest raw text under a source label. Replaces any previous chunks from the same source.
export async function ingestText(source, text) {
  const idx = load()
  const kept = idx.chunks.filter(c => c.source !== source)
  const pieces = chunk(text)
  const fresh = []
  // Embed EVERYTHING first; only then swap the source's chunks. The old code deleted the existing
  // chunks up front, so an embedder outage mid-ingest silently ERASED the source (audit #18).
  for (const c of pieces) {
    const vec = await embed(c)                       // throws on embedder failure → old chunks intact
    if (vec.length) fresh.push({ source, text: c, vec })
  }
  if (pieces.length && !fresh.length) { console.warn(`[rag] ingest aborted for "${source}" — nothing embedded, keeping old chunks`); return 0 }
  idx.chunks = [...kept, ...fresh]
  const n = fresh.length
  save(idx)
  console.log(`[rag] ingested ${n} chunks from "${source}" (total ${idx.chunks.length})`)
  return n
}

// Ingest a text/markdown file by path.
export async function ingestFile(path) {
  if (!existsSync(path)) return { ok: false, error: 'file not found' }
  if (!/\.(txt|md|markdown|json|csv|log)$/i.test(path)) return { ok: false, error: 'only text/md/json/csv for now (PDF needs a parser)' }
  const n = await ingestText(basename(path), readFileSync(path, 'utf8'))
  return { ok: true, chunks: n }
}

// Retrieve the top-k most relevant chunks for a query.
export async function searchKnowledge(query, k = 4) {
  const idx = load()
  if (!idx.chunks.length) return 'Knowledge base is empty — ingest documents first.'
  const qv = await embed(query)
  if (!qv.length) return 'Could not search the knowledge base (embedder unavailable).'
  const scored = idx.chunks.map(c => ({ c, s: cosine(qv, c.vec) })).sort((a, b) => b.s - a.s).slice(0, k)
  if (scored[0].s < 0.3) return 'Nothing relevant found in your documents.'
  return scored.map(({ c, s }) => `[${c.source}] (${s.toFixed(2)})\n${c.text}`).join('\n\n---\n\n')
}

// For auto-injection: return relevant chunks ONLY if they clear a higher bar (so we don't
// pollute context with marginally-related text). null = nothing worth injecting.
export async function retrieveForContext(query, k = 3, minScore = 0.45) {
  const idx = load()
  if (!idx.chunks.length) return null
  const qv = await embed(query)
  if (!qv.length) return null
  const scored = idx.chunks.map(c => ({ c, s: cosine(qv, c.vec) })).sort((a, b) => b.s - a.s).slice(0, k)
  if (!scored.length || scored[0].s < minScore) return null
  return scored.map(({ c }) => `[${c.source}] ${c.text}`).join('\n\n')
}

export function knowledgeStats() { const idx = load(); const sources = [...new Set(idx.chunks.map(c => c.source))]; return { chunks: idx.chunks.length, sources } }
