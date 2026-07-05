/**
 * Rebuild mood_index.json using lyrics (LRCLib multi-strategy) + LLM classification.
 * Run: node src/tools/reclassify_moods.mjs
 */

import { readFileSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'

const MOOD_INDEX_PATH   = join(homedir(), '.junior', 'mood_index.json')
const LYRICS_CACHE_PATH = join(homedir(), '.junior', 'lyrics_cache.json')
const REGISTRY_PATH     = join(homedir(), '.junior', 'song_registry.json')

const VALID_MOODS = new Set(['romantic','upbeat','party','sad','chill','devotional','bhangra'])

// ── Load / save lyrics cache ──────────────────────────────────────────────────
function loadLyricsCache() {
  try { return JSON.parse(readFileSync(LYRICS_CACHE_PATH, 'utf8')) } catch { return {} }
}
function saveLyricsCache(cache) {
  writeFileSync(LYRICS_CACHE_PATH, JSON.stringify(cache, null, 2))
}

// ── Fetch lyrics from LRCLib — multi-strategy ─────────────────────────────────
// Strategy 1: exact song + artist
// Strategy 2: song + first word of artist (handles "Sidhu Moosewala" ↔ "Sidhu Moose Wala")
// Strategy 3: song title only — accept ONLY if found artist shares tokens with queried artist
const normArtist = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')

async function fetchLyrics(song, artist) {
  const cleanSong  = song.replace(/\s*\(feat\..+?\)/i, '').replace(/\s*\[.*?\]/g, '').trim()
  const firstWord  = artist.split(/\s+/)[0]
  const artistNorm = normArtist(artist)
  const artistWords = artist.toLowerCase().split(/\s+/)

  // artist similarity check — at least one word of queried artist appears in found artist
  function artistMatches(foundArtist) {
    if (!foundArtist) return false
    const f = foundArtist.toLowerCase()
    return artistWords.some(w => w.length > 2 && f.includes(w))
  }

  // Strategies 1+2: artist-filtered search
  for (const artistQ of [artist, firstWord]) {
    try {
      const url = `https://lrclib.net/api/search?track_name=${encodeURIComponent(cleanSong)}&artist_name=${encodeURIComponent(artistQ)}`
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
      if (!res.ok) continue
      const results = await res.json()
      if (!Array.isArray(results)) continue
      const hit = results.find(r => r.plainLyrics?.trim())
      if (!hit) continue
      const words = hit.plainLyrics.replace(/\n+/g, ' ').split(/\s+/).slice(0, 200).join(' ')
      return words
    } catch { /* try next */ }
  }

  // Strategy 3: song-only, verify artist similarity to avoid wrong songs
  try {
    const url = `https://lrclib.net/api/search?track_name=${encodeURIComponent(cleanSong)}`
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (res.ok) {
      const results = await res.json()
      if (Array.isArray(results)) {
        const hit = results.find(r => r.plainLyrics?.trim() && artistMatches(r.artistName))
        if (hit) {
          const words = hit.plainLyrics.replace(/\n+/g, ' ').split(/\s+/).slice(0, 200).join(' ')
          return words
        }
      }
    }
  } catch {}

  return null
}

// ── LLM classify batch (with or without lyrics) ───────────────────────────────
async function classifyBatch(batch) {
  const list = batch.map((s, i) => {
    const parts = [`${i + 1}. "${s.song}" by ${s.artist}`]
    if (s.genre)  parts.push(`[genre: ${s.genre}]`)
    if (s.lyrics) parts.push(`\n   Lyrics preview: "${s.lyrics}"`)
    return parts.join(' ')
  }).join('\n\n')

  const prompt = `You are a music mood expert specialised in Punjabi, Hindi, and Bollywood music.
Classify each song into one PRIMARY mood and optionally one SECONDARY mood.

Valid moods: romantic, upbeat, party, sad, chill, devotional, bhangra

Rules:
- romantic: love songs, longing, relationships, heartfelt
- upbeat: energetic/positive but not specifically party — general feel-good
- party: made for clubs/dancing, drinking/celebration themes, heavy bass
- sad: loss, grief, heartbreak, nostalgia
- chill: relaxed, late-night, lofi, mellow
- devotional: spiritual, religious, Gurbani, Waheguru
- bhangra: traditional Punjabi folk/dance style

Use lyrics if provided — most reliable signal.
For songs you know: classify based on your knowledge of that specific song, NOT just the artist's general style.
A party artist can have romantic or sad songs. Judge each song individually.

Reply ONLY with a JSON array. No explanation.
Example: [{"i":1,"primary":"romantic","secondary":"sad"}, {"i":2,"primary":"party","secondary":null}]

Songs:
${list}`

  const res = await fetch('http://localhost:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen2.5:14b',
      messages: [{ role: 'user', content: prompt }],
      stream: false,
      options: { temperature: 0 },
    }),
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) throw new Error(`Ollama ${res.status}`)
  const data = await res.json()
  const text = data.message?.content || ''
  const match = text.match(/\[[\s\S]*?\]/)
  if (!match) return null
  return JSON.parse(match[0])
}

