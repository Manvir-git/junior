import { readFileSync, writeFileSync, renameSync, existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { createServer } from 'http'
import { execSync } from 'child_process'
import dotenv from 'dotenv'
import { MODELS } from '../../constants.js'
import { OLLAMA_URL } from '../../constants.js'
dotenv.config()

const MOOD_INDEX_FILE  = join(homedir(), '.junior', 'mood_index.json')
const REGISTRY_FILE    = join(homedir(), '.junior', 'song_registry.json')
const TOKENS_FILE      = join(homedir(), '.junior', 'spotify_tokens.json')
const REDIRECT_URI     = 'http://127.0.0.1:3000'

// ── Token (user auth — required for audio-features on Premium) ────────────────

function loadTokens() {
  try { return JSON.parse(readFileSync(TOKENS_FILE, 'utf8')) } catch { return null }
}
function saveTokens(t) {
  writeFileSync(TOKENS_FILE, JSON.stringify(t, null, 2))
}

async function refreshAccessToken(refreshToken) {
  const id  = process.env.SPOTIFY_CLIENT_ID
  const sec = process.env.SPOTIFY_CLIENT_SECRET
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + Buffer.from(`${id}:${sec}`).toString('base64'),
    },
    body: `grant_type=refresh_token&refresh_token=${refreshToken}`,
  })
  if (!res.ok) throw new Error(`Spotify refresh error: ${res.status}`)
  const d = await res.json()
  const tokens = { access_token: d.access_token, refresh_token: d.refresh_token || refreshToken, expires_at: Date.now() + (d.expires_in - 60) * 1000 }
  saveTokens(tokens)
  return tokens.access_token
}

async function getToken() {
  const id  = process.env.SPOTIFY_CLIENT_ID
  const sec = process.env.SPOTIFY_CLIENT_SECRET
  if (!id || !sec) throw new Error('SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET not set in .env')

  const tokens = loadTokens()
  if (!tokens) throw new Error('Spotify not authenticated. Run: node src/tools/spotify.js auth')
  if (Date.now() < tokens.expires_at) return tokens.access_token
  return refreshAccessToken(tokens.refresh_token)
}

// ── One-time OAuth flow ────────────────────────────────────────────────────────

export async function authenticate() {
  const id = process.env.SPOTIFY_CLIENT_ID
  const params = new URLSearchParams({
    client_id:     id,
    response_type: 'code',
    redirect_uri:  REDIRECT_URI,
    scope:         'user-read-private playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public user-library-read',
  })
  const authUrl = `https://accounts.spotify.com/authorize?${params}`
  console.log('\nOpening Spotify login in browser...')
  execSync(`open "${authUrl}"`)

  // Temporary server to catch the callback
  const code = await new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost:3000')
      const code = url.searchParams.get('code')
      const err  = url.searchParams.get('error')
      res.end('<html><body><h2>Junior: Spotify connected ✓ You can close this tab.</h2></body></html>')
      server.close()
      if (err) reject(new Error(`Spotify auth denied: ${err}`))
      else resolve(code)
    })
    server.listen(3000, '127.0.0.1', () => console.log('Waiting for Spotify callback on 127.0.0.1:3000...'))
    setTimeout(() => { server.close(); reject(new Error('Auth timeout (2 min)')) }, 120000)
  })

  // Exchange code for tokens
  const id2  = process.env.SPOTIFY_CLIENT_ID
  const sec  = process.env.SPOTIFY_CLIENT_SECRET
  const res  = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + Buffer.from(`${id2}:${sec}`).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI }),
  })
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`)
  const d = await res.json()
  saveTokens({ access_token: d.access_token, refresh_token: d.refresh_token, expires_at: Date.now() + (d.expires_in - 60) * 1000 })
  console.log('✓ Spotify authenticated and tokens saved.')
}

// ── API helpers ────────────────────────────────────────────────────────────────

async function spotifyGet(path) {
  const token = await getToken()
  const res = await fetch(`https://api.spotify.com/v1${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (res.status === 429) {
    const retry = parseInt(res.headers.get('Retry-After') || '2', 10)
    await new Promise(r => setTimeout(r, retry * 1000))
    return spotifyGet(path)
  }
  if (!res.ok) return null
  return res.json()
}

