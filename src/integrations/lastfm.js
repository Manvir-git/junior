import dotenv from 'dotenv'
dotenv.config()

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { logEvent, getTodayEvents } from '../events/logEvent.js'

const REGISTRY_FILE = path.join(homedir(), '.junior', 'song_registry.json')

function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) } catch { return [] }
}

function normKey(song, artist) {
  return (song + '__' + artist).toLowerCase()
}

let _registryCache = null
let _registryCacheTs = 0

function getRegistryDuration(title, artist) {
  // Cache for 60s so bulk ingestion doesn't re-read the file every track
  if (!_registryCache || Date.now() - _registryCacheTs > 60000) {
    _registryCache = loadRegistry()
    _registryCacheTs = Date.now()
  }
  const key = normKey(title, artist)
  const entry = _registryCache.find(s => normKey(s.song, s.artist) === key)
  return entry?.duration_seconds ?? null
}

const BASE = 'https://ws.audioscrobbler.com/2.0/'
const USERNAME = process.env.LASTFM_USERNAME
const API_KEY  = process.env.LASTFM_API_KEY

function checkConfig() {
  if (!USERNAME || !API_KEY) {
    console.warn('[lastfm] Missing credentials. Add to .env:\n  LASTFM_USERNAME=your_lastfm_username\n  LASTFM_API_KEY=your_lastfm_api_key\n  Get a free API key at https://www.last.fm/api/account/create')
    return false
  }
  return true
}

export async function fetchRecentTracks(limit = 200, from = null) {
  if (!checkConfig()) return []

  const params = new URLSearchParams({
    method:  'user.getrecenttracks',
    user:    USERNAME,
    api_key: API_KEY,
    format:  'json',
    limit:   String(limit),
  })
  if (from != null) params.set('from', String(Math.floor(from)))

  const res = await fetch(`${BASE}?${params}`, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`Last.fm API error: ${res.status}`)
  const data = await res.json()

  const tracks = data?.recenttracks?.track
  if (!Array.isArray(tracks)) return []

  return tracks
    .filter(t => !t['@attr']?.nowplaying)
    .map(t => ({
      title:    t.name,
      artist:   t.artist?.['#text'] ?? '',
      album:    t.album?.['#text'] ?? '',
      playedAt: new Date(Number(t.date?.uts) * 1000).toISOString(),
    }))
}

export async function fetchTodayTracks() {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const from = Math.floor(today.getTime() / 1000)
  const tracks = await fetchRecentTracks(200, from)
  const todayStr = new Date().toISOString().split('T')[0]
  return tracks.filter(t => t.playedAt.startsWith(todayStr))
}

function primaryArtist(artist) {
  return artist.split(/\s*[&,]\s*|\s+(?:feat|ft|vs)\.?\s+/i)[0].trim()
}

export async function fetchTrackTags(title, artist) {
  if (!API_KEY) return { trackTags: [], artistTags: [] }
  try {
    const primary = primaryArtist(artist)
    const fetches = [
      fetch(`${BASE}?${new URLSearchParams({ method: 'track.getInfo',  track: title, artist,  api_key: API_KEY, format: 'json' })}`, { signal: AbortSignal.timeout(8000) }),
      fetch(`${BASE}?${new URLSearchParams({ method: 'artist.getInfo', artist: primary,        api_key: API_KEY, format: 'json' })}`, { signal: AbortSignal.timeout(8000) }),
    ]
    const [trackData, artistData] = await Promise.all(fetches.map(f => f.then(r => r.json()).catch(() => ({}))))

    const trackTags  = (trackData?.track?.toptags?.tag ?? []).map(t => t.name?.toLowerCase()).filter(Boolean).slice(0, 5)
    const artistTags = (artistData?.artist?.tags?.tag  ?? []).map(t => t.name?.toLowerCase()).filter(Boolean).slice(0, 5)

    return { trackTags, artistTags }
  } catch { return { trackTags: [], artistTags: [] } }
}

function enrichSong(title, artist) {
  import('../tools/spotify.js').then(async ({ getTrackMoods, classifyWithLLM, loadMoodIndex, updateMoodIndex }) => {
    try {
      const idx = loadMoodIndex()
      const tagged = Object.values(idx).flat().some(s =>
        s.song?.toLowerCase() === title.toLowerCase() &&
        s.artist?.toLowerCase() === artist.toLowerCase()
      )
      if (tagged) return

      // Try Spotify audio features first — objective signal, no guessing
      const spotifyResult = await getTrackMoods(title, artist).catch(() => null)
      if (spotifyResult?.moods?.length) {
        updateMoodIndex(title, artist, spotifyResult.moods, 2, { spotifyId: spotifyResult.spotifyId })
        console.log(`[lastfm] mood-tagged "${title}" via Spotify [${spotifyResult.genres.slice(0,3).join(', ')}]: ${spotifyResult.moods.join(', ')}`)
        return
      }

      // Fall back to LLM only if Spotify couldn't find the track
      const { trackTags, artistTags } = await fetchTrackTags(title, artist).catch(() => ({ trackTags: [], artistTags: [] }))
      const song = { song: title, artist, trackTags, artistTags }
      classifyWithLLM([song]).then(results => {
        const moods = results?.[0]?.moods ?? []
        updateMoodIndex(title, artist, moods, 2)
        console.log(`[lastfm] mood-tagged "${title}" via LLM fallback: ${moods.join(', ') || '_untagged'}`)
      }).catch(() => {})
    } catch {}
  }).catch(() => {})
}

export async function ingestTodayMusic() {
  if (!checkConfig()) return { ingested: 0, skipped: 0 }

  const tracks = await fetchTodayTracks()

  const existing = getTodayEvents('music').filter(e => e.source === 'lastfm')
  const existingKeys = new Set(existing.map(e => `${e.data?.title}__${e.data?.artist}`))

  let ingested = 0, skipped = 0
  for (const track of tracks) {
    const key = `${track.title}__${track.artist}`
    if (existingKeys.has(key)) { skipped++; continue }

    const listenedSeconds = getRegistryDuration(track.title, track.artist)

    await logEvent('music', 'song_played', {
      title:           track.title,
      artist:          track.artist,
      album:           track.album,
      playedAt:        track.playedAt,
      source:          'lastfm',
      listened_seconds: listenedSeconds,  // null if duration unknown — never fabricated
    }, 'lastfm')

    enrichSong(track.title, track.artist)
    ingested++
  }

  console.log(`[lastfm] ingested ${ingested} new tracks, skipped ${skipped} duplicates`)
  return { ingested, skipped }
}
