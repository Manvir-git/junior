// Embedding-based tool selection (isair's "no context rot" trick): when many tools are
// available (built-in + lots of MCP servers), pick only the handful most relevant to the query
// before sending them to the model. Fewer, sharper choices = a small model tool-calls better AND
// context stays small. Uses local nomic-embed-text via Ollama (no cloud).
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const EMBED_URL = OLLAMA_URL + '/api/embeddings'
const EMBED_MODEL = 'nomic-embed-text'
const DIR = join(homedir(), '.junior')
const EMBED_CACHE_FILE = join(DIR, 'tool_embeddings.json')   // #2 persist: tool-text → vec
const FEEDBACK_FILE = join(DIR, 'tool_feedback.json')        // #4 learning: which tools worked

const vecCache = new Map()        // text -> embedding (queries + tools, in-memory)
const persistedTexts = new Set()  // which texts belong to the on-disk tool cache

// ── #2 Persist embedding cache to disk ───────────────────────────────────────
// Re-embedding ~90 tool descriptions on every restart is wasted work (nomic is local but still
// ~50ms each). Load them once from disk; only embed what's new; save back.
function loadDiskCache() {
  try {
    const obj = JSON.parse(readFileSync(EMBED_CACHE_FILE, 'utf8'))
    for (const [text, vec] of Object.entries(obj)) { vecCache.set(text, vec); persistedTexts.add(text) }
    return persistedTexts.size
  } catch { return 0 }
}
function saveDiskCache() {
  try {
    mkdirSync(DIR, { recursive: true })
    const obj = {}
    for (const text of persistedTexts) { const v = vecCache.get(text); if (v?.length) obj[text] = v }
    writeFileSync(EMBED_CACHE_FILE, JSON.stringify(obj))
  } catch (e) { console.warn('[toolSelector] cache save failed:', e.message) }
}

async function embed(text, persist = false) {
  if (vecCache.has(text)) { if (persist) persistedTexts.add(text); return vecCache.get(text) }
  try {
    const r = await fetch(EMBED_URL, { method: 'POST', body: JSON.stringify({ model: EMBED_MODEL, prompt: text }), signal: AbortSignal.timeout(10000) })
    const d = await r.json()
    const v = d.embedding || []
    if (v.length) { vecCache.set(text, v); if (persist) persistedTexts.add(text) }
    return v
  } catch { return [] }
}

function cosine(a, b) {
  if (!a.length || a.length !== b.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9)
}

const toolText = t => `${t.function?.name}: ${t.function?.description || ''}`
// Stopwords for the LEXICAL match. Tool descriptions are full of instruction boilerplate
// ("call this tool", "use when the user...", "get the..."), so a query word like "call" (phone
// call) would spuriously match every "call this tool" and inflate unrelated tools. Excluding this
// boilerplate makes the lexical bonus fire on DOMAIN words (reminder, disk, email) only.
const STOP = new Set(['call', 'use', 'used', 'using', 'when', 'this', 'that', 'user', 'users', 'get', 'set', 'the', 'for', 'and', 'with', 'your', 'you', 'app', 'name', 'tool', 'tools', 'run', 'show', 'list', 'check', 'want', 'asks', 'asked', 'says', 'said', 'via', 'from', 'into', 'not', 'only', 'pass', 'omit', 'returns', 'return', 'optional', 'default', 'specific', 'current', 'any', 'all', 'has', 'have', 'are', 'its', 'one', 'two'])
const words = s => (s.toLowerCase().match(/[a-z]{3,}/g) || [])
const lexWords = s => words(s).filter(w => !STOP.has(w))

