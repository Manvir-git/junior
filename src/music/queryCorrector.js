// Fuzzy music-query corrector. STT mishears hard names ("Satinder Sartaj" → "stender sartaj"),
// so a literal catalog search finds the wrong thing. Before searching, we snap the query to the
// closest name in Manvir's OWN music profile (artists he actually listens to + his top songs).
// Only corrects on a strong-but-not-exact match, so correct queries and brand-new songs pass through.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const PROFILE = join(homedir(), '.junior', 'music_profile.json')
const MIN_SCORE = 0.72   // similarity needed to treat the query as a mishearing of a known name

function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim() }

// Levenshtein distance.
function lev(a, b) {
  const m = a.length, n = b.length
  if (!m) return n; if (!n) return m
  let prev = Array.from({ length: n + 1 }, (_, i) => i)
  for (let i = 1; i <= m; i++) {
    let cur = [i]
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[n]
}
function ratio(a, b) { const m = Math.max(a.length, b.length); return m ? 1 - lev(a, b) / m : 1 }

// Token-overlap as a second signal (catches reordering / partial mishears).
function tokenScore(a, b) {
  const A = new Set(a.split(' ')), B = new Set(b.split(' '))
  if (!A.size || !B.size) return 0
  let common = 0; for (const t of A) if (B.has(t)) common++
  return common / Math.max(A.size, B.size)
}

let _cache = { at: 0, artists: [], songs: [] }
function loadVocab() {
  try {
    const st = fs.statSync(PROFILE)
    if (_cache.at === st.mtimeMs) return _cache
    const p = JSON.parse(fs.readFileSync(PROFILE, 'utf8'))
    const artists = Object.keys(p.artistAffinity || {})
    const songs = (p.topSongs || []).map(s => typeof s === 'string' ? s : (s.title || s.song || s.name || s.track)).filter(Boolean)
    _cache = { at: st.mtimeMs, artists, songs }
  } catch { _cache = { at: 0, artists: [], songs: [] } }
  return _cache
}

// Returns { corrected, original, matched, score } — corrected === original if no confident fix.
export function correctMusicQuery(term) {
  const original = term || ''
  const t = norm(original)
  if (t.length < 3) return { corrected: original, original, matched: false, score: 0 }
  const { artists, songs } = loadVocab()
  const vocab = [...artists, ...songs]
  if (!vocab.length) return { corrected: original, original, matched: false, score: 0 }

  let best = null, bestScore = 0
  for (const cand of vocab) {
    const c = norm(cand)
    if (!c) continue
    const score = Math.max(ratio(t, c), 0.6 * ratio(t, c) + 0.4 * tokenScore(t, c))
    if (score > bestScore) { bestScore = score; best = cand }
  }
  // Exact/near-exact (≥0.95) is already correct → leave it. Strong-but-imperfect → it's a mishearing.
  if (best && bestScore >= MIN_SCORE && bestScore < 0.97 && norm(best) !== t) {
    return { corrected: best, original, matched: true, score: Math.round(bestScore * 100) / 100 }
  }
  return { corrected: original, original, matched: false, score: Math.round(bestScore * 100) / 100 }
}
