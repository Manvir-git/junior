import { execSync } from 'child_process'
import { writeFileSync, unlinkSync } from 'fs'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { agentLoop } from '../agent/agentLoop.js'
import { onBrowserActive } from './proactiveHooks.js'
import { summarizeRegistry } from '../tools/musicContext.js'
import activeWin from 'active-win'
import { logEvent } from '../events/logEvent.js'
import { parseUrl } from '../events/browserParser.js'
import { noteActivitySession } from './watchWatcher.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const JUNIOR_DIR      = path.join(os.homedir(), '.junior')
const REGISTRY_FILE   = path.join(JUNIOR_DIR, 'song_registry.json')
const ACTIVITY_FILE   = path.join(JUNIOR_DIR, 'mac_activity.json')
const OBSERVER_CONFIG = path.join(JUNIOR_DIR, 'observer_config.json')

if (!fs.existsSync(REGISTRY_FILE)) {
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify([], null, 2))
}
if (!fs.existsSync(ACTIVITY_FILE)) {
  fs.writeFileSync(ACTIVITY_FILE, JSON.stringify([], null, 2))
}
if (!fs.existsSync(OBSERVER_CONFIG)) {
  fs.writeFileSync(OBSERVER_CONFIG, JSON.stringify({
    ax_enabled: true,
    deep_content_apps: ['Code', 'Terminal', 'iTerm2', 'Telegram', 'Safari', 'Google Chrome', 'Firefox'],
    blacklist_apps: ['1Password', 'Keychain Access'],
    log_private_browser_windows: false,
    private_mode: false,
  }, null, 2))
}

// ── Mac Activity Tracker ──────────────────────────────────────────────────────

const BROWSER_BUNDLE_IDS = new Set([
  'com.apple.Safari', 'com.google.Chrome', 'org.mozilla.firefox',
  'com.microsoft.edgemac', 'com.brave.Browser',
])

const PRODUCTIVE_APPS   = new Set(['Code', 'Terminal', 'iTerm2', 'Xcode', 'Cursor', 'Warp', 'Figma', 'Notion', 'Linear'])
const DISTRACTION_APPS  = new Set(['YouTube', 'Instagram', 'Twitter', 'Reddit', 'Netflix', 'Spotify'])
const MAX_SESSIONS = 2880  // ~24h at 2 polls/min

let activitySession = null
// { start, app, bundleId, title, url, media_position_sec, media_duration_sec }

function loadObserverConfig() {
  try { return JSON.parse(fs.readFileSync(OBSERVER_CONFIG, 'utf8')) }
  catch { return { private_mode: false, blacklist_apps: [], log_private_browser_windows: false } }
}

function loadActivity() {
  try { return JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8')) }
  catch { return [] }
}

function saveActivity(sessions) {
  const tmp = ACTIVITY_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2))
  fs.renameSync(tmp, ACTIVITY_FILE)
}

function getBrowserURL(appName) {
  try {
    let script
    if (appName === 'Safari') {
      script = `tell application "Safari" to if (count of windows) > 0 then return URL of current tab of front window`
    } else {
      // Chrome / Brave / Edge
      script = `tell application "${appName}" to if (count of windows) > 0 then return URL of active tab of front window`
    }
    return execSync(`osascript -e '${script}'`, { encoding: 'utf8', timeout: 3000, stdio: 'pipe' }).trim() || null
  } catch { return null }
}

function getVLCMedia() {
  try {
    const script = `
tell application "VLC"
  if player state is playing or player state is paused then
    set pos to time
    set dur to duration
    set nm to name of current item
    return nm & "|" & pos & "|" & dur
  end if
  return ""
end tell`
    const raw = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, { encoding: 'utf8', timeout: 4000, stdio: 'pipe' }).trim()
    if (!raw) return null
    const [name, pos, dur] = raw.split('|')
    return { name: name?.trim(), position: parseInt(pos) || 0, duration: parseInt(dur) || 0 }
  } catch { return null }
}

