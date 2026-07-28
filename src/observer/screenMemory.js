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
  /\b(password|passwd|pwd|passcode|pin)\s*(?:is|was|[:=])?\s*\S+/gi,
  /\b(otp|code|verification|one[- ]?time)\b[^\n]{0,24}\b\d{4,8}\b/gi,   // word...digits either side
  /\b\d{4,8}\b(?=[^\n]{0,24}\b(otp|code|verification|one[- ]?time|password|pin)\b)/gi,
  /\b(cvv|cvc|security\s+code)\s*(?:is|[:=])?\s*\d{3,4}\b/gi,
]
function scrub(text) {
  let t = String(text || '')
  for (const re of SCRUB_PATTERNS) t = t.replace(re, '[scrubbed]')
  return t
}

let _ctl = null
import('../config/controls.js').then(m => { _ctl = m }).catch(() => {})

function cheapHash(s) { let h = 0; for (let i = 0; i < s.length; i += 7) h = (h * 31 + s.charCodeAt(i)) | 0; return String(h) }

// Browser/IDE toolbar chrome that dominates Chrome/Electron/VS Code captures — those apps expose only
// the toolbar to the AX tree, not the page/editor body. Stripping these makes a chrome-ONLY capture
// collapse to near-empty so it gets dropped, while real prose (far more than a few toolbar words)
// survives with plenty of text left. We strip ONLY for the skip/dedup DECISION — the stored `text` is
// always the raw capture, so nothing real is lost.
const CHROME_TOKENS = /\b(Back|Forward|Reload(?: this page)?|New Tab|Tab Search|Search tabs|Customize and control Google Chrome|Address and search bar|Bookmark this (?:tab|page)|View site information|All Bookmarks|Reading list|Side ?panel|Extensions|Minimize|Maximize|New Window|Web Store|Show in folder|Downloads)\b/gi
const CHROME_SEP = /[|•·›»]+/g
function deChrome(s) {
  return s.replace(CHROME_TOKENS, ' ').replace(CHROME_SEP, ' ').replace(/\s+/g, ' ').trim()
}

// Does this capture hold REAL prose (an article, a chat, notes) vs just a title / repeated toolbar
// text? The knowledge synthesizer weights genuine reading far above "opened it" title-only rows, so
// this must reject repeated titles: require length + word count + a healthy unique-word ratio (a
// title repeated twice has a low ratio) + a run of real words. Calibrated on the live store: ~24% of
// captures pass (vs 86% for a naive length>=80), matching the share that actually contains reading.
function looksLikeProse(s) {
  if (s.length < 120) return false
  const words = s.split(/\s+/)
  if (words.length < 20) return false
  if (new Set(words.map(w => w.toLowerCase())).size / words.length < 0.5) return false
  return /[a-z]{3,}\s+[a-z]{3,}\s+[a-z]{3,}/i.test(s)
}

// Recent-window dedup (not just consecutive). The store was 86.6% near-duplicate because a single
// _lastHash only caught back-to-back repeats — an A→B→A app ping-pong slipped every duplicate through.
// Remember the last ~400 content hashes for 30 min and drop anything seen inside that window.
const _recent = new Map()   // hash → ts
function recentlySeen(h) {
  const t = _recent.get(h)
  return t != null && (Date.now() - t) < 30 * 60 * 1000
}
function noteSeen(h) {
  const now = Date.now()
  _recent.set(h, now)
  if (_recent.size > 500) {
    for (const [k, t] of _recent) if (now - t > 30 * 60 * 1000) _recent.delete(k)
    while (_recent.size > 400) { const k = _recent.keys().next().value; _recent.delete(k) }
  }
}

// Called by activitySynthesizer for every fresh screen capture.
export function appendScreenCapture(sc) {
  try {
    if (_ctl && !_ctl.getControl('capture.screenMemory')) return
    const text = scrub(sc.content || '').slice(0, 2200)
    if (text.length < 30) return
    // De-chrome for the skip/dedup decision only. A capture that is JUST toolbar labels collapses to
    // <30 meaningful chars → drop it (it was never real reading, just window chrome logged as "content").
    const meaningful = deChrome(text)
    if (meaningful.length < 30) return
    const h = cheapHash(meaningful)
    if (recentlySeen(h)) return
    noteSeen(h)
    const entry = {
      ts: new Date().toISOString(),
      app: sc.app || sc.appName || '',
      title: scrub(sc.windowTitle || '').slice(0, 140),
      type: sc.contentType || 'document',
      text,
      // hasBody = this capture holds real prose (not just chrome/title), so the knowledge synthesizer
      // can weight genuine reading above title-only "opened it" rows.
      hasBody: looksLikeProse(meaningful),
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
