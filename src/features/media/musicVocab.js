// Fuzzy music-vocab rescue. STT garbles Punjabi music commands — a real capture arrived as
// "le punjabta sona bhai dullah" ("play Punjab To Sohna by Dulla") and "le jeeni lagda bhai
// karan na vajla" ("play Jee Ni Lagda by Karan Aujla"): no media verb survived, the media gate
// missed, and gemma just chatted back. But the Mac KNOWS his library — this module fuzzy-matches
// a suspect message against his real artists + played songs and reconstructs a clean
// "play <song> <artist>" query. Same personalisation principle as Siri's library-aware ASR,
// applied at the routing layer as a second chance.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const JUNIOR_DIR = path.join(homedir(), '.junior')

let cache = null, cacheAt = 0

function norm(s) {
  return String(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
}

function editDistance(a, b) {
  if (!a.length) return b.length
  if (!b.length) return a.length
  let dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]; dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]
      dp[j] = a[i - 1] === b[j - 1] ? prev : Math.min(prev, dp[j], dp[j - 1]) + 1
      prev = tmp
    }
  }
  return dp[b.length]
}

export function loadMusicVocab() {
  if (cache && Date.now() - cacheAt < 300000) return cache
  const artists = new Set(), songs = new Set()
  const addArtist = (a) => {
    for (const part of String(a).split(/\s*[&,]\s*|\s+(?:feat|ft)\.?\s+/i)) {
      const p = norm(part)
      if (p.length > 2) artists.add(p)
    }
  }
  const addSong = (t) => {
    const s = norm(String(t).replace(/\s*\(.*?\)\s*/g, ' '))
    if (s.length > 2 && !/^e\d+\b/.test(s)) songs.add(s)
  }
  try {
    const prof = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'music_profile.json'), 'utf8'))
    for (const a of Object.keys(prof.artistAffinity || {})) addArtist(a)
    for (const s of prof.topSongs || []) { if (s?.title) addSong(s.title); if (s?.artist) addArtist(s.artist) }
  } catch {}
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'song_registry.json'), 'utf8'))
    for (const s of (Array.isArray(reg) ? reg : [])) {
      if (s?.song) addSong(s.song)
      if (s?.artist) addArtist(s.artist)
    }
  } catch {}
  cache = { artists: [...artists], songs: [...songs] }
  cacheAt = Date.now()
  return cache
}

// Play-hint words that survive garbling: English + romanized Hindi/Punjabi. "le"/"la" are what
// Whisper tends to make of a mangled "play" / Punjabi "laa de".
const PLAY_HINT_RE = /\b(play|player|le|la|lai|laga|lagao|laade|chala|chalao|sun|suna|sunao|baja|bajao|vaja|vajao|gaana|song)\b/i
// NOTE: 'toh'/'to' are NOT stopwords — real titles contain them ("Punjab Toh Sona").
const STOP_WORDS = new Set(['le', 'la', 'lai', 'play', 'laga', 'lagao', 'laade', 'chala', 'chalao', 'sun', 'suna',
  'sunao', 'baja', 'bajao', 'vaja', 'vajao', 'bhai', 'bai', 'by', 'wala', 'da', 'de', 'nu', 'na', 'ni',
  'song', 'gaana', 'the', 'a'])
// Words that mean this is NOT a play command even with a hint word present ("le photo bhej de").
// band/rok/stop family: "gaana band karo" is a STOP — the play-hint path once played a random
// song for it (2026-07-05).
const VETO_RE = /\b(bhej|bhejo|message|send|text|remind|reminder|yaad|email|mail|call|whatsapp|photo|pic|likh|note|timer|alarm|search|dhund|dekh|batao|weather|mausam|band|bandh|rok|roko|stop|pause|chup)\b/i

// Slide windows of the message over a name list; return the best fuzzy hit ≥ minScore.
function findBest(words, names, minScore) {
  let best = null
  for (const n of names) {
    const nWords = n.split(' ').length
    for (let w = Math.max(1, nWords - 1); w <= nWords + 1; w++) {
      for (let i = 0; i + w <= words.length; i++) {
        const win = words.slice(i, i + w).join(' ')
        if (Math.abs(win.length - n.length) > Math.max(3, n.length * 0.4)) continue
        const score = 1 - editDistance(win, n) / Math.max(win.length, n.length)
        if (score >= minScore && (!best || score > best.score)) best = { name: n, score, i, w }
      }
    }
  }
  return best
}