function isPrivateBrowserWindow(title) {
  if (!title) return false
  const t = title.toLowerCase()
  return t.includes('private') || t.includes('incognito')
}

const CHAT_TRIGGER_FILE = path.join(JUNIOR_DIR, 'chat_trigger.json')
const CHAT_APPS = { 'WhatsApp': 'whatsapp', 'Messages': 'imessage' }

function finalizeSession(now) {
  if (!activitySession) return
  const duration_sec = Math.round((now - new Date(activitySession.start).getTime()) / 1000)
  if (duration_sec < 2) return  // skip sub-2s flickers
  const sessions = loadActivity()
  sessions.push({ ...activitySession, duration_sec })
  if (sessions.length > MAX_SESSIONS) sessions.splice(0, sessions.length - MAX_SESSIONS)
  saveActivity(sessions)

  // Watch history: merge consecutive Netflix/YouTube/VLC sessions → watch_history.jsonl
  try { noteActivitySession(activitySession, duration_sec) } catch {}

  // log focus/distraction event
  const category = PRODUCTIVE_APPS.has(activitySession.app) ? 'productive'
    : DISTRACTION_APPS.has(activitySession.app) ? 'distraction'
    : 'neutral'
  const focusEventName = category === 'productive' ? 'focus_started'
    : category === 'distraction' ? 'distraction_started'
    : 'app_switched'
  logEvent('work', focusEventName, {
    app: activitySession.app,
    windowTitle: activitySession.title,
    url: activitySession.url || null,
    category,
    duration_sec,
  }, 'ax_helper').catch(() => {})

  // proactive: check network quality when user starts browsing
  if (activitySession.url) {
    onBrowserActive(activitySession.url).catch(() => {})
  }

  // log browser page visit if URL present
  if (activitySession.url) {
    const parsed = parseUrl(activitySession.url)
    logEvent('browser', 'page_visited', {
      url: activitySession.url,
      domain: parsed.domain,
      title: activitySession.title,
      category: parsed.category,
      isSearch: parsed.isSearch,
      searchQuery: parsed.searchQuery,
    }, 'ax_helper').catch(() => {})
  }

  // when leaving a chat app after meaningful use (>20s), trigger chat observer
  const chatType = CHAT_APPS[activitySession.app]
  if (chatType && duration_sec >= 20) {
    try {
      fs.writeFileSync(CHAT_TRIGGER_FILE, JSON.stringify({
        app: chatType, since: activitySession.start,
        duration_sec, ts: Date.now(),
      }))
    } catch {}
  }
}

async function pollMacActivity() {
  const cfg = loadObserverConfig()
  if (cfg.private_mode) return

  let win
  try { win = await activeWin() } catch { return }
  if (!win) return

  const appName   = win.owner?.name || ''
  const bundleId  = win.owner?.bundleId || ''
  const title     = win.title || ''

  if (cfg.blacklist_apps?.includes(appName)) return

  const isBrowser  = BROWSER_BUNDLE_IDS.has(bundleId)
  const isPrivate  = isBrowser && isPrivateBrowserWindow(title)
  if (isPrivate && !cfg.log_private_browser_windows) return

  const url = isBrowser ? (win.url || getBrowserURL(appName)) : null
  const now = new Date()

  // VLC deep polling — update position on current session
  if (appName === 'VLC' && activitySession?.app === 'VLC') {
    const media = getVLCMedia()
    if (media && activitySession) {
      activitySession.media_title    = media.name
      activitySession.media_position_sec = media.position
      activitySession.media_duration_sec = media.duration
    }
  }

  const changed = !activitySession
    || activitySession.app !== appName
    || activitySession.title !== title

  if (!changed) return

  // Finalize previous session
  finalizeSession(now)

  // Start new session
  activitySession = { start: now.toISOString(), app: appName, bundleId, title, url }

  // For VLC, grab media info immediately
  if (appName === 'VLC') {
    const media = getVLCMedia()
    if (media) {
      activitySession.media_title        = media.name
      activitySession.media_position_sec = media.position
      activitySession.media_duration_sec = media.duration
    }
  }

  console.log(`[activity] ${appName}: "${title.slice(0, 60)}"`)
}

