import { writeJsonAtomic } from '../utils/atomicWrite.js'
// knowledgeIndex.js — the durable model of WHAT MANVIR HAS STUDIED / KNOWS, per topic.
//
// This is the artifact behind Manvir's core complaint: "if Junior researches based on my tabs, he
// never knows what I've already studied — and may give me shitty data." Junior had NO model of his
// knowledge, so it re-researched his own open tabs and re-explained things he'd read for hours.
//
// This store answers two questions used by the research gate and the proactive comprehension gate:
//   knowsTopic(x)     → has he studied x, and how deeply? (synonym-aware via nomic-embed cosine)
//   knowledgeDelta(x) → he's covered x; what's the UNSEEN angle worth researching (or skip entirely)?
//
// It is fed (incrementally, never overwritten) by knowledgeSynthesizer.js from what he actually read:
// screen_memory titles (opened) + prose bodies (studied) + chats, weighted by a depth tier. It lives
// at ~/.junior/memory/topic_knowledge.json and is meant to OUTLIVE the 30-day raw-capture rotation.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { embed, cos } from './semanticMemory.js'

const STORE = path.join(homedir(), '.junior', 'memory', 'topic_knowledge.json')
const MAX_EVIDENCE = 8          // evidence snippets kept per topic (most recent)
const MAX_TOPICS   = 2000       // hard cap; prune the stalest beyond this

// ── Normalization ────────────────────────────────────────────────────────────
const STOP = new Set(['the','a','an','to','for','of','and','or','how','what','is','in','on','with','best','vs','your','you','my','me','this','that','using','use','guide','tutorial','intro','introduction','review'])
export function topicKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !STOP.has(w)).sort().slice(0, 6).join(' ')
}

// ── Persistence (atomic) ───────────────────────────────────────────────────────
let _kCache = null, _kMtime = 0
export function loadKnowledge() {
  // mtime-cached — this file is ~14MB and was JSON.parsed synchronously inside EVERY prompt build (audit #46)
  try {
    const m = fs.statSync(STORE).mtimeMs
    if (_kCache && m === _kMtime) return _kCache
    _kCache = JSON.parse(fs.readFileSync(STORE, 'utf8')); _kMtime = m
    return _kCache
  } catch { return _kCache || {} }
}
export function saveKnowledge(idx) {
  try {
    fs.mkdirSync(path.dirname(STORE), { recursive: true })
    writeJsonAtomic(STORE, JSON.stringify(idx, null, 2))
  } catch {}
}

// ── Depth tier ───────────────────────────────────────────────────────────────
// opened  = a title flew by / he scrolled past — NOT knowledge
// skimmed = spent a little time or returned a few times, still shallow
// studied = spent real time, read prose, or discussed it — he knows this
// deep    = authored it, or spent a LOT of time / read a lot of body → expert-adjacent
//
// TIME SPENT is the strongest signal (Manvir: "if i just scrolled i don't know it — see where i'm
// spending time, that means i'm reading it"). totalMinutes (real dwell from activity sessions) leads;
// exposure count / body / chat reinforce. A page merely captured but never dwelt on stays 'opened'.
export function deriveTier(e) {
  const body = e.sourceTypes?.body || 0
  const chat = e.sourceTypes?.chat || 0
  const authored = e.sourceTypes?.authored || 0
  const total = e.exposureCount || 0
  const mins = e.totalMinutes || 0
  if (authored >= 1 || mins >= 60 || body >= 6) return 'deep'
  if (mins >= 15 || body >= 1 || chat >= 2 || total >= 6) return 'studied'
  if (mins >= 4 || total >= 3) return 'skimmed'
  return 'opened'
}
const TIER_RANK = { opened: 0, skimmed: 1, studied: 2, deep: 3 }
export function tierAtLeast(tier, floor) { return (TIER_RANK[tier] ?? 0) >= (TIER_RANK[floor] ?? 0) }