// Post-ASR ENTITY SNAPPING — the trick that makes Siri look smarter than its recognizer:
// after transcription, fuzzy-match spans of the transcript against his real artists/songs and
// rewrite them to canonical spelling ("dalit desanj" stays garbled in ASR, but the entity layer
// says Diljit Dosanjh). Conservative thresholds so ordinary words are never rewritten.
let entityCache = null, entityCacheAt = 0
// Words too common to anchor a snap — a song literally titled "Koi Naa" or "About Me" must
// NOT rewrite everyday phrases ("koi navan...", "about the trip").
const COMMON_TOKENS = new Set(['koi', 'naa', 'na', 'ni', 'nu', 'de', 'da', 'di', 'te', 'the', 'a', 'an',
  'about', 'me', 'you', 'my', 'is', 'it', 'all', 'one', 'two', 'no', 'ok', 'oh', 'ho', 'le', 'lai',
  'love', 'baby', 'song', 'gaana', 'yaar', 'time', 'life', 'night', 'day', 'main', 'tu'])
function entityNames() {
  if (entityCache && Date.now() - entityCacheAt < 300000) return entityCache
  const { artists, songs } = loadMusicVocab()
  // canonical display forms (Title Case), matching still happens on normalized text
  const cap = (s) => s.split(' ').map(w => w ? w[0].toUpperCase() + w.slice(1) : w).join(' ')
  entityCache = [...new Set([...artists, ...songs])]
    // snappable names need at least one DISTINCTIVE token (≥4 chars, not a common word)
    .filter(n => n.split(' ').some(t => t.length >= 4 && !COMMON_TOKENS.has(t)))
    .map(n => ({ norm: n, canon: cap(n) }))
  entityCacheAt = Date.now()
  return entityCache
}

// Phonetic fold for scoring only — Punjabi romanization varies (w/v, oo/u, dh/d, doubled
// letters); folding both sides before edit-distance makes "siddhu muse vala" ≈ "sidhu moose wala".
function fold(s) {
  return s
    .replace(/bh/g, 'b').replace(/dh/g, 'd').replace(/gh/g, 'g').replace(/jh/g, 'j')
    .replace(/kh/g, 'k').replace(/ph/g, 'f').replace(/th/g, 't').replace(/sh/g, 's')
    .replace(/chh/g, 'ch').replace(/w/g, 'v').replace(/oo/g, 'u').replace(/ee/g, 'i')
    .replace(/aa/g, 'a').replace(/(.)\1+/g, '$1')
}

function sim(a, b) {
  const raw = 1 - editDistance(a, b) / Math.max(a.length, b.length)
  const fa = fold(a), fb = fold(b)
  const fs = 1 - editDistance(fa, fb) / Math.max(fa.length, fb.length)
  return Math.max(raw, fs)
}

// "bhai X" in a play query usually means "by X" — but many Sikh artists carry Bhai IN the name
// (Bhai Jujhar Singh Ji, in his registry). Translate bhai→by ONLY when the words after it don't
// fuzzy-match a known Bhai-artist; the honorific survives when it's part of the name.
export function bhaiToBy(q) {
  const { artists } = loadMusicVocab()
  const bhaiArtists = artists.filter(a => /^bhai\b/.test(a))
  return String(q).replace(/\b(bhai|bai)\b((?:\s+\S+){0,4})/gi, (m) => {
    const span = norm(m)
    for (const a of bhaiArtists) {
      const spanWords = span.split(' ').slice(0, a.split(' ').length).join(' ')
      if (sim(spanWords, a) >= 0.75) return m   // real artist honorific — keep untouched
    }
    return m.replace(/^(bhai|bai)/i, 'by')
  })
}