// ── Artist heuristic fallback ─────────────────────────────────────────────────
const ARTIST_MOODS = {
  'ap dhillon':['romantic','chill'], 'arjan dhillon':['romantic','upbeat'],
  'harnoor':['romantic','chill'], 'b. praak':['sad','romantic'], 'b praak':['sad','romantic'],
  'satinder sartaaj':['romantic','chill'], 'atif aslam':['romantic','sad'],
  'rahat fateh ali khan':['romantic','chill'], 'nusrat fateh ali khan':['romantic','devotional'],
  'amar sehmbi':['romantic','chill'], 'ekam chanoli':['romantic','chill'],
  'akhil':['romantic','chill'], 'bunny johal':['romantic','chill'],
  'azaan sami khan':['romantic','chill'], 'amrinder gill':['romantic','chill'],
  'jaani':['romantic','sad'], 'bir singh':['romantic','chill'],
  'jass bajwa':['romantic','chill'], 'sharry maan':['romantic','chill'],
  'kulbir jhinjer':['romantic','chill'], 'navaan sandhu':['romantic','chill'],
  'gulab sidhu':['romantic','chill'], 'zehr vibe':['romantic','chill'],
  'garry sandhu':['romantic','upbeat'], 'dilpreet dhillon':['romantic','upbeat'],
  'mani longia':['romantic','chill'], 'hustinder':['romantic','upbeat'],
  'jordan sandhu':['romantic','upbeat'], 'amtej hundal':['sad','romantic'],
  'amantej hundal':['sad','romantic'], 'manni sandhu':['sad','romantic'],
  'intense':['sad','chill'], 'zeeshan ali':['sad','romantic'], 'ranjit bawa':['sad','romantic'],
  'sidhu moose wala':['party','upbeat'], 'sidhu moosewala':['party','upbeat'],
  'karan aujla':['party','upbeat'], 'shubh':['party','upbeat'],
  'gur sidhu':['upbeat','party'], 'jassa dhillon':['upbeat','party'],
  'nirvair pannu':['upbeat','party'], 'parmish verma':['upbeat','party'],
  'pavitar lassoi':['upbeat','party'], 'deep bajwa':['upbeat','party'],
  'r nait':['party','upbeat'], 'amrit maan':['upbeat','party'],
  'cheema y':['party','upbeat'], 'manavgeet gill':['upbeat','party'],
  'sajjan adeeb':['party','upbeat'], 'aden':['party','upbeat'],
  'himmat sandhu':['upbeat','party'], 'gurlez akhtar':['upbeat','romantic'],
  'diljit dosanjh':['upbeat','romantic'], 'mankirt aulakh':['party','upbeat'],
  'tarsem jassar':['upbeat','party'], 'gippy grewal':['upbeat','party'],
  'the landers':['upbeat','party'], 'a-kay':['upbeat','party'],
  'jerry':['upbeat','party'], 'jazzy b':['bhangra','party'],
  'miss pooja':['bhangra','party'], 'gurdas maan':['bhangra','upbeat'],
}

function artistFallback(artist) {
  if (!artist) return ['upbeat']
  if (/^bhai\b/i.test(artist.trim())) return ['devotional']
  const clean = artist.replace(/\s*\([^)]*\)/g, '').toLowerCase().split(/[,&]/)[0].trim()
  return ARTIST_MOODS[clean] || null
}

function genreFallback(genre) {
  const g = (genre || '').toLowerCase()
  if (g.includes('devotional') || g.includes('spiritual')) return ['devotional']
  if (g.includes('folk') || g.includes('bhangra')) return ['bhangra', 'upbeat']
  if (g.includes('dance') || g.includes('electronic') || g.includes('hip-hop') || g.includes('rap')) return ['party', 'upbeat']
  if (g.includes('r&b') || g.includes('soul') || g.includes('singer/songwriter')) return ['chill', 'romantic']
  return null
}

// ── Main ──────────────────────────────────────────────────────────────────────
console.log('Loading registry...')
const registry = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))
const lyricsCache = loadLyricsCache()

const registrySongs = registry
  .filter(s => s.song && s.artist)
  .map(s => ({ song: s.song, artist: s.artist, score: (s.total_plays || 0) * 2 - (s.total_skips || 0) * 3 }))

console.log(`Registry songs: ${registrySongs.length}`)

console.log('Fetching library from Apple Music...')
const libScript = `
tell application "Music"
  set lib to first library playlist
  set out to {}
  repeat with t in (every track of lib)
    set n to name of t
    set a to artist of t
    set g to genre of t
    if g is missing value then set g to ""
    set end of out to n & "|||" & a & "|||" & g
  end repeat
  return out
end tell`
writeFileSync('/tmp/get_library.scpt', libScript)
const raw = execSync('osascript /tmp/get_library.scpt', { timeout: 60000, encoding: 'utf8' }).trim()
const libTracks = raw.split(', ').map(line => {
  const [name, artist, genre] = line.split('|||')
  return { song: name?.trim(), artist: artist?.trim(), genre: genre?.trim() || '' }
}).filter(t => t.song && t.artist)
console.log(`Library songs: ${libTracks.length}`)

