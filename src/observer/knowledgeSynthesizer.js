// knowledgeSynthesizer.js — distills WHAT MANVIR HAS READ into the durable per-topic knowledge index.
//
// Runs nightly (before the 30-day screen_memory rotation, so knowledge outlives raw captures). Reads
// screen_memory.jsonl, turns each capture into a topic exposure weighted by how deep it was (a title
// that flew by = "opened"; real prose or a chat about it = "studied"), and INCREMENTS topic_knowledge
// .json via knowledgeIndex.upsertExposure. The research gate + proactive comprehension gate then query
// that index (knowsTopic / knowledgeDelta) so Junior stops re-researching Manvir's own open tabs.
//
// Titles are the reliable topic signal (Chrome/Electron don't expose page bodies to AX); hasBody /
// chat captures reinforce DEPTH. So the topic label always comes from the cleaned title; the source
// type (title|body|chat) sets the tier.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { embed } from '../memory/semanticMemory.js'
import { loadKnowledge, saveKnowledge, upsertExposure, accrueDwell, pruneKnowledge, topicKey } from '../memory/knowledgeIndex.js'

const SCREEN_FILE = path.join(homedir(), '.junior', 'screen_memory.jsonl')
const ACTIVITY_FILE = path.join(homedir(), '.junior', 'mac_activity.json')
const META_FILE   = path.join(homedir(), '.junior', 'memory', 'topic_knowledge.meta.json')
const MAX_EMBEDS_PER_RUN = 300     // bound the nightly embedding cost
const FIRST_RUN_DAYS     = 14      // on a cold start, look back this far (not the whole 30d store)

// Titles that carry no topic — never index these as "studied".
const NOISE_TITLE = /^(new tab|new chat|untitled|blank|home|google|google search|wikipedia|inbox|gmail|youtube|netflix|localhost|127\.0\.0\.1|dashboard|sign in|login|loading|about:blank|claude|chatgpt|\d+)$/i
// CRITICAL distinction from autoExplore's OWN_WORK gate: his AI conversations (Claude/ChatGPT/Gemini/
// Perplexity) are PRIME evidence of what he has STUDIED — the topic he discussed there is real
// knowledge. So we do NOT exclude them here (that gate belongs at the research/surface layer, so Junior
// doesn't re-research or echo them — not at ingestion). We only skip surfaces with no learnable topic.
const NOT_A_TOPIC = /localhost|127\.0\.0\.1/i

// Content KIND — so Junior uses each topic correctly (Manvir: "analyse my behaviour and do things
// accordingly"). Watching a film ≠ studying a subject: entertainment feeds the leisure/taste area,
// learning feeds "he's informed / don't re-explain", own_work is his projects, social/shopping their own.
function classifyKind(label, app = '') {
  const s = `${label} ${app}`.toLowerCase()
  if (/jiohotstar|netflix|hotstar|prime video|youtube|spotify|crunchyroll|twitch|\bwatch\b|\bepisode\b|\bseason\b|\bs\d+e\d+\b|\bmovie\b|\bfilm\b|imdb|one piece|luffy|elbaph/.test(s)) return 'entertainment'
  if (/junior|localhost|127\.0\.0\.1|implement |design brief|xcode|sage|tradebot|\.(swift|py|js|json|png|md)\b|[-—]\s*-?zsh|terminal|problem report/.test(s)) return 'own_work'
  if (/instagram|whatsapp|twitter|x\.com|\breddit\b|facebook|telegram|messenger/.test(s)) return 'social'
  if (/amazon|flipkart|myntra|\bcart\b|checkout|\bbuy\b|\bprice\b|add to bag/.test(s)) return 'shopping'
  // System / utility / navigation surfaces — time here is NOT "learning a subject".
  if (/change your password|^devices$|icloud|settings|sign in|log ?in|dashboard|start page|new tab|request a ride|plan your .*journey|\buber\b|search for shows|^music$|notes$|account/.test(s)) return 'other'
  return 'learning'
}