let currentTrack = null
// {
//   song, artist, duration, startPosition,
//   listenedSeconds,   — accumulates actual playing time only
//   lastPlayingTime,   — Date when play started/resumed
//   isPaused,          — boolean
// }

function getTimeOfDay(date) {
  const h = date.getHours()
  if (h >= 5  && h < 12) return 'morning'
  if (h >= 12 && h < 17) return 'afternoon'
  if (h >= 17 && h < 21) return 'evening'
  if (h >= 21 || h < 1)  return 'late_night'
  return 'night'
}

function getActivity() {
  const contextFile = path.join(JUNIOR_DIR, 'context.json')
  try {
    const ctx = JSON.parse(fs.readFileSync(contextFile, 'utf8'))
    const age = Date.now() - new Date(ctx.updated).getTime()
    if (age < 3 * 60 * 60 * 1000) return ctx.activity
  } catch {}
  const h = new Date().getHours()
  if (h >= 22 || h < 4)  return 'late_night_session'
  if (h >= 9  && h < 18) return 'day_session'
  return 'general'
}

function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) }
  catch { return [] }
}

function saveRegistry(registry) {
  const tmp = REGISTRY_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2))
  fs.renameSync(tmp, REGISTRY_FILE)
}

function findSong(registry, song, artist) {
  return registry.find(
    e => e.song.toLowerCase()   === song.toLowerCase() &&
         e.artist.toLowerCase() === artist.toLowerCase()
  )
}

