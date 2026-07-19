// dedupMerge.js — semantic dedup for the fact store. Manvir: "sometimes I see the same thing
// under a different name." Root cause: dedup was KEY-string-shaped only (fuzzyMatchKey word
// subsets), so dob vs birthday_date, sleep_pattern vs sleep_schedule never merged.
//
// DESIGN (empirically tuned on the real store, 2026-07-19): raw value-embedding cosine is a WEAK
// signal here — the truest dupe (dob/birthday_date) scored 0.646 while a false pair
// (linkedin/name) scored 0.663, because date formats confuse the embedder. So merging runs on
// COMBINED EVIDENCE, and only auto-merges when signals agree:
//   • key-synonym groups   (curated: dob/birthday/date_of_birth, sleep_pattern/sleep_schedule…)
//   • value equality       (normalized: dates parsed to the same day, numbers, trimmed strings)
//   • embedding cosine     (nomic-embed-text, supporting signal only)
// AUTO-MERGE:   same synonym group + (equal values OR cosine ≥ .70)
//               OR equal values + cosine ≥ .60
//               OR cosine ≥ .88 (near-identical text)
// REPORT-ONLY:  cosine ≥ .70 or a synonym-group hit without value agreement → logged as a
//               possible duplicate for the USER to decide (pop-up with buttons) — never guessed.
// SAFETY: only SIMPLE-TEXT entries (string or {value:string}) are ever auto-merged. Structured
// entities (location:{city,…}, people, relationships) are report-only — merging those loses data.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { homedir } from 'os'
import { writeJsonAtomic } from '../utils/atomicWrite.js'
import { isProtectedKey, synGroupOf } from './factMemory.js'

const FACTS_DIR   = path.join(homedir(), '.junior', 'memory', 'facts')
const EMB_CACHE   = path.join(homedir(), '.junior', 'memory', 'fact_embeddings.json')
const HYGIENE_LOG = path.join(homedir(), '.junior', 'memory_hygiene_log.jsonl')
const OLLAMA_URL  = process.env.OLLAMA_URL || 'http://localhost:11434'

// Simple fact categories only — entity files (people, relationships, core…) are never touched.
const SWEEP_CATEGORIES = ['personal', 'preferences', 'behaviour', 'goals', 'schedule', 'communication', 'technology', 'work_environment', 'misc']

// Same-fact key groups live in factMemory.js (synGroupOf) — the WRITE path uses them first;
// this sweep re-applies them only as the backstop for entries written before the gate existed.

export function logHygiene(op, detail) {
  try { fs.appendFileSync(HYGIENE_LOG, JSON.stringify({ ts: new Date().toISOString(), op, ...detail }) + '\n') } catch {}
}

// ── value helpers ─────────────────────────────────────────────────────────────
const textOf = v => typeof v === 'string' ? v
  : (v && typeof v === 'object' && typeof v.value === 'string') ? v.value : null

// Normalize a value so "2004-01-16" and "16 January 2004" compare equal. Date-parse runs on the
// ORIGINAL casing ("january" alone can fail V8's parser) and only for date-shaped strings.
function normValue(t) {
  const raw = String(t).trim()
  const s = raw.toLowerCase()
  if (/\d/.test(raw) && raw.length >= 6 && raw.length <= 40) {
    for (const candidate of [raw, raw.replace(/\b([a-z])/g, m => m.toUpperCase())]) {
      const d = new Date(candidate)
      // LOCAL date components, not toISOString(): "16 January 2004" parses local-midnight but
      // "2004-01-16" UTC-midnight — ISO-slicing shifted one of them a day back (IST bug).
      if (!isNaN(d)) return `date:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
  }
  const num = s.replace(/[,₹$\s]/g, '')
  if (/^-?\d+(\.\d+)?$/.test(num)) return `num:${parseFloat(num)}`
  return s.replace(/\s+/g, ' ')
}
const sameValue = (a, b) => normValue(a) === normValue(b)

// ── embeddings (cached — the nightly sweep re-embeds only what changed) ──────
function loadEmbCache() { try { return JSON.parse(fs.readFileSync(EMB_CACHE, 'utf8')) } catch { return {} } }
const sha = s => crypto.createHash('sha1').update(s).digest('hex')
async function embed(text) {
  const r = await fetch(`${OLLAMA_URL}/api/embeddings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'nomic-embed-text', prompt: String(text).slice(0, 1500) }),
    signal: AbortSignal.timeout(20000),
  })
  const j = await r.json()
  if (!Array.isArray(j.embedding)) throw new Error('no embedding')
  return j.embedding
}
function cosine(a, b) { let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] } return s / Math.sqrt(na * nb) }

