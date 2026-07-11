import { execSync, spawnSync } from 'child_process'
import { writeFileSync, unlinkSync, readFileSync, renameSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { addMemory } from '../../agent/memory.js'
import { loadMoodIndex, updateMoodIndex, classifyWithLLM, searchSpotifyTracks, createSpotifyPlaylist, playSpotifyAlbum } from './spotifyTools.js'
import { createYTMusicPlaylist } from './ytTools.js'
import { run, runScriptAsync } from '../../utils/osascript.js'
import { MODELS } from '../../constants.js'
import { OLLAMA_URL, FILES } from '../../constants.js'

// LAST-RESORT lane for a bare "play music" when music_profile.json has no defaultMood yet.
// The profile's defaultMood is authoritative — the Mac fallback and the phone read the SAME
// constant from the profile, so there's no upbeat-vs-party divergence between speakers.
const DEFAULT_MOOD = 'party'   // matches the phone's fallback — profile.defaultMood wins when shipped

// iTunes catalog lookups sit on the common "play <song>" path. A bare fetch with no timeout can
// hang the whole turn until the outer 90s HTTP cutoff (and orphan the request). This bounds every
// catalog call to 8s and returns {} on any failure so callers degrade to their empty-result path
// (library fallback) instead of hanging or throwing.
async function jsonFetch(url, ms = 8000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) })
    if (!res.ok) return {}
    return await res.json()
  } catch { return {} }
}

const REGISTRY_FILE = join(homedir(), '.junior', 'song_registry.json')
function loadRegistry() {
  try { return JSON.parse(readFileSync(REGISTRY_FILE, 'utf8')) } catch { return [] }
}
function saveRegistry(reg) {
  const tmp = REGISTRY_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(reg, null, 2))
  renameSync(tmp, REGISTRY_FILE)
}

function normalize(s) {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function editDistance(a, b) {
  const m = a.length, n = b.length
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)])
  for (let j = 0; j <= n; j++) dp[0][j] = j
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1] : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1])
  return dp[m][n]
}

function fuzzyMatchPlaylist(query, playlistNames) {
  const qn = normalize(query)
  if (qn.length < 2) return null
  let best = null, bestScore = 0

  for (const name of playlistNames) {
    const nn = normalize(name)
    if (!nn || nn.length < 2) continue
    let score = 0

    if (nn === qn) {
      score = 1000  // exact always wins
    } else if (nn.length >= 4 && qn.length >= 4) {
      if (nn.includes(qn)) {
        // playlist name contains full query: "Old Punjabi Hits" ⊃ "old punjabi"
        score = 600 + qn.length
      } else if (qn.includes(nn) && nn.length >= Math.ceil(qn.length * 0.8)) {
        // query contains playlist name, but only if playlist name is ≥80% of query length
        // prevents "Punjabi"(7) matching "old punjabi"(10) since 7/10=70% < 80%
        score = 500 + nn.length
      }
    }

    if (score === 0) {
      const shorter = Math.min(qn.length, nn.length)
      const longer  = Math.max(qn.length, nn.length)
      if (shorter >= 4 && longer - shorter <= 3) {
        const dist    = editDistance(qn, nn)
        const maxDist = Math.min(2, Math.floor(shorter * 0.35))
        if (dist <= maxDist) score = 300 - dist * 100
      }
    }

    if (score > bestScore) { bestScore = score; best = name }
  }
  return best  // null if bestScore stayed 0
}

function shuffleLibrary() {
  run(`tell application "Music"\n  set shuffle enabled to true\n  play library playlist 1\nend tell`, 8000)
  return 'Shuffling your library'
}