export function logPlay(track) {
  const { song, artist, duration, startPosition, listenedSeconds, source = 'apple_music' } = track
  if (!song || !artist) return

  const registry = loadRegistry()
  const now = new Date()

  const completionPercent = Math.min(100, duration > 0
    ? Math.round((listenedSeconds / duration) * 100)
    : 0)

  let action
  if (completionPercent < 20 && listenedSeconds < duration * 0.2) action = 'skipped'
  else if (completionPercent >= 85)                                action = 'completed'
  else if (startPosition > 35)                                     action = 'skipped_intro'
  else                                                             action = 'partial'

  const playEntry = {
    date:               now.toISOString().split('T')[0],
    time:               now.toTimeString().slice(0, 5),
    time_of_day:        getTimeOfDay(now),
    activity:           getActivity(),
    start_position:     Math.round(startPosition ?? 0),
    listened_seconds:   Math.round(listenedSeconds),
    completion_percent: completionPercent,
    action,
    source,
  }

  let entry = findSong(registry, song, artist)
  const isNew = !entry
  if (!entry) {
    entry = {
      song,
      artist,
      duration_seconds: Math.round(duration),
      source,
      preference: {
        totalListenMinutes: 0,
        totalPlays: 0,
        totalSkips: 0,
        lastListened: null,
        firstListened: null,
        preferenceScore: 0,
        tier: 'neutral',
      },
      mood: { skipsThisWeek: 0, playsThisWeek: 0, currentMoodSignal: 'neutral' },
      metadata: { genre: null, language: null, energy: null, tempo: null, moods: [] },
      plays: [],
      summary: null,
    }
    registry.push(entry)
  }

  // Migrate entries that only have old preference schema (no plays array)
  if (!entry.plays) entry.plays = []
  if (!entry.preference) {
    entry.preference = {
      totalListenMinutes: 0,
      totalPlays: entry.total_plays ?? 0,
      totalSkips: entry.total_skips ?? 0,
      lastListened: null,
      firstListened: null,
      preferenceScore: (entry.total_plays ?? 0) * 2 - (entry.total_skips ?? 0),
      tier: 'neutral',
    }
  }
  if (!entry.mood) entry.mood = { skipsThisWeek: 0, playsThisWeek: 0, currentMoodSignal: 'neutral' }

  entry.plays.push(playEntry)

  const nowStr = now.toISOString()
  if (action === 'skipped') {
    entry.preference.totalSkips++
    entry.mood.skipsThisWeek = (entry.mood.skipsThisWeek ?? 0) + 1
  } else {
    entry.preference.totalPlays++
    entry.preference.totalListenMinutes = (entry.preference.totalListenMinutes ?? 0) + listenedSeconds / 60
    entry.mood.playsThisWeek = (entry.mood.playsThisWeek ?? 0) + 1
  }
  if (!entry.preference.firstListened) entry.preference.firstListened = nowStr
  entry.preference.lastListened = nowStr
  entry.preference.preferenceScore = entry.preference.totalPlays * 2 - entry.preference.totalSkips
  if (entry.preference.preferenceScore > 15)     entry.preference.tier = 'loved'
  else if (entry.preference.preferenceScore > 5) entry.preference.tier = 'liked'
  else                                            entry.preference.tier = 'neutral'

  // keep legacy fields in sync for any code that still reads them
  entry.total_plays = entry.preference.totalPlays
  entry.total_skips = entry.preference.totalSkips

  if (entry.plays.length > 50) entry.plays = entry.plays.slice(-50)

  saveRegistry(registry)
  console.log(`[observer] logged: "${song}" — ${action} (${completionPercent}%) [${source}]`)

  logEvent('music', 'song_played', {
    title:              song,
    artist,
    action,
    completionPercent,
    listenedSeconds:    Math.round(listenedSeconds),
    source,
    genre:              null,
    language:           null,
    mood:               null,
    energy:             null,
  }, 'music_observer').catch(() => {})

  // auto-tag mood for new songs
  if (isNew) {
    const score = entry.preference.preferenceScore
    import('../tools/spotify.js').then(async ({ getTrackMoods, classifyWithLLM, loadMoodIndex, updateMoodIndex }) => {
      try {
        const idx = loadMoodIndex()
        const tagged = Object.values(idx).flat().some(s =>
          s.song?.toLowerCase() === song.toLowerCase() && s.artist?.toLowerCase() === artist.toLowerCase()
        )
        if (tagged) return

        const spotifyResult = await getTrackMoods(song, artist).catch(() => null)
        if (spotifyResult?.moods?.length) {
          updateMoodIndex(song, artist, spotifyResult.moods, score, { spotifyId: spotifyResult.spotifyId })
          console.log(`[observer] mood-tagged "${song}" via Spotify [${spotifyResult.genres.slice(0,3).join(', ')}]: ${spotifyResult.moods.join(', ')}`)
          return
        }

        classifyWithLLM([{ song, artist }]).then(results => {
          const moods = results?.[0]?.moods ?? []
          updateMoodIndex(song, artist, moods, score)
          console.log(`[observer] mood-tagged "${song}" via LLM fallback: ${moods.join(', ') || '_untagged'}`)
        }).catch(() => {})
      } catch {}
    }).catch(() => {})
  }
}

const MOOD_KW = {
  romantic: ['romantic','romance','love','slow','soft','feelings'],
  chill:    ['chill','relax','calm','study','focus','lofi','background'],
  upbeat:   ['upbeat','pump','workout','happy','hype','motivation','energetic'],
  bhangra:  ['bhangra','punjabi','dhol'],
  party:    ['party','dance','celebration'],
  sad:      ['sad','emotional','cry','heartbreak'],
  devotional:['devotional','sufi','shabad','kirtan','qawwali','coke studio','haram','naat'],
}

function moodFromText(text) {
  const lower = String(text ?? '').toLowerCase()
  for (const [mood, kws] of Object.entries(MOOD_KW)) {
    if (kws.some(k => lower.includes(k))) return mood
  }
  return null
}