function entryTrust(e) {
  const src = e && typeof e === 'object' ? e.source : null
  return src === 'user' ? 3 : src === 'observed' ? 2 : 1
}
function entryTime(e) {
  const s = e && typeof e === 'object' ? (e.last_updated || e.updated_at) : null
  const t = s ? new Date(s).getTime() : 0
  return Number.isFinite(t) ? t : 0
}

// Merge loser INTO winner (winner entry mutated): loser's value goes to history, key to aliases.
function absorb(winner, loserKey, loserEntry) {
  const w = (winner && typeof winner === 'object' && !Array.isArray(winner)) ? winner : { value: winner }
  w.aliases = [...new Set([...(w.aliases || []), loserKey])]
  const lv = textOf(loserEntry)
  if (lv && lv !== textOf(w)) {
    w.history = [...(w.history || []), { value: lv, key: loserKey, ts: new Date().toISOString() }].slice(-3)
  }
  return w
}

// ── the sweep ─────────────────────────────────────────────────────────────────
// Returns { merged:[..], possible:[..] }. apply:false = dry-run (report only, no writes).
export async function semanticSweep({ dir = FACTS_DIR, apply = true } = {}) {
  const merged = [], possible = []
  const cache = loadEmbCache()
  let cacheDirty = false
  // Only sweeps of the REAL store write the audit log — a dry-run/test dir must not pollute it
  // (the hygiene-volume health check counts that log; test runs made it cry wolf).
  const audit = dir === FACTS_DIR ? logHygiene : () => {}

  for (const cat of SWEEP_CATEGORIES) {
    const file = path.join(dir, `${cat}.json`)
    let data
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { continue }

    // Simple-text entries only; structured entities are never auto-merged.
    const items = Object.entries(data)
      .map(([key, v]) => ({ key, v, text: textOf(v) }))
      .filter(it => it.text && it.text.trim() && !isProtectedKey(it.key))

    // Embed (through the cache) — items are few (a category holds ~5-20 simple facts).
    for (const it of items) {
      const h = sha(`${cat}|${it.key}|${it.text}`)
      if (!cache[h]) { try { cache[h] = await embed(`${it.key.replace(/_/g, ' ')} — ${it.text}`); cacheDirty = true } catch { cache[h] = null } }
      it.vec = cache[h]
    }

    const gone = new Set()
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i], b = items[j]
        if (gone.has(a.key) || gone.has(b.key)) continue
        const grp = synGroupOf(a.key) && synGroupOf(a.key) === synGroupOf(b.key) ? synGroupOf(a.key) : null
        const eq = sameValue(a.text, b.text)
        const cos = (a.vec && b.vec) ? cosine(a.vec, b.vec) : 0

        const auto = (grp && (eq || cos >= 0.70)) || (eq && cos >= 0.60) || cos >= 0.88
        const report = !auto && (cos >= 0.70 || (grp && !eq))
        if (!auto && !report) continue

        if (auto) {
          // winner: higher trust, then newer. Canonical key: the synonym group's first entry if
          // either side matches it, else the winner's own key.
          let win = a, lose = b
          if (entryTrust(b.v) > entryTrust(a.v) || (entryTrust(b.v) === entryTrust(a.v) && entryTime(b.v) > entryTime(a.v))) { win = b; lose = a }
          // The KEY that survives is the group's canonical name (earliest in group order among the
          // pair) — the winner decides whose DATA lives on, never what the fact is called.
          const canonical = grp ? (grp.find(k => k === a.key || k === b.key) ?? win.key) : win.key
          const vanished = canonical === a.key ? b.key : a.key   // the NAME that disappears
          const mergedEntry = absorb(win.v, vanished, lose.v)
          delete data[a.key]; delete data[b.key]
          data[canonical] = mergedEntry
          gone.add(vanished)                                     // survivor may still absorb a 3rd dupe
          merged.push({ cat, kept: canonical, dropped: vanished, why: grp ? 'synonym-group' : eq ? 'equal-values' : `cosine ${cos.toFixed(2)}` })
          audit('merge', { cat, kept: canonical, dropped: vanished, why: merged[merged.length - 1].why })
        } else if (entryTrust(a.v) !== entryTrust(b.v) && cos >= 0.72) {
          // AUTO-DECIDE (Manvir: "why isn't Junior doing it itself?"): when one side is the user's
          // own statement and the other is observer/mined EVIDENCE about the same thing, there's
          // no real question — the evidence folds into the user fact's history and the standalone
          // entry goes away. Junior only ever ASKS when two same-trust claims genuinely conflict.
          let win = a, lose = b
          if (entryTrust(b.v) > entryTrust(a.v)) { win = b; lose = a }
          data[win.key] = absorb(win.v, lose.key, lose.v)
          delete data[lose.key]
          gone.add(lose.key)
          merged.push({ cat, kept: win.key, dropped: lose.key, why: 'evidence-absorbed' })
          audit('absorb-evidence', { cat, kept: win.key, dropped: lose.key, cosine: +cos.toFixed(3) })
        } else {
          possible.push({ cat, a: a.key, b: b.key, cosine: +cos.toFixed(3) })
          audit('possible-duplicate', { cat, a: a.key, b: b.key, cosine: +cos.toFixed(3) })
        }
      }
    }
    if (apply && merged.some(m => m.cat === cat)) writeJsonAtomic(file, data)
  }
  if (cacheDirty) { try { writeJsonAtomic(EMB_CACHE, cache) } catch {} }
  return { merged, possible }
}

