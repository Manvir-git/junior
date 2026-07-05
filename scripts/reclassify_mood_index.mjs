import dotenv from 'dotenv'
dotenv.config()

import fs from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const MOOD_INDEX_FILE = join(homedir(), '.junior', 'mood_index.json')
const REGISTRY_FILE   = join(homedir(), '.junior', 'song_registry.json')

function saveMoodIndex(idx) {
  const tmp = MOOD_INDEX_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(idx, null, 2))
  fs.renameSync(tmp, MOOD_INDEX_FILE)
}

function normKey(s) { return s.toLowerCase().replace(/[^a-z0-9]/g, '') }

function isLikelyNotAMusicTrack(song) {
  if (song.length > 80) return true
  if (/[🎵🎶🔥💯👊🤯🇨🇳#@]/.test(song)) return true
  if (/\bupsc\b|\binterview\b|\bfyp\b|\bhow.*craftsmen\b|\blaptop\b|\braspberry pi\b/i.test(song)) return true
  return false
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

async function fetchItunesMetadata(song, artist) {
  const cleanSong   = song
    .replace(/\s*\(feat\..+?\)/i, '')
    .replace(/\s*\[.*?\]/g, '')
    .replace(/\s*\(From\s+".*?"\)/i, '')
    .replace(/\s*\(RiskyjaTT.*?\)/i, '')
    .trim()
  const cleanArtist = artist.split(/\s*[&,]\s*|\s+(?:feat|ft)\.?\s+/i)[0].trim()
  const q = encodeURIComponent(`${cleanSong} ${cleanArtist}`)

  for (const country of ['IN', 'US', 'GB']) {
    try {
      const res = await fetch(
        `https://itunes.apple.com/search?term=${q}&media=music&limit=5&country=${country}`,
        { signal: AbortSignal.timeout(10000) }
      )
      const text = await res.text()
      if (text.startsWith('Rate')) {
        console.log('  [rate limit] waiting 15s...')
        await sleep(15000)
        continue
      }
      const data = JSON.parse(text)
      const results = data.results || []
      const match = results.find(r =>
        r.artistName?.toLowerCase().includes(cleanArtist.toLowerCase())
      ) || results[0]
      if (match?.primaryGenreName) {
        return { genre: match.primaryGenreName, trackName: match.trackName, artistName: match.artistName, country }
      }
    } catch {}
    await sleep(400)
  }
  return null
}

function genreToMoods(genre) {
  if (!genre) return []
  const g = genre.toLowerCase()
  if (/devotional|spiritual|kirtan|bhajan|gurbani|sufi/.test(g)) return ['devotional']
  if (/dance|edm|electronic|club|techno|house/.test(g))          return ['party', 'upbeat']
  if (/hip.hop|rap|trap/.test(g))                                 return ['party', 'upbeat']
  if (/bhangra/.test(g))                                          return ['bhangra', 'upbeat']
  if (/punjabi pop/.test(g))                                      return ['upbeat', 'party']
  if (/indian pop|bollywood/.test(g))                             return ['upbeat', 'romantic']
  if (/punjabi/.test(g))                                          return ['romantic', 'chill']
  if (/folk/.test(g))                                             return ['romantic', 'chill']
  if (/classical|carnatic|hindustani/.test(g))                    return ['chill', 'devotional']
  if (/\bpop\b/.test(g))                                          return ['upbeat']
  if (/r&b|soul/.test(g))                                         return ['romantic', 'chill']
  if (/rock|alternative|indie/.test(g))                           return ['upbeat']
  if (/world|international|worldwide/.test(g))                    return ['chill']
  return []
}

async function run() {
  // source of truth: song_registry.json (not mood_index)
  let registry
  try { registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) } catch { registry = [] }

  const songs = registry
    .filter(s => s.song && s.artist)
    .map(s => ({ song: s.song, artist: s.artist, score: (s.total_plays || 0) * 2 - (s.total_skips || 0) * 3 }))

  console.log(`\nRe-classifying ${songs.length} songs from registry via iTunes (IN → US → GB)...\n`)

  // back up current mood_index
  try {
    fs.copyFileSync(MOOD_INDEX_FILE, MOOD_INDEX_FILE + '.bak')
    console.log('Backed up existing mood_index.json → mood_index.json.bak\n')
  } catch {}

  const fresh = {}
  let classified = 0, skipped = 0, notFound = 0

  for (let i = 0; i < songs.length; i++) {
    const { song, artist, score } = songs[i]
    process.stdout.write(`[${String(i+1).padStart(3)}/${songs.length}] ${song.slice(0,38).padEnd(38)} `)

    if (isLikelyNotAMusicTrack(song)) {
      console.log('→ skipped (not music)')
      skipped++
      await sleep(50)
      continue
    }

    let moods = [], genre = null, country = null
    try {
      const itunes = await fetchItunesMetadata(song, artist)
      genre   = itunes?.genre ?? null
      country = itunes?.country ?? null
      moods   = genreToMoods(genre)
    } catch {}

    if (moods.length) {
      const entry = { song, artist, score, genre, source: 'itunes' }
      for (const mood of moods) {
        if (!fresh[mood]) fresh[mood] = []
        fresh[mood].push(entry)
      }
      console.log(`→ [${country}] ${genre} → ${moods.join(', ')}`)
      classified++
    } else {
      if (!fresh._untagged) fresh._untagged = []
      fresh._untagged.push({ song, artist, score, genre: genre ?? 'unknown' })
      console.log(`→ not found`)
      notFound++
    }

    await sleep(500)
  }

  for (const [mood, arr] of Object.entries(fresh)) {
    if (!mood.startsWith('_')) arr.sort((a, b) => b.score - a.score)
  }
  fresh._meta = {
    last_updated:    new Date().toISOString().split('T')[0],
    total_tagged:    classified,
    reclassified_at: new Date().toISOString(),
  }

  saveMoodIndex(fresh)

  console.log(`\n✓ Done — ${classified} classified, ${notFound} not found, ${skipped} skipped`)
  console.log('\nNew mood distribution:')
  for (const [mood, arr] of Object.entries(fresh)) {
    if (!mood.startsWith('_')) console.log(`  ${mood.padEnd(12)} ${arr.length}`)
  }
}

run().catch(console.error)