async function extendJuniorQueue() {
  const { getMusicContext, getPersonalizedSongs } = await import('../tools/musicContext.js')
  const { loadMoodIndex } = await import('../tools/spotify.js')
  const { timeOfDay } = getMusicContext()

  // 1. detect mood from current song via mood_index lookup
  const playing = currentTrack || _univTrack
  let targetMood = null
  if (playing?.song) {
    const moodIndex = loadMoodIndex()
    const norm = s => s?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? ''
    const trackKey = norm(playing.song) + norm(playing.artist ?? '')
    for (const [mood, songs] of Object.entries(moodIndex)) {
      if (mood.startsWith('_')) continue
      if (songs.some(s => norm(s.song) + norm(s.artist) === trackKey)) {
        targetMood = mood; break
      }
    }

    // 2. if not in index, try keywords in song title + artist name
    if (!targetMood) {
      targetMood = moodFromText(`${playing.song} ${playing.artist ?? ''}`)
    }
  }

  // 3. behaviour memory fallback ONLY if no signal from the actual current track
  // Skipped intentionally — time-slot habits are too coarse and cause wrong moods
  // when the user is browsing through songs that don't match the stored habit.

  // 3. build boost set from mood_index if we have a target mood
  let moodBoostKeys = null
  if (targetMood) {
    const moodIndex = loadMoodIndex()
    const norm = s => s?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? ''
    const bucket = moodIndex[targetMood] ?? []
    if (bucket.length >= 4) {
      moodBoostKeys = new Set(bucket.map(s => norm(s.song) + norm(s.artist)))
      console.log(`[observer] smart queue: mood="${targetMood}" (${bucket.length} songs available)`)
    }
  }

  const songs = getPersonalizedSongs(timeOfDay, 30, moodBoostKeys)
  if (!songs.length) return

  const safeList = songs
    .map(s => `{"${s.song.replace(/['"\\]/g, '')}", "${s.artist.replace(/['"\\]/g, '')}"}`)
    .join(', ')

  const script = `
tell application "Music"
  if player state is not playing then return "NOT_PLAYING"
  try
    set curPL to current playlist
    if (name of curPL) is not "Junior Queue" then return "NOT_JUNIOR_QUEUE"
  on error
    return "NOT_JUNIOR_QUEUE"
  end try
  set totalTracks to count of tracks of curPL
  set curDB to database ID of current track
  set curIdx to 0
  repeat with i from 1 to totalTracks
    if (database ID of (item i of tracks of curPL)) = curDB then
      set curIdx to i
      exit repeat
    end if
    if i > 200 then return "ENOUGH:200+"
  end repeat
  if curIdx = 0 then return "NOT_FOUND"
  set remaining to totalTracks - curIdx
  if remaining > 3 then return "ENOUGH:" & remaining
  set lib to first library playlist
  set songData to {${safeList}}
  set addCount to 0
  repeat with pair in songData
    set tName to item 1 of pair
    set tArtist to item 2 of pair
    try
      set results to search lib for tName
      repeat with t in results
        if (artist of t) contains tArtist or tArtist contains (artist of t) then
          duplicate t to curPL
          set addCount to addCount + 1
          exit repeat
        end if
      end repeat
    end try
    if addCount >= 15 then exit repeat
  end repeat
  return "ADDED:" & addCount
end tell`

  const tmpPath = `/tmp/junior_extend_${Date.now()}.scpt`
  try {
    writeFileSync(tmpPath, script)
    const result = execSync(`osascript "${tmpPath}"`, { encoding: 'utf8', timeout: 20000, stdio: 'pipe' }).trim()
    if (result.startsWith('ADDED:')) {
      console.log(`[observer] extended Junior Queue: +${result.split(':')[1]} songs`)
    }
  } catch {}
  finally { try { unlinkSync(tmpPath) } catch {} }
}