// ── #4 Tool-call learning loop ───────────────────────────────────────────────
// Record which tool actually got used for a given phrasing. Next time a lexically-similar query
// comes in, give that tool a small bonus. Over time selection learns the user's real vocabulary
// ("band karo" → killProcess) without us hardcoding synonyms. Stored as tool → word → count.
let feedback = null
function loadFeedback() {
  if (feedback) return feedback
  try { feedback = JSON.parse(readFileSync(FEEDBACK_FILE, 'utf8')) } catch { feedback = {} }
  return feedback
}
export function recordToolSuccess(query, toolName) {
  if (!query || !toolName || toolName.startsWith('mcp__')) { /* still record mcp */ }
  const fb = loadFeedback()
  fb[toolName] = fb[toolName] || {}
  for (const w of new Set(lexWords(query))) fb[toolName][w] = (fb[toolName][w] || 0) + 1
  try { mkdirSync(DIR, { recursive: true }); writeFileSync(FEEDBACK_FILE, JSON.stringify(fb)) } catch {}
}
function learnedBonus(toolName, qWords) {
  const fb = loadFeedback()
  const m = fb[toolName]; if (!m) return 0
  let b = 0
  // Require ≥2 observations before trusting a word→tool link, so a single misfire can't reinforce
  // the wrong tool. Small cap so learning nudges ranking but never overrides semantics.
  for (const w of qWords) if (m[w] >= 2) b += Math.min(m[w] - 1, 3) * 0.015
  return Math.min(b, 0.08)
}

// Return the tools relevant to `query`. Hybrid score = semantic (cosine) + lexical bonus (query
// words appearing in the tool name/description) + learned bonus (#4). A RELATIVE threshold means a
// non-tool query (e.g. "why is the sky blue") gets few/no tools instead of random noise — while
// still keeping a minimum few + the always-on core. If the embedder is down or there are few
// tools, safe fallback. `rerank:true` runs a gated LLM rerank (#5) when the top is ambiguous.
// ROUTER-INFORMED SHORTLISTING — the structural fix for "the 4B doesn't pick the right tool" (Manvir
// 2026-07-28: memoryMap existed but 'how much do you know about me' wandered to research). The semantic
// router's CONFIDENT capability (peekIntent — sync, cached, 0ms, no ollama) force-includes that
// capability's tools in the shortlist, so tool choice stops depending on embedding luck. Reliability
// from structure, not from trusting the small model. Add a capability here when its tool exists.
const CAPABILITY_TOOLS = {
  memory_recall: ['memoryMap', 'loadContext'],
  people_query:  ['loadContext'],
  health_query:  ['loadContext'],
  reminder_set:  ['createReminder'],
  music_play:    ['playMusic'],
  habit_capture: ['trackHabitGoal'],
}

export async function selectTools(query, allTools, { topK = 8, relGap = 0.12, minKeep = 3, rerank = false, core = ['webSearch', 'searchKnowledge', 'loadContext'] } = {}) {
  if (allTools.length <= topK) return allTools
  // capability boost from the router's decision cache (miss = no boost, embeddings decide as before)
  let capTools = []
  try {
    const { peekIntent } = await import('./intentRouter.js')
    const p = peekIntent(query)
    if (p && CAPABILITY_TOOLS[p.capability]) capTools = CAPABILITY_TOOLS[p.capability]
  } catch {}
  const qv = await embed(query)
  if (!qv.length) return allTools.slice(0, topK)   // embedder down → just cap
  const qWords = lexWords(query)
  const scored = []
  for (const t of allTools) {
    const text = toolText(t).toLowerCase()
    let lex = 0; for (const w of qWords) if (text.includes(w)) lex += 0.07
    const sem = cosine(qv, await embed(toolText(t)))
    scored.push({ t, name: t.function?.name, score: sem + Math.min(lex, 0.25) + learnedBonus(t.function?.name, qWords) })
  }
  scored.sort((a, b) => b.score - a.score)
  // nomic cosine scores cluster high (~0.55-0.70), so an ABSOLUTE cutoff barely filters. Use a
  // RELATIVE one: keep only tools within `relGap` of the best score — that's what actually
  // separates "relevant to THIS query" from background noise.
  const top = scored[0].score
  const picked = new Set(), out = []
  for (const s of scored) {
    if (out.length >= topK) break
    if (s.score < top - relGap && out.length >= minKeep) break
    picked.add(s.name); out.push(s.t)
  }
  for (const t of allTools) { const n = t.function?.name; if (core.includes(n) && !picked.has(n)) { out.push(t); picked.add(n) } }
  // router-capability tools ALWAYS make the shortlist (put first so the model sees them up top)
  if (capTools.length) {
    for (const name of [...capTools].reverse()) {
      const t = allTools.find(x => x.function?.name === name)
      if (t && !picked.has(name)) { out.unshift(t); picked.add(name) }
      else if (t) { const i = out.indexOf(t); if (i > 0) { out.splice(i, 1); out.unshift(t) } }
    }
    console.log(`[toolSelector] router capability boost → ${capTools.join(', ')}`)
  }

  // #5 Gated reranker: only when the candidate set is still ambiguous (several tools clustered near
  // the top → embeddings couldn't separate them). One cheap gemma call prunes to the truly relevant
  // ones. Gated so the common, clear-cut case stays fast (no extra LLM call).
  let finalOut = out
  const gap = scored[0].score - scored[Math.min(4, scored.length - 1)].score
  if (rerank && out.length > 4 && gap < 0.08) {
    const reranked = await llmRerank(query, out, core)
    console.log(`[toolSelector] rerank attempted (gap ${gap.toFixed(3)}) → ${reranked ? `${out.length}→${reranked.length}` : 'null (kept embedding order)'}`)
    if (reranked) finalOut = reranked
  }
  console.log(`[toolSelector] ${allTools.length} → ${finalOut.length} (top ${top.toFixed(2)})${rerank && finalOut !== out ? ' [reranked]' : ''} | ${scored.slice(0, 4).map(s => `${s.name}:${s.score.toFixed(2)}`).join(', ')}`)
  return finalOut
}