// ── Accumulate one exposure into the index (used by the synthesizer) ───────────
// exposure = { topic, source: 'title'|'body'|'chat'|'authored', ts, snippet, vec? }
// Increments — never overwrites. Returns the (possibly new) topic entry.
export function upsertExposure(idx, exposure) {
  const key = topicKey(exposure.topic)
  if (!key) return null
  const ts = exposure.ts || new Date().toISOString()
  let e = idx[key]
  if (!e) {
    e = { key, topic: exposure.topic, firstSeen: ts, lastSeen: ts, exposureCount: 0,
          totalMinutes: 0, sourceTypes: {}, depthTier: 'opened', vec: null, evidence: [] }
    idx[key] = e
  }
  if (e.totalMinutes == null) e.totalMinutes = 0   // migrate older entries
  e.exposureCount++
  e.lastSeen = ts > e.lastSeen ? ts : e.lastSeen
  if (ts < e.firstSeen) e.firstSeen = ts
  const src = exposure.source || 'title'
  e.sourceTypes[src] = (e.sourceTypes[src] || 0) + 1
  // keep the longest / most descriptive human topic label
  if ((exposure.topic || '').length > (e.topic || '').length) e.topic = exposure.topic
  if (exposure.vec && !e.vec) e.vec = exposure.vec         // centroid: first embedding wins (synthesizer embeds the canonical label)
  if (exposure.snippet) {
    e.evidence.unshift({ ts, source: src, snippet: String(exposure.snippet).slice(0, 160) })
    if (e.evidence.length > MAX_EVIDENCE) e.evidence.length = MAX_EVIDENCE
  }
  e.depthTier = deriveTier(e)
  return e
}

// Add real dwell time (minutes) to a topic — the strongest "did he actually absorb it" signal.
// Recomputes the depth tier so time spent can promote opened→skimmed→studied→deep.
export function accrueDwell(idx, topic, minutes) {
  const key = topicKey(topic)
  const e = idx[key]
  if (!e || !(minutes > 0)) return
  e.totalMinutes = (e.totalMinutes || 0) + Math.round(minutes)
  e.depthTier = deriveTier(e)
}

// Prune to MAX_TOPICS by stalest lastSeen (called after a synthesis pass).
export function pruneKnowledge(idx) {
  const keys = Object.keys(idx)
  if (keys.length <= MAX_TOPICS) return idx
  keys.sort((a, b) => new Date(idx[a].lastSeen) - new Date(idx[b].lastSeen))
  for (const k of keys.slice(0, keys.length - MAX_TOPICS)) delete idx[k]
  return idx
}

// Compact summary of what Manvir has STUDIED — rendered into the system prompt so Junior treats him as
// informed on these in EVERY interaction (don't re-explain the basics), not only in research. Sync +
// deterministic (stable sort) so it stays cache-friendly in the prompt. Skips messy file-ish labels.
const MESSY_LABEL = /\.(png|jpg|jpeg|js|ts|py|json|swift|md|html|css)\b|^https?:|localhost/i
export function knowledgeSummary({ max = 14, kind = 'learning', floor = 'studied' } = {}) {
  let idx; try { idx = loadKnowledge() } catch { return [] }
  const studied = Object.values(idx)
    .filter(e => tierAtLeast(e.depthTier, floor) && e.topic && !MESSY_LABEL.test(e.topic)
      && (kind == null || (e.kind || 'learning') === kind))
  studied.sort((a, b) =>
    ((TIER_RANK[b.depthTier] ?? 0) - (TIER_RANK[a.depthTier] ?? 0)) ||
    ((b.totalMinutes || 0) - (a.totalMinutes || 0)) ||
    ((b.exposureCount || 0) - (a.exposureCount || 0)) ||
    a.key.localeCompare(b.key))
  return studied.slice(0, max).map(e => ({ topic: e.topic.slice(0, 60), depth: e.depthTier, minutes: e.totalMinutes || 0, kind: e.kind || 'learning' }))
}