function poll() {
  if (loadObserverConfig().private_mode) return
  let raw
  try {
    raw = execSync(`osascript -e '
tell application "Music"
  if player state is playing then
    return (get name of current track) & "|" & (get artist of current track) & "|" & (get player position as integer) & "|" & (get duration of current track as integer) & "|playing"
  else if player state is paused then
    try
      return (get name of current track) & "|" & (get artist of current track) & "|" & (get player position as integer) & "|" & (get duration of current track as integer) & "|paused"
    end try
    return "|||0|paused"
  else
    return "|||0|stopped"
  end if
end tell'`, { encoding: 'utf8', timeout: 8000, stdio: 'pipe' }).trim()
  } catch {
    return  // Music.app not running or osascript timed out
  }

  const parts = raw.split('|')
  if (parts.length < 5) return

  const song     = parts[0]
  const artist   = parts[1]
  const position = parseInt(parts[2], 10) || 0
  const duration = parseInt(parts[3], 10) || 0
  const state    = parts[4]
  const now      = new Date()

  if (state === 'playing') {
    if (!currentTrack || currentTrack.song !== song || currentTrack.artist !== artist) {
      // track changed (or first play) — finalize previous
      if (currentTrack) {
        if (!currentTrack.isPaused) {
          currentTrack.listenedSeconds += (now - currentTrack.lastPlayingTime) / 1000
        }
        logPlay(currentTrack)
      }
      currentTrack = {
        song, artist, duration,
        startPosition:   position,
        listenedSeconds: 0,
        lastPlayingTime: now,
        isPaused:        false,
      }
      console.log(`[observer] now tracking: "${song}" by ${artist}`)
    } else if (currentTrack.isPaused) {
      // resuming same song
      currentTrack.lastPlayingTime = now
      currentTrack.isPaused = false
    }
    // else: same song still playing — do nothing
  }

  if (state === 'paused') {
    if (currentTrack && !currentTrack.isPaused) {
      currentTrack.listenedSeconds += (now - currentTrack.lastPlayingTime) / 1000
      currentTrack.isPaused = true
    }
    // do NOT call logPlay on pause
  }

  if (state === 'stopped') {
    if (currentTrack) {
      if (!currentTrack.isPaused) {
        currentTrack.listenedSeconds += (now - currentTrack.lastPlayingTime) / 1000
      }
      logPlay(currentTrack)
      currentTrack = null
    }
  }

  if (state === 'playing') {
    extendJuniorQueue().catch(() => {})
  }
}

// Music polling — disabled when running inside junior-events
// (nowplaying_watcher handles all apps event-driven via MRMediaRemote)
if (!process.env.JUNIOR_EVENTS_PARENT) {
  console.log('[observer] polling Music.app every 5s...')
  setInterval(poll, 5000)
  poll()
}

// ── Universal NowPlaying — catches Spotify, YT Music, podcasts, VLC, etc. ────
// Uses elapsedTime delta for accurate listening tracking, same depth as Apple Music poll.
let _univTrack = null, _univLastElapsed = 0, _univListened = 0