export function snapEntities(text) {
  if (!text || typeof text !== 'string') return text
  // Snap ONLY inside a music command. This exists to fix ASR-garbled song/artist names in
  // "play …"-type requests — run on arbitrary text it rewrites plain English: "who do i talk
  // to the most?" became "who do i talk To The Moon" (0.82 vs the song title), turning a
  // personal question into a garbage music answer before the brain ever saw it.
  if (!PLAY_HINT_RE.test(norm(text)) && !/\b(music|album|playlist|radio|track|artist|next|queue|shuffle|volume)\b/i.test(text)) return text
  const tokens = text.split(/\s+/)
  if (tokens.length < 2 || tokens.length > 30) return text
  const normed = tokens.map(t => norm(t))
  const names = entityNames()
  let out = [...tokens], changed = false
  for (const { norm: n, canon } of names) {
    const nWords = n.split(' ').length
    // window = name size or one LESS (ASR merges words); never one more — a bigger window
    // swallowed neighbouring words ("by" disappeared in front of a matched artist).
    for (let w = Math.max(1, nWords - 1); w <= nWords; w++) {
      for (let i = 0; i + w <= normed.length; i++) {
        const win = normed.slice(i, i + w).join(' ')
        if (!win || Math.abs(win.length - n.length) > Math.max(3, n.length * 0.35)) continue
        const score = sim(win, n)
        // multiword names: 0.76+ (fold-scored); single words near-exact 0.87+ AND ≥4 chars
        const bar = nWords >= 2 ? 0.76 : 0.87
        // The WINDOW itself must contain a distinctive token — a span of pure function words
        // must never snap ("are you" scored 0.78 vs "Adore You" and rewrote plain English;
        // a real ASR garble keeps a distinctive fragment like "adoor yu").
        const winDistinct = normed.slice(i, i + w).some(t => t.length >= 4 && !COMMON_TOKENS.has(t))
        if (winDistinct && score >= bar && win !== n && n.length >= 4) {
          out.splice(i, w, canon)
          normed.splice(i, w, n)
          changed = true
        }
      }
    }
  }
  return changed ? out.join(' ') : text
}

// Returns { query, why } when the message is confidently a garbled music command, else null.
export function fuzzyMusicQuery(message) {
  // De-fuse "by/bai/bhai" glued onto the artist — STT produced "Baidullah" for "by Dulla",
  // which blocked the artist match entirely. "baidullah" → "bai dullah" before tokenizing.
  const msg = norm(message).replace(/\b(bhai|bai|by)(?=\p{L}{3,})/gu, '$1 ')
  const words = msg.split(' ').filter(Boolean)
  if (words.length < 2 || words.length > 10) return null
  if (!PLAY_HINT_RE.test(msg)) return null

  const { artists, songs } = loadMusicVocab()
  // Single-word windows brush against ordinary words AND against fragments of longer real
  // titles — a registry song "Panjab" (0.83) hijacked "Punjab Toh Sona" and the search got
  // just "panjab". One-word matches must be near-exact.
  let song = findBest(words, songs, 0.75)
  if (song && song.w === 1 && song.score < 0.85) song = null
  let artist = findBest(words, artists, 0.78)
  if (artist && artist.w === 1 && artist.score < 0.82) artist = null
  if (!song && !artist) {
    // No vocab hit — but a clear play-hint with a short, non-actiony remainder is still a music
    // request ("lai punjab sosona bhai bidla" — every word garbled past matching). Letting gemma
    // chat back "Hey." helps nobody; ship the remainder to catalog search, which is fuzzy anyway.
    if (VETO_RE.test(msg)) return null
    const rest = words.filter(w => !STOP_WORDS.has(w))
    if (rest.length < 1 || rest.length > 4) return null
    return { query: rest.join(' '), why: 'play-hint only, vocab miss — raw remainder to catalog' }
  }

  // Corrected query: canonical names replace their garbled spans, and ALL leftover non-filler
  // words ride along — dropping them is what turned "Punjab Toh Sona Baidullah" into "panjab".
  const consumed = new Set()
  for (const m of [song, artist]) if (m) for (let k = m.i; k < m.i + m.w; k++) consumed.add(k)
  const rest = words.filter((w, idx) => !consumed.has(idx) && !STOP_WORDS.has(w))
  const parts = []
  if (song) parts.push(song.name)
  if (rest.length) parts.push(rest.join(' '))
  if (artist) parts.push(artist.name)
  const query = parts.join(' ').trim()
  if (!query) return null
  const why = [song && `song "${song.name}" ${song.score.toFixed(2)}`, artist && `artist "${artist.name}" ${artist.score.toFixed(2)}`]
    .filter(Boolean).join(', ')
  return { query, why }
}