async function spotifyPost(path, body) {
  const token = await getToken()
  const res = await fetch(`https://api.spotify.com/v1${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 429) {
    const retry = parseInt(res.headers.get('Retry-After') || '2', 10)
    await new Promise(r => setTimeout(r, retry * 1000))
    return spotifyPost(path, body)
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(`Spotify ${path} failed: ${res.status} — ${err.error?.message || ''}`)
  }
  return res.json()
}

// ── iTunes metadata ────────────────────────────────────────────────────────────

async function fetchItunesMetadata(song, artist) {
  try {
    const cleanSong   = song.replace(/\s*\(feat\..+?\)/i, '').replace(/\s*\[.*?\]/g, '').replace(/\s*\(From\s+".*?"\)/i, '').trim()
    const cleanArtist = artist.split(/\s*[&,]\s*|\s+(?:feat|ft)\.?\s+/i)[0].trim()
    const q = encodeURIComponent(`${cleanSong} ${cleanArtist}`)
    const res = await fetch(`https://itunes.apple.com/search?term=${q}&media=music&limit=5`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const data = await res.json()
    // pick best match: exact artist name match preferred
    const results = data.results || []
    const match = results.find(r => r.artistName?.toLowerCase().includes(cleanArtist.toLowerCase())) || results[0]
    if (!match) return null
    return { genre: match.primaryGenreName, trackName: match.trackName, artistName: match.artistName }
  } catch { return null }
}

// ── Genre → mood mapping ───────────────────────────────────────────────────────

function genreToMoods(genre) {
  if (!genre) return []
  const g = genre.toLowerCase()

  // Devotional / spiritual
  if (/devotional|spiritual|kirtan|bhajan|gurbani|sufi/.test(g)) return ['devotional']

  // Dance / electronic → party
  if (/dance|edm|electronic|club|techno|house/.test(g)) return ['party', 'upbeat']

  // Hip-hop / rap
  if (/hip.hop|rap|trap/.test(g)) return ['party', 'upbeat']

  // Bhangra (explicit genre label)
  if (/bhangra/.test(g)) return ['bhangra', 'upbeat']

  // Punjabi Pop → modern, upbeat/party feel
  if (/punjabi pop/.test(g)) return ['upbeat', 'party']

  // Indian Pop / Bollywood → broad, default upbeat
  if (/indian pop|bollywood/.test(g)) return ['upbeat', 'romantic']

  // Punjabi (no "pop") → traditional folk → romantic/chill
  if (/punjabi/.test(g)) return ['romantic', 'chill']

  // Indian Folk / Folk
  if (/folk/.test(g)) return ['romantic', 'chill']

  // Classical
  if (/classical|carnatic|hindustani/.test(g)) return ['chill', 'devotional']

  // Pop (generic)
  if (/\bpop\b/.test(g)) return ['upbeat']

  // R&B / Soul
  if (/r&b|soul/.test(g)) return ['romantic', 'chill']

  // Rock / Alternative
  if (/rock|alternative|indie/.test(g)) return ['upbeat']

  // World / International
  if (/world|international/.test(g)) return ['chill']

  return []
}

// ── Fetch moods for one song ───────────────────────────────────────────────────

export async function getTrackMoods(song, artist) {
  try {
    const itunes = await fetchItunesMetadata(song, artist)
    if (itunes?.genre) {
      const moods = genreToMoods(itunes.genre)
      if (moods.length) {
        return { moods, genre: itunes.genre, source: 'itunes' }
      }
    }
    return null
  } catch {
    return null
  }
}

// ── mood_index.json helpers ────────────────────────────────────────────────────

export function loadMoodIndex() {
  try { return JSON.parse(readFileSync(MOOD_INDEX_FILE, 'utf8')) } catch { return {} }
}

function saveMoodIndex(idx) {
  const tmp = MOOD_INDEX_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(idx, null, 2))
  renameSync(tmp, MOOD_INDEX_FILE)
}

function normKey(s) { return s.toLowerCase().replace(/[^a-z0-9]/g, '') }

export function updateMoodIndex(song, artist, moods, score = 0, extra = {}) {
  const idx = loadMoodIndex()
  const key = normKey(song + artist)

  // Remove from all buckets including _untagged (but not _meta)
  for (const bucket of Object.keys(idx)) {
    if (bucket === '_meta') continue
    if (!Array.isArray(idx[bucket])) continue
    idx[bucket] = idx[bucket].filter(s => normKey(s.song + s.artist) !== key)
  }

  const entry   = { song, artist, score, ...extra }
  const targets = moods.length > 0 ? moods : ['_untagged']
  for (const mood of targets) {
    if (!idx[mood]) idx[mood] = []
    idx[mood].push(entry)
    idx[mood].sort((a, b) => b.score - a.score)
  }

  idx._meta = { last_updated: new Date().toISOString().split('T')[0], total_tagged: countTagged(idx) }
  saveMoodIndex(idx)
}