function pollUniversalNowPlaying() {
  if (loadObserverConfig().private_mode) { _univTrack = null; return }
  try {
    const raw = execSync(
      'nowplaying-cli get --json title artist album duration elapsedTime appBundleIdentifier',
      { timeout: 2000, stdio: 'pipe' }
    ).toString().trim()
    if (!raw) {
      if (_univTrack) { logPlay({ song: _univTrack.title, artist: _univTrack.artist, duration: _univTrack.duration ?? 0, startPosition: _univTrack.startElapsed ?? 0, listenedSeconds: _univListened, source: _univTrack.source }); _univTrack = null }
      return
    }
    const np = JSON.parse(raw)

    // require both title and artist — skips Netflix, YouTube videos, audio with no artist
    if (!np.title || !np.artist) {
      if (_univTrack) { logPlay({ song: _univTrack.title, artist: _univTrack.artist, duration: _univTrack.duration ?? 0, startPosition: _univTrack.startElapsed ?? 0, listenedSeconds: _univListened, source: _univTrack.source }); _univTrack = null }
      return
    }

    // if Apple Music poll is already tracking this exact song, skip (avoid double-count)
    if (currentTrack && currentTrack.song === np.title && currentTrack.artist === np.artist) {
      if (_univTrack) _univTrack = null
      return
    }

    const bundle = np.appBundleIdentifier ?? ''
    if (bundle === 'com.apple.Music' || bundle === 'com.apple.iTunes') return

    const source = bundle.includes('spotify') ? 'spotify'
      : bundle.toLowerCase().includes('chrome') ? 'youtube_music'
      : 'other'

    const key = `${np.title}__${np.artist}`

    if (_univTrack && _univTrack.key === key) {
      // same track — accumulate actual listening time via elapsedTime delta
      const elapsed = np.elapsedTime ?? 0
      if (elapsed > _univLastElapsed && (elapsed - _univLastElapsed) < 8) {
        // normal forward playback (delta < 8s means not a seek jump)
        _univListened += elapsed - _univLastElapsed
      }
      _univLastElapsed = elapsed
    } else {
      // track changed — log previous
      if (_univTrack) {
        logPlay({
          song: _univTrack.title, artist: _univTrack.artist,
          duration: _univTrack.duration ?? 0, startPosition: _univTrack.startElapsed ?? 0,
          listenedSeconds: _univListened, source: _univTrack.source,
        })
      }
      const startElapsed = np.elapsedTime ?? 0
      _univTrack     = { key, title: np.title, artist: np.artist, duration: np.duration, source, startElapsed }
      _univLastElapsed = startElapsed
      _univListened  = 0
      console.log(`[nowplaying] tracking: "${np.title}" by ${np.artist} (${source})`)
    }
  } catch {}
}

// Universal NowPlaying poll — disabled when running inside junior-events
// (nowplaying_watcher fires event-driven via MRMediaRemote)
if (!process.env.JUNIOR_EVENTS_PARENT) {
  setInterval(pollUniversalNowPlaying, 5000)
  pollUniversalNowPlaying()
}

// Mac activity tracker — disabled when running inside junior-events
// (ax_helper handles app/window tracking via AXObserver, no process spawning)
if (!process.env.JUNIOR_EVENTS_PARENT) {
  setInterval(() => pollMacActivity().catch(() => {}), 2000)
  pollMacActivity().catch(() => {})
}

// Summarize registry on startup then weekly
summarizeRegistry()
setInterval(summarizeRegistry, 7 * 24 * 60 * 60 * 1000)

// Learn routine from Mac activity + phone pings — runs daily at 3am
import('../tools/../observer/routineObserver.js').then(({ learnRoutine }) => {
  learnRoutine()
  const msUntil3am = () => {
    const now = new Date()
    const next3am = new Date(now)
    next3am.setHours(3, 0, 0, 0)
    if (next3am <= now) next3am.setDate(next3am.getDate() + 1)
    return next3am.getTime() - now.getTime()
  }
  setTimeout(function runDaily() {
    learnRoutine()
    setTimeout(runDaily, 24 * 60 * 60 * 1000)
  }, msUntil3am())
}).catch(() => {})

// voice command watcher
const VOICE_CMD_FILE = path.join(JUNIOR_DIR, 'voice_command.json')
if (!fs.existsSync(VOICE_CMD_FILE)) fs.writeFileSync(VOICE_CMD_FILE, '{}')

// initialize from file so stale commands aren't replayed on restart
let lastProcessedTimestamp = (() => {
  try {
    const cmd = JSON.parse(fs.readFileSync(VOICE_CMD_FILE, 'utf8'))
    return cmd.timestamp ? new Date(cmd.timestamp).getTime() : 0
  } catch { return 0 }
})()

