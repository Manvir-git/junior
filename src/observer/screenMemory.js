/**
 * screenMemory.js — searchable recall of everything that crossed the screen.
 *
 * The screenpipe pattern, minus the screenshots: ax_helper already extracts the
 * TEXT of what's on screen (screen_context.json) but Junior threw it away after
 * classification. Now every distinct capture is scrubbed and appended to a local
 * store, so "what was that error yesterday?" / "find the link I saw" is answerable.
 *
 *   ~/.junior/screen_memory.jsonl — {ts, app, title, type, text}
 *
 * Scrubbing (screenpipe does the same): card numbers, API keys, passwords, OTP-ish
 * codes are removed BEFORE storage — recall must never become a credential archive.
 * Retention: ~30 days, size-capped. Controlled by capture.screenMemory.
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'screen_memory.jsonl')
const MAX_BYTES = 40 * 1024 * 1024   // ~40MB ≈ well over a month of text captures
const KEEP_DAYS = 30

// ── Scrubbing ──────────────────────────────────────────────────────────────────
const SCRUB_PATTERNS = [
  /\b(?:\d[ -]?){13,19}\b/g,                                  // card-number shaped
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}\b/g,                  // secret-key shaped
  /\bAKIA[A-Z0-9]{16}\b/g,                                    // AWS
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,                          // GitHub tokens
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, // JWTs
  /\b(password|passwd|pwd)\s*[:=]\s*\S+/gi,
  /\b(otp|code)\s*(?:is|:)?\s*\d{4,8}\b/gi,
]
function scrub(text) {
  let t = String(text || '')
  for (const re of SCRUB_PATTERNS) t = t.replace(re, '[scrubbed]')
  return t
}

let _ctl = null
import('../config/controls.js').then(m => { _ctl = m }).catch(() => {})

let _lastHash = ''
function cheapHash(s) { let h = 0; for (let i = 0; i < s.length; i += 7) h = (h * 31 + s.charCodeAt(i)) | 0; return String(h) }

// Called by activitySynthesizer for every fresh screen capture.
export function appendScreenCapture(sc) {
  try {
    if (_ctl && !_ctl.getControl('capture.screenMemory')) return
    const text = scrub(sc.content || '').slice(0, 2200)
    if (text.length < 30) return
    const h = cheapHash(text)
    if (h === _lastHash) return
    _lastHash = h
    const entry = {
      ts: new Date().toISOString(),
      app: sc.app || sc.appName || '',
      title: scrub(sc.windowTitle || '').slice(0, 140),
      type: sc.contentType || 'document',
      text,
    }
    fs.appendFileSync(FILE, JSON.stringify(entry) + '\n')
    maybeRotate()
  } catch {}
}

let _lastRotateCheck = 0
function maybeRotate() {
  if (Date.now() - _lastRotateCheck < 60 * 60 * 1000) return
  _lastRotateCheck = Date.now()
  try {
    const { size } = fs.statSync(FILE)
    if (size < MAX_BYTES) return
    const cutoff = Date.now() - KEEP_DAYS * 86400000
    const kept = fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(l => {
      try { return new Date(JSON.parse(l).ts).getTime() > cutoff } catch { return false }
    })
    // still over budget after age-pruning → drop oldest half
    const lines = kept.join('\n').length > MAX_BYTES ? kept.slice(Math.floor(kept.length / 2)) : kept
    fs.writeFileSync(FILE + '.tmp', lines.join('\n') + '\n')
    fs.renameSync(FILE + '.tmp', FILE)
    console.log(`[screen-mem] rotated: kept ${lines.length} captures`)
  } catch {}
}

// ── Search — deterministic keyword scoring, recent-first tiebreak ──────────────
const STOP = new Set(['what', 'was', 'that', 'the', 'i', 'saw', 'see', 'seen', 'did', 'a', 'an', 'in', 'on', 'my', 'me', 'find', 'about', 'yesterday', 'today', 'week', 'screen', 'link', 'page', 'thing', 'show', 'had', 'have', 'you', 'junior', 'remember'])

export function searchScreenMemory(query, { max = 4, days = 30 } = {}) {
  const terms = String(query).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !STOP.has(w))
  if (!terms.length) return []
  let lines = []
  try { lines = fs.readFileSync(FILE, 'utf8').trim().split('\n') } catch { return [] }
  const cutoff = Date.now() - days * 86400000
  const hits = []
  for (let i = lines.length - 1; i >= 0 && hits.length < 400; i--) {
    let e; try { e = JSON.parse(lines[i]) } catch { continue }
    if (new Date(e.ts).getTime() < cutoff) break
    const hay = `${e.title} ${e.text}`.toLowerCase()
    let score = 0
    for (const t of terms) if (hay.includes(t)) score++
    if (score > 0) hits.push({ ...e, _score: score / terms.length })
  }
  hits.sort((a, b) => b._score - a._score || b.ts.localeCompare(a.ts))
  return hits.slice(0, max).map(h => {
    // pull the most relevant snippet around the first matched term
    const low = h.text.toLowerCase()
    const idx = Math.max(0, ...terms.map(t => low.indexOf(t)).filter(x => x >= 0))
    const snippet = h.text.slice(Math.max(0, idx - 80), idx + 180).replace(/\s+/g, ' ').trim()
    return { ts: h.ts, app: h.app, title: h.title, snippet, score: h._score }
  })
}
