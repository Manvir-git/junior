import '../utils/processGuard.js'
// Standalone nowplaying watcher — runs as junior-nowplaying pm2 process.
// Polls nowplaying-cli every 2s, dedupes by title+artist+state, and
// appends a JSON line to ~/.junior/nowplaying_events.jsonl only on change.
// junior-events watches that file with fs.watch — event-driven on its side.

import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { updateMusic } from '../state/currentState.js'

const NOWPLAYING_CLI = '/opt/homebrew/bin/nowplaying-cli'
const JUNIOR_DIR     = path.join(homedir(), '.junior')
const EVENTS_FILE    = path.join(JUNIOR_DIR, 'nowplaying_events.jsonl')
const WATCH_FILE     = path.join(JUNIOR_DIR, 'watch_history.jsonl')

// Anime/series episodes stream through MediaRemote looking like songs (series name in
// the artist field — "E1162 - Episode 1162" by "One Piece"), which put One Piece into
// the MUSIC taste profile. Title shape gives them away; they belong in watch history.
const EPISODE_RE = /^e\d{1,4}\s*[-–]|\bepisode\s*\d+\b|\bs\d{1,2}\s*e\d{1,3}\b/i

// Streaming-site tab titles arrive as the whole mess ("Watch FROM - S1E1 | Online HD |
// Streamzy") — reduce to the series name.
function seriesName(s) {
  return (s || '')
    .replace(/^watch\s+/i, '')
    .replace(/\s*[-–]\s*s\d{1,2}\s*e\d{1,3}.*$/i, '')
    .replace(/\s*\|.*$/, '')
    .trim()
}

fs.mkdirSync(JUNIOR_DIR, { recursive: true })
if (!fs.existsSync(EVENTS_FILE)) fs.writeFileSync(EVENTS_FILE, '')

let lastKey = ''
let cliFailStreak = 0  // consecutive nowplaying-cli faults; throttles error logging + backoff
let skipTicks = 0      // ticks to skip before the next attempt while the CLI is persistently down
const LOG_UNTIL = 3    // report the fault a few times, then stay quiet until it recovers

function poll() {
  if (skipTicks > 0) { skipTicks--; return }   // backoff: skip attempts while the CLI is persistently down
  let raw
  try {
    raw = execFileSync(NOWPLAYING_CLI, ['get-raw'], { timeout: 2000, encoding: 'utf8' })
  } catch (e) {
    // The CLI itself failed (missing binary / timeout) — a real fault, not "no music".
    // On macOS 15.4+ (Darwin 25.x) Apple restricted the private MediaRemote framework that
    // nowplaying-cli relies on, so `get-raw` hangs and the 2s timeout fires on EVERY poll — a
    // permanent, restart-proof ETIMEDOUT, not a transient blip. Report it a few times, then go
    // quiet: a code fix can't un-restrict MediaRemote, and each logged line re-escalates the
    // behaviour monitor (burning repair budget). Also back off from 2s to ~60s polls so we stop
    // spawning a 2s-hanging subprocess every 2s; the slow poll still catches an eventual recovery.
    if (cliFailStreak < LOG_UNTIL) {
      console.error(`[nowplaying] nowplaying-cli unavailable (${cliFailStreak + 1}×): ${e.code || e.signal || e.message}`)
    } else if (cliFailStreak === LOG_UNTIL) {
      console.error('[nowplaying] nowplaying-cli persistently unavailable — backing off to ~60s polls, silencing repeats until it recovers')
    }
    cliFailStreak++
    if (cliFailStreak > LOG_UNTIL) skipTicks = 29   // ~1 attempt/min (30 × 2s) instead of every 2s
    return
  }
  if (cliFailStreak > 0) {
    console.log(`[nowplaying] nowplaying-cli recovered after ${cliFailStreak} failed poll(s)`)
    cliFailStreak = 0
  }

  try {
    // nowplaying-cli emits empty / non-JSON output when nothing is playing. Parse
    // defensively so that case falls through to the "nothing playing" heartbeat below,
    // which keeps current_state music.asOf fresh — the supervisor's sole proof the watcher
    // is alive. Throwing here (old behaviour) silently froze music.asOf during no-music
    // stretches, so a live, polling watcher was misreported as "stuck".
    let info
    try { info = JSON.parse(raw) } catch { info = {} }

    const title    = info['kMRMediaRemoteNowPlayingInfoTitle']        ?? ''
    const artist   = info['kMRMediaRemoteNowPlayingInfoArtist']       ?? ''
    const album    = info['kMRMediaRemoteNowPlayingInfoAlbum']        ?? null
    const duration = info['kMRMediaRemoteNowPlayingInfoDuration']     ?? 0
    const elapsed  = info['kMRMediaRemoteNowPlayingInfoElapsedTime']  ?? 0
    const rate     = info['kMRMediaRemoteNowPlayingInfoPlaybackRate'] ?? 0

    if (!title) { lastKey = ''; updateMusic({ title: null, artist: null, source: null, playing: false }); return }

    const bundleId = info['kMRMediaRemoteNowPlayingInfoClientBundleIdentifier'] ?? ''
    const source = bundleId.includes('spotify')                                     ? 'spotify'
      : (bundleId === 'com.apple.Music' || bundleId === 'com.apple.iTunes')         ? 'apple_music'
      : bundleId.toLowerCase().includes('chrome') || bundleId.includes('safari')   ? 'youtube_music'
      : 'other'

    // Always update UI state so play/pause reflects in the app
    updateMusic({ title: title || null, artist, source, playing: rate > 0 })

    // Only log a new event when the song actually changes (ignore play/pause of same track)
    // Also skip if it looks like a video/movie: no artist, non-music source
    const songKey = `${title}__${artist}`
    const isMusic = artist.trim().length > 0 || source === 'spotify' || source === 'apple_music'
    if (songKey === lastKey || !isMusic || rate === 0) return
    lastKey = songKey

    // Episodes → watch history (series = the "artist"), NOT the music stream.
    if (EPISODE_RE.test(title)) {
      const rec = {
        platform:  'Anime/Series',
        title:     seriesName(artist) || title,
        episode:   title,
        minutes:   +(duration / 60).toFixed(1),
        startedAt: new Date().toISOString(),
        endedAt:   new Date(Date.now() + duration * 1000).toISOString(),
        source:    'nowplaying',
      }
      fs.appendFileSync(WATCH_FILE, JSON.stringify(rec) + '\n')
      console.log(`[nowplaying] episode → watch history: ${artist} ${title}`)
      return
    }

    const event = {
      ts: new Date().toISOString(), title, artist, album,
      duration, elapsed, rate, isPlaying: true, bundleId, source,
    }
    fs.appendFileSync(EVENTS_FILE, JSON.stringify(event) + '\n')
    console.log(`[nowplaying] ${title} — ${artist} [${source}]`)
  } catch (e) {
    console.error(`[nowplaying] poll error: ${e.message}`)
  }
}

setInterval(poll, 2000)
poll()  // immediate first check

console.log('[nowplaying] started — polling nowplaying-cli every 2s, writing changes to nowplaying_events.jsonl')
