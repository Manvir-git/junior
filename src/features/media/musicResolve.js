// Artist-anchored music resolution — Manvir's design: when a play query contains a KNOWN
// artist ("...dulla..." — high-confidence entity) plus garbled title words, don't run a generic
// search on the garble. Anchor on the artist, search WITHIN their tracks, and:
//   • one clear winner  → play it
//   • several plausible → return them (with album art) so Junior can ASK with picker cards
// The artist is recognized from HIS listening vocab (fuzzy + phonetic fold), so this gets
// smarter as he listens.

import { loadMusicVocab } from './musicVocab.js'
import { searchArtistTracks } from './spotifyTools.js'

function norm(s) {
  return String(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
}
function fold(s) {
  return s
    .replace(/bh/g, 'b').replace(/dh/g, 'd').replace(/gh/g, 'g').replace(/jh/g, 'j')
    .replace(/kh/g, 'k').replace(/ph/g, 'f').replace(/th/g, 't').replace(/sh/g, 's')
    .replace(/w/g, 'v').replace(/oo/g, 'u').replace(/ee/g, 'i').replace(/aa/g, 'a')
    .replace(/(.)\1+/g, '$1')
}
function editDistance(a, b) {
  if (!a.length) return b.length
  if (!b.length) return a.length
  let dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]; dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const t = dp[j]
      dp[j] = a[i - 1] === b[j - 1] ? prev : Math.min(prev, dp[j], dp[j - 1]) + 1
      prev = t
    }
  }
  return dp[b.length]
}
function sim(a, b) {
  const raw = 1 - editDistance(a, b) / Math.max(a.length, b.length)
  const fa = fold(a), fb = fold(b)
  return Math.max(raw, 1 - editDistance(fa, fb) / Math.max(fa.length, fb.length))
}

const STOP = new Set(['play', 'by', 'the', 'a', 'an', 'song', 'gaana', 'de', 'da', 'di', 'wala', 'vala',
  'laga', 'lagao', 'chala', 'chalao', 'suna', 'sunao', 'le', 'lai', 'kar', 'karo'])

// Find a KNOWN artist inside the query (fuzzy windows). Returns { artist, rest } or null.
export function findKnownArtist(query) {
  const words = norm(query).split(' ').filter(Boolean)
  if (!words.length) return null
  const { artists } = loadMusicVocab()
  let best = null
  for (const a of artists) {
    const aw = a.split(' ').length
    for (let w = Math.max(1, aw - 1); w <= aw; w++) {
      for (let i = 0; i + w <= words.length; i++) {
        const win = words.slice(i, i + w).join(' ')
        if (Math.abs(win.length - a.length) > Math.max(3, a.length * 0.35)) continue
        const score = sim(win, a)
        const bar = aw >= 2 ? 0.76 : 0.82
        if (score >= bar && (!best || score > best.score)) best = { artist: a, score, i, w }
      }
    }
  }
  if (!best) return null
  const rest = words.filter((w, idx) => (idx < best.i || idx >= best.i + best.w) && !STOP.has(w)).join(' ')
  const cap = (s) => s.split(' ').map(x => x ? x[0].toUpperCase() + x.slice(1) : x).join(' ')
  return { artist: cap(best.artist), rest, score: best.score }
}

// Broad artist-track fetch with cache + one retry — burst calls hit Spotify rate limits and
// silently emptied results, which made whole resolutions return null.
const broadCache = new Map()
async function getBroadTracks(artist) {
  const key = artist.toLowerCase()
  const cached = broadCache.get(key)
  if (cached && Date.now() - cached.at < 600000) return cached.hits
  let hits = await searchArtistTracks(artist, '', 50)
  if (!hits.length) {
    await new Promise(r => setTimeout(r, 400))
    hits = await searchArtistTracks(artist, '', 50)
  }
  if (hits.length) broadCache.set(key, { at: Date.now(), hits })
  return hits
}

// Resolve a garbled play query via artist anchoring.
// Returns: { pick: {song, artist, image} } | { ambiguous: [{song, artist, image}], artist } | null
export async function resolveArtistAnchored(query) {
  const fa = findKnownArtist(query)
  if (!fa) return null
  // Bare artist request ("dulla de gaane") — existing artist-queue path handles it better.
  if (!fa.rest || fa.rest.length < 3) return null

  // Spotify's field-filtered search is TEXT-STRICT ("punjab" won't find "Panjab") — a garbled
  // residual returns nothing or junk. So: try the scoped search, then broad-fetch the artist's
  // popular tracks, and do the residual matching LOCALLY with phonetic-fold token scoring.
  const scoped = await searchArtistTracks(fa.artist, fa.rest, 10)
  let broad = await getBroadTracks(fa.artist)
  // The artist: filter matches LOOSELY (artist:"Dulla" returned Kirppal Dullat tracks) — verify.
  const artistOK = (h) => {
    const ha = norm(h.artist), want = norm(fa.artist)
    return ha.includes(want) || want.includes(ha) || sim(ha, want) >= 0.75
  }
  let hits = [...scoped, ...broad].filter(artistOK)
  // Exact-artist hits outrank fuzzy namesakes ("Dulla" exact beats "Kirppal Dullat").
  const exact = hits.filter(h => norm(h.artist) === norm(fa.artist))
  if (exact.length) hits = exact
  if (!hits.length) return null

  // Token-level score: for each residual word, its best fold-sim against any title word — then
  // averaged. Whole-string similarity misranks ("punjab" vs "Panjab Toh Sohna" looked poor even
  // though the key token matches at 0.83).
  const tokenScore = (residual, title) => {
    const rt = residual.split(' ').filter(t => t.length >= 3)
    const tt = title.split(' ').filter(Boolean)
    if (!rt.length || !tt.length) return 0
    let total = 0
    for (const r of rt) total += Math.max(...tt.map(t => sim(r, t)))
    return total / rt.length
  }

  const seen = new Set()
  const scored = []
  for (const h of hits) {
    const key = norm(h.song)
    if (seen.has(key)) continue
    seen.add(key)
    scored.push({ ...h, score: tokenScore(norm(fa.rest), key) })
  }
  scored.sort((a, b) => b.score - a.score)

  const strong = scored.filter(s => s.score >= 0.55)
  // Clear winner: only one plausible, or the top beats the runner-up decisively.
  if (strong.length === 1 || (strong.length > 1 && strong[0].score - strong[1].score > 0.15)) {
    return { pick: strong[0], artist: fa.artist }
  }
  if (strong.length >= 2) return { ambiguous: strong.slice(0, 4), artist: fa.artist }
  // Nothing plausible — the residual is too garbled even artist-scoped: offer the artist's
  // closest matches as a pick list rather than playing a wrong guess.
  return { ambiguous: scored.slice(0, 3), artist: fa.artist }
}