async function playMusic({ query, isPlaylist = false, action = null, steer = null, target = null }) {
  // Steering verbs ("more new stuff", "kuch naya", "stick to my favorites", "something sad")
  // arrive as action:'steer' — they tune the LIVE queue, never start a fresh song search.
  if (action === 'steer' || steer) return await steerMusic(steer || {})
  // Explicit "on mac" pins the thin Mac fallback; anything else prefers the phone queue brain.
  const preferPhone = target !== 'mac'
  // detect playlist intent from original query (handles typos like "palylist", "playist")
  const PLAYLIST_TYPOS = /\bplay\s*l[iy]st\b|\bpal[yi]li?st\b|\bpla[yi]list\b|\bplaylist\b/i
  const wantsPlaylist = isPlaylist || PLAYLIST_TYPOS.test(query)
  const q = (query
    .replace(/'s\b/gi, '')   // strip possessives before removing quotes: "cheema y's" → "cheema y"
    .replace(/['"\\`]/g, '')
    .trim()
    .replace(/^play\s+/i, '') // strip leading "play " verb so "play music" → "music", "play diljit" → "diljit"
    .replace(/\s+(?:music|play\s*l[iy]st|pal[yi]li?st|pla[yi]list|playlist|songs?|tracks?)\s*$/i, '')
    .replace(/^(my|the)\s+/i, '')
    .trim()) || query.replace(/['"\\`]/g, '').replace(/^play\s+/i, '').trim()

  const isGeneric    = /^(music|songs?|tracks?|something|anything|some|a song|play)?$/.test(q.toLowerCase())
  const isNewRelease = /\b(new|latest|recent|fresh)\b/i.test(q)

  if (isGeneric)    return await playPersonalizedQueue({ preferPhone })
  if (isNewRelease) {
    const artist = q.replace(/\b(new|latest|recent|fresh|songs?|tracks?|music|albums?)\b/gi, '').trim()
    return await playNewReleases(artist || null)
  }

  // Fuzzy playlist match in Node.js — catches voice transcription errors like "shabbat" → "Shabad"
  try {
    const rawNames = execSync(
      `osascript -e 'tell application "Music" to return name of every user playlist'`,
      { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }
    ).trim()
    // AppleScript returns comma-separated list: "Shabad, Junior Queue, My Favs, ..."
    const playlistNames = rawNames.split(/,\s*/).map(s => s.trim()).filter(Boolean)
    const match = fuzzyMatchPlaylist(q, playlistNames)
    if (match) {
      // Junior Queue is always regenerated fresh — never play the stale cached version
      if (match === 'Junior Queue') return await playPersonalizedQueue({ preferPhone })
      const safeName = match.replace(/"/g, '\\"')
      execSync(
        `osascript -e 'tell application "Music" to play (first user playlist whose name is "${safeName}")'`,
        { encoding: 'utf8', timeout: 10000, stdio: 'pipe' }
      )
      return `Playing playlist: ${match}`
    }
    // Playlist explicitly requested but no match found — bail out with clear error
    if (wantsPlaylist) return `Couldn't find a playlist named "${q}" in your library.`
  } catch {
    if (wantsPlaylist) return `Couldn't find a playlist named "${q}" in your library.`
  }

  // Catalog-first: resolve the exact song identity before running the library AppleScript.
  // Prevents library from matching wrong songs on partial/phonetic queries.
  // Artist queries ("play diljit") skip this and fall through to the library artist-queue
  // path, which is correct and preferred (plays all their songs from library).
  if (!wantsPlaylist) {
    const catalogSong = await lookupCatalogSong(q)
    if (catalogSong) {
      const qNorm      = q.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim()
      const titleNorm  = catalogSong.title.toLowerCase().replace(/[^a-z0-9\s]/g, '')
      const artistNorm = catalogSong.artist.toLowerCase().replace(/[^a-z0-9\s]/g, '')
      // Artist query: query text aligns with the artist name, not the song title.
      const isArtistQuery = (artistNorm.includes(qNorm) || qNorm.includes(artistNorm))
                          && !titleNorm.includes(qNorm)
      if (!isArtistQuery) {
        console.log(`[music] catalog-first: "${catalogSong.title}" by ${catalogSong.artist}`)
        const libResult = tryLibraryExactPlay(catalogSong.title, catalogSong.artist)
        if (libResult) return libResult
        return await streamFromCatalog(catalogSong)
      }
      console.log(`[music] catalog-first: artist query "${q}" → library artist queue`)
    }
  }

  const script = `
set lib to missing value
repeat 8 times
  try
    with timeout of 2 seconds
      tell application "Music" to set lib to library playlist 1
    end timeout
    exit repeat
  end try
  delay 0.5
end repeat
if lib is missing value then error "Music library not ready after 4s"
tell application "Music"
  set q to "${q}"

  -- 1. Playlist name match
  try
    repeat with pl in (every user playlist)
      if (name of pl) contains q then
        play pl
        return "Playing playlist: " & (name of pl)
      end if
    end repeat
  end try

  -- 2. General search — Music.app searches all fields
  set allTracks to search lib for q
  if (count of allTracks) = 0 then
    return "NO_LOCAL_RESULTS"
  end if

  -- Classify results: artist > album > song name (index-based to avoid shared track ref errors)
  set nAll to count of allTracks
  set artistIndices to {}
  set albumIndices to {}
  repeat with i from 1 to nAll
    set t to item i of allTracks
    set tArtist to artist of t
    set tAlbum to album of t
    if tArtist contains q or q contains tArtist then
      set end of artistIndices to i
    else if tAlbum contains q or q contains tAlbum then
      set end of albumIndices to i
    end if
  end repeat

  -- 3. Artist match → Junior Queue + shuffle
  if (count of artistIndices) > 0 then
    set theArtist to artist of (item (item 1 of artistIndices) of allTracks)
    try
      delete (first user playlist whose name is "Junior Queue")
    end try
    set tmpPL to (make new user playlist with properties {name:"Junior Queue"})
    set addIdx to 0
    repeat with i in artistIndices
      if addIdx >= 150 then exit repeat
      try
        duplicate (item i of allTracks) to tmpPL
        set addIdx to addIdx + 1
      end try
    end repeat
    set shuffle enabled to true
    play tmpPL
    return "Shuffling " & addIdx & " tracks by " & theArtist
  end if

  -- 4. Album match → Junior Queue in order
  if (count of albumIndices) > 0 then
    set theAlbum to album of (item (item 1 of albumIndices) of allTracks)
    try
      delete (first user playlist whose name is "Junior Queue")
    end try
    set tmpPL to (make new user playlist with properties {name:"Junior Queue"})
    repeat with i in albumIndices
      try
        duplicate (item i of allTracks) to tmpPL
      end try
    end repeat
    set shuffle enabled to false
    play tmpPL
    return "Playing album: " & theAlbum & " (" & (count of albumIndices) & " tracks)"
  end if

  -- 5. Song name / other match — play top result
  set t to first item of allTracks
  play t
  return "Playing: " & (name of t) & " by " & (artist of t)
end tell
`
  const tmpPath = `/tmp/junior_play_${Date.now()}.scpt`
  try {
    writeFileSync(tmpPath, script)
    const result = await runScriptAsync(tmpPath, 25000)
    if (result === 'NO_LOCAL_RESULTS') {
      const { getMusicContext, getTopArtists } = await import('../../tools/musicContext.js')
      const { timeOfDay } = getMusicContext()
      const seeds = getTopArtists(timeOfDay, 3)
      return await playMusicFromCatalog(q, seeds)
    }
    return result
  } finally {
    try { unlinkSync(tmpPath) } catch {}
  }
}

// Read all toolbar buttons in the Music window — returns [{index, desc}]
// Junior uses this to understand what actions are available on the current page.
function getMusicToolbarButtons() {
  try {
    const raw = run(`
      tell application "System Events"
        tell process "Music"
          set frontmost to true
          set tb to toolbar 1 of window "Music"
          set cnt to count of UI elements of tb
          set result to ""
          repeat with i from 1 to cnt
            set e to UI element i of tb
            set d to ""
            try
              set d to description of e
            end try
            set result to result & i & ":" & d & "|"
          end repeat
          return result
        end tell
      end tell
    `).trim()
    return raw.split('|').filter(Boolean).map(s => {
      const [idx, ...rest] = s.split(':')
      return { index: parseInt(idx), desc: rest.join(':') }
    })
  } catch {
    return []
  }
}

// Click a toolbar button by its description name (case-insensitive).
// Returns true if found and clicked, false if button not present.
function clickMusicToolbarButton(name) {
  const buttons = getMusicToolbarButtons()
  const btn = buttons.find(b => b.desc.toLowerCase() === name.toLowerCase())
  if (!btn) {
    console.log(`[music] toolbar button "${name}" not found. Available: ${buttons.map(b => b.desc).join(', ')}`)
    return false
  }
  try {
    run(`
      tell application "System Events"
        tell process "Music"
          click UI element ${btn.index} of toolbar 1 of window "Music"
        end tell
      end tell
    `)
    return true
  } catch (e) {
    console.log(`[music] click toolbar button "${name}" failed: ${e.message}`)
    return false
  }
}

// Navigate to a catalog page and return what buttons are available.
// Used to detect: "Add to Library" (not in library), "Download" (in library, not downloaded),
// nothing found = song not in Apple Music catalog for this region.
async function navigateToMusicCatalog(trackId, albumId, waitMs = 3500) {
  const url = `music://music.apple.com/in/album/${albumId}?i=${trackId}`
  execSync(`open "${url}"`)
  await new Promise(r => setTimeout(r, waitMs))
  run(`tell application "Music" to activate`)
  await new Promise(r => setTimeout(r, 600))
  const buttons = getMusicToolbarButtons()
  console.log(`[music] catalog page buttons: ${buttons.map(b => b.desc).join(', ') || 'none (page load failed)'}`)
  return buttons
}

// Add a catalog track to library. Junior reads toolbar, clicks the right button.
async function addCatalogTrackToLibrary(trackName, artistName, trackId, albumId) {
  try {
    const buttons = await navigateToMusicCatalog(trackId, albumId)

    if (buttons.length === 0) {
      console.log(`[music] "${trackName}" not available in Apple Music catalog (no toolbar buttons loaded)`)
      return false
    }

    const hasAddToLib  = buttons.some(b => b.desc === 'Add to Library')
    const hasDownload  = buttons.some(b => b.desc === 'Download')
    const isInLibrary  = hasDownload || buttons.some(b => b.desc === 'Added')

    if (hasAddToLib) {
      console.log(`[music] Adding "${trackName}" to library...`)
      clickMusicToolbarButton('Add to Library')
      await new Promise(r => setTimeout(r, 5000))  // wait for iCloud sync
    } else if (isInLibrary) {
      console.log(`[music] "${trackName}" already in library`)
    } else {
      console.log(`[music] Unknown toolbar state for "${trackName}": ${buttons.map(b => b.desc).join(', ')}`)
      return false
    }

    // Verify track is now findable in library
    const cleanName   = trackName.replace(/['"\\]/g, '').trim()
    const cleanArtist = artistName.split(/[&,]/)[0].trim().replace(/['"\\]/g, '').trim()
    const found = run(`
      tell application "Music"
        set lib to first library playlist
        set r to search lib for "${cleanName}"
        repeat with t in r
          if artist of t contains "${cleanArtist}" then return "YES"
        end repeat
        return "NO"
      end tell
    `).trim()
    return found === 'YES'
  } catch (e) {
    console.log(`[music] addCatalogTrackToLibrary failed for "${trackName}": ${e.message}`)
    return false
  }
}

// Download a song to device. Junior navigates, reads toolbar, clicks Download.
// query can be "Song Name" or "Song Name Artist" — looks up IDs via iTunes API.
async function downloadSong(query, artistName = '', trackId = null, albumId = null) {
  const searchQuery = artistName ? `${query} ${artistName}`.trim() : query
  // If no IDs provided, look them up via iTunes API
  if (!trackId || !albumId) {
    try {
      const url = `https://itunes.apple.com/search?term=${encodeURIComponent(searchQuery)}&entity=song&limit=5&country=in&media=music`
      const data = await jsonFetch(url)
      const match = (data.results || [])[0]
      if (!match) return `Could not find "${searchQuery}" in Apple Music catalog.`
      trackId  = match.trackId
      albumId  = match.collectionId
      query    = match.trackName  // use the canonical track name for messages
    } catch (e) {
      return `iTunes lookup failed: ${e.message}`
    }
  }

  try {
    const buttons = await navigateToMusicCatalog(trackId, albumId)

    if (buttons.length === 0) return `"${query}" not found in Apple Music catalog.`

    const hasDownload  = buttons.some(b => b.desc === 'Download')
    const hasAddToLib  = buttons.some(b => b.desc === 'Add to Library')

    if (hasAddToLib) {
      // Add to library first, then download
      console.log(`[music] "${query}" not in library — adding first`)
      clickMusicToolbarButton('Add to Library')
      await new Promise(r => setTimeout(r, 5000))
      // Re-read toolbar — should now show Download
      const newButtons = getMusicToolbarButtons()
      if (newButtons.some(b => b.desc === 'Download')) {
        clickMusicToolbarButton('Download')
        return `⬇ Downloading "${query}" to your device.`
      }
    } else if (hasDownload) {
      clickMusicToolbarButton('Download')
      return `⬇ Downloading "${query}" to your device.`
    }

    return `"${query}" is already downloaded or not available for download.`
  } catch (e) {
    return `Download failed for "${query}": ${e.message}`
  }
}

// Suggest songs to download based on play count in registry (frequently played, not yet downloaded).
async function suggestDownloads(limit = 5) {
  const { readFileSync } = await import('fs')
  const { homedir } = await import('os')
  const { join } = await import('path')

  let registry = []
  try {
    registry = JSON.parse(readFileSync(join(homedir(), '.junior', 'song_registry.json'), 'utf8'))
  } catch { return 'Could not read song registry.' }

  // Aggregate play counts
  const counts = {}
  for (const play of registry) {
    const key = `${play.song}|||${play.artist}`
    counts[key] = (counts[key] || 0) + 1
  }

  const topSongs = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, count]) => {
      const [song, artist] = key.split('|||')
      return { song, artist, count }
    })

  if (!topSongs.length) return 'No listening history found yet.'

  const lines = topSongs.map((s, i) => `${i + 1}. "${s.song}" by ${s.artist} — played ${s.count}x`)
  return `Your most-played songs (worth downloading):\n${lines.join('\n')}\n\nSay "download [song name]" to download any of these.`
}

// Build or extend the Junior Queue playlist with library tracks.
// Returns { added, notFound } counts.
function appendToJuniorQueue(songs, replace = false) {
  const asList = songs.map(s => `{"${s.name.replace(/['"\\]/g,'').trim()}", "${s.artist.replace(/['"\\]/g,'').trim()}"}`).join(', ')
  const script = `
tell application "Music"
  set lib to first library playlist
  set songData to {${asList}}
  set found to {}
  repeat with pair in songData
    set tName to item 1 of pair
    set tArtist to item 2 of pair
    try
      set results to search lib for tName
      repeat with t in results
        if (artist of t) contains tArtist or tArtist contains (artist of t) then
          set end of found to t
          exit repeat
        end if
      end repeat
    end try
    if (count of found) >= 50 then exit repeat
  end repeat
  if (count of found) = 0 then return "0"
  ${replace ? `try\n    delete (first user playlist whose name is "Junior Queue")\n  end try` : ''}
  set jq to missing value
  try
    set jq to first user playlist whose name is "Junior Queue"
  end try
  if jq is missing value then
    set jq to (make new user playlist with properties {name:"Junior Queue"})
  end if
  repeat with t in found
    duplicate t to jq
  end repeat
  return count of found
end tell`
  try {
    return parseInt(run(script).trim()) || 0
  } catch {
    return 0
  }
}

// Queue builder: match catalog search results against local library and play what's there.
// Removed: (1) per-song AppleScript library-check loop — was 20 sequential calls blocking return.
// Removed: (2) fire-and-forget catalog-add background task — kept Mac busy after music started.
// ── Catalog-first helpers ──────────────────────────────────────────────────────

async function lookupCatalogSong(query) {
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=5&country=in&media=music`
    const data = await jsonFetch(url)
    const r = (data.results || [])[0]
    if (!r || !r.trackId) return null
    return {
      title:   (r.trackName  || '').replace(/['"\\]/g, '').trim(),
      artist:  (r.artistName || '').replace(/['"\\]/g, '').trim(),
      trackId: r.trackId,
      albumId: r.collectionId,
    }
  } catch { return null }
}

// Searches local library for exact title+artist and plays if found.
// Returns the play result string, or null if not in library.
function tryLibraryExactPlay(title, artist) {
  const safeTitle  = title.replace(/['"\\]/g, '')
  const safeArtist = artist.split(/[,&]/)[0].trim().replace(/['"\\]/g, '')
  const script = `
tell application "Music"
  set lib to first library playlist
  set r to search lib for "${safeTitle}"
  repeat with t in r
    set tn to (name of t)
    set ta to (artist of t)
    if ((ta contains "${safeArtist}") or ("${safeArtist}" contains ta)) and ((tn contains "${safeTitle}") or ("${safeTitle}" contains tn)) then
      play t
      return "Playing: " & tn & " by " & ta
    end if
  end repeat
  return "NOT_FOUND"
end tell`
  try {
    const result = run(script, 8000).trim()
    return (result && result !== 'NOT_FOUND') ? result : null
  } catch { return null }
}

// Opens a catalog track URL in Music.app and triggers streaming.
async function streamFromCatalog({ title, artist, trackId, albumId }) {
  const musicUrl = `music://music.apple.com/in/album/${albumId}?i=${trackId}`
  try {
    execSync(`open "${musicUrl}"`)
    await new Promise(r => setTimeout(r, 2800))
    run(`tell application "Music" to activate`)
    await new Promise(r => setTimeout(r, 400))
    // Space key starts playback while Music.app has focus on the catalog track page
    run(`tell application "System Events" to tell process "Music" to key code 49`)
  } catch (e) {
    console.log(`[music] streamFromCatalog: ${e.message}`)
  }
  return `▶ Streaming "${title}" by ${artist} from Apple Music catalog`
}

// ─────────────────────────────────────────────────────────────────────────────

async function playMusicFromCatalogWithList(songs, label) {
  const safeLabel = label.replace(/['"\\]/g, '')
  const libCount = appendToJuniorQueue(songs, true)
  console.log(`[music] Library match: ${libCount}/${songs.length} for "${label}"`)

  if (libCount === 0) return `Couldn't find "${safeLabel}" in your library.`

  try {
    run(`
      tell application "Music"
        set shuffle enabled to true
        play (first user playlist whose name is "Junior Queue")
      end tell
    `)
    return `▶ Playing ${libCount} "${safeLabel}" tracks`
  } catch (e) {
    console.log(`[music] play Junior Queue failed: ${e.message}`)
    return `Found ${libCount} tracks for "${safeLabel}" but couldn't start playback.`
  }
}

async function playMusicFromCatalog(query, artistSeeds = []) {
  let songs = []
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=30&country=in&media=music`
    const data = await jsonFetch(url)
    const all = (data.results || [])
      .map(r => ({
        name:     (r.trackName  || '').replace(/['"\\]/g, '').trim(),
        artist:   (r.artistName || '').replace(/['"\\]/g, '').trim(),
        trackId:  r.trackId    || null,
        albumId:  r.collectionId || null,
      }))
      .filter(s => s.name && s.trackId)
    if (artistSeeds.length > 0) {
      const seedSet = new Set(artistSeeds.map(a => a.toLowerCase()))
      songs = [
        ...all.filter(s => seedSet.has(s.artist.toLowerCase())),
        ...all.filter(s => !seedSet.has(s.artist.toLowerCase())),
      ]
    } else {
      songs = all
    }
  } catch { return `No music found for: ${query}` }

  if (!songs.length) return `No music found for: ${query}`
  return await playMusicFromCatalogWithList(songs, query)
}

// ── Profile-backed thin Mac fallback ─────────────────────────────────────────
// The PHONE owns the real queue brain (tiers, energy ramp, discovery knob). The Mac speaker is a
// THIN fallback with NO separate scoring logic: it reads the profile the phone reads
// (music_profile.json → defaultMood + moodSongs) and plays that one lane from the library.

function readMusicProfile() {
  try { return JSON.parse(readFileSync(FILES.MUSIC_PROFILE, 'utf8')) } catch { return {} }
}

// Preferred phone for playback, only if it's actually reachable (same 30-min TTL musicRouter uses).
const PHONE_REACHABLE_TTL_MS = 1800_000
async function preferredReachablePhone() {
  try {
    const { resolveDeviceId } = await import('./deviceCommands.js')
    const { getDevice } = await import('./deviceRegistry.js')
    const id = resolveDeviceId('phone')
    const d = getDevice(id)
    if (!d?.reachable || !d.lastSeen) return null
    if (Date.now() - new Date(d.lastSeen).getTime() > PHONE_REACHABLE_TTL_MS) return null
    return id
  } catch { return null }
}

// Play ONE mood lane from music_profile.json on the Mac speakers. mood=null → the profile's
// defaultMood (DEFAULT_MOOD only if the profile hasn't shipped one yet).
async function playProfileLane(mood = null) {
  const profile = readMusicProfile()
  const lane = mood || profile.defaultMood || DEFAULT_MOOD
  const laneSongs = profile.moodSongs?.[lane] ?? []
  if (laneSongs.length >= 3) {
    const libCount = appendToJuniorQueue(laneSongs.map(s => ({ name: s.song, artist: s.artist })), true)
    if (libCount >= 3) {
      try {
        run(`tell application "Music"\n  set shuffle enabled to true\n  play (first user playlist whose name is "Junior Queue")\nend tell`, 10000)
        console.log(`[music] profile lane "${lane}": ${libCount} tracks (thin Mac fallback)`)
        return `Playing ${libCount} ${lane} tracks from your library`
      } catch (e) { console.log(`[music] ${lane} lane play failed: ${e.message}`) }
    } else {
      console.log(`[music] ${lane} lane sparse in library (${libCount}) — shuffling library`)
    }
  } else {
    console.log(`[music] profile lane "${lane}" missing/sparse (${laneSongs.length}) — shuffling library`)
  }
  return shuffleLibrary()
}

async function playPersonalizedQueue({ preferPhone = true } = {}) {
  // Phone-first: a bare "play music" belongs on the phone's queue brain whenever a phone is
  // reachable. The Mac speaker path below runs ONLY when no phone is reachable (or the user
  // explicitly said "on mac" → preferPhone=false).
  if (preferPhone) {
    const phoneId = await preferredReachablePhone()
    if (phoneId) {
      const { enqueueDeviceCommand } = await import('./deviceCommands.js')
      enqueueDeviceCommand(phoneId, 'play_taste', 'music')
      console.log(`[music] bare play → play_taste on ${phoneId} (phone owns the queue brain)`)
      return `📱 Starting your mix on your phone…`
    }
  }
  return await playProfileLane(null)
}

async function playSpotify(query) {
  // generic "play music" → just resume/activate Spotify
  const isGeneric = !query || /^(music|spotify|something|anything)$/i.test(query.trim())
  if (isGeneric) {
    run(`tell application "Spotify"\n  activate\n  play\nend tell`, 5000)
    return '▶ Playing on Spotify'
  }

  // specific query → search for URI, PLAY it, and VERIFY before claiming success.
  // The old `open "spotify:track:..."` only NAVIGATED to the track (no playback) and returned
  // "▶ Playing" unverified — Junior claimed a song was on while Spotify sat paused on the old one.
  try {
    const { searchSpotifyTracks } = await import('./spotifyTools.js')
    const tracks = await searchSpotifyTracks(query, 1)
    const uri = tracks?.[0]?.uri
    if (uri) {
      const safeUri = uri.replace(/['"]/g, '')
      const t = tracks[0]
      // async exec with hard timeout — the historical execSync hang can't block the turn
      const { exec } = await import('child_process')
      const osa = (s, ms) => new Promise(resolve => exec(`osascript -e '${s.replace(/'/g, "'\\''")}'`, { timeout: ms }, (err, out) => resolve(err ? null : String(out).trim())))
      await osa(`tell application "Spotify" to play track "${safeUri}"`, 10000)
      // verify: right track AND actually playing (poll up to ~3s — Spotify needs a beat to start)
      for (let i = 0; i < 4; i++) {
        await new Promise(r => setTimeout(r, 800))
        const cur = await osa(`tell application "Spotify" to (id of current track) & "|" & (player state as text)`, 4000)
        if (cur) {
          const [curId, state] = cur.split('|')
          if (curId.trim() === safeUri && state.trim() === 'playing')
            return `▶ Playing "${t.song}" by ${t.artist} on Spotify`
        }
      }
      // navigate + nudge as fallback, then report HONESTLY
      execSync(`open "${safeUri}"`, { timeout: 3000 })
      await new Promise(r => setTimeout(r, 1500))
      await osa(`tell application "Spotify" to play`, 4000)
      await new Promise(r => setTimeout(r, 1200))
      const cur = await osa(`tell application "Spotify" to (id of current track) & "|" & (player state as text)`, 4000)
      if (cur) {
        const [curId, state] = cur.split('|')
        if (curId.trim() === safeUri && state.trim() === 'playing')
          return `▶ Playing "${t.song}" by ${t.artist} on Spotify`
      }
      return `Opened "${t.song}" in Spotify but couldn't confirm it's playing — hit play if it isn't.`
    }
  } catch {}

  // fallback: open Spotify and let the user pick
  run(`tell application "Spotify"\n  activate\nend tell`, 5000)
  return `Opened Spotify — couldn't find "${query}" automatically.`
}

async function playNewReleases(artistQuery) {
  const { getMusicContext, getTopArtists } = await import('../../tools/musicContext.js')
  const { timeOfDay } = getMusicContext()

  const searchTerms = artistQuery ? [artistQuery] : getTopArtists(timeOfDay, 3)
  if (!searchTerms.length) return `No artist found — try "play new Diljit songs".`

  const artist = searchTerms[0]

  try {
    // Find the latest album via iTunes API
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&entity=album&limit=10&country=in&media=music`
    const albumData = await jsonFetch(itunesUrl)
    const artistLower = artist.toLowerCase()
    const artistFirst = artistLower.split(' ')[0]
    const albums = (albumData.results || [])
      .filter(r => r.wrapperType === 'collection' && r.collectionType !== 'Single' && r.artistName?.toLowerCase().includes(artistFirst))
      .sort((a, b) => {
        // Primary artist albums rank higher than features/compilations
        const aMain = a.artistName?.toLowerCase().startsWith(artistFirst) ? 1 : 0
        const bMain = b.artistName?.toLowerCase().startsWith(artistFirst) ? 1 : 0
        if (bMain !== aMain) return bMain - aMain
        return new Date(b.releaseDate) - new Date(a.releaseDate)
      })
    console.log(`[music] latest album search: ${albums.length} results for "${artist}" → ${albums[0]?.collectionName ?? 'none'}`)

    if (albums.length > 0) {
      const latest = albums[0]
      const albumName = latest.collectionName.replace(/['"\\]/g, '').trim()
      const artistName = latest.artistName.replace(/['"\\]/g, '').trim()
      const albumId = latest.collectionId

      // Fetch the full track list for this album (with trackId + albumId for catalog add)
      try {
        const tracksUrl = `https://itunes.apple.com/lookup?id=${albumId}&entity=song`
        const tracksData = await jsonFetch(tracksUrl)
        const albumSongs = (tracksData.results || [])
          .filter(r => r.wrapperType === 'track')
          .map(r => ({
            name:    (r.trackName  || '').replace(/['"\\]/g, '').trim(),
            artist:  (r.artistName || '').replace(/['"\\]/g, '').trim(),
            trackId: r.trackId,
            albumId: r.collectionId,
          }))
          .filter(s => s.name && s.trackId)
        if (albumSongs.length > 0) {
          console.log(`[music] Album "${albumName}" has ${albumSongs.length} tracks — building queue`)
          return await playMusicFromCatalogWithList(albumSongs, `${albumName} by ${artistName}`)
        }
      } catch (e) {
        console.log(`[music] Album track fetch failed: ${e.message}`)
      }
    }
  } catch (e) {
    console.log(`[music] album lookup failed: ${e.message}`)
  }

  // Fallback: recent individual songs from last 6 months
  try {
    const cutoff = new Date()
    cutoff.setMonth(cutoff.getMonth() - 6)
    let songs = []
    try {
      const url = `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&entity=song&limit=20&country=in&media=music`
      const data = await jsonFetch(url)
      songs = (data.results || [])
        .filter(r => r.releaseDate && new Date(r.releaseDate) >= cutoff)
        .map(r => ({
          name:    (r.trackName  || '').replace(/['"\\]/g, '').trim(),
          artist:  (r.artistName || '').replace(/['"\\]/g, '').trim(),
          trackId: r.trackId || null,
          albumId: r.collectionId || null,
        }))
        .filter(s => s.name && s.trackId)
    } catch {}

    if (!songs.length) return await playMusicFromCatalog(artist)
    return await playMusicFromCatalogWithList(songs, `new ${artist} releases`)
  } catch (e) {
    console.log(`[music] fallback failed: ${e.message}`)
    return await playPersonalizedQueue()
  }
}

// ── Live radio steering (Manvir's steering verbs) ────────────────────────────
// "more new stuff / kuch naya" → {discoveryDelta:+0.25} · "stick to my favorites" → {discovery:0}
// "more like this / aisa hor"  → {seedArtist:<current>}  · "something sad / party wale" → {mood}.
// The phone owns the queue brain, so a steer rides the SAME channel play/play_taste use:
// SSE push when the app is connected, device command queue otherwise — as action 'steer' with
// the payload (JSON in `query` on the queue path). Mac-speaker playback gets a minimal local
// interpretation only (thin fallback, no separate scoring brain).

// Direct Music.app read for when the nowplaying watcher state is stale.
function macCurrentArtist() {
  try {
    const trackInfo = run(
      `tell application "Music"\n` +
      `  if player state is not stopped then\n` +
      `    return (artist of current track) & "|||" & (name of current track)\n` +
      `  end if\n` +
      `  return "NOTHING"\n` +
      `end tell`
    )
    if (!trackInfo || trackInfo === 'NOTHING') return null
    return trackInfo.split('|||')[0]?.trim() || null
  } catch { return null }
}

// Short, persona-neutral acks — the persona renderer adds register/language downstream.
function steerAck(payload) {
  if (payload.discovery === 0)     return 'Sticking to your favorites.'
  if (payload.discoveryDelta > 0)  return 'Mixing in more new music.'
  if (payload.discoveryDelta < 0)  return 'Easing off the new stuff.'
  if (payload.seedArtist)          return `More like ${payload.seedArtist}.`
  if (payload.mood)                return `Shifting the vibe to ${payload.mood}.`
  return 'Tuned.'
}

async function steerMusic(steer = {}) {
  let music = {}
  try {
    const { getState } = await import('../../state/currentState.js')
    music = getState()?.music ?? {}
  } catch {}
  const fresh = music.updatedAt && (Date.now() - new Date(music.updatedAt).getTime()) < 30 * 60_000
  // Phone sources look like "apple_music:iphone_x"; Mac sources are bare ("apple_music", "spotify").
  const phoneId = String(music.source || '').match(/^apple_music:(\S+)$/)?.[1] || null

  const payload = { ...steer }
  // seed "more like this" from what's actually on right now
  if ('seedArtist' in payload && !payload.seedArtist)
    payload.seedArtist = (music.artist || '').trim() || null
  // bare "change the vibe" (mood:null) → pick a different lane than the current one, deterministically
  if ('mood' in payload && !payload.mood) {
    const lanes = Object.keys(readMusicProfile().moodSongs ?? {})
    payload.mood = lanes.find(l => l !== music.currentMood) || 'chill'
  }

  // A phone is the active player (playing, or paused mid-queue) → steer THAT phone via the
  // SAME channel play_taste uses: the reliable device command queue (+ instant SSE nudge inside
  // enqueueDeviceCommand). Deliberately NOT a raw SSE event push — that path proved unreliable
  // for play_list, and the queue works from any process (scheduler included).
  if (phoneId && fresh && (music.playing || music.title)) {
    if ('seedArtist' in payload && !payload.seedArtist) return 'Could not identify the current track.'
    const { enqueueDeviceCommand } = await import('./deviceCommands.js')
    enqueueDeviceCommand(phoneId, 'steer', JSON.stringify(payload))
    console.log(`[music] steer → queued ${JSON.stringify(payload)} → ${phoneId}`)
    return steerAck(payload)
  }

  // Mac speakers are the active MUSIC player → minimal local moves (thin fallback, no queue
  // brain). Only real Mac music sources count — a playing web video (youtube_music/nowplaying)
  // must never get hijacked into a Music.app queue by a steering verb.
  const macActive = fresh && music.playing && !phoneId
                    && ['apple_music', 'spotify'].includes(String(music.source || ''))
  if (macActive) {
    if ('seedArtist' in payload) {
      const artist = payload.seedArtist || macCurrentArtist()
      if (!artist) return 'Could not identify the current track.'
      return await playMusicFromCatalog(artist)
    }
    if (payload.mood)             return await playProfileLane(payload.mood)
    if (payload.discoveryDelta > 0) return await playNewReleases(null)
    return await playProfileLane(null)   // favorites / discovery:0 → the default profile lane
  }

  // Nothing playing. A mood steer is still an explicit "put this vibe on" — start it.
  // Everything else has nothing to steer.
  if (payload.mood) {
    const phone = await preferredReachablePhone()
    if (phone) {
      const { enqueueDeviceCommand } = await import('./deviceCommands.js')
      enqueueDeviceCommand(phone, 'play_taste', `${payload.mood} music`)
      return `📱 Starting a ${payload.mood} mix on your phone…`
    }
    return await playProfileLane(payload.mood)
  }
  if ('seedArtist' in payload) {
    // watcher state may be stale while Music.app is actually playing — ask it directly
    const artist = macCurrentArtist()
    if (artist) return await playMusicFromCatalog(artist)
  }
  return `Nothing's playing right now — say "play music" and I'll start a mix.`
}

async function playMoreLikeThis() {
  // Steer-first: when a phone is the active player, its queue brain handles "more like this"
  // (seed = current artist). Mac-speaker playback gets the minimal local version inside
  // steerMusic (current artist → library/catalog queue).
  return await steerMusic({ seedArtist: null })
}
async function setAudioOutput({ deviceName }) {
  // requires: brew install switchaudio-osx
  try {
    // list available devices and fuzzy match
    const devices = execSync('SwitchAudioSource -a -t output', { encoding: 'utf8' })
      .split('\n').map(d => d.trim()).filter(Boolean)
    const lower = deviceName.toLowerCase()
    const match = devices.find(d => d.toLowerCase().includes(lower))
    if (!match) {
      return `Device "${deviceName}" not found. Available outputs:\n${devices.join('\n')}`
    }
    execSync(`SwitchAudioSource -s "${match.replace(/"/g, '\\"')}"`, { encoding: 'utf8' })
    return `🔊 Audio output switched to: ${match}`
  } catch (err) {
    if (err.message.includes('not found') || err.message.includes('No such file')) {
      return 'SwitchAudioSource not installed. Run: brew install switchaudio-osx'
    }
    throw err
  }
}

async function listAudioOutputs() {
  try {
    const devices = execSync('SwitchAudioSource -a -t output', { encoding: 'utf8' }).trim()
    return `Available audio outputs:\n${devices}`
  } catch {
    return 'SwitchAudioSource not installed. Run: brew install switchaudio-osx'
  }
}

async function controlMusic({ action }) {
  const a = action.toLowerCase()

  // Autofill = Junior's radio (the phone's queue top-up). The feature lives on the PHONE; the
  // wire contract there is the legacy inverse pair: autoplay_off = Junior's autofill ON,
  // autoplay_on = Apple Music ∞ / Junior backs off. Legacy "autoplay on/off" phrasing maps to
  // the same autofill semantics — the ack teaches the rename.
  if (a === 'autofill_on' || a === 'autofill_off' || a === 'autoplay_on' || a === 'autoplay_off') {
    const on = a.endsWith('_on')
    try {
      const { enqueueDeviceCommand } = await import('./deviceCommands.js')
      enqueueDeviceCommand('phone', on ? 'autoplay_off' : 'autoplay_on', '')
    } catch (e) { console.log(`[music] autofill toggle enqueue failed: ${e.message}`) }
    return `Autofill — Junior's radio — is now ${on ? 'on' : 'off'}.`
  }
  if (a === 'automix_on' || a === 'automix_off') {
    return `Automix can't be toggled via automation — use the ⚡ button in Music's Now Playing bar.`
  }

  const actionMap = {
    pause: 'pause', play: 'play', next: 'next track',
    previous: 'previous track', stop: 'stop',
  }
  const cmd = actionMap[a]
  if (!cmd) return `Unknown action: ${action}. Use play, pause, next, previous, or stop.`

  // Target whichever player is ACTUALLY active — Manvir runs Apple Music, Spotify and YT Music.
  // Hardwiring Music.app made "pause the music" pause a silent Music.app while Spotify kept
  // singing. Rule: control the app that is currently playing; for play/resume prefer the app
  // that is paused with a loaded track; Music.app stays the final default.
  const state = (app) => { try { return run(`tell application "${app}" to player state as text`, 3000) } catch { return 'na' } }
  const spotifyRunning = (() => { try { return run(`application "Spotify" is running`, 2000) === 'true' } catch { return false } })()
  const musicRunning   = (() => { try { return run(`application "Music" is running`, 2000) === 'true' } catch { return false } })()
  const sSpot  = spotifyRunning ? state('Spotify') : 'na'
  const sMusic = musicRunning   ? state('Music')   : 'na'

  // remember the last player we saw playing/controlled, so "resume" after "pause" reopens the
  // SAME app even when both are paused
  const LAST_PLAYER_FILE = join(homedir(), '.junior', 'last_player.json')
  const readLast = () => { try { return JSON.parse(readFileSync(LAST_PLAYER_FILE, 'utf8')).app } catch { return null } }
  const saveLast = (app) => { try { writeFileSync(LAST_PLAYER_FILE, JSON.stringify({ app, ts: Date.now() })) } catch {} }

  let target = 'Music'
  if (a === 'play') {
    const last = readLast()
    if (last === 'Spotify' && sSpot === 'paused') target = 'Spotify'
    else if (last === 'Music' && sMusic === 'paused') target = 'Music'
    else if (sSpot === 'paused' && sMusic !== 'paused') target = 'Spotify'
  } else {
    if (sSpot === 'playing' && sMusic !== 'playing') target = 'Spotify'
  }
  if (a === 'play' || sSpot === 'playing' || sMusic === 'playing') saveLast(target)
  run(`tell application "${target}" to ${cmd}`)
  const ackMap = { pause: '⏸ Paused', play: '▶ Playing', next: '⏭ Skipped', previous: '⏮ Previous track', stop: '⏹ Stopped' }
  return `${ackMap[a] || action}${target === 'Spotify' ? ' (Spotify)' : ''}.`
}

async function setVolume({ level }) {
  // level: 0-100
  run(`set volume output volume ${Math.min(100, Math.max(0, level))}`)
  return `Volume set to ${level}%`
}
async function getCurrentTrack() {
  const script = `
    tell application "Music"
      try
        if player state is playing then
          set t to current track
          return "Playing: " & (name of t) & " — " & (artist of t) & " | " & (album of t)
        else if player state is paused then
          set t to current track
          return "Paused: " & (name of t) & " — " & (artist of t)
        else
          return "Nothing playing"
        end if
      on error
        return "Nothing playing"
      end try
    end tell
  `
  return run(script)
}

async function setRepeatMode({ mode }) {
  const modeMap = { off: 'off', one: 'one', all: 'all' }
  const as = modeMap[mode?.toLowerCase()]
  if (!as) return `Unknown repeat mode: ${mode}. Use off, one, or all.`
  run(`tell application "Music" to set song repeat to ${as}`)
  return as === 'one' ? 'Repeating this song' : as === 'all' ? 'Repeating the playlist' : 'Repeat off'
}

async function setShuffleMode({ enabled }) {
  run(`tell application "Music" to set shuffle enabled to ${enabled ? 'true' : 'false'}`)
  return `Shuffle ${enabled ? 'on' : 'off'}`
}

async function likeTrack({ song, artist } = {}) {
  let trackSong = song?.trim()
  let trackArtist = artist?.trim()

  if (!trackSong || !trackArtist) {
    try {
      const raw = execSync(
        `osascript -e 'tell application "Music" to return (get name of current track) & "|" & (get artist of current track)'`,
        { encoding: 'utf8', timeout: 5000 }
      ).trim()
      const parts = raw.split('|')
      if (!trackSong)   trackSong   = parts[0]?.trim()
      if (!trackArtist) trackArtist = parts[1]?.trim()
    } catch {
      return '❌ No track is playing right now.'
    }
  }

  if (!trackSong || !trackArtist) return '❌ Could not identify the track.'

  // Heart it in Music.app if it's the current track (no explicit song specified)
  if (!song && !artist) {
    try { run(`tell application "Music" to set loved of current track to true`) } catch {}
  }

  // Mark in registry
  const registry = loadRegistry()
  let entry = registry.find(
    e => e.song?.toLowerCase() === trackSong.toLowerCase() &&
         e.artist?.toLowerCase() === trackArtist.toLowerCase()
  )
  if (!entry) {
    entry = { song: trackSong, artist: trackArtist, duration_seconds: 0, total_plays: 1, total_skips: 0, plays: [], liked: true, summary: null }
    registry.push(entry)
  } else {
    entry.liked = true
    if (!entry.total_plays) entry.total_plays = 1
  }
  saveRegistry(registry)

  // Auto-tag mood if not yet in mood index (fire-and-forget)
  const moodIdx = loadMoodIndex()
  const normK = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const alreadyTagged = Object.entries(moodIdx)
    .filter(([k]) => !k.startsWith('_'))
    .flatMap(([, arr]) => arr)
    .some(s => normK(s.song + s.artist) === normK(trackSong + trackArtist))
  if (!alreadyTagged) {
    classifyWithLLM([{ song: trackSong, artist: trackArtist }])
      .then(results => {
        const moods = results?.[0]?.moods?.filter(m =>
          ['romantic','upbeat','party','sad','chill','devotional','bhangra'].includes(m)) || []
        updateMoodIndex(trackSong, trackArtist, moods, entry.total_plays * 2)
      }).catch(() => {})
  }

  return `❤️ Saved "${trackSong}" by ${trackArtist} as a favourite — Junior will play it more often.`
}

async function loveCurrentTrack({ love = true }) {
  run(`tell application "Music" to set loved of current track to ${love ? 'true' : 'false'}`)
  return love ? '❤️ Loved the current track' : '💔 Removed from favourites'
}

// Add current track to a named playlist (creates playlist if it doesn't exist)
async function addToPlaylist({ playlistName }) {
  if (!playlistName) return '❌ No playlist name given'
  const safe = playlistName.replace(/['"\\]/g, '')
  const script = `
tell application "Music"
  if player state is stopped then return "NOTHING_PLAYING"
  set t to current track
  set tName to name of t
  -- create playlist if needed
  if not (exists user playlist "${safe}") then
    make new user playlist with properties {name:"${safe}"}
  end if
  duplicate t to user playlist "${safe}"
  return tName
end tell`
  try {
    const result = run(script, 8000)
    if (result === 'NOTHING_PLAYING') return '❌ Nothing is playing right now'
    return `✅ Added "${result}" to ${playlistName}`
  } catch (e) {
    return `❌ ${e.message.split('\n')[0]}`
  }
}

// Add current track to the Up Next queue
async function addToQueue() {
  const script = `
tell application "Music"
  if player state is stopped then return "NOTHING_PLAYING"
  set t to current track
  -- play next = add to front of up next queue
  play next t
  return name of t
end tell`
  try {
    const result = run(script, 8000)
    if (result === 'NOTHING_PLAYING') return '❌ Nothing is playing right now'
    return `✅ Added "${result}" to Up Next`
  } catch (e) {
    return `❌ ${e.message.split('\n')[0]}`
  }
}

// Search Apple Music catalog (not just local library) via iTunes Search API
// then play the top result directly from streaming
async function searchAndPlayCatalog({ query }) {
  if (!query) return '❌ No query given'
  try {
    const q   = encodeURIComponent(query)
    const url = `https://itunes.apple.com/search?term=${q}&media=music&entity=song&limit=10&country=in`
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) throw new Error('iTunes API error')
    const data  = await res.json()
    const track = data.results?.[0]
    if (!track) return `❌ No results found for "${query}" on Apple Music`

    // trackViewUrl e.g. https://music.apple.com/in/album/song/id?i=trackid
    // Music.app opens these natively and plays from catalog
    const trackUrl = track.trackViewUrl
    run(`tell application "Music"\n  open location "${trackUrl}"\nend tell`, 5000)
    return `▶ Playing "${track.trackName}" by ${track.artistName} from Apple Music catalog`
  } catch (e) {
    return `❌ Catalog search failed: ${e.message.split('\n')[0]}`
  }
}

async function rateCurrentTrack({ rating }) {
  // rating: 0–5 stars; Music.app uses 0–100
  const clamped = Math.min(5, Math.max(0, Math.round(rating)))
  run(`tell application "Music" to set rating of current track to ${clamped * 20}`)
  return `Rated ${clamped}/5 stars`
}

const MOOD_ALIASES = {
  romantic:   ['romantic','romance','love','slow','soft','feelings'],
  upbeat:     ['upbeat','happy','energetic','pump','workout','hype','motivation','positive'],
  party:      ['party','dance','dancefloor','celebration','club'],
  sad:        ['sad','emotional','cry','heartbreak','breakup','miss','lonely'],
  devotional: ['devotional','religious','spiritual','sufi','shabad','kirtan','waheguru','prayer'],
  chill:      ['chill','relax','calm','study','focus','lofi','background','sleep','easy'],
  bhangra:    ['bhangra','dhol','festival','lohri','diwali','wedding'],
}

const LANG_ALIASES = {
  punjabi: ['punjabi', 'punjab', 'panjabi'],
  hindi:   ['hindi', 'bollywood', 'hindi songs', 'hindi music'],
  english: ['english', 'western', 'english songs'],
}

function findMoodFromQuery(q) {
  const lower = q.toLowerCase()
  for (const [mood, aliases] of Object.entries(MOOD_ALIASES)) {
    if (aliases.some(a => lower.includes(a))) return mood
  }
  return null
}

function findLangFromQuery(q) {
  const lower = q.toLowerCase()
  for (const [lang, aliases] of Object.entries(LANG_ALIASES)) {
    if (aliases.some(a => lower.includes(a))) return lang
  }
  return null
}

// Build a taste profile from registry + mood_index for the LLM discovery prompt
function buildUserTasteProfile() {
  const registry  = loadRegistry()
  const moodIndex = loadMoodIndex()

  const artistScores = {}
  for (const s of registry) {
    if (!s.artist) continue
    const score = (s.total_plays ?? 0) * 2 - (s.total_skips ?? 0) * 3
    artistScores[s.artist] = (artistScores[s.artist] || 0) + score
  }
  const topArtists = Object.entries(artistScores)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([a]) => a)

  const langCounts = {}
  for (const arr of Object.values(moodIndex)) {
    if (!Array.isArray(arr)) continue
    for (const s of arr) if (s.lang) langCounts[s.lang] = (langCounts[s.lang] || 0) + 1
  }
  const topLang = Object.entries(langCounts).sort((a, b) => b[1] - a[1])[0]?.[0]

  return { topArtists, topLang }
}

// Discover songs using Spotify search API (primary — real songs that actually exist)
async function discoverSongsSpotify(query, profile, count, excludeNames = []) {
  const seen = new Set(excludeNames.map(n => n.toLowerCase()))
  const results = []

  // 1. Direct query search
  const direct = await searchSpotifyTracks(query, Math.min(count, 50))
  for (const t of direct) {
    if (!seen.has(t.song.toLowerCase())) {
      seen.add(t.song.toLowerCase())
      results.push(t)
    }
    if (results.length >= count) break
  }

  // 2. Artist-seeded searches to add variety if still needed
  if (results.length < count && profile.topArtists.length) {
    const moodPart = query.split(' ').slice(0, 3).join(' ')
    for (const artist of profile.topArtists.slice(0, 4)) {
      if (results.length >= count) break
      const artistTracks = await searchSpotifyTracks(`${artist} ${moodPart}`, 15)
      for (const t of artistTracks) {
        if (!seen.has(t.song.toLowerCase())) {
          seen.add(t.song.toLowerCase())
          results.push(t)
        }
        if (results.length >= count) break
      }
    }
  }

  return results
}

// LLM fallback for discovery (used if Spotify auth is missing)
async function discoverSongsLLM(query, profile, count, excludeNames = []) {
  const artistLine = profile.topArtists.length
    ? `User's favourite artists: ${profile.topArtists.slice(0, 8).join(', ')}.`
    : ''
  const excLine = excludeNames.length
    ? `\nAlready added (skip these): ${excludeNames.slice(0, 20).join(', ')}.`
    : ''
  const prompt = `You are a music expert.
${artistLine}
Playlist request: "${query}"
Suggest exactly ${Math.min(count, 50)} songs that match this request and fit the user's taste.${excLine}

Return ONLY a JSON array. No explanation:
[{"song":"song title","artist":"artist name"}, ...]`
  try {
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODELS.GEMMA, messages: [{ role: 'user', content: prompt }], stream: false, options: { temperature: 0.4 } }),
    })
    const data = await res.json()
    const match = (data.message?.content || '').match(/\[[\s\S]*\]/)
    if (!match) return []
    return JSON.parse(match[0])
  } catch { return [] }
}

async function discoverSongs(query, profile, count, excludeNames = []) {
  try {
    const results = await discoverSongsSpotify(query, profile, count, excludeNames)
    if (results.length >= Math.min(count, 5)) return results
  } catch {}
  return discoverSongsLLM(query, profile, count, excludeNames)
}

// Strip platform keywords from query so they don't pollute music search terms
function stripPlatformFromQuery(q) {
  return q.replace(/\b(on|for|in)\s+(spotify|apple\s*music|yt\s*music|youtube\s*music)\b/gi, '').trim()
}

// Parse freeform constraints from a music request ("less dua lipa", "without sad songs",
// "more arjan", "keep karan's variety less"). Supports MULTIPLE constraints in one request.
function parseMusicConstraints(text) {
  const t = (text || '').toLowerCase()
  // A captured artist/term ends at any constraint keyword or connector, so multi-constraint
  // requests ("less X fewer Y", "keep X less and more Z") split cleanly instead of blobbing.
  const BOUND = '(?=$|[,.]|\\band\\b|\\bbut\\b|\\bwith\\b|\\bwithout\\b|\\bless\\b|\\bfewer\\b|\\breduce\\b|\\bmore\\b|\\bextra\\b|\\bkeep\\b|\\bavoid\\b|\\bexcept\\b|\\bskip\\b|\\bno\\b|\\binstead\\b)'
  // Strip filler + bare connectors so a stray "and"/"but" never becomes a constraint term.
  const tidy = v => v.replace(/['"]/g, '').replace(/\b(songs?|music|tracks?|variety|the|some|a|an|of|and|but|or)\b/g, '').replace(/\s+/g, ' ').trim()
  const grab = re => { const o = []; for (const m of t.matchAll(re)) { const v = tidy(m[1]); if (v.length > 1) o.push(v) } return o }
  const exclude = grab(new RegExp("\\b(?:without|no|avoid|skip|except|not)\\s+([a-z0-9' ]+?)" + BOUND, 'g'))
  const less = grab(new RegExp("\\b(?:less|fewer|reduce)\\s+(?:of\\s+)?([a-z0-9' ]+?)" + BOUND, 'g'))
  for (const m of t.matchAll(/\bkeep\s+([a-z0-9' ]+?)\s+(?:variety\s+)?less\b/g)) { const v = tidy(m[1]); if (v.length > 1) less.push(v) }
  const more = grab(new RegExp("\\b(?:more|extra)\\s+(?:of\\s+)?([a-z0-9' ]+?)" + BOUND, 'g'))
  return { exclude, less, more }
}
function applyMusicConstraints(songs, { exclude, less, more }) {
  const hay = s => `${s.name} ${s.artist}`.toLowerCase()
  let out = songs
  if (exclude.length) out = out.filter(s => !exclude.some(e => hay(s).includes(e)))
  for (const term of less) { let seen = 0; out = out.filter(s => { if (hay(s).includes(term)) { seen++; return seen <= 1 } return true }) }  // cap "less X" to 1
  if (more.length) out = [...out].sort((a, b) => (more.some(m => hay(b).includes(m)) ? 1 : 0) - (more.some(m => hay(a).includes(m)) ? 1 : 0))
  return out
}

async function createSmartPlaylist({ name, query, limit, sourceDevice }) {
  // parse count from query/name first
  const allText    = `${query ?? ''} ${name ?? ''}`
  const countMatch = allText.match(/\b(\d+)\s*songs?\b/i)
  const targetCount = limit ?? (countMatch ? parseInt(countMatch[1]) : 30)

  // Detect target platform
  const wantsSpotify  = /\bspotify\b/i.test(allText)
  const wantsYT       = /\byt\s*music\b|\byoutube\s*music\b/i.test(allText)
  const cleanQuery    = stripPlatformFromQuery(query ?? '')

  const moodIndex   = loadMoodIndex()
  const matchedMood = findMoodFromQuery(cleanQuery)
  const langFilter  = findLangFromQuery(cleanQuery)

  // Step 1: seeds — mood_index sorted by composite score (mood score + play history).
  // Use full targetCount from mood_index; only discover the gap if index is too small.
  // Most mood_index scores are uniform (all 2), so registry play data is the real differentiator.
  let knownSongs = []

  if (matchedMood && (moodIndex[matchedMood]?.length ?? 0) >= 3) {
    let bucket = moodIndex[matchedMood]
    if (langFilter) {
      const filtered = bucket.filter(s => s.lang === langFilter)
      if (filtered.length >= 3) bucket = filtered
    }
    const registry    = loadRegistry()
    const registryMap = new Map(registry.map(s => [normalize((s.song ?? '') + (s.artist ?? '')), s]))
    knownSongs = bucket
      .map(s => {
        const reg          = registryMap.get(normalize(s.song + s.artist))
        const playScore    = reg ? (reg.total_plays ?? 0) * 2 - (reg.total_skips ?? 0) * 3 : 0
        const compositeScore = (s.score ?? 0) * 10 + playScore
        return { song: s.song, artist: s.artist, compositeScore }
      })
      .sort((a, b) => b.compositeScore - a.compositeScore)
      .slice(0, targetCount)
      .map(s => ({ name: s.song.replace(/['"\\]/g, '').trim(), artist: s.artist.replace(/['"\\]/g, '').trim() }))
  }

  // If no mood match, seed from registry top plays
  if (!knownSongs.length) {
    const registry = loadRegistry()
    knownSongs = registry
      .filter(s => s.total_plays > 0 && s.song && s.artist)
      .map(s => ({ name: s.song.replace(/['"\\]/g, '').trim(), artist: s.artist.replace(/['"\\]/g, '').trim(),
                   score: s.total_plays * 2 - (s.total_skips || 0) * 3 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, targetCount)
  }

  // Step 2: discover only the gap if mood_index didn't cover the full target
  const needed       = targetCount - knownSongs.length
  const profile      = buildUserTasteProfile()
  const excludeNames = knownSongs.map(s => s.name)
  const discovered   = await discoverSongs(cleanQuery, profile, needed + 10, excludeNames)

  const knownKeys = new Set(knownSongs.map(s => normalize(s.name + s.artist)))
  const newSongs  = discovered
    .filter(s => s.song && s.artist && !knownKeys.has(normalize(s.song + s.artist)))
    .map(s => ({ name: s.song.replace(/['"\\]/g, '').trim(), artist: s.artist.replace(/['"\\]/g, '').trim(), uri: s.uri }))

  // Apply freeform constraints ("less dua lipa", "without sad", "more arjan") to the FULL pool
  // before trimming, so we still get up to targetCount songs that honor the request.
  let pool = [...knownSongs, ...newSongs]
  const constraints = parseMusicConstraints(query ?? cleanQuery)
  if (constraints.exclude.length || constraints.less.length || constraints.more.length) {
    pool = applyMusicConstraints(pool, constraints)
    console.log(`[playlist] constraints ${JSON.stringify(constraints)} → ${pool.length} songs`)
  }
  let songs = pool.slice(0, targetCount)
  if (!songs.length) return `Couldn't find songs for "${cleanQuery}".`

  const playlistName = stripPlatformFromQuery(name || cleanQuery || query).replace(/['"\\]/g, '').slice(0, 60) || 'Junior Playlist'

  // ── Phone target: the PHONE builds the mix locally from its own taste profile ──
  // Phone music is fully isolated now: the Mac just sends a "play_taste" trigger with the
  // original query; the phone parses any constraints and builds/plays the queue on-device
  // (works even if the Mac is asleep). Delivered via the reliable command poller — NOT the
  // SSE play_list path, which proved unreliable (server "connected" but phone never received).
  if (sourceDevice && sourceDevice.startsWith('iphone')) {
    const tasteQuery = (query ?? cleanQuery ?? '').trim() || 'music'
    const { enqueueDeviceCommand } = await import('./deviceCommands.js')
    enqueueDeviceCommand(sourceDevice, 'play_taste', tasteQuery)
    console.log(`[playlist] play_taste → ${sourceDevice} query="${tasteQuery}" (phone builds locally)`)
    const moodLabel = matchedMood || cleanQuery || 'your'
    return `📱 Building your ${moodLabel} mix on your phone…`
  }

  // Route to target platform
  if (wantsSpotify) {
    return await createSpotifyPlaylist(playlistName, songs.map(s => ({ song: s.name, artist: s.artist, uri: s.uri })))
  }
  if (wantsYT) {
    return await createYTMusicPlaylist(playlistName, songs.map(s => ({ song: s.name, artist: s.artist })))
  }

  // Shuffle before passing to AppleScript so playback isn't alphabetical
  songs.sort(() => Math.random() - 0.5)

  // Default: Apple Music via AppleScript
  const asList = songs.map(s => `{"${s.name}", "${s.artist}"}`).join(', ')

  const script = `
    tell application "Music"
      activate
      set lib to first library playlist
      set songData to {${asList}}
      set plName to "${playlistName}"

      -- Only delete if it was Junior-created (has "junior" in description). Never touch user playlists.
      try
        set existing to first user playlist whose name is plName
        set existingDesc to description of existing
        if existingDesc contains "junior" then
          delete existing
        else
          set plName to plName & " (Junior)"
        end if
      end try
      set newPL to make new user playlist with properties {name:plName, description:"created by junior"}
      set addCount to 0

      repeat with pair in songData
        set tName to item 1 of pair
        set tArtist to item 2 of pair
        try
          set found to search lib for tName
          if (count of found) > 0 then
            set added to false
            repeat with t in found
              if (artist of t) contains tArtist or tArtist contains (artist of t) then
                duplicate t to newPL
                set addCount to addCount + 1
                set added to true
                exit repeat
              end if
            end repeat
            if not added then
              duplicate (first item of found) to newPL
              set addCount to addCount + 1
            end if
          end if
        end try
      end repeat

      if addCount > 0 then
        set shuffle enabled to true
        play newPL
        return "Created " & plName & " with " & addCount & " of ${songs.length} songs. Playing now."
      else
        try
          delete newPL
        end try
        return "Found ${songs.length} songs online but none are in your Apple Music library yet. Enable iCloud Music Library in Music settings, or add songs manually first."
      end if
    end tell
  `
  const tmpPath = `/tmp/junior_playlist_${Date.now()}.scpt`
  try {
    writeFileSync(tmpPath, script)
    const out = await runScriptAsync(tmpPath, 60000)
    return out
  } finally {
    try { unlinkSync(tmpPath) } catch {}
  }
}

// ── Playlist sharing ────────────────────────────────────────────────────────────

async function getAppleMusicPlaylistTracks(playlistName) {
  const safe = playlistName.replace(/"/g, '\\"')
  const script = `
    tell application "Music"
      try
        set pl to first user playlist whose name is "${safe}"
        set result to ""
        repeat with t in (tracks of pl)
          set result to result & (name of t) & "|" & (artist of t) & "\n"
        end repeat
        return result
      on error
        return "NOT_FOUND"
      end try
    end tell
  `
  try {
    const out = run(script, 15000).trim()
    if (!out || out === 'NOT_FOUND') return []
    return out.split('\n').filter(Boolean).map(line => {
      const [song, artist] = line.split('|')
      return { song: (song || '').trim(), artist: (artist || '').trim() }
    }).filter(s => s.song)
  } catch { return [] }
}

async function sharePlaylist({ from, to, name }) {
  const src = (from || '').toLowerCase().replace(/[\s_]/g, '')
  const dst = (to || '').toLowerCase().replace(/[\s_]/g, '')
  if (src === dst) return `Source and target are the same platform.`

  let songs = []

  if (src === 'applemusic' || src === '' || !src) {
    songs = await getAppleMusicPlaylistTracks(name)
    if (!songs.length) return `Playlist "${name}" not found or is empty in Apple Music.`
  } else {
    return `Sharing from ${from} isn't supported yet. Only Apple Music → Spotify is available.`
  }

  if (dst === 'spotify') {
    return await createSpotifyPlaylist(name, songs)
  } else if (dst === 'applemusic') {
    return `Playlist is already on Apple Music.`
  } else {
    return `Target platform "${to}" isn't supported yet. Supported: spotify.`
  }
}

// ── Mac system settings ────────────────────────────────────────────────────────


export { playMusic, controlMusic, setVolume, setAudioOutput, listAudioOutputs, getCurrentTrack, setRepeatMode, setShuffleMode, loveCurrentTrack, rateCurrentTrack, likeTrack, addToPlaylist, addToQueue, sharePlaylist, playMoreLikeThis, createSmartPlaylist, playMusicFromCatalogWithList, playSpotify, downloadSong, suggestDownloads, searchAndPlayCatalog, playPersonalizedQueue, playMusicFromCatalog, playNewReleases, lookupCatalogSong, tryLibraryExactPlay, steerMusic, findMoodFromQuery }