// ── Query: does he know this topic, and how deeply? ────────────────────────────
// Synonym-aware: embeds the query and matches against stored topic centroids by cosine, so
// "attention mechanism" resolves to a stored "transformers" topic. Falls back to key overlap when a
// topic has no centroid yet (older rows). Returns the best match or a not-studied verdict.
export async function knowsTopic(query, { semBar = 0.60, lexBar = 0.6 } = {}) {
  const idx = loadKnowledge()
  const keys = Object.keys(idx)
  if (!keys.length) return { studied: false, depth: null, sim: 0, topic: null }

  // Two independent signals, because title-only data embeds weakly against differently-phrased queries:
  //   semantic — cosine of query vs the topic centroid (catches synonyms: "attention" ~ "transformers")
  //   lexical  — fraction of the query's significant words present in the topic (catches exact/substring:
  //              "llama.cpp" ⊂ "Running local models with llama.cpp and MLX"). Coverage is over the
  //              QUERY length, so a short query fully contained in a long topic scores 1.0.
  const qk = topicKey(query).split(' ').filter(Boolean)
  const qset = new Set(qk)
  let qv = null
  try { qv = await embed(query) } catch {}

  let best = null, bestSem = 0, bestLex = 0, bestScore = 0
  for (const k of keys) {
    const e = idx[k]
    const sem = (qv && e.vec) ? cos(qv, e.vec) : 0
    const tset = new Set(topicKey(e.topic).split(' ').filter(Boolean))
    // fraction of DISTINCT query words present in the topic (sets both sides → never exceeds 1.0)
    const lex = qk.length ? [...qset].filter(w => tset.has(w)).length / qset.size : 0
    const score = Math.max(sem, lex)
    if (score > bestScore) { bestScore = score; best = e; bestSem = sem; bestLex = lex }
  }

  const matched = best && (bestSem >= semBar || bestLex >= lexBar)
  if (!matched) return { studied: false, depth: null, sim: Math.round(bestScore * 100) / 100, topic: best?.topic ?? null }
  return {
    studied: tierAtLeast(best.depthTier, 'skimmed'),   // "opened once" is NOT "studied"
    depth: best.depthTier,
    sim: Math.round(Math.max(bestSem, bestLex) * 100) / 100,
    topic: best.topic,
    exposures: best.exposureCount,
    minutes: best.totalMinutes || 0,
    lastSeen: best.lastSeen,
    firstSeen: best.firstSeen,
    evidence: best.evidence?.slice(0, 3) || [],
  }
}

// ── Query: the DELTA worth researching (or nothing) ────────────────────────────
// covered=true + a deltaQuery means "he already knows the basics — only research what's NEW since he
// last looked". covered=false means research normally. This is what the research gate consumes so
// Junior stops handing back shallower versions of what Manvir already read himself.
export async function knowledgeDelta(query) {
  const k = await knowsTopic(query)
  if (!k.studied) return { covered: false, depth: k.depth, seen: null, deltaQuery: query }
  const sinceDays = k.lastSeen ? Math.max(1, Math.round((Date.now() - new Date(k.lastSeen).getTime()) / 86400000)) : null
  return {
    covered: true,
    depth: k.depth,
    topic: k.topic,
    seen: `Manvir has already ${k.depth === 'deep' ? 'deeply studied' : k.depth === 'studied' ? 'studied' : 'looked into'} "${k.topic}" (${k.exposures} exposures${sinceDays ? `, last ${sinceDays}d ago` : ''}).`,
    // Narrow the research to the unseen edge rather than re-explaining the basics.
    deltaQuery: `${query} — only what is NEW or advanced beyond the basics${sinceDays && sinceDays <= 60 ? `, developments in the last ${sinceDays} days` : ''}`,
  }
}
