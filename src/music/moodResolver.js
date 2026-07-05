import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const JUNIOR_DIR         = path.join(homedir(), '.junior')
const MOOD_INDEX_FILE    = path.join(JUNIOR_DIR, 'mood_index.json')
const CORRELATIONS_FILE  = path.join(JUNIOR_DIR, 'music_correlations.json')
const SONG_REGISTRY_FILE = path.join(JUNIOR_DIR, 'song_registry.json')

const MOOD_KEYS = ['romantic', 'upbeat', 'party', 'sad', 'chill', 'devotional', 'bhangra']

const TAG_TO_MOOD = {
  'romantic':    'romantic',
  'love':        'romantic',
  'sad':         'sad',
  'melancholy':  'sad',
  'heartbreak':  'sad',
  'upbeat':      'upbeat',
  'happy':       'upbeat',
  'feel good':   'upbeat',
  'dance':       'party',
  'party':       'party',
  'bhangra':     'bhangra',
  'punjabi':     null,
  'devotional':  'devotional',
  'spiritual':   'devotional',
  'chill':       'chill',
  'mellow':      'chill',
  'relaxing':    'chill',
  'folk':        'chill',
  'indie':       'chill',
}

function norm(s) {
  return (s ?? '').toLowerCase().trim()
}

// ── Build lookup tables at module load ────────────────────────────────────────

const songLookup   = new Map()  // "song__artist" → [{ mood, score }]
const artistLookup = new Map()  // "artist"       → { moodCounts: {}, total: 0 }

function buildLookups() {
  let idx
  try { idx = JSON.parse(fs.readFileSync(MOOD_INDEX_FILE, 'utf8')) }
  catch { return }

  for (const mood of MOOD_KEYS) {
    const arr = idx[mood]
    if (!Array.isArray(arr)) continue
    for (const entry of arr) {
      const { song, artist, score = 1 } = entry
      if (!song || !artist) continue

      const songKey   = `${norm(song)}__${norm(artist)}`
      const artistKey = norm(artist)

      // songLookup
      if (!songLookup.has(songKey)) songLookup.set(songKey, [])
      const existing = songLookup.get(songKey).find(m => m.mood === mood)
      if (!existing) {
        songLookup.get(songKey).push({ mood, score })
      } else {
        existing.score = Math.max(existing.score, score)
      }

      // artistLookup
      if (!artistLookup.has(artistKey)) artistLookup.set(artistKey, { moodCounts: {}, total: 0 })
      const a = artistLookup.get(artistKey)
      a.moodCounts[mood] = (a.moodCounts[mood] ?? 0) + 1
      a.total++
    }
  }

  // Sort each song's moods by score descending
  for (const [key, moods] of songLookup) {
    moods.sort((a, b) => b.score - a.score)
  }

  buildArtistMoodMap()
}

function buildArtistMoodMap() {
  try {
    const corr = JSON.parse(fs.readFileSync(CORRELATIONS_FILE, 'utf8'))
    const map = {}
    for (const [artistKey, data] of artistLookup) {
      map[artistKey] = data.moodCounts
    }
    corr.artist_mood_map = map
    corr._meta.last_updated = new Date().toISOString()
    const tmp = CORRELATIONS_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(corr, null, 2))
    fs.renameSync(tmp, CORRELATIONS_FILE)
  } catch {}
}

buildLookups()

// ── Exports ────────────────────────────────────────────────────────────────────

export function getMoodsForSong(song, artist) {
  const key = `${norm(song)}__${norm(artist)}`
  const result = songLookup.get(key)
  return result?.length ? result : null
}

export function getMoodsForArtist(artist) {
  const key = norm(artist)
  const result = artistLookup.get(key)
  if (!result?.total) return null
  const topCount = Math.max(...Object.values(result.moodCounts))
  if (topCount / result.total < 0.60) return null
  return result
}

const TITLE_MOOD_PATTERNS = [
  { mood: 'romantic',   re: /love|pyaar|dil|ishq|yaad|tenu|tera|meri|sajna|mahiya/i },
  { mood: 'sad',        re: /judaa|door|akela|tadap|dard|intezaar|rona/i },
  { mood: 'upbeat',     re: /party|nachna|bhangra|josh|bang|vibe/i },
  { mood: 'devotional', re: /waheguru|satnam|gurbani|simran|ardas/i },
  { mood: 'chill',      re: /shaam|raat|chain|sukoon|khwaab/i },
]

export function getMoodHintFromTitle(title) {
  if (!title) return null
  for (const { mood, re } of TITLE_MOOD_PATTERNS) {
    if (re.test(title)) return mood
  }
  return null
}