function countTagged(idx) {
  const seen = new Set()
  for (const [k, arr] of Object.entries(idx)) {
    if (k.startsWith('_')) continue
    for (const s of arr) seen.add(normKey(s.song + s.artist))
  }
  return seen.size
}

// ── LLM-based batch classification (Spotify audio-features was deprecated Nov 2024) ──

export async function classifyWithLLM(songs) {
  const list = songs.map((s, i) => {
    const base = `${i + 1}. "${s.song}" by ${s.artist}`
    const parts = []
    if (s.trackTags?.length)  parts.push(`song tags: ${s.trackTags.join(', ')}`)
    if (s.artistTags?.length) parts.push(`artist genre: ${s.artistTags.join(', ')} (artist's overall style, not this song's mood)`)
    if (s.tags?.length)       parts.push(`tags: ${s.tags.join(', ')}`)
    return parts.length ? `${base} [${parts.join(' | ')}]` : base
  }).join('\n')
  const prompt = `You are a music expert. For each song return moods, language, and style.

Valid moods: romantic, upbeat, party, sad, chill, devotional, bhangra (a song can have multiple)
lang: punjabi | hindi | english | other
style: short 2-word description (e.g. "slow ballad", "party bhangra", "lofi chill", "upbeat pop", "folk romantic", "r&b love", "modern bhangra", "sad ballad")

Reply ONLY with a JSON array. No explanation, no markdown.
Example: [{"i":1,"moods":["romantic"],"lang":"punjabi","style":"slow ballad"}, ...]

Songs:
${list}`

  const res = await fetch(OLLAMA_URL + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODELS.GEMMA,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
      options: { temperature: 0 },
    }),
  })
  if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
  const data = await res.json()
  const text = data.message?.content || ''
  const match = text.match(/\[[\s\S]*\]/)
  if (!match) throw new Error('LLM returned no JSON array')
  return JSON.parse(match[0])  // [{i, moods, lang, style}, ...]
}

// ── One-time migration ─────────────────────────────────────────────────────────

export async function migrateRegistry() {
  let registry
  try { registry = JSON.parse(readFileSync(REGISTRY_FILE, 'utf8')) } catch { registry = [] }

  const idx    = loadMoodIndex()
  const tagged = new Set(
    Object.entries(idx)
      .filter(([k]) => !k.startsWith('_'))
      .flatMap(([, arr]) => arr)
      .map(s => normKey(s.song + s.artist))
  )

  const untagged = registry.filter(s => !tagged.has(normKey(s.song + s.artist)))
  if (!untagged.length) { console.log('All songs already tagged.'); return }

  console.log(`Classifying ${untagged.length} songs via local LLM (batches of 30)...`)

  // Process in batches of 30 to stay within LLM context
  for (let i = 0; i < untagged.length; i += 30) {
    const batch = untagged.slice(i, i + 30)
    process.stdout.write(`Batch ${Math.floor(i/30)+1}: songs ${i+1}–${Math.min(i+30, untagged.length)}...\n`)
    try {
      const results = await classifyWithLLM(batch)
      for (const r of results) {
        const s = batch[r.i - 1]
        if (!s) continue
        const moods = Array.isArray(r.moods) ? r.moods.filter(m => ['romantic','upbeat','party','sad','chill','devotional','bhangra'].includes(m)) : []
        const score = s.total_plays * 2 - (s.total_skips || 0) * 3
        const extra = {}
        if (r.lang)  extra.lang  = r.lang
        if (r.style) extra.style = r.style
        updateMoodIndex(s.song, s.artist, moods, score, extra)
        process.stdout.write(`  ✓ ${s.song} → [${moods.join(', ') || 'untagged'}] ${r.lang ?? ''} "${r.style ?? ''}"\n`)
      }
    } catch (err) {
      console.warn(`  ✗ Batch failed: ${err.message} — marking as untagged`)
      for (const s of batch) {
        updateMoodIndex(s.song, s.artist, [], s.total_plays * 2 - (s.total_skips || 0) * 3)
      }
    }
  }

  console.log(`\nDone.`)
  const final = loadMoodIndex()
  for (const mood of ['romantic', 'upbeat', 'party', 'sad', 'chill', 'devotional', 'bhangra', '_untagged']) {
    if (final[mood]?.length) console.log(`  ${mood}: ${final[mood].length} songs`)
  }
}

