import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const CACHE_DIR  = path.join(homedir(), '.junior', 'music')
const CACHE_FILE = path.join(CACHE_DIR, 'song_cache.json')

function ensureCacheDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true })
}

function normKey(song, artist) {
  return `${song}__${artist}`.toLowerCase().replace(/[^a-z0-9_]/g, '')
}

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) } catch { return {} }
}

function saveCache(cache) {
  ensureCacheDir()
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2))
}

function genreToLanguage(genre) {
  if (!genre) return null
  const g = genre.toLowerCase()
  if (/punjabi|bhangra/.test(g))           return 'punjabi'
  if (/bollywood|hindi|indian pop/.test(g)) return 'hindi'
  if (/devotional|kirtan|gurbani|sufi/.test(g)) return 'hindi'
  return 'english'
}

function moodsToEnergy(moods) {
  if (!moods?.length) return 'medium'
  if (moods.some(m => ['party', 'bhangra'].includes(m)))                         return 'high'
  if (moods.some(m => ['upbeat'].includes(m)))                                   return 'medium'
  if (moods.some(m => ['chill', 'devotional', 'sad', 'melancholic', 'romantic'].includes(m))) return 'low'
  return 'medium'
}

function moodsToTempo(moods) {
  if (!moods?.length) return 'medium'
  if (moods.some(m => ['party', 'bhangra'].includes(m))) return 'fast'
  if (moods.some(m => ['upbeat'].includes(m)))           return 'medium'
  if (moods.some(m => ['romantic'].includes(m)))         return 'medium'
  if (moods.some(m => ['chill', 'devotional', 'sad', 'melancholic'].includes(m))) return 'slow'
  return 'medium'
}

// ── Validation ────────────────────────────────────────────────────────────────

function isValidEnrichment(result) {
  return result && result.genre != null && result.language != null
    && result.genre !== 'other' && result.language !== 'other'
    && result.genre !== '' && result.language !== ''
}

// ── Known artist fallbacks ────────────────────────────────────────────────────

const KNOWN_PUNJABI_ARTISTS = [
  'diljit dosanjh', 'karan aujla', 'sidhu moosewala',
  'ap dhillon', 'shubh', 'imran khan', 'babbal rai',
  'amrinder gill', 'gippy grewal', 'jazzy b',
  'kulwinder billa', 'jass manak', 'gurnam bhullar',
  'navaan sandhu', 'pavitar lassoi', 'cheema y',
  'harnoor', 'arjan dhillon', 'jassa dhillon',
  'zehr vibe', 'mani longia', 'nirvair pannu',
  'sajjan adeeb', 'pardeep sran', 'amantej hundal',
  'manavgeet gill', 'tegi pannu', 'manni sandhu'
]

const GURBANI_ARTISTS = [
  'bhai jujhar singh', 'bhai sarabjit singh',
  'bhai harjinder singh', 'bhai nirmal singh'
]

function getFallbackEnrichment(artist) {
  const a = artist.toLowerCase()
  if (GURBANI_ARTISTS.some(g => a.includes(g))) {
    return { genre: 'gurbani', language: 'punjabi', energy: 'low', tempo: 'slow', moods: ['devotional'] }
  }
  if (KNOWN_PUNJABI_ARTISTS.some(p => a.includes(p))) {
    return { genre: 'punjabi_pop', language: 'punjabi', energy: 'medium', tempo: 'medium', moods: [] }
  }
  return null
}

// Returns cached entry or null — never fetches network
export function getCachedEnrichment(song, artist) {
  const cache = loadCache()
  return cache[normKey(song, artist)] ?? null
}

// Full enrichment: checks cache, fallback artists, then LLM; writes to cache
export async function enrichSong(song, artist) {
  const key = normKey(song, artist)
  const cache = loadCache()
  if (cache[key] && isValidEnrichment(cache[key])) return cache[key]

  // Check known-artist fallback before hitting LLM
  const fallback = getFallbackEnrichment(artist)

  let moods = fallback?.moods ?? [], genre = fallback?.genre ?? null
  let energy = fallback?.energy ?? null, tempo = fallback?.tempo ?? null
  let llmSucceeded = false

  try {
    const { getTrackMoods } = await import('../../tools/spotify.js')
    const result = await getTrackMoods(song, artist)
    if (result) {
      moods  = result.moods?.length  ? result.moods  : moods
      genre  = result.genre  ?? genre
      llmSucceeded = true
    }
  } catch {}

  // Derive language/energy/tempo from final values
  const language = genreToLanguage(genre) ?? fallback?.language ?? null
  if (!energy)  energy = moodsToEnergy(moods)
  if (!tempo)   tempo  = moodsToTempo(moods)

  const enrichment = {
    song, artist, moods, genre,
    language,
    energy,
    tempo,
    cachedAt: new Date().toISOString(),
  }

  // Only cache if result is valid; if fallback is valid but LLM failed, cache fallback
  if (isValidEnrichment(enrichment)) {
    cache[key] = enrichment
    saveCache(cache)
  } else if (fallback && isValidEnrichment({ ...fallback, song, artist })) {
    const fallbackEntry = { song, artist, ...fallback, cachedAt: new Date().toISOString() }
    cache[key] = fallbackEntry
    saveCache(cache)
    return fallbackEntry
  }

  return enrichment
}

// Clears all cache entries that fail validation
export async function clearInvalidCache() {
  const cache = loadCache()
  let cleared = 0
  for (const [key, val] of Object.entries(cache)) {
    if (!isValidEnrichment(val)) {
      delete cache[key]
      cleared++
    }
  }
  saveCache(cache)
  console.log(`[enrichSong] cleared ${cleared} invalid cache entries`)
  return cleared
}