// Build deduped song list: registry first, then library
const seen = new Set()
const allSongs = []
for (const s of registrySongs) {
  const k = `${s.song}__${s.artist}`.toLowerCase()
  if (!seen.has(k)) { seen.add(k); allSongs.push({ ...s, genre: '' }) }
}
for (const t of libTracks) {
  const k = `${t.song}__${t.artist}`.toLowerCase()
  if (!seen.has(k)) { seen.add(k); allSongs.push({ song: t.song, artist: t.artist, genre: t.genre, score: 2 }) }
}
console.log(`Total unique songs: ${allSongs.length}`)

// ── Step 1: Fetch lyrics for uncached songs ───────────────────────────────────
const needLyrics = allSongs.filter(s => {
  const k = `${s.song}__${s.artist}`.toLowerCase()
  return !(k in lyricsCache)
})
console.log(`\nFetching lyrics for ${needLyrics.length} songs (${Object.keys(lyricsCache).length} cached)...`)

let fetched = 0, found = 0
for (const s of needLyrics) {
  const k = `${s.song}__${s.artist}`.toLowerCase()
  const lyrics = await fetchLyrics(s.song, s.artist)
  lyricsCache[k] = lyrics || null
  fetched++
  if (lyrics) found++
  if (fetched % 50 === 0) {
    saveLyricsCache(lyricsCache)
    console.log(`  ${fetched}/${needLyrics.length} fetched (${found} with lyrics)`)
  }
  await new Promise(r => setTimeout(r, 150))
}
saveLyricsCache(lyricsCache)
console.log(`Lyrics fetch complete: ${found}/${needLyrics.length} found`)

// ── Step 2: Classify ALL songs via LLM ───────────────────────────────────────
// Songs with lyrics get the full lyric context; songs without still get LLM judgement
// based on song title, artist, and Apple Music genre.

console.log(`\nClassifying ${allSongs.length} songs via LLM (batches of 20)...`)
const llmResults = {}
const BATCH = 20

for (let i = 0; i < allSongs.length; i += BATCH) {
  const batch = allSongs.slice(i, i + BATCH).map(s => ({
    song:   s.song,
    artist: s.artist,
    genre:  s.genre || '',
    lyrics: lyricsCache[`${s.song}__${s.artist}`.toLowerCase()] || null,
  }))
  try {
    const results = await classifyBatch(batch)
    if (results) {
      for (const r of results) {
        const s = batch[r.i - 1]
        if (s) llmResults[`${s.song}__${s.artist}`.toLowerCase()] = r
      }
    }
  } catch (e) {
    console.warn(`  batch ${i} failed: ${e.message}`)
  }
  process.stdout.write(`  ${Math.min(i + BATCH, allSongs.length)}/${allSongs.length}\r`)
  // Small pause between batches
  if (i + BATCH < allSongs.length) await new Promise(r => setTimeout(r, 200))
}
console.log(`\nLLM classification done: ${Object.keys(llmResults).length} songs classified`)

// ── Step 3: Build mood index ──────────────────────────────────────────────────
const moodIndex = { romantic:[], upbeat:[], party:[], sad:[], chill:[], devotional:[], bhangra:[], _untagged:[] }

for (const s of allSongs) {
  const k = `${s.song}__${s.artist}`.toLowerCase()
  const entry = { song: s.song, artist: s.artist, score: Math.max(s.score || 2, 2) }

  const llm = llmResults[k]
  if (llm && VALID_MOODS.has(llm.primary)) {
    moodIndex[llm.primary].push(entry)
    if (llm.secondary && VALID_MOODS.has(llm.secondary) && llm.secondary !== llm.primary) {
      moodIndex[llm.secondary].push({ ...entry })
    }
    continue
  }

  // LLM failed for this song — fall back to heuristics
  const af = artistFallback(s.artist)
  if (af) {
    moodIndex[af[0]].push(entry)
    if (af[1] && af[1] !== af[0]) moodIndex[af[1]].push({ ...entry })
    continue
  }
  const gf = genreFallback(s.genre || '')
  if (gf) {
    moodIndex[gf[0]].push(entry)
    if (gf[1] && gf[1] !== gf[0]) moodIndex[gf[1]].push({ ...entry })
    continue
  }
  moodIndex._untagged.push(entry)
}

// ── Save ──────────────────────────────────────────────────────────────────────
writeFileSync(MOOD_INDEX_PATH, JSON.stringify(moodIndex, null, 2))

console.log('\n✅ mood_index.json rebuilt:')
for (const [mood, songs] of Object.entries(moodIndex)) {
  if (Array.isArray(songs)) console.log(`  ${mood.padEnd(12)} ${songs.length}`)
}

const lyricsCount = allSongs.filter(s => lyricsCache[`${s.song}__${s.artist}`.toLowerCase()]).length
const llmCount = Object.keys(llmResults).length
const heuristicCount = allSongs.length - llmCount
console.log(`\nClassification breakdown:`)
console.log(`  With lyrics:   ${lyricsCount} songs`)
console.log(`  LLM classified: ${llmCount} songs`)
console.log(`  Heuristic fallback: ${heuristicCount} songs`)
