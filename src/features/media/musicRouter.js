import { getDevice } from './deviceRegistry.js'
import { lookupCatalogSong, tryLibraryExactPlay, playSpotify, searchAndPlayCatalog } from './musicTools.js'
import { searchAndPlayYT } from '../media/ytTools.js'
import { enqueueDeviceCommand } from './deviceCommands.js'

const REACHABLE_TTL_MS = 1800_000  // 30 min — matches sensor staleness threshold

function isReachable(device) {
  if (!device.reachable) return false
  if (device.reachMethod === 'local') return true   // Mac is always local
  if (!device.lastSeen) return false
  return (Date.now() - new Date(device.lastSeen).getTime()) < REACHABLE_TTL_MS
}

// ── Service handlers ──────────────────────────────────────────────────────────
// Uniform interface: (term, title, artist, device) → { played: boolean, result: string }
// route() calls these by name from the registry — no device names or service
// names appear in route()'s control flow; the registry owns the mapping.

const LIBRARY_HANDLERS = {
  applemusic: (term, title, artist, device) => {
    // Local AppleScript library lookup — only meaningful on Mac (reachMethod='local').
    // Remote devices can't be queried server-side; skip so catalog chain continues.
    if (device.reachMethod !== 'local') return { played: false, result: 'remote-library-skip' }
    const searchTitle  = title || term
    const searchArtist = artist || ''
    const result = tryLibraryExactPlay(searchTitle, searchArtist)
    if (result) {
      console.log(`[router] library:applemusic → ${result}`)
      return { played: true, result }
    }
    return { played: false, result: 'not-in-library' }
  },
}

const CATALOG_HANDLERS = {
  spotify: async (term, title, artist, _device) => {
    try {
      const q = title ? `${title} ${artist || ''}`.trim() : term
      const result = await playSpotify(q)
      // playSpotify signals success with a leading ▶
      const played = result.startsWith('▶')
      console.log(`[router] catalog:spotify played=${played} → "${result}"`)
      return { played, result }
    } catch (e) {
      console.log(`[router] catalog:spotify error: ${e.message}`)
      return { played: false, result: `spotify-error: ${e.message}` }
    }
  },

  ytmusic: async (term, title, artist, _device) => {
    try {
      const q = title ? `${title} ${artist || ''}`.trim() : term
      // searchAndPlayYT verifies via the tab title (JS-free) and returns ▶ on success. The old
      // DOM read here needed Chrome's per-profile Allow-JS setting and reported false failures.
      const r = await searchAndPlayYT({ query: q })
      const played = String(r).startsWith('▶')
      console.log(`[router] catalog:ytmusic played=${played} → "${r}"`)
      return { played, result: String(r) }
    } catch (e) {
      console.log(`[router] catalog:ytmusic error: ${e.message}`)
      return { played: false, result: `ytmusic-error: ${e.message}` }
    }
  },

  // Phone's MusicKit: if the app is open (SSE connected), push event: play directly —
  // no command queue, no daemon involvement. The phone handles its own music.
  // Fall back to device_commands.json only when app is in background (SSE disconnected),
  // so the daemon or the app's next foreground poll can pick it up.
  musickit: async (term, title, artist, device) => {
    const { sendToPhone, isPhoneConnected } = await import('../../api/server.js')
    const label = `"${term}"`
    // ALBUM intent must survive the trip — the router used to flatten "new album by parmish
    // verma" into hits[0] SONG (album-ness lost before the phone ever saw it). Detect it here
    // and send a structured play_album instead of a resolved track.
    const albumM = term.match(/\b(?:new|latest|newest)?\s*album\b/i)
    if (albumM) {
      const artistGuess = term.replace(/\b(play|the|new|latest|newest|album|albums|by|of|from)\b/gi, ' ')
        .replace(/\s+/g, ' ').trim()
      const latest = /\b(new|latest|newest)\b/i.test(term)
      if (isPhoneConnected()) {
        sendToPhone('play', { action: 'play_album', query: term, artist: artistGuess, latest })
        console.log(`[router] catalog:musickit → SSE play_album artist="${artistGuess}" latest=${latest}`)
        return { played: true, result: `▶ Playing the ${latest ? 'latest ' : ''}album by ${artistGuess}` }
      }
    }
    if (isPhoneConnected()) {
      sendToPhone('play', { query: term, resolvedTitle: title ?? undefined, resolvedArtist: artist ?? undefined })
      console.log(`[router] catalog:musickit → SSE play "${term}" → ${device.id}`)
      // No device id in user-facing text — the chat is shared across phones, so "iphone_x" is noise.
      return { played: true, result: `▶ Playing ${label}` }
    }
    // App not connected — enqueue for background delivery (daemon wakes app, or app polls on next open)
    const cmd = enqueueDeviceCommand(device.id, 'play', term)
    console.log(`[router] catalog:musickit → queued ${cmd.id} for ${device.id}: ${label} (app offline)`)
    return { played: true, result: `Queued ${label} — it'll play when the app's open.` }
  },
}

// ── route() ───────────────────────────────────────────────────────────────────
// Pure registry-driven router. Contains NO hardcoded device names and NO
// hardcoded service-name branches. Adding a new device row to devices.json
// and implementing any new service in LIBRARY_HANDLERS / CATALOG_HANDLERS is
// all that's required — this function never needs editing.