async function toSpokenSentence(text, userMessage = '') {
  try {
    const toneContext = userMessage ? `\nUser said: "${userMessage.slice(0, 120)}"` : ''
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        messages: [
          { role: 'system', content: `Convert this to a single short natural spoken sentence. NEVER change times, numbers, percentages, or proper names — keep them exactly as they appear. No markdown, no lists. Plain conversational English. If already short and natural, return it as-is. Match the tone of the user's message — keep it natural and conversational. No filler endings. Reply with ONLY the sentence.${toneContext}` },
          { role: 'user', content: text.slice(0, 300) }
        ],
        stream: false,
        options: { temperature: 0.3, num_predict: 60 }
      })
    })
    const data = await res.json()
    return (data.message?.content || text).trim().replace(/['"\\`]/g, '')
  } catch {
    return text
  }
}

// poll voice_command.json every 2 seconds instead of fs.watch
// fs.watch misses atomic renames from Python's os.replace()
setInterval(async () => {
  try {
    const raw = fs.readFileSync(VOICE_CMD_FILE, 'utf8')
    const cmd = JSON.parse(raw)
    if (!cmd.transcript) return

    const cmdTime = new Date(cmd.timestamp).getTime()
    if (cmdTime <= lastProcessedTimestamp) return
    lastProcessedTimestamp = cmdTime

    console.log(`[observer] voice command: "${cmd.transcript}"`)

    logEvent('voice', 'voice_input', {
      transcript:      cmd.transcript,
      durationSeconds: null,
      wordCount:       cmd.transcript.split(/\s+/).filter(Boolean).length,
    }, 'voice_listener').catch(() => {})

    // Private mode toggle — handle directly without going through agentLoop
    const t = cmd.transcript.toLowerCase()
    if (/private mode|me time/.test(t)) {
      const cfg = loadObserverConfig()
      cfg.private_mode = true
      fs.writeFileSync(OBSERVER_CONFIG, JSON.stringify(cfg, null, 2))
      finalizeSession(new Date())
      activitySession = null
      currentTrack = null   // stop logging music
      _univTrack = null     // stop universal music tracking
      execSync(`say -v 'Reed (English (US))' -r 175 "Private mode on"`)
      return
    }
    if (/resume|stop private|exit private|normal mode/.test(t)) {
      const cfg = loadObserverConfig()
      cfg.private_mode = false
      fs.writeFileSync(OBSERVER_CONFIG, JSON.stringify(cfg, null, 2))
      execSync(`say -v 'Reed (English (US))' -r 175 "Back to normal"`)
      return
    }

    const state = JSON.parse(fs.readFileSync(
      path.join(JUNIOR_DIR, 'state.json'), 'utf8'))
    const chatIds = state.chatIds || {}
    const userId = Object.keys(chatIds).find(k => /^\d+$/.test(k))
      || Object.keys(chatIds)[0]

    if (!userId) {
      console.log('[observer] no userId found — skipping')
      return
    }

    const response = await agentLoop(cmd.transcript, userId, { isVoice: true, sourceDevice: 'mac' })
    console.log(`[observer] response: "${String(response).slice(0, 80)}"`)

    const spoken = String(response)
      .replace(/[`*_~[\]]/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\n+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/['"\\]/g, '')
      .trim()
    const sentences = spoken.split(/(?<=[.!?])\s+/).filter(s => s.length > 2)
    const clean = (sentences.slice(0, 2).join(' ') || spoken).slice(0, 300)
    const voiced = await toSpokenSentence(clean, cmd.transcript)
    execSync(`say -v 'Reed (English (US))' -r 175 "${voiced.slice(0, 200)}"`)

  } catch (e) {
    if (!e.message.includes('Unexpected end')) {
      console.error('[observer] voice poll error:', e.message)
    }
  }
}, 2000)
