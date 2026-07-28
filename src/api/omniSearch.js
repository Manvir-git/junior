// omniSearch.js — "find anything across your life", on-device. Feeds the app's OmniSearch
// screen: a single query fanned across the local stores Junior already keeps — memory,
// the day timeline (focus events), chat history, and music history — returning ranked hits
// each tagged with its source. No cloud, no embeddings server: a fast tokenised keyword
// scan over files that are already on disk. Degrades to zero hits if a store is absent.
import fs from 'fs'
import path from 'path'
import os from 'os'
import { MEMORY_FACTS_DIR, FILES } from '../constants.js'

const HOME = os.homedir()

// Source badges the UI renders (label + palette colour + SF Symbol), matching the mock.
const SRC = {
  music:    { src: 'MUSIC', color: 'pink',   icon: 'music.note'  },
  timeline: { src: 'DAY',   color: 'cyan',   icon: 'clock'       },
  chat:     { src: 'CHAT',  color: 'violet', icon: 'bubble.left' },
  memory:   { src: 'MEM',   color: 'green',  icon: 'person'      },
}

function tokens(q) {
  return String(q || '').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(t => t.length > 2) || []
}
// score = how many distinct query terms appear in the haystack (cheap relevance).
function score(hay, terms) {
  const h = String(hay).toLowerCase()
  let s = 0
  for (const t of terms) if (h.includes(t)) s++
  return s
}
function readJsonl(file, cap = 4000) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    const out = []
    for (const l of lines.slice(-cap)) { try { out.push(JSON.parse(l)) } catch {} }
    return out
  } catch { return [] }
}
function whenLabel(ts) {
  const d = new Date(ts); if (isNaN(d)) return ''
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
         ', ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
}

// ── memory: flatten every category json into "key: value" strings, scan each ──
function searchMemory(terms) {
  const hits = []
  let dirs = []
  try { dirs = fs.readdirSync(MEMORY_FACTS_DIR).filter(f => f.endsWith('.json')) } catch {}
  for (const f of dirs) {
    let obj
    try { obj = JSON.parse(fs.readFileSync(path.join(MEMORY_FACTS_DIR, f), 'utf8')) } catch { continue }
    const cat = f.replace('.json', '')
    const walk = (node, keyPath) => {
      if (node == null) return
      if (typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) walk(v, keyPath ? `${keyPath} · ${k}` : k)
      } else {
        const val = String(node)
        // Skip low-signal leaves: bare timestamps, pure numbers, empties — they match
        // noisily and read as junk in the results list.
        if (!val.trim() || /^[\d\s:.\/T\-]+$/.test(val)) return
        const text = `${keyPath}: ${val}`
        const s = score(text, terms)
        if (s > 0) {
          // Prefix the last key segment so the hit reads with context ("simran: likes indie")
          // rather than a context-free leaf value.
          const leafKey = keyPath.split('·').pop()?.trim()
          const what = leafKey && !val.toLowerCase().includes(leafKey.toLowerCase())
            ? `${leafKey}: ${val}`.slice(0, 100) : val.slice(0, 100)
          hits.push({ what, where: `Memory · ${cat}`, s, ...SRC.memory })
        }
      }
    }
    walk(obj, '')
  }
  return hits
}

// ── timeline: today+recent focus sessions ──
function searchTimeline(terms) {
  const events = readJsonl(FILES.FOCUS_EVENTS, 3000).filter(e => e && e.event === 'focus_change')
  const hits = []
  for (const e of events) {
    const s = score(`${e.app || ''} ${e.title || ''}`, terms)
    if (s > 0) hits.push({ what: `${e.app}${e.title ? ' — ' + String(e.title).slice(0, 50) : ''}`, where: `Timeline · ${whenLabel(e.ts)}`, s, ...SRC.timeline })
  }
  return hits
}

// ── chat: the phone/mobile conversation log ──
function searchChat(terms) {
  const msgs = readJsonl(FILES.MOBILE_CHAT, 3000)
  const hits = []
  for (const m of msgs) {
    const body = m.content || m.text || ''
    const s = score(body, terms)
    if (s > 0) hits.push({ what: String(body).slice(0, 90), where: `Chat · ${whenLabel(m.ts)}`, s, ...SRC.chat })
  }
  return hits
}

// ── music: history log if one exists (best-effort; absent store = no music hits) ──
function searchMusic(terms) {
  const candidates = [
    path.join(HOME, '.junior', 'music_history.jsonl'),
    path.join(HOME, '.junior', 'nowplaying_history.jsonl'),
  ]
  const hits = []
  for (const file of candidates) {
    for (const m of readJsonl(file, 3000)) {
      const s = score(`${m.title || ''} ${m.artist || ''}`, terms)
      if (s > 0) hits.push({ what: `“${m.title}”${m.artist ? ' — ' + m.artist : ''}`, where: `Music · ${whenLabel(m.ts)}`, s, ...SRC.music })
    }
  }
  return hits
}

export function omniSearch(query, { limit = 12 } = {}) {
  const terms = tokens(query)
  if (!terms.length) return { query, answer: '', hits: [], stats: { hits: 0, ms: 0 } }
  const t0 = Date.now()

  let all = [...searchMemory(terms), ...searchTimeline(terms), ...searchChat(terms), ...searchMusic(terms)]

  // When the query has several terms, prefer hits that match MORE of them — but never drop to
  // zero results: keep the strongest tier that still has hits (AND-ish, gracefully degrading).
  const maxScore = all.reduce((m, h) => Math.max(m, h.s), 0)
  if (maxScore >= 2) all = all.filter(h => h.s >= 2)

  // Dedupe identical surface text (same fact stored in multiple places).
  const seen = new Set()
  all = all.filter(h => { const k = h.what.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })

  all.sort((a, b) => b.s - a.s || b.what.length - a.what.length)
  const hits = all.slice(0, limit).map(({ s, ...rest }) => rest)

  // A deterministic one-liner from the strongest hit — no LLM, keeps the "0.3 s, on-device"
  // promise. (A richer conversational answer can be layered on later via callLLM.)
  const top = all[0]
  const answer = top
    ? `Closest match, sir: ${top.what} — ${top.where.replace(/^[^·]+· /, '')}.`
    : `Nothing on your devices matches that yet, sir.`

  return { query, answer, hits, stats: { hits: all.length, ms: Date.now() - t0 } }
}