export async function route(command) {
  const { sourceDevice, query, resolvedTitle, resolvedArtist } = command

  if (!sourceDevice) return '❌ No sourceDevice on command.'

  const device = getDevice(sourceDevice)
  if (!device) {
    return `❌ Unknown device "${sourceDevice}". Add a row to ~/.junior/devices.json.`
  }

  if (!isReachable(device)) {
    console.log(`[router] ${sourceDevice} offline — reachable=${device.reachable} lastSeen=${device.lastSeen}`)
    return `${sourceDevice} is offline — music command not sent.`
  }

  let term = query || ''
  const { forcedService } = command

  // Snap a likely-misheard query ("arjann dilon") to a known artist/song from Manvir's profile
  // before any search. Only fires on a strong-but-imperfect match, so correct/unknown queries pass through.
  try {
    const { correctMusicQuery } = await import('../../music/queryCorrector.js')
    const c = correctMusicQuery(term)
    if (c.matched) { console.log(`[router] query corrected: "${term}" → "${c.corrected}" (${c.score})`); term = c.corrected }
  } catch {}

  // Resolve canonical song identity against the FULL CATALOG for EVERY device — not just his
  // library/registry. Voice queries arrive garbled ("punjab dose hona by dulla"); Spotify's
  // catalog search is the most garble-tolerant resolver available (creds already configured),
  // then iTunes as backup. The phone then plays an EXACT title/artist via MusicKit instead of
  // re-guessing from the garble — the Siri "catalog snapping" architecture.
  let title  = resolvedTitle  || null
  let artist = resolvedArtist || null

  if (!title && term) {
    try {
      try { const { getControl } = await import('../../config/controls.js'); if (!getControl('music.catalogResolve')) throw new Error('catalog resolve off') } catch (e) { if (/off/.test(e.message)) throw e }
      const { searchSpotifyTracks } = await import('./spotifyTools.js')
      const hits = await searchSpotifyTracks(term, 3)
      if (hits.length) {
        // ARTIST QUERY? ("play parmish verma") — pinning hits[0] made every artist request
        // start with the SAME song + same tail (Manvir: "always same song same queue").
        // When the query IS the artist name, resolve the ARTIST only — the phone then builds
        // a shuffled top-songs queue with a different opener each time.
        const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
        const isArtistQuery = norm(hits[0].artist) === norm(term)
          || norm(hits[0].artist).includes(norm(term)) || norm(term).includes(norm(hits[0].artist))
        if (isArtistQuery) {
          artist = hits[0].artist
          console.log(`[router] catalog resolve: "${term}" is ARTIST "${artist}" — no title pin (shuffled artist queue)`)
        } else {
          title  = hits[0].song
          artist = hits[0].artist
          console.log(`[router] catalog resolve (spotify): "${term}" → "${title}" / "${artist}"`)
        }
      }
    } catch (e) { console.log(`[router] spotify catalog resolve failed: ${e.message}`) }
  }
  if (!title && term) {
    const catalogSong = await lookupCatalogSong(term)
    if (catalogSong) { title = catalogSong.title; artist = catalogSong.artist }
  }

  console.log(`[router] route: device=${sourceDevice} query="${term}" resolved="${title ?? '—'}" / "${artist ?? '—'}"${forcedService ? ` forcedService=${forcedService}` : ''}`)

  // ── Explicit service request ("play X on spotify / on apple music") ──────────
  if (forcedService) {
    if (forcedService === 'applemusic') {
      // "on apple music" names the SERVICE, and Apple Music IS a streaming catalog — library
      // first (instant, downloaded), then stream from catalog. Library-only here made Junior
      // say "not in your library" and play NOTHING for any song Manvir hadn't saved.
      const libSvc = device.services?.library
      const handler = libSvc && LIBRARY_HANDLERS[libSvc]
      if (handler) {
        const r = await handler(term, title, artist, device)
        if (r.played) return r.result
      }
      if (device.reachMethod === 'local') {
        const q = title ? `${title} ${artist || ''}`.trim() : term
        const r = await searchAndPlayCatalog({ query: q })
        if (r.startsWith('▶')) return r
      }
      return `"${title ?? term}" isn't in your Apple Music library, and catalog search came up empty too.`
    }
    // Specific catalog service (spotify / ytmusic) — skip library, use only that service
    const handler = CATALOG_HANDLERS[forcedService]
    if (!handler) return `Service "${forcedService}" isn't available on ${sourceDevice}.`
    const r = await handler(term, title, artist, device)
    return r.played ? r.result : `Couldn't find "${title ?? term}" on ${forcedService}.`
  }

  // ── Default: library first, catalog fallback with transparent "not in library" label ──
  const libSvc = device.services?.library
  let libraryMissed = false
  if (libSvc) {
    const libHandler = LIBRARY_HANDLERS[libSvc]
    if (libHandler) {
      const r = await libHandler(term, title, artist, device)
      if (r.played) return r.result
      console.log(`[router] library:${libSvc} → miss`)
      libraryMissed = true
    }
  }

  for (const svc of (device.services?.catalog ?? [])) {
    const handler = CATALOG_HANDLERS[svc]
    if (!handler) {
      console.log(`[router] no handler for service "${svc}" — skipping`)
      continue
    }
    const r = await handler(term, title, artist, device)
    if (r.played) {
      // Tell the user we left their library — they asked for Apple Music implicitly
      const label = libraryMissed ? `Not in your library — ${r.result}` : r.result
      return label
    }
    console.log(`[router] catalog:${svc} → miss, trying next`)
  }

  const tried = [libSvc, ...(device.services?.catalog ?? [])].filter(Boolean).join(', ')
  return `Couldn't find "${title ?? term}" in your library or on ${tried.replace('applemusic', 'Apple Music').replace('spotify', 'Spotify').replace('ytmusic', 'YT Music')}.`
}
