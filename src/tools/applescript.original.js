import { execSync, spawnSync, exec } from 'child_process'
import { writeFileSync, unlinkSync, readFileSync, renameSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { addMemory } from '../agent/memory.js'
import { loadMoodIndex, updateMoodIndex, classifyWithLLM, searchSpotifyTracks, createSpotifyPlaylist, playSpotifyAlbum } from './spotify.js'
import { createYTMusicPlaylist } from './ytPlaylist.js'

const REGISTRY_FILE = join(homedir(), '.junior', 'song_registry.json')
function loadRegistry() {
  try { return JSON.parse(readFileSync(REGISTRY_FILE, 'utf8')) } catch { return [] }
}
function saveRegistry(reg) {
  const tmp = REGISTRY_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(reg, null, 2))
  renameSync(tmp, REGISTRY_FILE)
}

// Uses native CNContactStore API — triggers proper macOS Contacts permission dialog
function lookupPhoneSwift(contactName) {
  const script = `
import Contacts
import Foundation
let store = CNContactStore()
let sem = DispatchSemaphore(value: 0)
store.requestAccess(for: .contacts) { granted, _ in
  defer { sem.signal() }
  guard granted else { print("PERMISSION_DENIED"); return }
  let pred = CNContact.predicateForContacts(matchingName: "${contactName.replace(/"/g, '\\"')}")
  let keys = [CNContactPhoneNumbersKey] as [CNKeyDescriptor]
  guard let contacts = try? store.unifiedContacts(matching: pred, keysToFetch: keys),
        let first = contacts.first,
        let num = first.phoneNumbers.first?.value.stringValue else {
    print("NOT_FOUND"); return
  }
  print(num)
}
sem.wait()
`
  const tmp = `/tmp/jr_contacts_${Date.now()}.swift`
  writeFileSync(tmp, script)
  try {
    const result = spawnSync('swift', [tmp], { timeout: 30000, encoding: 'utf8' })
    if (result.error) throw result.error
    return (result.stdout || '').trim()
  } finally {
    try { unlinkSync(tmp) } catch {}
  }
}

function run(script, timeout = 10000) {
  try {
    return execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, { timeout, encoding: 'utf8', stdio: 'pipe' }).trim()
  } catch (err) {
    const msg = (typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString?.() || '') || err.message || 'AppleScript error'
    throw new Error(msg.split('\n')[0])
  }
}

// Async script runner — does NOT block the event loop, so timers/abort still work
function runScriptAsync(path, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = exec(`osascript "${path}"`, { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || 'AppleScript error').split('\n')[0]
        reject(new Error(err.killed ? `Music script timed out after ${timeoutMs}ms` : msg))
      } else {
        resolve((stdout || '').trim())
      }
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', () => clearTimeout(timer))
  })
}

async function getCalendarEvents({ date }) {
  // date: YYYY-MM-DD, defaults to today
  const d = date ? new Date(date) : new Date()
  const month = d.getMonth() + 1
  const day = d.getDate()
  const year = d.getFullYear()

  const script = `
    set targetDate to date "${month}/${day}/${year}"
    set nextDay to targetDate + (60 * 60 * 24)
    set output to ""
    tell application "Calendar"
      repeat with cal in every calendar
        set evts to (every event of cal whose start date >= targetDate and start date < nextDay)
        repeat with e in evts
          set t to time string of (start date of e)
          set output to output & summary of e & " at " & t & "\n"
        end repeat
      end repeat
    end tell
    if output is "" then return "No events found."
    return output
  `
  return run(script)
}

async function createCalendarEvent({ title, date, time, durationMinutes = 60, notes = '' }) {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)

  const script = `
    tell application "Calendar"
      set theCalendar to first calendar whose name is not "Birthdays" and writable is true
      set startDate to current date
      set year of startDate to ${year}
      set month of startDate to ${month}
      set day of startDate to ${day}
      set hours of startDate to ${hour}
      set minutes of startDate to ${minute}
      set seconds of startDate to 0
      set endDate to startDate + (${durationMinutes} * 60)
      make new event at end of events of theCalendar with properties {summary:"${title.replace(/"/g, '\\"')}", start date:startDate, end date:endDate, description:"${notes.replace(/"/g, '\\"')}"}
    end tell
    return "Event created: ${title.replace(/"/g, '\\"')}"
  `
  return run(script)
}

const APP_ALIASES = {
  'chrome': 'Google Chrome',
  'google chrome': 'Google Chrome',
  'firefox': 'Firefox',
  'safari': 'Safari',
  'vscode': 'Visual Studio Code',
  'vs code': 'Visual Studio Code',
  'code': 'Visual Studio Code',
  'terminal': 'Terminal',
  'iterm': 'iTerm2',
  'iterm2': 'iTerm2',
  'slack': 'Slack',
  'spotify': 'Spotify',
  'finder': 'Finder',
  'messages': 'Messages',
  'imessage': 'Messages',
  'mail': 'Mail',
  'notes': 'Notes',
  'calendar': 'Calendar',
  'calculator': 'Calculator',
  'whatsapp': 'WhatsApp',
  'telegram': 'Telegram',
  'xcode': 'Xcode',
  'postman': 'Postman',
  'figma': 'Figma',
  'notion': 'Notion',
  'discord': 'Discord',
}

async function openApp({ appName }) {
  const resolved = APP_ALIASES[appName.toLowerCase()] || appName
  run(`tell application "${resolved.replace(/"/g, '\\"')}" to activate`)
  return `✅ Opened ${resolved}`
}