// Manual merge of two keys in a category — the "[Merge them]" button's handler. Winner by
// trust/recency; both values preserved (history); works on simple-text entries only.
export async function mergePair(cat, keyA, keyB) {
  const file = path.join(FACTS_DIR, `${cat}.json`)
  let data
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return { ok: false, error: `no ${cat} store` } }
  const a = data[keyA], b = data[keyB]
  if (a === undefined || b === undefined) return { ok: false, error: 'one of those keys is gone already' }
  if (textOf(a) === null || textOf(b) === null) return { ok: false, error: 'one of those is a structured entry — merge it by hand in the memory browser' }
  let winKey = keyA, loseKey = keyB
  if (entryTrust(b) > entryTrust(a) || (entryTrust(b) === entryTrust(a) && entryTime(b) > entryTime(a))) { winKey = keyB; loseKey = keyA }
  data[winKey] = absorb(data[winKey], loseKey, data[loseKey])
  delete data[loseKey]
  writeJsonAtomic(file, data)
  logHygiene('merge-manual', { cat, kept: winKey, dropped: loseKey })
  return { ok: true, kept: winKey, dropped: loseKey }
}

// ── full hygiene pass: sanitize (rules) + semantic sweep. The nightly entry point. ───────────
export async function runMemoryHygiene({ apply = true } = {}) {
  const out = { sanitize: [], merged: [], possible: [] }
  try {
    const { sanitizeMemory } = await import('./sanitizeMemory.js')
    out.sanitize = sanitizeMemory({ apply })
    for (const c of out.sanitize) logHygiene('sanitize', { change: c })
  } catch (e) { console.warn('[hygiene] sanitize error:', e.message) }
  try {
    const r = await semanticSweep({ apply })
    out.merged = r.merged; out.possible = r.possible
  } catch (e) { console.warn('[hygiene] semantic sweep error:', e.message) }
  return out
}