export function getPrimaryMood(song, artist) {
  const songMoods = getMoodsForSong(song, artist)
  if (songMoods?.length) return songMoods[0].mood

  const titleHint = getMoodHintFromTitle(song)
  if (titleHint) return titleHint

  const artistData = getMoodsForArtist(artist)
  if (!artistData) return null

  return Object.entries(artistData.moodCounts)
    .sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

export function getInferredMood(song, artist) {
  const key = `${norm(song)}__${norm(artist)}`
  try {
    const corr = JSON.parse(fs.readFileSync(CORRELATIONS_FILE, 'utf8'))
    return corr.inferred_moods?.[key] ?? null
  } catch { return null }
}

export async function resolveMood(song, artist, contextSnapshot) {
  // 1. song_lookup — manual ground truth
  const songMoods = getMoodsForSong(song, artist)

  if (songMoods?.length) {
    if (songMoods.length === 1) {
      return { primary: songMoods[0].mood, all: [songMoods[0].mood], source: 'song_lookup' }
    }
    const best = getBestMoodForContext(songMoods.map(m => m.mood), contextSnapshot, songMoods)
    return { primary: best, all: songMoods.map(m => m.mood), source: 'correlation_ranked' }
  }

  // 2. co_play_inferred — built from observation
  const inferred = getInferredMood(song, artist)
  if (inferred) {
    return { primary: inferred.mood, all: [inferred.mood], source: 'co_play_inferred', confidence: inferred.confidence }
  }

  // 3. Last.fm API
  const lfmMood = await fetchLastFmMood(artist, song)
  if (lfmMood) {
    const songKey = `${norm(song)}__${norm(artist)}`
    if (!songLookup.has(songKey)) songLookup.set(songKey, [])
    songLookup.get(songKey).push({ mood: lfmMood, score: 1 })
    return { primary: lfmMood, all: [lfmMood], source: 'lastfm' }
  }

  // 4. Title keyword hint
  const titleHint = getMoodHintFromTitle(song)
  if (titleHint) return { primary: titleHint, all: [titleHint], source: 'title_hint' }

  // 5. Artist lookup — only if top mood dominates (>60%)
  const artistData = getMoodsForArtist(artist)
  if (artistData) {
    const sorted = Object.entries(artistData.moodCounts).sort((a, b) => b[1] - a[1])
    const primary = sorted[0]?.[0] ?? null
    const all = sorted.map(([m]) => m)
    return { primary, all, source: 'artist_lookup' }
  }

  return { primary: null, all: [], source: 'unknown' }
}

function getBestMoodForContext(moods, contextSnapshot, songMoods) {
  let corr
  try { corr = JSON.parse(fs.readFileSync(CORRELATIONS_FILE, 'utf8')) }
  catch { return moods[0] }

  const app         = contextSnapshot?.activeApp ?? 'unknown'
  const timeOfDay   = contextSnapshot?.timeOfDay ?? 'unknown'
  const activityLvl = contextSnapshot?.activityLevel ?? 'unknown'

  let bestMood  = null
  let bestScore = -1

  for (const mood of moods) {
    const keys = [
      `${mood}__${app}__${timeOfDay}__${activityLvl}`,
      `${mood}__${app}__${timeOfDay}`,
      `${mood}__${app}`,
      `${mood}`,
    ]

    let fitScore = null
    for (const key of keys) {
      const c = corr.correlations[key]
      if (c && c.total >= 10) {
        fitScore = c.fit / (c.fit + c.skip || 1)
        break
      }
    }

    if (fitScore === null) {
      // Fall back to mood_index score for this mood
      const entry = songMoods?.find(m => m.mood === mood)
      fitScore = (entry?.score ?? 1) / 100
    }

    if (fitScore > bestScore) {
      bestScore = fitScore
      bestMood  = mood
    }
  }

  return bestMood ?? moods[0]
}

async function fetchLastFmMood(artist, song) {
  if (!process.env.LASTFM_API_KEY) return null

  try {
    const url = `http://ws.audioscrobbler.com/2.0/?method=track.getInfo&api_key=${process.env.LASTFM_API_KEY}&artist=${encodeURIComponent(artist)}&track=${encodeURIComponent(song)}&format=json`
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 3000)

    let res
    try {
      res = await fetch(url, { signal: ctrl.signal })
    } finally {
      clearTimeout(timer)
    }

    const json = await res.json()
    const tags = json?.track?.toptags?.tag ?? []

    for (const tag of tags) {
      const mapped = TAG_TO_MOOD[tag.name?.toLowerCase()]
      if (mapped) {
        cacheToRegistry(song, artist, mapped)
        return mapped
      }
    }
  } catch {}

  return null
}

function cacheToRegistry(song, artist, mood) {
  try {
    const registry = JSON.parse(fs.readFileSync(SONG_REGISTRY_FILE, 'utf8'))
    const normS = norm(song), normA = norm(artist)
    const entry = registry.find(e => norm(e.song) === normS && norm(e.artist) === normA)
    if (entry) {
      if (!entry.metadata) entry.metadata = {}
      entry.metadata.genre = mood
      const tmp = SONG_REGISTRY_FILE + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(registry, null, 2))
      fs.renameSync(tmp, SONG_REGISTRY_FILE)
    }
  } catch {}
}