function cleanTitle(t) {
  return String(t || '')
    .replace(/\s*[-—|]\s*(google chrome|safari|arc|firefox|brave|microsoft edge|chromium|claude|chatgpt|youtube|and \d+ more pages?)\s*$/i, '')
    .replace(/\s*[-—|]\s*Manvir.*$/i, '')
    .replace(/\s*[-—|]\s*junior\s*$/i, '')
    .replace(/^\s*Audio playing\s*[-—]\s*/i, '')
    .replace(/\s*[-—]\s*Google Search\s*$/i, '')
    .replace(/[•·|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Cheap prose check for rows that predate the hasBody field (so a cold start over old captures still
// distinguishes real reading from a bare title). Mirrors screenMemory.looksLikeProse.
function looksLikeProse(s) {
  if (!s || s.length < 120) return false
  const words = s.split(/\s+/)
  if (words.length < 20) return false
  if (new Set(words.map(w => w.toLowerCase())).size / words.length < 0.5) return false
  return /[a-z]{3,}\s+[a-z]{3,}\s+[a-z]{3,}/i.test(s)
}

function readMeta() { try { return JSON.parse(fs.readFileSync(META_FILE, 'utf8')) } catch { return {} } }
function writeMeta(m) { try { fs.mkdirSync(path.dirname(META_FILE), { recursive: true }); fs.writeFileSync(META_FILE, JSON.stringify(m, null, 2)) } catch {} }

function sourceOf(row) {
  if (row.type === 'chat') return 'chat'
  if (row.hasBody === true || (row.hasBody == null && looksLikeProse(row.text))) return 'body'
  return 'title'
}

// One synthesis pass. Returns a small summary for logging/testing.
export async function runKnowledgeSynthesis({ sinceTs = null } = {}) {
  let lines = []
  try { lines = fs.readFileSync(SCREEN_FILE, 'utf8').trim().split('\n') } catch { return { ok: false, reason: 'no screen store' } }

  const meta = readMeta()
  const cutoffTs = sinceTs != null ? sinceTs
    : (meta.lastRunTs || Date.now() - FIRST_RUN_DAYS * 86400000)

  // Group new captures by normalized topic (from the cleaned title).
  const groups = new Map()   // key → { label, exposures: [{source, ts, snippet}] }
  let scanned = 0, newestTs = cutoffTs
  for (const line of lines) {
    let row; try { row = JSON.parse(line) } catch { continue }
    const ts = new Date(row.ts).getTime()
    if (!ts || ts <= cutoffTs) continue
    scanned++
    if (ts > newestTs) newestTs = ts
    const label = cleanTitle(row.title)
    if (label.length < 4 || NOISE_TITLE.test(label) || NOT_A_TOPIC.test(row.title || '') || NOT_A_TOPIC.test(label)) continue
    const key = topicKey(label)
    if (!key) continue
    let g = groups.get(key)
    if (!g) { g = { label, exposures: [] }; groups.set(key, g) }
    if (label.length > g.label.length) g.label = label
    g.exposures.push({ source: sourceOf(row), ts: row.ts, snippet: sourceOf(row) === 'body' ? row.text : null })
  }

  const idx = loadKnowledge()
  for (const [key, g] of groups) {
    for (const ex of g.exposures) upsertExposure(idx, { topic: g.label, source: ex.source, ts: ex.ts, snippet: ex.snippet })
    if (idx[key]) idx[key].kind = classifyKind(g.label)   // learning | entertainment | own_work | social | shopping
  }

  // DWELL — the strongest depth signal (Manvir: "see where i'm spending time, that means i'm reading
  // it"). mac_activity.json holds real per-window sessions {start, title, duration_sec}. Attribute each
  // session's time to its topic so a page he actually SAT on for 20 min becomes 'studied', while a title
  // he scrolled past (seconds) stays 'opened' even if it was captured. Only sessions since the cutoff, so
  // the incremental pass never double-counts.
  try {
    const sessions = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    const dwell = new Map()   // topicKey → minutes
    for (const s of sessions) {
      const ts = new Date(s.start).getTime()
      if (!ts || ts <= cutoffTs) continue
      const label = cleanTitle(s.title)
      if (label.length < 4 || NOISE_TITLE.test(label) || NOT_A_TOPIC.test(s.title || '')) continue
      const key = topicKey(label)
      if (!key || !idx[key]) continue      // only credit time to topics we actually indexed
      dwell.set(key, (dwell.get(key) || 0) + (Number(s.duration_sec) || 0) / 60)
    }
    for (const [key, mins] of dwell) accrueDwell(idx, idx[key].topic, mins)
  } catch {}

  // Backfill centroids for the most-exposed topics that still lack one (covers new topics AND older
  // topics a capped earlier run skipped). Runs every pass, budget-bounded, prioritized by exposure so
  // the topics most likely to be queried get a centroid first. nomic-embed is local + cheap.
  let embeds = 0
  const needVec = Object.values(idx)
    .filter(e => !e.vec && (e.exposureCount >= 2 || e.sourceTypes.body || e.sourceTypes.chat))
    .sort((a, b) => b.exposureCount - a.exposureCount)
  for (const e of needVec) {
    if (embeds >= MAX_EMBEDS_PER_RUN) break
    try { e.vec = await embed(e.topic); embeds++ } catch {}
  }

  pruneKnowledge(idx)
  saveKnowledge(idx)
  writeMeta({ ...meta, lastRunTs: newestTs, lastRunAt: new Date().toISOString() })

  const studied = Object.values(idx).filter(e => e.depthTier !== 'opened').length
  const embedded = Object.values(idx).filter(e => e.vec).length
  console.log(`[knowledge] synthesis: scanned ${scanned} new → ${groups.size} topics touched, +${embeds} embedded (${embedded}/${Object.keys(idx).length} have centroids); ${studied} studied+`)
  return { ok: true, scanned, topics: groups.size, embeddedThisRun: embeds, indexSize: Object.keys(idx).length, withCentroid: embedded, studied }
}