// ── Add lang+style to existing entries missing those fields ──────────────────

export async function tagMissingFields() {
  const idx = loadMoodIndex()

  // collect unique songs that are missing lang
  const seen = new Map()
  for (const arr of Object.values(idx)) {
    if (!Array.isArray(arr)) continue
    for (const s of arr) {
      if (s.song && s.artist && !s.lang) {
        seen.set(normKey(s.song + s.artist), s)
      }
    }
  }

  const songs = [...seen.values()]
  if (!songs.length) { console.log('All entries already have lang/style.'); return }
  console.log(`Adding lang+style to ${songs.length} songs...`)

  for (let i = 0; i < songs.length; i += 30) {
    const batch = songs.slice(i, i + 30)
    try {
      const results = await classifyWithLLM(batch)
      for (const r of results) {
        const s = batch[r.i - 1]
        if (!s) continue
        const key = normKey(s.song + s.artist)
        // update the entry in every bucket it appears in
        for (const arr of Object.values(idx)) {
          if (!Array.isArray(arr)) continue
          const entry = arr.find(e => normKey(e.song + e.artist) === key)
          if (entry) {
            if (r.lang)  entry.lang  = r.lang
            if (r.style) entry.style = r.style
          }
        }
        process.stdout.write(`  ✓ "${s.song}" → lang:${r.lang ?? '?'} style:"${r.style ?? '?'}"\n`)
      }
    } catch (err) {
      console.warn(`  ✗ batch failed: ${err.message}`)
    }
    if (i + 30 < songs.length) await new Promise(r => setTimeout(r, 300))
    console.log(`${Math.min(i + 30, songs.length)}/${songs.length} done`)
  }

  saveMoodIndex(idx)
  console.log('\nDone — lang+style fields written to mood_index.json')
}

// ── Spotify catalog search ────────────────────────────────────────────────────

export async function searchSpotifyTracks(query, limit = 20) {
  try {
    const q = encodeURIComponent(query)
    const data = await spotifyGet(`/search?q=${q}&type=track&limit=${Math.min(limit, 50)}`)
    return (data?.tracks?.items || []).map(t => ({
      song: t.name,
      artist: t.artists[0]?.name || '',
      uri: t.uri,
    }))
  } catch { return [] }
}

// Artist-anchored track search: the "artist is CERTAIN, title is garbled" case. Scopes the
// query to the artist's own tracks (Spotify field filter) and returns album art for picker cards.
// PAGED in chunks of 10: this search endpoint empirically returns NOTHING at limit=20/50 for
// field-filtered queries (Spotify quirk) while limit=10 works — so bigger asks page by offset.
export async function searchArtistTracks(artist, residual = '', limit = 10) {
  const q = encodeURIComponent(`${residual} artist:"${artist}"`.trim())
  const out = []
  try {
    for (let offset = 0; offset < Math.min(limit, 30); offset += 10) {
      const data = await spotifyGet(`/search?q=${q}&type=track&limit=10&offset=${offset}`)
      const items = data?.tracks?.items || []
      for (const t of items) {
        out.push({
          song: t.name,
          artist: t.artists[0]?.name || '',
          image: t.album?.images?.[1]?.url || t.album?.images?.[0]?.url || null,
          uri: t.uri,
        })
      }
      if (items.length < 10) break
    }
    return out
  } catch { return out }
}

// ── Spotify playlist creation ─────────────────────────────────────────────────

export async function createSpotifyPlaylist(name, songs) {
  const me = await spotifyGet('/me')
  if (!me?.id) throw new Error('Could not get Spotify user ID — run: node src/tools/spotify.js auth')

  const playlist = await spotifyPost(`/users/${me.id}/playlists`, {
    name,
    description: `Created by Junior — ${new Date().toLocaleDateString()}`,
    public: false,
  })

  // Search for each song's URI in parallel batches of 10
  const BATCH = 10
  const uris = []
  for (let i = 0; i < songs.length; i += BATCH) {
    const batch = songs.slice(i, i + BATCH)
    const batchUris = await Promise.all(batch.map(async s => {
      if (s.uri) return s.uri
      const q = encodeURIComponent(`${(s.song ?? s.name ?? '').slice(0, 60)} ${(s.artist ?? '').slice(0, 40)}`)
      const data = await spotifyGet(`/search?q=${q}&type=track&limit=1`)
      return data?.tracks?.items?.[0]?.uri ?? null
    }))
    uris.push(...batchUris.filter(Boolean))
  }

  if (!uris.length) {
    return `Created empty playlist "${name}" on Spotify — no matching tracks found.`
  }

  // Add tracks in chunks of 100 (Spotify API limit)
  for (let i = 0; i < uris.length; i += 100) {
    await spotifyPost(`/playlists/${playlist.id}/tracks`, { uris: uris.slice(i, i + 100) })
  }

  return `✅ Created "${name}" on Spotify with ${uris.length} of ${songs.length} tracks. Open Spotify → Your Library.`
}