// #5 cross-check via the small model: given the query and candidate tools, return the subset that
// could plausibly handle it. Cheap, low-token, JSON-only. Falls back to the input on any failure.
async function llmRerank(query, candidates, core) {
  try {
    const { callLLM } = await import('./callLLM.js')
    const list = candidates.map(t => `- ${t.function.name}: ${(t.function.description || '').slice(0, 90)}`).join('\n')
    const out = await callLLM([
      { role: 'system', content: 'You filter a tool shortlist. Given a user request and candidate tools, return ONLY a JSON array of the tool NAMES that could plausibly handle the request (1-4 names, most relevant first). No prose.' },
      { role: 'user', content: `Request: ${query}\n\nCandidates:\n${list}` },
      // maxTokens 48: the answer is a tiny JSON array — uncapped, gemma padded it with ~360
      // thinking tokens (6+ seconds per agent iteration, measured 2026-07-06).
    ], null, MODELS.GEMMA, 0.1, null, { maxTokens: 48 })
    const text = typeof out === 'string' ? out : (out?.content || '')
    let names = JSON.parse((text.match(/\[[\s\S]*\]/) || ['[]'])[0])
    if (!Array.isArray(names) || !names.length) return null
    names = names.map(n => String(n).split(':')[0].trim())   // model sometimes echoes "name: description"
    const keep = new Set([...names, ...core])
    const filtered = candidates.filter(t => keep.has(t.function.name))
    return filtered.length ? filtered : null
  } catch { return null }
}

// Pre-embed all tool descriptions once (called on startup) so the first real query is fast.
// Loads the on-disk cache first (#2) so a restart re-embeds only genuinely new tools.
export async function warmToolEmbeddings(allTools) {
  const fromDisk = loadDiskCache()
  let fresh = 0
  for (const t of allTools) { const txt = toolText(t); if (!vecCache.has(txt)) fresh++; await embed(txt, true) }
  saveDiskCache()
  console.log(`[toolSelector] embeddings: ${fromDisk} from disk, ${fresh} newly embedded`)
  return vecCache.size
}

// Tool-result digest: a big raw tool payload (file dump, large API response) drowns a small
// model. Compress it to ONLY the facts relevant to the user's request before feeding it back.
export async function digestToolResult(query, toolName, raw) {
  if (!raw || raw.length <= 2500) return raw
  try {
    const { callLLM } = await import('./callLLM.js')
    const out = await callLLM([
      { role: 'system', content: 'You compress tool output. Return ONLY the facts from the output relevant to the user request — concrete values (names, numbers, prices, paths, dates) as tight bullets. No preamble, no fluff.' },
      { role: 'user', content: `User request: ${query}\nTool: ${toolName}\nOutput:\n${raw.slice(0, 7000)}` },
    ], null, MODELS.GEMMA, 0.2)
    const text = typeof out === 'string' ? out : (out?.content || '')
    return (text && text.length < raw.length) ? text : raw.slice(0, 2500)
  } catch { return raw.slice(0, 2500) }
}