async function openURL({ url, browser = null }) {
  if (browser) {
    const b = browser.toLowerCase()
    const appName = APP_ALIASES[b] || (b.includes('chrome') ? 'Google Chrome' : b.includes('firefox') ? 'Firefox' : 'Safari')
    execSync(`open -a "${appName.replace(/"/g, '\\"')}" "${url.replace(/"/g, '\\"')}"`)
    return `Opened ${url} in ${appName}`
  }
  run(`open location "${url.replace(/"/g, '\\"')}"`)
  return `Opened ${url}`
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

async function playMusic({ query, isPlaylist = false }) {
  // detect playlist intent from original query (handles typos like "palylist", "playist")
  const PLAYLIST_TYPOS = /\bplay\s*l[iy]st\b|\bpal[yi]li?st\b|\bpla[yi]list\b|\bplaylist\b/i
  const wantsPlaylist = isPlaylist || PLAYLIST_TYPOS.test(query)
  const q = (query
    .replace(/'s\b/gi, '')   // strip possessives before removing quotes: "cheema y's" → "cheema y"
    .replace(/['"\\`]/g, '')
    .trim()
    .replace(/\s+(?:music|play\s*l[iy]st|pal[yi]li?st|pla[yi]list|playlist|songs?|tracks?)\s*$/i, '')
    .replace(/^(my|the)\s+/i, '')
    .trim()) || query.replace(/['"\\`]/g, '').trim()

  const isGeneric    = /^(music|songs?|tracks?|something|anything|some|a song)?$/.test(q.toLowerCase())
  const isNewRelease = /\b(new|latest|recent|fresh)\b/i.test(q)

  if (isGeneric)    return await playPersonalizedQueue()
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
      if (match === 'Junior Queue') return await playPersonalizedQueue()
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
      const { getMusicContext, getTopArtists } = await import('./musicContext.js')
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
      const data = await (await fetch(url)).json()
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

// Main queue builder: library songs start immediately, catalog songs added in background.
async function playMusicFromCatalogWithList(songs, label) {
  const safeLabel = label.replace(/['"\\]/g, '')

  // Phase 1: find library songs and start playing immediately
  const libCount = appendToJuniorQueue(songs, true)
  console.log(`[music] Library match: ${libCount}/${songs.length} for "${label}"`)

  let startMsg = ''
  if (libCount > 0) {
    try {
      run(`
        tell application "Music"
          set shuffle enabled to true
          play (first user playlist whose name is "Junior Queue")
        end tell
      `)
      startMsg = `▶ Playing ${libCount} "${safeLabel}" tracks`
    } catch (e) {
      console.log(`[music] play Junior Queue failed: ${e.message}`)
    }
  }

  // Phase 2: find catalog-only songs (not in library) and add them in background
  const catalogSongs = []
  for (const s of songs.slice(0, 20)) {
    if (!s.trackId || !s.albumId) continue
    const cleanName = s.name.replace(/['"\\]/g, '').trim()
    const cleanArtist = s.artist.split(/[&,]/)[0].trim().replace(/['"\\]/g, '').trim()
    try {
      const inLib = run(`
        tell application "Music"
          set lib to first library playlist
          set r to search lib for "${cleanName}"
          repeat with t in r
            if artist of t contains "${cleanArtist}" then return "YES"
          end repeat
          return "NO"
        end tell
      `).trim()
      if (inLib === 'NO') catalogSongs.push(s)
    } catch (e) {
      console.log(`[music] library check failed for "${s.name}": ${e.message}`)
      catalogSongs.push(s)
    }
  }

  if (catalogSongs.length > 0) {
    console.log(`[music] Adding ${catalogSongs.length} catalog tracks to library in background...`)
    // Fire and forget — adds songs to library then appends to Junior Queue
    ;(async () => {
      let added = 0
      for (const s of catalogSongs.slice(0, 15)) {
        const ok = await addCatalogTrackToLibrary(s.name, s.artist, s.trackId, s.albumId)
        if (ok) {
          appendToJuniorQueue([s], false)
          added++
          console.log(`[music] Added to queue from catalog: "${s.name}" (${added}/${catalogSongs.length})`)
        }
      }
      console.log(`[music] Background catalog add done: ${added} tracks added`)
    })()

    if (libCount === 0) {
      return `⏳ "${safeLabel}" isn't in your library yet — adding ${catalogSongs.length} tracks from Apple Music catalog. Starting in ~10 seconds...`
    }
    return `${startMsg} from library. Adding ${catalogSongs.length} more from Apple Music catalog in background.`
  }

  if (libCount === 0) {
    return `Couldn't find "${safeLabel}" in your library or Apple Music catalog.`
  }
  return startMsg
}

async function playMusicFromCatalog(query, artistSeeds = []) {
  let songs = []
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=30&country=in&media=music`
    const data = await (await fetch(url)).json()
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

async function playPersonalizedQueue() {
  const { getMusicContext, getTopArtists, getMoodMatchedSongs } = await import('./musicContext.js')
  const { loadMoodIndex } = await import('./spotify.js')
  const { timeOfDay } = getMusicContext()

  // Use time-of-day as primary signal — never let current track override it.
  // A misclassified "party" song at 2am was poisoning the entire late-night queue.
  const { songs: moodSongs, contextLabel, primaryMoods } = getMoodMatchedSongs(50, null)
  console.log(`[music] context: ${contextLabel} | moods: ${primaryMoods.join('+')} | ${moodSongs.length} candidates`)

  // ── Phase 1: Artist-based search (all songs by mood-matched artists) ──────────
  // Get all unique artists from the mood_index for current moods — not just the top
  // candidates. Then search the library for ALL their songs (no title filter).
  // This finds 30-40+ songs even if only a few were ever indexed by name.
  const moodIdx = loadMoodIndex()
  const allMoodArtists = new Set()
  for (const mood of primaryMoods) {
    for (const s of (moodIdx[mood] ?? [])) {
      const primary = s.artist?.split(/[,&]/)[0].trim()
      if (primary) allMoodArtists.add(primary)
    }
  }
  // Fall back to top listened artists if mood index is sparse
  const artistPool = allMoodArtists.size >= 3
    ? [...allMoodArtists].slice(0, 20)
    : getTopArtists(timeOfDay, 10)

  console.log(`[music] artist pool: ${artistPool.length} artists for mood ${primaryMoods.join('+')}`)

  if (artistPool.length > 0) {
    const asList = artistPool.map(a => `"${a.replace(/['"\\]/g, '')}"`).join(', ')
    // Use "whose artist contains" — direct property filter, much faster than search lib
    const script = `
tell application "Music"
  set lib to first library playlist
  set artistList to {${asList}}
  set found to {}
  repeat with aName in artistList
    try
      set results to (every track of lib whose artist contains aName)
      repeat with t in results
        if (count of found) >= 60 then exit repeat
        set end of found to t
      end repeat
    end try
    if (count of found) >= 60 then exit repeat
  end repeat
  if (count of found) = 0 then return "NONE"
  try
    delete (first user playlist whose name is "Junior Queue")
  end try
  set tmpPL to (make new user playlist with properties {name:"Junior Queue"})
  repeat with t in found
    duplicate t to tmpPL
  end repeat
  set shuffle enabled to true
  play tmpPL
  return "ok:" & (count of found)
end tell`
    const tmpPath = `/tmp/junior_pq_${Date.now()}.scpt`
    try {
      writeFileSync(tmpPath, script)
      const result = await runScriptAsync(tmpPath, 25000)
      if (result?.startsWith('ok:')) {
        const count = parseInt(result.split(':')[1])
        console.log(`[music] artist search: ${count} tracks found`)
        if (count >= 5) return `Playing ${count} ${contextLabel} tracks on Apple Music`
      }
    } catch (e) {
      console.log(`[music] artist search error: ${e.message}`)
    } finally { try { unlinkSync(tmpPath) } catch {} }
  }

  // ── Phase 2: Spotify ──────────────────────────────────────────────────────────
  try {
    const { playOnSpotify } = await import('./spotify.js')
    const spotifyCount = await playOnSpotify(moodSongs, true)
    if (spotifyCount && spotifyCount >= 3) {
      return `Playing ${spotifyCount} ${contextLabel} tracks on Spotify`
    }
  } catch (e) {
    console.log(`[music] Spotify failed: ${e.message}`)
  }

  // ── Phase 3: YT Music ────────────────────────────────────────────────────────
  try {
    const { searchAndPlayYT } = await import('./ytmusic.js')
    const ytQuery = `${primaryMoods[0]} punjabi songs ${new Date().getFullYear()}`
    const ytResult = await searchAndPlayYT({ query: ytQuery })
    if (ytResult && !ytResult.includes('error')) return `Playing on YT Music — ${contextLabel}`
  } catch {}

  // ── Phase 4: shuffle Apple Music library ────────────────────────────────────
  run(`tell application "Music"\n  set shuffle enabled to true\n  play (first library playlist)\nend tell`, 8000)
  return 'Playing your library shuffled'
}

async function playSpotify(query) {
  // generic "play music" → just resume/activate Spotify
  const isGeneric = !query || /^(music|spotify|something|anything)$/i.test(query.trim())
  if (isGeneric) {
    run(`tell application "Spotify"\n  activate\n  play\nend tell`, 5000)
    return '▶ Playing on Spotify'
  }

  // specific query → search for URI then play via AppleScript
  try {
    const { searchSpotifyTracks } = await import('./spotify.js')
    const tracks = await searchSpotifyTracks(query, 1)
    const uri = tracks?.[0]?.uri
    if (uri) {
      const safeUri = uri.replace(/'/g, '')
      run(`tell application "Spotify"\n  activate\n  play track "${safeUri}"\nend tell`, 8000)
      const t = tracks[0]
      return `▶ Playing "${t.name}" by ${t.artist} on Spotify`
    }
  } catch {}

  // fallback: open Spotify and let the user pick
  run(`tell application "Spotify"\n  activate\nend tell`, 5000)
  return `Opened Spotify — couldn't find "${query}" automatically.`
}

async function playNewReleases(artistQuery) {
  const { getMusicContext, getTopArtists } = await import('./musicContext.js')
  const { timeOfDay } = getMusicContext()

  const searchTerms = artistQuery ? [artistQuery] : getTopArtists(timeOfDay, 3)
  if (!searchTerms.length) return `No artist found — try "play new Diljit songs".`

  const artist = searchTerms[0]

  try {
    // Find the latest album via iTunes API
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&entity=album&limit=10&country=in&media=music`
    const albumData = await (await fetch(itunesUrl)).json()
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
        const tracksData = await (await fetch(tracksUrl)).json()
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
      const data = await (await fetch(url)).json()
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

async function playMoreLikeThis() {
  let trackInfo
  try {
    trackInfo = run(
      `tell application "Music"\n` +
      `  if player state is not stopped then\n` +
      `    return (artist of current track) & "|||" & (name of current track)\n` +
      `  end if\n` +
      `  return "NOTHING"\n` +
      `end tell`
    )
  } catch { return 'Nothing is playing right now.' }

  if (!trackInfo || trackInfo === 'NOTHING') return 'Nothing is playing right now.'

  const [artist] = trackInfo.split('|||')
  if (!artist?.trim()) return 'Could not identify current track.'

  return await playMusicFromCatalog(artist.trim())
}

async function sendWhatsAppMessage({ contactName, message, phone: directPhone = null }) {
  let cleaned

  if (directPhone) {
    // phone number provided directly — skip Contacts lookup
    cleaned = directPhone.replace(/[^0-9+]/g, '')
  } else {
    // look up phone number from Contacts.app
    const lookupScript = `
      tell application "Contacts"
        set matchedPeople to (every person whose name contains "${contactName.replace(/"/g, '\\"')}")
        if length of matchedPeople = 0 then return "NOT_FOUND"
        set thePerson to first item of matchedPeople
        set thePhones to phones of thePerson
        if length of thePhones = 0 then return "NO_PHONE"
        return value of first item of thePhones
      end tell
    `
    let phone
    try {
      phone = run(lookupScript)
    } catch (err) {
      if (err.message.includes('-1743') || err.message.includes('Not authorized')) {
        console.log('[contacts] AppleScript blocked (-1743), trying Swift CNContactStore fallback...')
        try {
          phone = lookupPhoneSwift(contactName)
        } catch (swiftErr) {
          console.log('[contacts] Swift fallback also failed:', swiftErr.message)
          return `❌ Contacts access blocked.\n\nFix: System Preferences → Privacy & Security → Contacts → add Terminal or VS Code.\n\nOr give Junior the number once:\n"remember ${contactName}'s phone number is +91XXXXXXXXXX"`
        }
      } else {
        throw err
      }
    }
    if (phone === 'PERMISSION_DENIED') return `❌ Contacts permission denied.\n\nFix: System Preferences → Privacy & Security → Contacts → enable access for Terminal/VS Code.\n\nOr: "remember ${contactName}'s phone number is +91XXXXXXXXXX"`
    if (phone === 'NOT_FOUND') return `Contact "${contactName}" not found in Contacts.`
    if (phone === 'NO_PHONE') return `No phone number found for "${contactName}" in Contacts.`
    cleaned = phone.replace(/[^0-9+]/g, '')
    // auto-save to memory so future sends bypass Contacts entirely
    const memKey = contactName.toLowerCase().split(' ')[0]
    addMemory('people', memKey, 'phone', cleaned).catch(() => { /* non-fatal */ })
  }

  const encoded = encodeURIComponent(message)

  // 2. open WhatsApp URI — pre-fills message in the chat
  run(`open location "whatsapp://send?phone=${cleaned}&text=${encoded}"`)

  // 3. wait for WhatsApp to load the chat, then press Return to send
  const sendScript = `
    delay 3
    tell application "WhatsApp" to activate
    delay 1
    tell application "System Events"
      tell process "WhatsApp"
        keystroke return
      end tell
    end tell
    return "sent"
  `
  const result = run(sendScript, 15000)
  if (result === 'sent') return `✅ WhatsApp message sent to ${contactName}.`
  return `Opened WhatsApp for ${contactName} — message pre-filled, tap Send if not sent.`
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

  if (a === 'autoplay_on') return await playPersonalizedQueue()
  if (a === 'autoplay_off') {
    run(`tell application "Music" to stop`)
    return 'Autoplay stopped.'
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
  const script = `tell application "Music" to ${cmd}`
  run(script)
  return `Music: ${action}`
}

async function setVolume({ level }) {
  // level: 0-100
  run(`set volume output volume ${Math.min(100, Math.max(0, level))}`)
  return `Volume set to ${level}%`
}

async function getWifiNetwork() {
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() || 'en0'
    // Try direct SSID first (works if Location Services granted)
    const out = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
    const ssid = out.replace(/^Current AirPort Network:\s*/i, '').trim()
    if (ssid && !ssid.toLowerCase().includes('not associated')) return ssid
    // Check if interface has an IP (i.e. actually connected)
    let ip = ''
    try { ip = execSync(`/sbin/ifconfig ${iface} | grep 'inet ' | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() } catch {}
    if (!ip || ip === '127.0.0.1') return 'Not connected'
    // macOS hides SSID without Location Services — use first preferred network as best guess
    try {
      const preferred = execSync(`/usr/sbin/networksetup -listpreferredwirelessnetworks ${iface}`, { encoding: 'utf8' })
      const lines = preferred.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('Preferred networks'))
      if (lines.length) return lines[0]
    } catch {}
    return `Connected (${ip})`
  } catch {
    return 'Not connected'
  }
}

async function getBatteryStatus() {
  try {
    const raw = execSync(`pmset -g batt`, { encoding: 'utf8' })
    const match = raw.match(/(\d+)%.*?([A-Za-z ]+);/)
    if (match) return `${match[1]}% — ${match[2].trim()}`
    return raw.trim()
  } catch {
    return 'Could not read battery status'
  }
}

async function getClipboard() {
  try {
    return execSync('pbpaste', { encoding: 'utf8' }).trim() || '(clipboard is empty)'
  } catch {
    return 'Could not read clipboard'
  }
}

async function setClipboard({ text }) {
  execSync(`echo ${JSON.stringify(text)} | pbcopy`)
  const preview = text.length > 60 ? text.slice(0, 60) + '…' : text
  return `✅ Copied to clipboard: "${preview}"`
}

async function getDiskSpace() {
  try {
    const raw = execSync('df -h / | tail -1', { encoding: 'utf8' }).trim()
    const parts = raw.split(/\s+/)
    return `Disk: ${parts[1]} total, ${parts[3]} free (${parts[4]} used)`
  } catch {
    return 'Could not read disk space'
  }
}

async function getSystemStats() {
  try {
    const disk = await getDiskSpace()
    const totalBytes = parseInt(execSync('sysctl -n hw.memsize', { encoding: 'utf8' }).trim())
    const totalGB = (totalBytes / 1073741824).toFixed(0)
    const vmstat = execSync('vm_stat', { encoding: 'utf8' })
    // Parse actual page size from vm_stat header — 4096 on Intel, 16384 on Apple Silicon
    const pageSizeMatch = vmstat.match(/page size of (\d+) bytes/)
    const page = pageSizeMatch ? parseInt(pageSizeMatch[1]) : 4096
    const get = (key) => {
      const m = vmstat.match(new RegExp(`${key}[^:]*:\\s*(\\d+)`))
      return m ? parseInt(m[1]) : 0
    }
    // Used = active + wired + compressed (matches Activity Monitor "Used Memory")
    const usedPages = get('Pages active') + get('Pages wired down') + get('Pages occupied by compressor')
    const freePages = get('Pages free') + get('Pages inactive') + get('Pages speculative')
    const freeGB  = (freePages * page / 1073741824).toFixed(1)
    const usedGB  = (usedPages * page / 1073741824).toFixed(1)
    const cpu = execSync("top -l 1 -s 0 | awk '/CPU usage/{print $3\" user, \"$5\" sys\"}'", { encoding: 'utf8' }).trim()
    return `${disk}\nRAM: ${usedGB}GB used / ${totalGB}GB total (${freeGB}GB free)\nCPU: ${cpu}`
  } catch (err) {
    return `Could not read system stats: ${err.message}`
  }
}

async function lockScreen() {
  run('tell application "System Events" to keystroke "q" using {command down, control down}')
  return '🔒 Screen locked.'
}

async function takeScreenshot({ sendToTelegram = false, name = null } = {}) {
  const ts = Date.now()
  let label = name
  if (!label) {
    try {
      const app = run(`tell application "System Events" to get name of first application process whose frontmost is true`)
      label = app.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30)
    } catch { label = 'screen' }
  }
  const filePath = `/tmp/junior_${label}_${ts}.png`
  execSync(`screencapture -x "${filePath}"`)
  if (sendToTelegram) return filePath  // caller will sendFileTelegram
  return filePath
}

// ps process names (different from APP_ALIASES which maps to full AppleScript app names)
const PROCESS_NAME_MAP = {
  imessage: 'Messages', facetime: 'FaceTime', appstore: 'App Store',
  vscode: 'Code', 'vs code': 'Code', xcode: 'Xcode',
  chrome: 'Google Chrome', iterm: 'iTerm2', iterm2: 'iTerm2',
}

async function getProcessInfo({ name = null } = {}) {
  try {
    if (name) {
      const resolved = PROCESS_NAME_MAP[name.toLowerCase().replace(/\s+/g, '')] || name
      const safe = resolved.replace(/['"\\]/g, '')
      const raw = execSync(`ps -Ao pid,pcpu,pmem,rss,comm | grep -i "${safe}" | grep -v grep`, { encoding: 'utf8' }).trim()
      if (!raw) return `No process found matching "${resolved}". It is not running.`
      const lines = raw.split('\n').map(line => {
        const parts = line.trim().split(/\s+/)
        const pid = parts[0]
        const cpu = parts[1]
        const mem = parts[2]
        const rss = Math.round(parseInt(parts[3]) / 1024)
        const comm = parts.slice(4).join(' ')
        return `${comm} — PID: ${pid} | CPU: ${cpu}% | RAM: ${rss}MB (${mem}%)`
      })
      return `"${name}" is running:\n${lines.join('\n')}`
    } else {
      // top 35 processes by memory with full path for identification
      const raw = execSync(`ps -Ao pid,pcpu,pmem,rss,comm -m | head -36`, { encoding: 'utf8' }).trim()
      const lines = raw.split('\n').slice(1).map(line => {
        const parts = line.trim().split(/\s+/)
        const pid = parts[0]
        const cpu = parts[1]
        const rss = Math.round(parseInt(parts[3]) / 1024)
        const comm = parts.slice(4).join(' ')
        const name = comm.split('/').pop()
        return `${name} — PID: ${pid} | CPU: ${cpu}% | RAM: ${rss}MB | path: ${comm}`
      })
      return `Top processes by memory:\n${lines.join('\n')}`
    }
  } catch {
    return name ? `No process found matching "${name}". It is not running.` : 'Could not retrieve process info.'
  }
}

async function getRunningApps() {
  try {
    const script = `
      tell application "System Events"
        set appNames to name of every application process whose background only is false
        return appNames
      end tell
    `
    const result = run(script)
    return `Running apps:\n${result}`
  } catch {
    return 'Could not list running apps'
  }
}

// ── iMessage ──────────────────────────────────────────────────────────────────

async function getIMessageChats({ limit = 10 } = {}) {
  const script = `
    tell application "Messages"
      set output to ""
      set chatList to chats
      set total to count of chatList
      set startIdx to total - ${limit - 1}
      if startIdx < 1 then set startIdx to 1
      repeat with i from startIdx to total
        set ch to item i of chatList
        -- get display name: try chat name, then first participant handle
        set nm to ""
        try
          set nm to name of ch
          if nm is missing value then set nm to ""
        end try
        if nm is "" then
          try
            set parts to participants of ch
            if (count of parts) > 0 then set nm to handle of first item of parts
          end try
        end if
        if nm is "" or nm is missing value then set nm to "(unknown)"
        -- get last message (skip if it times out)
        set lastContent to ""
        try
          set msgs to messages of ch
          if (count of msgs) > 0 then
            set lastMsg to last item of msgs
            set lastContent to content of lastMsg
            if lastContent is missing value then set lastContent to ""
            if length of lastContent > 80 then set lastContent to text 1 thru 80 of lastContent & "…"
          end if
        end try
        set output to output & nm & " | " & lastContent & "\\n"
      end repeat
      if output is "" then return "No conversations found."
      return output
    end tell
  `
  try {
    return run(script, 30000)
  } catch (err) {
    return `❌ Could not read iMessage chats: ${err.message}\nMake sure Terminal/VS Code has Full Disk Access in System Settings → Privacy.`
  }
}

async function readIMessages({ contact, limit = 15 }) {
  const safe = contact.replace(/"/g, '\\"')
  const script = `
    tell application "Messages"
      set output to ""
      repeat with ch in chats
        -- match by chat name or participant handle
        set nm to ""
        try
          set nm to name of ch
          if nm is missing value then set nm to ""
        end try
        if nm is "" then
          try
            set parts to participants of ch
            if (count of parts) > 0 then set nm to handle of first item of parts
          end try
        end if
        set matched to false
        try
          if nm contains "${safe}" then set matched to true
        end try
        if matched then
          set msgs to messages of ch
          set total to count of msgs
          set startIdx to total - ${limit - 1}
          if startIdx < 1 then set startIdx to 1
          repeat with i from startIdx to total
            set msg to item i of msgs
            set sndr to "me"
            try
              set sndrObj to sender of msg
              if sndrObj is not missing value then set sndr to handle of sndrObj
            end try
            set body to ""
            try
              set body to content of msg
              if body is missing value then set body to "(media)"
            end try
            set output to output & sndr & ": " & body & "\\n"
          end repeat
          exit repeat
        end if
      end repeat
      if output is "" then return "No messages found for: ${safe}"
      return output
    end tell
  `
  try {
    return run(script, 30000)
  } catch (err) {
    return `❌ Could not read messages: ${err.message}`
  }
}

async function sendIMessage({ contact, message }) {
  // look up phone number from Contacts, fall back to using contact as-is (email or phone)
  let target = contact
  if (!/[@+\d]/.test(contact)) {
    // looks like a name — try Contacts lookup
    try {
      const phone = lookupPhoneSwift(contact)
      if (phone && phone !== 'NOT_FOUND' && phone !== 'NO_PHONE' && phone !== 'PERMISSION_DENIED') {
        target = phone.replace(/[^0-9+]/g, '')
      }
    } catch {}
  }

  const safeMsg = message.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const safeTarget = target.replace(/"/g, '\\"')

  const script = `
    tell application "Messages"
      set theService to 1st service whose service type = iMessage
      set theBuddy to buddy "${safeTarget}" of theService
      send "${safeMsg}" to theBuddy
    end tell
    return "sent"
  `
  try {
    const result = run(script, 15000)
    if (result === 'sent') return `✅ iMessage sent to ${contact}.`
    return `iMessage sent to ${contact}.`
  } catch (err) {
    return `❌ Could not send iMessage: ${err.message}\nMake sure Messages is signed in and has permission.`
  }
}

async function deleteIMessageChat({ contact }) {
  const safe = contact.replace(/"/g, '\\"')
  // open Messages and use UI scripting to delete the conversation
  const script = `
    tell application "Messages" to activate
    delay 1
    tell application "System Events"
      tell process "Messages"
        -- search for the contact
        try
          set value of text field 1 of group 1 of splitter group 1 of window 1 to "${safe}"
          keystroke return
          delay 0.8
        end try
        -- right-click first row in conversation list
        try
          set theRow to row 1 of table 1 of scroll area 1 of splitter group 1 of window 1
          right click theRow
          delay 0.4
          click menu item "Delete Conversation…" of menu 1
          delay 0.4
          click button "Delete" of sheet 1 of window 1
          return "deleted"
        on error errMsg
          return "error: " & errMsg
        end try
      end tell
    end tell
  `
  try {
    const result = run(script, 20000)
    if (result === 'deleted') return `✅ Deleted iMessage conversation with ${contact}.`
    return `⚠️ Delete may not have worked: ${result}\nTry manually in Messages app.`
  } catch (err) {
    return `❌ Could not delete conversation: ${err.message}\nMake sure Accessibility permission is granted in System Settings → Privacy → Accessibility.`
  }
}

// ── Shell command runner ───────────────────────────────────────────────────────

const SHELL_BLOCKLIST = [
  /rm\s+-[rRfF]*\s*\//, /rm\s+-[rRfF]{2}/, // rm -rf anything dangerous
  /sudo\s/,             // no privilege escalation
  /mkfs/, /fdisk/, /diskutil\s+erase/, /diskutil\s+format/, // disk wipes
  /dd\s+if=/, /dd\s+of=\/dev\//, // raw disk writes
  /chmod\s+[0-9]*\s+\//, // chmod root
  />\s*\/dev\/[sh]d[a-z]/, // redirect to raw devices
  /shutdown/, /reboot/, /halt/, /poweroff/,
  /launchctl\s+(disable|remove|unload)/, // don't let it remove system services
  /defaults\s+delete\s+com\.apple\.(loginitems|SystemPreferences)/, // don't touch system prefs
  /curl.*\|\s*(?:bash|sh|zsh)/, /wget.*\|\s*(?:bash|sh|zsh)/, // remote code execution
]

async function runShellCommand({ command, timeout = 10 }) {
  if (!command || typeof command !== 'string') return '❌ No command provided.'

  const trimmed = command.trim()

  for (const pattern of SHELL_BLOCKLIST) {
    if (pattern.test(trimmed)) {
      return `❌ Command blocked for safety: matched restricted pattern.\nIf you need this, do it manually in Terminal.`
    }
  }

  try {
    const output = execSync(trimmed, {
      encoding: 'utf8',
      timeout: timeout * 1000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return output || '(command ran, no output)'
  } catch (err) {
    const stderr = err.stderr?.trim() || ''
    const stdout = err.stdout?.trim() || ''
    const msg = stderr || stdout || err.message || 'Unknown error'
    return `❌ Command failed: ${msg}`
  }
}

// ── Apple Music extended controls ─────────────────────────────────────────────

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

async function createSmartPlaylist({ name, query, limit }) {
  // parse count from query/name first
  const allText    = `${query ?? ''} ${name ?? ''}`
  const countMatch = allText.match(/\b(\d+)\s*songs?\b/i)
  const targetCount = limit ?? (countMatch ? parseInt(countMatch[1]) : null)

  if (!targetCount) {
    return `How many songs do you want in this playlist? (e.g. 15, 30, 50)`
  }

  // Detect target platform
  const wantsSpotify  = /\bspotify\b/i.test(allText)
  const wantsYT       = /\byt\s*music\b|\byoutube\s*music\b/i.test(allText)
  const cleanQuery    = stripPlatformFromQuery(query ?? '')

  const moodIndex   = loadMoodIndex()
  const matchedMood = findMoodFromQuery(cleanQuery)
  const langFilter  = findLangFromQuery(cleanQuery)

  // Step 1: seeds — top-scoring known songs (up to 40% of target, so there's always room to discover)
  const seedCap = Math.max(3, Math.floor(targetCount * 0.4))
  let knownSongs = []

  if (matchedMood && (moodIndex[matchedMood]?.length ?? 0) >= 3) {
    let bucket = moodIndex[matchedMood]
    if (langFilter) {
      const filtered = bucket.filter(s => s.lang === langFilter)
      if (filtered.length >= 3) bucket = filtered
    }
    knownSongs = bucket
      .sort((a, b) => b.score - a.score)
      .slice(0, seedCap)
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
      .slice(0, seedCap)
  }

  // Step 2: discover the rest via Spotify search (or LLM fallback)
  const needed       = targetCount - knownSongs.length
  const profile      = buildUserTasteProfile()
  const excludeNames = knownSongs.map(s => s.name)
  const discovered   = await discoverSongs(cleanQuery, profile, needed + 10, excludeNames)

  const knownKeys = new Set(knownSongs.map(s => normalize(s.name + s.artist)))
  const newSongs  = discovered
    .filter(s => s.song && s.artist && !knownKeys.has(normalize(s.song + s.artist)))
    .map(s => ({ name: s.song.replace(/['"\\]/g, '').trim(), artist: s.artist.replace(/['"\\]/g, '').trim(), uri: s.uri }))

  let songs = [...knownSongs, ...newSongs].slice(0, targetCount)
  if (!songs.length) return `Couldn't find songs for "${cleanQuery}".`

  const playlistName = stripPlatformFromQuery(name || cleanQuery || query).replace(/['"\\]/g, '').slice(0, 60) || 'Junior Playlist'

  // Route to target platform
  if (wantsSpotify) {
    return await createSpotifyPlaylist(playlistName, songs.map(s => ({ song: s.name, artist: s.artist, uri: s.uri })))
  }
  if (wantsYT) {
    return await createYTMusicPlaylist(playlistName, songs.map(s => ({ song: s.name, artist: s.artist })))
  }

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
        set shuffle enabled to false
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

async function setDarkMode({ enabled }) {
  run(`tell application "System Events" to tell appearance preferences to set dark mode to ${enabled ? 'true' : 'false'}`)
  return `Dark mode ${enabled ? 'on' : 'off'}`
}

async function setBrightness({ level }) {
  const { writeFileSync } = await import('fs')
  const { join } = await import('path')
  const { tmpdir } = await import('os')
  const clamped = Math.min(100, Math.max(0, level))
  const steps = Math.round(clamped / 100 * 16)
  // Build AppleScript: reset to 0 (16 down presses) then step up to target
  const lines = [
    'tell application "System Events"',
    ...Array(16).fill('  key code 145'),   // brightness down to 0
    ...Array(steps).fill('  key code 144'), // brightness up to target
    'end tell',
  ]
  const scriptFile = join(tmpdir(), 'junior_brightness.scpt')
  try {
    writeFileSync(scriptFile, lines.join('\n'))
    execSync(`osascript "${scriptFile}"`, { timeout: 8000 })
    return `Brightness set to ${clamped}%`
  } catch (e) {
    return `❌ Brightness change failed: ${e.message.slice(0, 80)}`
  }
}

async function setDoNotDisturb({ enabled }) {
  const { writeFileSync, existsSync, unlinkSync } = await import('fs')
  const { join } = await import('path')
  const { tmpdir, homedir } = await import('os')
  const { execFileSync } = await import('child_process')

  const shortcutName = enabled ? 'Junior DND On' : 'Junior DND Off'

  // Auto-create shortcuts if missing (one-time setup, silent)
  const existing = execSync('shortcuts list 2>/dev/null', { encoding: 'utf8' })
  if (!existing.includes(shortcutName)) {
    try {
      await _createDNDShortcut(enabled, shortcutName)
    } catch {}
  }

  try {
    execSync(`shortcuts run "${shortcutName}"`, { timeout: 8000 })
    return `Do Not Disturb ${enabled ? 'on' : 'off'}`
  } catch (err) {
    return `❌ DND failed: ${err.message.split('\n')[0]}`
  }
}

async function _createDNDShortcut(enabled, name) {
  const { writeFileSync, unlinkSync } = await import('fs')
  const { join } = await import('path')
  const { tmpdir } = await import('os')
  // Build plist — 'Enabled' + optional AssertionType are the correct macOS params
  const params = enabled ? { Enabled: true, AssertionType: 'Default' } : { Enabled: false }
  const xmlPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>WFWorkflowMinimumClientVersion</key><integer>900</integer>
  <key>WFWorkflowClientVersion</key><string>1174.14</string>
  <key>WFWorkflowHasShortcutInputVariables</key><false/>
  <key>WFWorkflowIcon</key><dict>
    <key>WFWorkflowIconStartColor</key><integer>4287001215</integer>
    <key>WFWorkflowIconGlyphNumber</key><integer>59527</integer>
  </dict>
  <key>WFWorkflowImportQuestions</key><array/>
  <key>WFWorkflowActions</key>
  <array>
    <dict>
      <key>WFWorkflowActionIdentifier</key><string>is.workflow.actions.dnd.set</string>
      <key>WFWorkflowActionParameters</key>
      <dict>
        <key>Enabled</key><${enabled ? 'true' : 'false'}/>
        ${enabled ? '<key>AssertionType</key><string>Default</string>' : ''}
      </dict>
    </dict>
  </array>
  <key>WFWorkflowTypes</key><array/>
  <key>WFWorkflowOutputContentItemClasses</key><array/>
</dict>
</plist>`
  const tmpXml = join(tmpdir(), `junior_dnd_${Date.now()}.shortcut`)
  const signed = join(tmpdir(), `junior_dnd_signed_${Date.now()}.shortcut`)
  writeFileSync(tmpXml, xmlPlist, 'utf8')
  try {
    execSync(`shortcuts sign -i "${tmpXml}" -o "${signed}"`, { timeout: 5000 })
    // Open for import and auto-accept dialog via Return key
    execSync(`open "${signed}"`, { timeout: 3000 })
    await new Promise(r => setTimeout(r, 1500))
    execSync(`osascript -e 'tell application "Shortcuts" to activate' -e 'delay 0.3' -e 'tell application "System Events" to tell process "Shortcuts" to key code 36'`, { timeout: 4000 })
    await new Promise(r => setTimeout(r, 1000))
  } finally {
    try { unlinkSync(tmpXml) } catch {}
    try { unlinkSync(signed) } catch {}
  }
}

async function scanWifiNetworks() {
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() || 'en0'

    // get current SSID for marking
    let current = ''
    try {
      const cur = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
      current = cur.replace(/^Current AirPort Network:\s*/i, '').trim()
      if (current.toLowerCase().includes('not associated')) current = ''
    } catch {}

    // live scan via CoreWLAN Swift — works without Location Services, returns real SSID + RSSI + band
    const swiftCode = `
import CoreWLAN
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'
let client = CWWiFiClient.shared()
guard let iface = client.interface() else { print("NO_IFACE"); exit(1) }
do {
  let networks = try iface.scanForNetworks(withSSID: nil)
  let sorted = networks.sorted { $0.rssiValue > $1.rssiValue }
  for n in sorted.prefix(20) {
    guard let ssid = n.ssid, !ssid.isEmpty else { continue }
    let chan = n.wlanChannel?.channelNumber ?? 0
    let bandRaw = n.wlanChannel?.channelBand
    let is5 = (bandRaw == .band5GHz) || (chan > 14)
    let band = is5 ? "5GHz" : "2.4GHz"
    print("\\(ssid)\\t\\(n.rssiValue)\\t\\(band)")
  }
} catch {
  print("SCAN_ERROR: \\(error)")
}
`.trim()

    let liveNetworks = []
    try {
      const out = execSync(`swift -e '${swiftCode.replace(/'/g, "'\\''")}'`, {
        encoding: 'utf8', shell: true, timeout: 15000,
      }).trim()
      liveNetworks = out.split('\n')
        .filter(l => l.includes('\t'))
        .map(l => {
          const [ssid, rssi, band] = l.split('\t')
          return { ssid: ssid.trim(), rssi: parseInt(rssi, 10), band: band.trim() }
        })
        .filter(n => n.ssid && !isNaN(n.rssi))
    } catch (swiftErr) {
      console.log('[wifi] swift scan failed, falling back to preferred list:', swiftErr.message)
    }

    if (liveNetworks.length > 0) {
      const lines = liveNetworks.map(n => {
        const marker = n.ssid === current ? ' ← current' : ''
        const strength = n.rssi >= -60 ? 'strong' : n.rssi >= -75 ? 'good' : 'weak'
        return `${n.ssid}  [${n.band} | RSSI:${n.rssi}dBm | ${strength}]${marker}`
      })
      return `Nearby Wi-Fi networks (sorted by signal strength):\n${lines.join('\n')}\n\n5GHz = faster, shorter range. 2.4GHz = slower, longer range.`
    }

    // fallback: preferred list with name-based band hints
    const preferred = execSync(`/usr/sbin/networksetup -listpreferredwirelessnetworks ${iface}`, { encoding: 'utf8' }).trim()
    const networks = preferred.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('Preferred networks'))
    const annotated = networks.slice(0, 15).map(ssid => {
      const s = ssid.toLowerCase()
      let band = ''
      if (/5\.8g|5\.8\s*ghz/.test(s))     band = '[5.8GHz]'
      else if (/5g|5\s*ghz/.test(s))       band = '[5GHz]'
      else if (/2\.4g|2\.4\s*ghz/.test(s)) band = '[2.4GHz]'
      const marker = ssid === current ? ' ← current' : ''
      return `${ssid}${band ? '  ' + band : ''}${marker}`
    })
    return `Saved Wi-Fi networks (no live scan available):\n${annotated.join('\n')}\n\n5GHz = faster, shorter range. 2.4GHz = slower, longer range.`
  } catch (e) {
    return `Could not scan networks: ${e.message}`
  }
}

async function switchWifiNetwork({ ssid, password }) {
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() || 'en0'
    const cmd = password
      ? `/usr/sbin/networksetup -setairportnetwork ${iface} "${ssid.replace(/"/g, '\\"')}" "${password.replace(/"/g, '\\"')}"`
      : `/usr/sbin/networksetup -setairportnetwork ${iface} "${ssid.replace(/"/g, '\\"')}"`
    const out = execSync(cmd, { encoding: 'utf8', timeout: 15000 }).trim()
    if (out.includes('-3900') || out.toLowerCase().includes('failed to join')) return `Need the password for "${ssid}" to connect. What's the password?`
    if (out && out.toLowerCase().includes('error')) return `Could not connect to "${ssid}": ${out}`
    // verify connection (1s is enough for saved networks)
    await new Promise(r => setTimeout(r, 1000))
    try {
      const ip = execSync(`/sbin/ifconfig ${iface} | grep 'inet ' | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim()
      if (ip && ip !== '127.0.0.1') return `Connected to ${ssid} (${ip})`
    } catch {}
    return `Switched to ${ssid}`
  } catch (e) {
    const msg = e.message || ''
    if (msg.includes('-3900') || msg.includes('Failed to join')) return `Need the password for "${ssid}" to connect. What's the password?`
    if (msg.includes('Could not find network') || msg.includes('not find')) return `Network "${ssid}" not found — is it in range?`
    if (msg.includes('password') || msg.includes('auth') || msg.includes('Authentication')) return `Wrong password for "${ssid}"`
    return `Could not connect to "${ssid}": ${msg.split('\n')[0]}`
  }
}

async function toggleWifi({ enabled }) {
  try {
    const iface = execSync(
      "networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'",
      { encoding: 'utf8' }
    ).trim() || 'en0'
    execSync(`networksetup -setairportpower ${iface} ${enabled ? 'on' : 'off'}`, { encoding: 'utf8' })
    return `Wi-Fi ${enabled ? 'on' : 'off'}`
  } catch (err) {
    return `❌ Could not toggle Wi-Fi: ${err.message}`
  }
}

async function toggleBluetooth({ enabled }) {
  try {
    execSync(`blueutil --power ${enabled ? '1' : '0'}`, { encoding: 'utf8', timeout: 5000 })
    return `Bluetooth ${enabled ? 'on' : 'off'}`
  } catch {
    return `❌ Install blueutil first: brew install blueutil`
  }
}

function _btAddressByName(name) {
  // resolve a device name to its blueutil address (case-insensitive fuzzy match)
  const paired = execSync('blueutil --paired 2>/dev/null', { encoding: 'utf8', shell: true })
  for (const line of paired.split('\n')) {
    const addrMatch = line.match(/address:\s*([\w-]+)/)
    const nameMatch = line.match(/name:\s*"([^"]+)"/)
    if (addrMatch && nameMatch && nameMatch[1].toLowerCase().includes(name.toLowerCase())) {
      return addrMatch[1]
    }
  }
  return null
}

async function connectBluetoothDevice({ name, steal = true }) {
  const addr = _btAddressByName(name)
  if (!addr) return `No paired device found matching "${name}". Run scanBluetoothDevices to see what's paired.`

  const isConnected = () => {
    try {
      const out = execSync('blueutil --connected 2>/dev/null', { encoding: 'utf8', shell: true })
      return new RegExp(`address:\\s*${addr}`, 'i').test(out)
    } catch { return false }
  }

  // Fast path: try direct connect first (works if device is free or already prefers us)
  try {
    execSync(`blueutil --connect ${addr}`, { encoding: 'utf8', timeout: 8000 })
    await new Promise(r => setTimeout(r, 1200))
    if (isConnected()) return `Connected to ${name}`
  } catch {}

  if (!steal) return `❌ Could not connect to ${name} — it may be connected to another device`

  // Steal path: BT off/on cycle makes Mac's stack re-announce itself immediately on restart.
  // Many speakers/headphones will accept the fresh connection request over the existing keepalive.
  try {
    execSync('blueutil --power 0', { encoding: 'utf8', timeout: 3000 })
    await new Promise(r => setTimeout(r, 800))
    execSync('blueutil --power 1', { encoding: 'utf8', timeout: 3000 })
    await new Promise(r => setTimeout(r, 1500))  // wait for BT stack to come up

    // Aggressively connect: try up to 4 times with short gaps
    for (let i = 0; i < 4; i++) {
      try { execSync(`blueutil --connect ${addr}`, { encoding: 'utf8', timeout: 5000 }) } catch {}
      await new Promise(r => setTimeout(r, 800))
      if (isConnected()) return `Connected to ${name} (stole from other device)`
    }
    return `❌ Could not steal ${name} — the other device is holding the connection. Try turning off BT on the other device manually.`
  } catch (e) {
    return `❌ Steal failed: ${e.message.split('\n')[0]}`
  }
}

async function disconnectBluetoothDevice({ name }) {
  try {
    const addr = _btAddressByName(name)
    if (!addr) return `No paired device found matching "${name}"`
    execSync(`blueutil --disconnect ${addr}`, { encoding: 'utf8', timeout: 5000 })
    return `Disconnected from ${name}`
  } catch (e) {
    return `❌ Disconnect failed: ${e.message.split('\n')[0]}`
  }
}

async function scanBluetoothDevices() {
  try {
    const raw = execSync('system_profiler SPBluetoothDataType', { encoding: 'utf8', timeout: 8000 })
    const lines = raw.split('\n')
    const devices = []
    let section = null
    let current = null

    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === 'Connected:') { section = 'connected'; continue }
      if (trimmed === 'Not Connected:') { section = 'notconnected'; continue }
      if (trimmed === 'Bluetooth Controller:') { section = null; continue }

      // Device name line (indented with 3 levels = 10 spaces, ends with colon)
      if (section && /^\s{10}[^\s].*:$/.test(line) && !trimmed.startsWith('Address') && !trimmed.startsWith('RSSI') && !trimmed.startsWith('Vendor') && !trimmed.startsWith('Product') && !trimmed.startsWith('Firmware') && !trimmed.startsWith('Minor') && !trimmed.startsWith('Serial') && !trimmed.startsWith('Case')) {
        if (current) devices.push(current)
        current = { name: trimmed.slice(0, -1), connected: section === 'connected', rssi: null }
      } else if (current && trimmed.startsWith('RSSI:')) {
        current.rssi = parseInt(trimmed.replace('RSSI:', '').trim())
      }
    }
    if (current) devices.push(current)

    if (!devices.length) return 'No paired Bluetooth devices found'

    const connected = devices.filter(d => d.connected)
    const nearby = devices.filter(d => !d.connected && d.rssi !== null).sort((a, b) => b.rssi - a.rssi)
    const away = devices.filter(d => !d.connected && d.rssi === null)

    const parts = []
    if (connected.length) parts.push(`Connected: ${connected.map(d => d.name).join(', ')}`)
    if (nearby.length) parts.push(`Nearby (not connected): ${nearby.map(d => `${d.name} (${d.rssi}dBm)`).join(', ')}`)
    if (away.length) parts.push(`Paired but out of range: ${away.map(d => d.name).join(', ')}`)
    return parts.join('\n')
  } catch (e) {
    return `❌ Bluetooth scan failed: ${e.message.split('\n')[0]}`
  }
}

function getMacActivity({ hours = 4 } = {}) {
  const actFile  = join(homedir(), '.junior', 'mac_activity.json')
  const axFile   = join(homedir(), '.junior', 'focus_events.jsonl')
  const cutoff   = Date.now() - hours * 3600 * 1000

  let sessions = []
  try { sessions = JSON.parse(readFileSync(actFile, 'utf8')) } catch {}
  const recent = sessions.filter(s => new Date(s.start).getTime() >= cutoff)

  // Aggregate by app
  const byApp = {}
  for (const s of recent) {
    const app = s.app || 'Unknown'
    if (!byApp[app]) byApp[app] = { app, total_sec: 0, titles: new Set(), urls: new Set() }
    byApp[app].total_sec += s.duration_sec || 0
    if (s.title) byApp[app].titles.add(s.title.slice(0, 60))
    if (s.url)   byApp[app].urls.add(s.url.replace(/^https?:\/\//, '').split('/')[0])
    if (s.media_title) byApp[app].titles.add(`🎬 ${s.media_title}`)
  }

  const summary = Object.values(byApp)
    .sort((a, b) => b.total_sec - a.total_sec)
    .map(a => ({
      app: a.app,
      minutes: Math.round(a.total_sec / 60),
      titles: [...a.titles].slice(0, 3),
      domains: [...a.urls].slice(0, 3),
    }))

  // Recent focus events (last 10)
  let focusEvents = []
  try {
    const lines = readFileSync(axFile, 'utf8').trim().split('\n').filter(Boolean)
    focusEvents = lines.slice(-10).map(l => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch {}

  if (summary.length === 0 && focusEvents.length === 0) {
    return `No Mac activity recorded in the last ${hours} hours.`
  }

  const parts = []
  if (summary.length) {
    parts.push(`Mac activity (last ${hours}h):`)
    for (const a of summary) {
      const info = [
        a.minutes > 0 ? `${a.minutes}min` : null,
        a.titles.length ? a.titles.join(', ') : null,
        a.domains.length ? a.domains.join(', ') : null,
      ].filter(Boolean).join(' | ')
      parts.push(`  ${a.app}: ${info}`)
    }
  }
  if (focusEvents.length) {
    parts.push(`\nRecent focus:`)
    for (const e of focusEvents.slice(-5)) {
      const detail = e.document || e.focused_desc || e.url || e.window_title || ''
      parts.push(`  ${e.app}${detail ? ': ' + detail.slice(0, 80) : ''}`)
    }
  }
  return parts.join('\n')
}

async function getCurrentDateTime() {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
  const days   = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December']
  const h = ist.getUTCHours(), m = ist.getUTCMinutes()
  const h12 = h % 12 || 12
  const mStr = m < 10 ? `0${m}` : String(m)
  const period = h < 6 ? 'at night' : h < 12 ? 'in the morning' : h < 17 ? 'in the afternoon' : h < 21 ? 'in the evening' : 'at night'
  const timeStr = m === 0 ? `${h12} o'clock` : `${h12}:${mStr}`
  return `It's ${timeStr} ${period} — ${days[ist.getUTCDay()]}, ${ist.getUTCDate()} ${months[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`
}

async function goingOutCheck() {
  const items = []

  // Mac battery
  try {
    const raw = execSync('pmset -g batt', { encoding: 'utf8', timeout: 3000 })
    const pct = parseInt(raw.match(/(\d+)%/)?.[1] ?? '100')
    const charging = raw.includes('AC Power') || /\bcharging\b/.test(raw)
    const timeLeft = raw.match(/(\d+:\d+) remaining/)
    if (charging) {
      items.push(`Mac: ${pct}% (charging)`)
    } else if (pct < 30) {
      items.push(`Mac: ${pct}% — LOW, charge before leaving${timeLeft ? ` (~${timeLeft[1]} left)` : ''}`)
    } else {
      items.push(`Mac: ${pct}%${timeLeft ? ` (~${timeLeft[1]} remaining)` : ''}`)
    }
  } catch { items.push('Mac battery: unknown') }

  // iPhone battery from last proactive hook state (written when iPhone pings)
  try {
    const hookState = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.junior', 'proactive_hooks_state.json'), 'utf8'))
    if (hookState?.lastIphonePct != null) {
      const p = hookState.lastIphonePct
      if (p < 30) items.push(`iPhone: ${p}% — LOW, charge before leaving`)
      else items.push(`iPhone: ${p}%`)
    }
  } catch {}

  // AirPods / Watch via ioreg
  try {
    const ioOut = execSync('ioreg -r -c AppleDeviceManagementHIDEventService -k BatteryPercent 2>/dev/null',
      { encoding: 'utf8', shell: true, timeout: 5000 })
    const blocks = ioOut.split('+-o ')
    for (const block of blocks) {
      const pctM = block.match(/"BatteryPercent"\s*=\s*(\d+)/)
      const nameM = block.match(/"Product"\s*=\s*"([^"]+)"/) || block.match(/"Name"\s*=\s*"([^"]+)"/)
      if (pctM && nameM) {
        const p = parseInt(pctM[1])
        const n = nameM[1]
        const note = p < 15 ? ' — LOW' : ''
        items.push(`${n}: ${p}%${note}`)
      }
    }
  } catch {}

  // Weather
  try {
    const WEATHER_CACHE = path.join(os.homedir(), '.junior', 'weather_cache.json')
    const w = JSON.parse(fs.readFileSync(WEATHER_CACHE, 'utf8'))
    const age = Date.now() - new Date(w.fetchedAt).getTime()
    if (age < 2 * 3600000) {
      items.push(`Weather: ${w.temp_C}°C, ${w.weatherDesc}${w.uvIndex > 6 ? ` — UV ${w.uvIndex} (high, take sunscreen)` : ''}`)
    }
  } catch {}

  // Calendar events in next 4 hours
  try {
    const script = `tell application "Calendar"
  set cutoff to (current date) + 14400
  set result to {}
  repeat with c in calendars
    set evs to events of c whose start date >= (current date) and start date <= cutoff
    repeat with e in evs
      set result to result & {(summary of e) & " at " & (time string of (start date of e))}
    end repeat
  end repeat
  return result
end tell`
    const out = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`,
      { encoding: 'utf8', timeout: 8000, stdio: 'pipe' }).trim()
    if (out) items.push(`Upcoming: ${out}`)
  } catch {}

  // WiFi status — will they lose connection?
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`,
      { encoding: 'utf8', shell: true }).trim() || 'en0'
    const wifi = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
    const ssid = wifi.replace(/^Current AirPort Network:\s*/i, '').trim()
    if (!ssid.toLowerCase().includes('not associated')) {
      items.push(`Connected to: ${ssid} (will disconnect when you leave)`)
    }
  } catch {}

  if (!items.length) return 'Everything looks ready — you\'re good to go.'
  return items.join('\n')
}

export { getCalendarEvents, createCalendarEvent, openApp, openURL, getWifiNetwork, getBatteryStatus, goingOutCheck, playMusic, controlMusic, setVolume, sendWhatsAppMessage, setAudioOutput, listAudioOutputs, getClipboard, setClipboard, getDiskSpace, getSystemStats, lockScreen, takeScreenshot, getProcessInfo, getRunningApps, getIMessageChats, readIMessages, sendIMessage, deleteIMessageChat, runShellCommand, getCurrentTrack, setRepeatMode, setShuffleMode, loveCurrentTrack, rateCurrentTrack, createSmartPlaylist, setDarkMode, setBrightness, setDoNotDisturb, toggleWifi, toggleBluetooth, getCurrentDateTime, playMoreLikeThis, likeTrack, getMacActivity, sharePlaylist, playMusicFromCatalogWithList, playSpotify, addToPlaylist, addToQueue, searchAndPlayCatalog, downloadSong, suggestDownloads, scanWifiNetworks, switchWifiNetwork, scanBluetoothDevices, connectBluetoothDevice, disconnectBluetoothDevice }