// ── Play a list of songs on Spotify (no permanent playlist) ─────────────────────
// songs: [{song, artist}] — searches for each, queues top matches via Web API

export async function playOnSpotify(songs, shuffle = true) {
  let token
  try { token = await getToken() } catch { return null }

  // Search songs in parallel batches of 5
  const BATCH = 5
  const uris = []
  for (let i = 0; i < songs.length && uris.length < 50; i += BATCH) {
    const batch = songs.slice(i, i + BATCH)
    const results = await Promise.all(batch.map(async s => {
      try {
        const q = encodeURIComponent(`track:${s.song} artist:${s.artist.split(/[,&]/)[0].trim()}`)
        const data = await spotifyGet(`/search?q=${q}&type=track&limit=1`)
        return data?.tracks?.items?.[0]?.uri ?? null
      } catch { return null }
    }))
    uris.push(...results.filter(Boolean))
  }

  if (uris.length === 0) return null

  // Shuffle URIs client-side if requested
  if (shuffle) {
    for (let i = uris.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [uris[i], uris[j]] = [uris[j], uris[i]]
    }
  }

  // Try to start playback on active device
  const playRes = await fetch('https://api.spotify.com/v1/me/player/play', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uris: uris.slice(0, 50) }),
    signal: AbortSignal.timeout(6000),
  })

  if (playRes.status === 404) {
    // No active device — open Spotify, wait, retry once
    const { execSync } = await import('child_process')
    try { execSync(`open -a Spotify`, { timeout: 3000 }) } catch {}
    await new Promise(r => setTimeout(r, 3000))
    const retry = await fetch('https://api.spotify.com/v1/me/player/play', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: uris.slice(0, 50) }),
      signal: AbortSignal.timeout(6000),
    })
    if (!retry.ok && retry.status !== 204) return null
  } else if (!playRes.ok && playRes.status !== 204) {
    return null
  }

  return uris.length
}

// ── Play a specific album on Spotify by artist + album name ──────────────────
export async function playSpotifyAlbum(artistName, albumName) {
  try {
    // Use first artist only (strip collaborators) for better search match
    const primaryArtist = artistName.split(/[&,]/)[0].trim()
    const q = encodeURIComponent(`${albumName} ${primaryArtist}`)
    const data = await spotifyGet(`/search?q=${q}&type=album&limit=5`)
    const album = data?.albums?.items?.[0]
    if (!album) { console.log('[spotify] album not found in search'); return null }
    console.log(`[spotify] found album: "${album.name}" uri=${album.uri}`)

    // Use AppleScript to tell the Spotify app directly — no Web API playback scope needed
    const { execSync } = await import('child_process')
    const tmpPath = `/tmp/junior_sp_${Date.now()}.scpt`
    const { writeFileSync, unlinkSync } = await import('fs')
    writeFileSync(tmpPath, `tell application "Spotify"\n  activate\n  play track "${album.uri}"\nend tell`)
    try {
      execSync(`osascript "${tmpPath}"`, { encoding: 'utf8', timeout: 8000, stdio: 'pipe' })
      console.log(`[spotify] AppleScript play sent for ${album.uri}`)
      return `▶ Playing "${album.name}" by ${album.artists[0]?.name} on Spotify`
    } finally {
      try { unlinkSync(tmpPath) } catch {}
    }
  } catch (e) { console.log(`[spotify] playSpotifyAlbum error: ${e.message}`); return null }
}

// ── CLI entry ─────────────────────────────────────────────────────────────────

if (process.argv[1]?.endsWith('spotify.js')) {
  const cmd = process.argv[2]
  if (cmd === 'auth') {
    await authenticate()
  } else if (cmd === 'migrate') {
    await migrateRegistry()
  } else if (cmd === 'tag-fields') {
    await tagMissingFields()
  } else {
    console.log('Usage: node src/tools/spotify.js auth|migrate|tag-fields')
  }
}
