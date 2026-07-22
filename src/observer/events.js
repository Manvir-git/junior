import '../utils/processGuard.js'
// Unified observer process.
// Replaces: junior-ax, junior-observer, junior-proactive
// Starts:   all watchers + activity synthesis + mode + proactive checks

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { spawn, execSync } from 'child_process'
import dotenv from 'dotenv'
dotenv.config()

import { JUNIOR_DIR, FILES, TIMING, TRIGGERS } from '../constants.js'

// ── New watchers ──────────────────────────────────────────────────────────────
import { startShellWatcher }           from './shellWatcher.js'
import { startAllGitWatchers }         from './gitWatcher.js'
import { startICloudWatcher }          from './icloudWatcher.js'
import { synthesizeActivity, watchScreenContext, trackMusicPlay, synthesizeMusicSession } from './activitySynthesizer.js'
import { startStateSynthesizer }        from './stateSynthesizer.js'
import { startMemorySynthesizer }       from './memorySynthesizer.js'
import { startFocusDecay }              from './focusDecay.js'
import { updateContactSeen }           from './contactTracker.js'
// checkCalendarMode import removed — was triggering macOS "access data from other apps" popup
// on every pm2 restart via osascript→Calendar. Call checkCalendarMode() on-demand only.
import { startSystemObserver,
         detectCallFromActivity }      from './systemObserver.js'
import { triggerProactive, checkOpenLoops } from '../recommendations/proactiveEngine.js'
import { runRecommendationChecks }     from '../recommendations/delivery.js'

const FOCUS_FILE      = FILES.FOCUS_EVENTS
const AX_BINARY       = path.join(process.cwd(), 'src', 'observer', 'ax_helper')
const REGISTRY_FILE   = FILES.SONG_REGISTRY

import { updateActivity, updateMusic, updateState, getState } from '../state/currentState.js'
import { observationToMemory } from '../memory/memoryManager.js'
import { updateMoodSignal } from '../music/moodWriter.js'
import { recordOutcome, classifyOutcome, inferMoodFromCoPlay, saveInferredMood } from '../music/correlationRecorder.js'
import { captureContext } from '../music/contextCapture.js'
import { noteActivitySession } from './watchWatcher.js'
import { logEvent } from '../events/logEvent.js'
import { parseUrl } from '../events/browserParser.js'

// ── Event dedup — prevents ax_helper stdout + focus_events watcher double-processing ──
const _processedEventTs = new Set()
function markProcessed(ts) {
  if (!ts) return
  _processedEventTs.add(ts)
  if (_processedEventTs.size > 500) {
    _processedEventTs.delete(_processedEventTs.values().next().value)
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
// DOUBLE-OBSERVER GUARD. junior-api and junior-dashboard `import('../observer/events.js')` only to
// reach two exported helpers (logPlayEvent, handleJuniorHelp). Importing the module used to run the
// ENTIRE observer bootstrap below a SECOND time inside those processes — two stateSynthesizers racing
// on world_state.json, two memorySynthesizers, double music logging, duplicate proactive timers.
// processGuard.js only catches errors; it does nothing about this. Fix: boot the observer stack ONLY
// when events.js is the process ENTRY point (the dedicated junior-events pm2 app), never when imported.
const IS_ENTRY = (process.env.name === 'junior-events') ||
  (!!process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url))

if (IS_ENTRY) {
  import('./proactive.js').catch(() => {}) // morning briefing only
  startSystemObserver().catch(() => {})
  startStateSynthesizer()
  startMemorySynthesizer()
  startFocusDecay()
  watchScreenContext()  // brain: understand full screen context (chat, code, browser, anything)
}
// Note: voice commands are handled by observer/index.js → agentLoop directly.
// Root index.js is NOT imported here — it loads the full agent/tool stack which
// bloats this process past its memory limit.

// ── Music state machine ───────────────────────────────────────────────────────
// Mirrors poll() + pollUniversalNowPlaying() from index.js, but event-driven.

let _track = null  // { title, artist, duration, source, startElapsed, startTs, listenedMs }

// Music context correlator state
let _prevNowPlaying   = null  // last nowplaying event received
let _trackStartContext = null  // context snapshot captured when current track started
let _pendingOutcome   = null  // isPlaying:false event waiting for next event to classify

// Session window for co-play mood inference
let _sessionTracks = []   // last 10 tracks { title, artist, mood, ts }
let _lastTrackTime = 0    // Date.now() of last track start

function getTimeOfDay(date) {
  const h = date.getHours()
  if (h >= 5  && h < 12) return 'morning'
  if (h >= 12 && h < 17) return 'afternoon'
  if (h >= 17 && h < 21) return 'evening'
  return 'night'
}

function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) } catch { return [] }
}
function saveRegistry(r) {
  const tmp = REGISTRY_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2))
  fs.renameSync(tmp, REGISTRY_FILE)
}

export function logPlayEvent(track) {
  const { title: song, artist, duration, source, startElapsed, context, ts } = track
  if (!song || !artist) return
  // Cap listened time at 1.5× the track duration at ingest — wall-clock pause pollution was
  // inflating 17% of events past 150%. The raw value is preserved so nothing is lost.
  const rawListenedMs = Number(track.listenedMs) || 0
  const capMs = duration > 0 ? Math.round(duration * 1500) : Infinity
  const listenedMs = Math.min(rawListenedMs, capMs)
  const listenedSeconds = Math.round(listenedMs / 1000)
  const completionPct = Math.min(100, duration > 0 ? Math.round((listenedSeconds / duration) * 100) : 0)
  // SKIP = moved to next track AND listened < 30 seconds
  // PAUSE = playback stopped (isPlaying = false) — NOT a skip
  // PARTIAL = listened >= 30s but completion < 80%
  // COMPLETE = completion >= 80%
  const action = completionPct >= 80 ? 'completed'
    : listenedSeconds >= 30 ? 'partial'
    : 'skipped'

  const registry = loadRegistry()
  let entry = registry.find(e =>
    e.song?.toLowerCase() === song.toLowerCase() && e.artist?.toLowerCase() === artist.toLowerCase()
  )
  const isNew = !entry
  if (!entry) {
    entry = {
      song, artist, duration_seconds: Math.round(duration), source,
      preference: { totalListenMinutes: 0, totalPlays: 0, totalSkips: 0, lastListened: null, firstListened: null, preferenceScore: 0, tier: 'neutral' },
      mood: { skipsThisWeek: 0, playsThisWeek: 0, currentMoodSignal: 'neutral' },
      metadata: { genre: null, language: null, energy: null, tempo: null, moods: [] },
      plays: [], summary: null,
    }
    registry.push(entry)
  }
  if (!entry.plays) entry.plays = []
  if (!entry.preference) entry.preference = { totalListenMinutes: 0, totalPlays: entry.total_plays ?? 0, totalSkips: entry.total_skips ?? 0, lastListened: null, firstListened: null, preferenceScore: 0, tier: 'neutral' }
  if (!entry.mood) entry.mood = { skipsThisWeek: 0, playsThisWeek: 0, currentMoodSignal: 'neutral' }

  // Honor the event's OWN timestamp when provided (offline batch flushes were collapsing whole
  // sessions into one ingest minute); fall back to now for live reports.
  let now = ts ? new Date(ts) : new Date()
  if (isNaN(now.getTime())) now = new Date()
  entry.plays.push({
    // date AND time both in LOCAL time — toISOString() gave the UTC day, so 00:00-05:30 IST
    // plays landed a day early when profileBuilder reconstructed `${date}T${time}` as local.
    date: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
    time: now.toTimeString().slice(0, 5),
    time_of_day: context?.timeOfDay || getTimeOfDay(now),
    start_position: Math.round(startElapsed ?? 0),
    listened_seconds: listenedSeconds,
    completion_percent: completionPct,
    // raw pre-cap value, only when the cap actually bit (keeps entries lean)
    ...(rawListenedMs > listenedMs ? { rawListenedMs } : {}),
    action, source,
    // rich per-command context from the phone (null for Mac-watcher plays) — lets Junior
    // reason over WHY a song played (mood, the command, weekday/weekend, queue position).
    ...(context ? {
      mood:        context.mood        ?? null,
      lane:        context.lane        ?? null,
      query:       context.query       ?? null,
      day_type:    context.dayType     ?? null,
      queue_pos:   context.position    ?? null,
      device:      context.deviceId    ?? null,
    } : {}),
  })
  if (action === 'skipped') {
    entry.preference.totalSkips++
    entry.mood.skipsThisWeek = (entry.mood.skipsThisWeek ?? 0) + 1
  } else {
    entry.preference.totalPlays++
    entry.preference.totalListenMinutes = (entry.preference.totalListenMinutes ?? 0) + listenedSeconds / 60
    entry.mood.playsThisWeek = (entry.mood.playsThisWeek ?? 0) + 1
  }
  // ISO strings compare lexicographically — honored batch timestamps may arrive out of order,
  // so first/last must be min/max, not blind assignment. (These stay UTC ISO — only the
  // per-play date/time fields above are local, since profileBuilder reconstructs those as local.)
  const nowStr = now.toISOString()
  if (!entry.preference.firstListened || nowStr < entry.preference.firstListened) entry.preference.firstListened = nowStr
  if (!entry.preference.lastListened  || nowStr > entry.preference.lastListened)  entry.preference.lastListened  = nowStr
  entry.preference.preferenceScore = entry.preference.totalPlays * 2 - entry.preference.totalSkips
  if (entry.preference.preferenceScore > 15)     entry.preference.tier = 'loved'
  else if (entry.preference.preferenceScore > 5) entry.preference.tier = 'liked'
  else                                            entry.preference.tier = 'neutral'
  entry.total_plays = entry.preference.totalPlays
  entry.total_skips = entry.preference.totalSkips
  if (entry.plays.length > 50) entry.plays = entry.plays.slice(-50)
  saveRegistry(registry)
  console.log(`[music] logged: "${song}" — ${action} (${completionPct}%) [${source}]`)

  // brain: track for session-level mood classification
  if (action !== 'skipped') trackMusicPlay(song, artist)

  // async: auto-tag mood for new songs
  if (isNew) {
    const score = entry.total_plays * 2 - entry.total_skips * 3
    import('../tools/spotify.js').then(async ({ getTrackMoods, classifyWithLLM, loadMoodIndex, updateMoodIndex }) => {
      try {
        const idx = loadMoodIndex()
        const norm = s => s?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? ''
        const tagged = Object.values(idx).flat().some(s =>
          norm(s.song) + norm(s.artist) === norm(song) + norm(artist)
        )
        if (tagged) return
        const spotifyResult = await getTrackMoods(song, artist).catch(() => null)
        if (spotifyResult?.moods?.length) {
          updateMoodIndex(song, artist, spotifyResult.moods, score, { spotifyId: spotifyResult.spotifyId })
          return
        }
        classifyWithLLM([{ song, artist }]).then(res => {
          updateMoodIndex(song, artist, res?.[0]?.moods ?? [], score)
        }).catch(() => {})
      } catch {}
    }).catch(() => {})
  }
}

function processMusicEvent(event) {
  const { title, artist, duration, elapsed, isPlaying, source } = event
  const key = `${title}__${artist}`
  const now  = Date.now()

  if (_track && _track.key !== key) {
    // Track changed — finalize previous
    if (_track.lastElapsed != null && elapsed != null) {
      // Use elapsed time delta where possible (more accurate than wall clock)
      // but cap at duration to handle seeks
    }
    _track.listenedMs = now - _track.startTs
    logPlayEvent(_track)
    _track = null
  }

  if (!isPlaying) {
    if (_track) {
      _track.listenedMs = now - _track.startTs
      const listenedSec = _track.listenedMs / 1000
      if (listenedSec >= 30) {
        _track = null
        // Music stopped after meaningful listen — synthesize session mood
        synthesizeMusicSession().catch(() => {})
      } else {
        logPlayEvent(_track)
        _track = null
      }
    }
    return
  }

  if (!_track) {
    _track = { key, title, artist, duration, source, startElapsed: elapsed, startTs: now, listenedMs: 0, lastElapsed: elapsed }
    updateMusic({ title, artist, source })
    console.log(`[music] tracking: "${title}" by ${artist} (${source})`)
    if (artist) {
      try { observationToMemory({ type: 'music_playing', data: { artist }, timestamp: new Date().toISOString(), confidence: 0.8 }) } catch {}
    }
  } else {
    _track.lastElapsed = elapsed
  }
}

// Ensure focus events file exists
if (!fs.existsSync(FOCUS_FILE)) {
  fs.mkdirSync(JUNIOR_DIR, { recursive: true })
  fs.writeFileSync(FOCUS_FILE, '')
}

// ── Start watchers ────────────────────────────────────────────────────────────

if (IS_ENTRY) {
  startShellWatcher()
  startAllGitWatchers()
  startICloudWatcher()

  // Mac-side phone channels: notifications DB + Continuity call log
  import('./phoneChannels.js').then(m => m.startPhoneChannels()).catch(e =>
    console.warn('[events] phoneChannels failed:', e.message))
}

// ── Idle detection ─────────────────────────────────────────────────────────────
// ax_helper only fires on CHANGES — leave Chrome open and walk away for 2h and that
// whole stretch counts as active browsing. Poll HID idle time; once idle crosses
// 5 min, finalise the open session (its true active duration ends here). The
// resulting activity gap then reads as "away" in the day ledger.
let _idleFinalized = false
if (IS_ENTRY) setInterval(() => {
  try {
    const out = execSync("ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print $NF; exit}'",
      { encoding: 'utf8', timeout: 5000, stdio: 'pipe' })
    const idleSec = parseInt(out.trim(), 10) / 1e9
    if (!Number.isFinite(idleSec)) return
    if (idleSec > 300 && _axSession && !_idleFinalized) {
      console.log(`[events] idle ${Math.round(idleSec / 60)}min — closing active session (${_axSession.app})`)
      finaliseAxSession()
      _idleFinalized = true
    } else if (idleSec < 60) {
      _idleFinalized = false
    }
  } catch {}
}, 60 * 1000)

// ── mac_activity.json writer ──────────────────────────────────────────────────
// Mirrors observer/index.js logic: on each app_switch, finalise the previous
// session (start → now = duration_sec) and append to mac_activity.json.

const ACTIVITY_FILE  = FILES.MAC_ACTIVITY
const MAX_SESSIONS   = 2000

if (!fs.existsSync(ACTIVITY_FILE)) fs.writeFileSync(ACTIVITY_FILE, '[]')

let _axSession = null  // { start, app, bundleId, title, url }

let _ctlAct = null
import('../config/controls.js').then(m => { _ctlAct = m }).catch(() => {})
function finaliseAxSession() {
  if (!_axSession) return
  try { if (_ctlAct && !_ctlAct.getControl('capture.activity')) { _axSession = null; return } } catch {}
  const duration_sec = Math.round((Date.now() - new Date(_axSession.start).getTime()) / 1000)
  if (duration_sec >= 2) {
    try {
      const sessions = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
      sessions.push({ ..._axSession, duration_sec })
      if (sessions.length > MAX_SESSIONS) sessions.splice(0, sessions.length - MAX_SESSIONS)
      const tmp = ACTIVITY_FILE + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2))
      fs.renameSync(tmp, ACTIVITY_FILE)
    } catch {}
    // Watch history: merge consecutive Netflix/YouTube/VLC sessions → watch_history.jsonl.
    // (observer/index.js has the same hook, but THIS mirror is what actually runs under pm2.)
    try { noteActivitySession(_axSession, duration_sec) } catch {}

    // Chat observer trigger: leaving WhatsApp/Messages after meaningful use (>20s) means
    // new messages were likely read — poke chatObserver (it polls this file every 3s).
    // This write lived only in observer/index.js (not run by pm2), so the desktop-DB chat
    // reader (incl. the ONLY iMessage pipeline) never fired.
    try {
      const endedApp = (_axSession.app || '').toLowerCase()
      const chatType = endedApp.includes('whatsapp') ? 'whatsapp'
        : endedApp === 'messages' ? 'imessage' : null
      if (chatType && duration_sec >= 20) {
        fs.writeFileSync(path.join(JUNIOR_DIR, 'chat_trigger.json'), JSON.stringify({
          app: chatType, since: _axSession.start, duration_sec, ts: Date.now(),
        }))
      }
    } catch {}

    // Durable day record. mac_activity.json rolls over (~24h) — the daily event files are
    // the only long-term store, and the app_session/page_visited logEvent calls lived ONLY
    // in observer/index.js which no pm2 service runs. Result: events/*.jsonl held 1-40
    // events/DAY while 100+ real sessions happened — every downstream "what did Manvir do"
    // job was learning from starvation. This is the fix.
    if (duration_sec >= 5) {
      logEvent('work', 'app_session', {
        app: _axSession.app,
        windowTitle: (_axSession.title || '').slice(0, 120),
        url: _axSession.url || null,
        duration_sec,
      }, 'ax_mirror').catch(() => {})
      if (_axSession.url) {
        const parsed = parseUrl(_axSession.url)
        logEvent('browser', 'page_visited', {
          url: _axSession.url,
          domain: parsed.domain,
          title: (_axSession.title || '').slice(0, 120),
          category: parsed.category,
          isSearch: parsed.isSearch,
          searchQuery: parsed.searchQuery,
        }, 'ax_mirror').catch(() => {})
      }
    }
  }
  _axSession = null
}

// ── ax_helper subprocess ──────────────────────────────────────────────────────

let axProcess = null
let chatObserverRunning = false
const STARTUP_TS = Date.now()  // suppress chatObserver for 15s after boot to avoid TCC prompts

function startAxHelper() {
  if (!fs.existsSync(AX_BINARY)) {
    console.log('[events] ax_helper binary not found — run: swiftc src/observer/ax_helper.swift -framework ApplicationServices -framework AppKit -o src/observer/ax_helper')
    return
  }

  axProcess = spawn(AX_BINARY, [], { stdio: ['ignore', 'pipe', 'pipe'] })

  let lineBuffer = ''

  axProcess.stdout.on('data', (chunk) => {
    lineBuffer += chunk.toString()
    const lines = lineBuffer.split('\n')
    lineBuffer = lines.pop() ?? ''  // keep incomplete line

    for (const line of lines) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      markProcessed(event.ts)

      // Junior help trigger — intercept before anything else
      if (event.event === 'junior_help') {
        console.log('[junior] 🧠 help triggered from:', event.app,
          '| instruction:', (event.instruction || '').slice(0, 80))
        handleJuniorHelp(event).catch(e =>
          console.warn('[junior] help error:', e.message))
        continue  // skip synthesizeActivity for this event
      }

      // Track app sessions → mac_activity.json
      if (event.event === 'app_switch' && event.app) {
        finaliseAxSession()
        _axSession = {
          start:    event.ts ?? new Date().toISOString(),
          app:      event.app,
          bundleId: event.bundleId ?? '',
          title:    event.windowTitle ?? event.title ?? '',
          url:      event.url ?? null,
        }
        // Wake detection — fire morning brief on first activity of the day
        import('../recommendations/wakeDetector.js').then(m =>
          m.feedWakeSignal({ kind: 'mac_activity', ts: event.ts ?? new Date().toISOString() })
        ).catch(() => {})
        // Anticipation: coding session starting after a real break → focus-mix offer
        if (/\b(code|cursor|xcode|terminal|iterm|warp)\b/i.test(event.app || '')) {
          import('./proactiveHooks.js').then(m => m.onCodingStart?.()).catch(() => {})
        }
        // Closure: switching to a meeting app closes open calendar/meeting loops
        if (/zoom|meet\.google|teams|webex/i.test(`${event.app} ${event.windowTitle || ''}`)) {
          import('../memory/closureMatcher.js').then(m =>
            m.checkClosure({ kind: 'meeting_window', app: event.app, windowTitle: event.windowTitle, ts: event.ts }).catch(() => {})
          ).catch(() => {})
        }
      }

      // Trigger synthesis on meaningful events (skip raw typing noise)
      if (event.event !== 'typing') {
        synthesizeActivity(event.event, event).catch(() => {})
      }

      // On-demand chat observer when WhatsApp/Messages becomes active.
      // BROKEN BEFORE: this called m.runChatObserver() — a function chatObserver.js never
      // exported — so it silently did NOTHING since forever (observer state frozen at May 10).
      // The module actually works via its own 3s poll of chat_trigger.json; importing it once
      // starts that loop, and finaliseAxSession (below) writes the trigger when a chat-app
      // session ends. Skip first 15s after startup — avoids TCC prompt on every restart.
      const appName = (event.app ?? '').toLowerCase()
      if (event.event === 'app_switch' && (appName.includes('whatsapp') || appName.includes('messages'))) {
        if (!chatObserverRunning && Date.now() - STARTUP_TS > 15000) {
          chatObserverRunning = true   // import once per process — module is self-scheduling
          import('./chatObserver.js').catch(() => { chatObserverRunning = false })
        }
      }
    }
  })

  axProcess.stderr.on('data', (d) => {
    process.stderr.write('[ax_helper] ' + d.toString())
  })

  axProcess.on('exit', (code) => {
    console.log(`[events] ax_helper exited (code ${code}) — restarting in 5s`)
    axProcess = null
    setTimeout(startAxHelper, 5000)
  })

  console.log('[events] ax_helper started as child process')
}

if (IS_ENTRY) startAxHelper()

// ── Now Playing — event-driven via junior-nowplaying process ─────────────────
// nowplaying_watcher (standalone pm2 process) writes a JSON line to
// nowplaying_events.jsonl whenever track or playback state changes.
// fs.watch fires immediately on each write — no polling needed.

const NP_EVENTS_FILE = FILES.NOWPLAYING_EVENTS
if (!fs.existsSync(NP_EVENTS_FILE)) fs.writeFileSync(NP_EVENTS_FILE, '')

let _npOffset = fs.statSync(NP_EVENTS_FILE).size  // skip existing lines on startup

if (IS_ENTRY) fs.watch(NP_EVENTS_FILE, () => {
  try {
    const stat = fs.statSync(NP_EVENTS_FILE)
    if (stat.size <= _npOffset) return  // truncation — reset
    const buf = Buffer.alloc(stat.size - _npOffset)
    const fd  = fs.openSync(NP_EVENTS_FILE, 'r')
    fs.readSync(fd, buf, 0, buf.length, _npOffset)
    fs.closeSync(fd)
    _npOffset = stat.size

    const lines = buf.toString('utf8').split('\n').filter(l => l.trim())
    for (const line of lines) {
      try {
        const event = JSON.parse(line)
        processMusicEvent(event)

        // ── Music context correlator ──────────────────────────────────────────
        // Classify outcome for the previous stop event now that we have next event
        if (_pendingOutcome) {
          const outcome = classifyOutcome(_pendingOutcome, event)
          if (outcome !== 'unknown' && _trackStartContext) {
            recordOutcome(_pendingOutcome, outcome, _trackStartContext).catch(() => {})
          }
          _pendingOutcome = null
        }

        if (!event.isPlaying && event.rate === 0) {
          _pendingOutcome = event
        }

        if (event.isPlaying && event.rate === 1) {
          if (event.title !== _prevNowPlaying?.title) {
            _trackStartContext = captureContext()
            ;(async () => {
              // Session boundary: gap > 30min resets session window
              const gap = Date.now() - _lastTrackTime
              if (_lastTrackTime > 0 && gap > 30 * 60 * 1000) _sessionTracks = []

              const result      = await updateMoodSignal(event).catch(() => ({ primary: null }))
              const currentMood = result?.primary ?? null

              _sessionTracks.push({ title: event.title, artist: event.artist, mood: currentMood, ts: Date.now() })
              if (_sessionTracks.length > 10) _sessionTracks.shift()
              _lastTrackTime = Date.now()

              if (currentMood === null) {
                const inference = inferMoodFromCoPlay(event.title, event.artist, _sessionTracks)
                if (inference) {
                  const surrounding = _sessionTracks.filter(t =>
                    !(t.title === event.title && t.artist === event.artist) && t.mood
                  )
                  const moodCounts = {}
                  for (const t of surrounding) moodCounts[t.mood] = (moodCounts[t.mood] ?? 0) + 1
                  const dominant = Object.entries(moodCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? inference.mood

                  saveInferredMood(event.title, event.artist, inference, {
                    session_dominant_mood: dominant,
                    surrounding_count: surrounding.length,
                  }).catch(() => {})

                  _sessionTracks[_sessionTracks.length - 1].mood = inference.mood
                }
              }
            })().catch(() => {})
          }
        }

        _prevNowPlaying = event
        // ─────────────────────────────────────────────────────────────────────

      } catch {}
    }
  } catch {}
})

if (IS_ENTRY) console.log('[events] nowplaying watcher started — watching nowplaying_events.jsonl')

// ── focus_events.jsonl watcher ────────────────────────────────────────────────
// junior-ax (standalone PM2) writes app_switch / focus_change events here.
// We tail-read new bytes, skip "unchanged" deep contexts, update mac_activity,
// and trigger synthesis only when content actually changed.

let _focusWatchOffset = fs.existsSync(FOCUS_FILE)
  ? fs.statSync(FOCUS_FILE).size
  : 0
let _focusWatchOff = _focusWatchOffset  // mutable ref via closure

if (IS_ENTRY) fs.watch(FOCUS_FILE, () => {
  try {
    const stat = fs.statSync(FOCUS_FILE)
    if (stat.size <= _focusWatchOff) return
    const buf = Buffer.alloc(stat.size - _focusWatchOff)
    const fd  = fs.openSync(FOCUS_FILE, 'r')
    fs.readSync(fd, buf, 0, buf.length, _focusWatchOff)
    fs.closeSync(fd)
    _focusWatchOff = stat.size

    const lines = buf.toString('utf8').split('\n').filter(l => l.trim())
    for (const line of lines) {
      let event
      try { event = JSON.parse(line) } catch { continue }

      // Skip events already processed via ax_helper stdout pipe
      if (event.ts && _processedEventTs.has(event.ts)) continue

      // Skip events where deepContext says nothing new
      const ctx = event.deepContext
      if (ctx) {
        const skippedCtx = ['unchanged', 'no_new_messages', 'terminal_skipped', 'terminal_junior', 'blocked_by_user']
        if (skippedCtx.includes(ctx.app_context)) continue
      }

      // Track app sessions → mac_activity.json
      if (event.event === 'app_switch' && event.app) {
        // Finalise previous session — derive duration before _axSession is replaced
        if (_axSession?.start && _axSession?.app) {
          const duration_min = Math.round((Date.now() - new Date(_axSession.start).getTime()) / 60000)
          const prevApp = _axSession.app
          const hour = new Date(_axSession.start).getHours()

          try { observationToMemory({ type: 'app_switched', data: { app: prevApp, duration_min }, timestamp: event.ts, confidence: 0.9 }) } catch {}

          const WORK_APPS = new Set(['Code', 'Xcode', 'Terminal', 'iTerm2', 'Cursor'])
          if (duration_min >= 5 && WORK_APPS.has(prevApp)) {
            try { observationToMemory({ type: 'work_session_ended', data: { app: prevApp, duration_minutes: duration_min, hour }, timestamp: event.ts, confidence: 0.85 }) } catch {}
          }
        }

        finaliseAxSession()
        _axSession = {
          start:    event.ts ?? new Date().toISOString(),
          app:      event.app,
          bundleId: event.bundleId ?? '',
          title:    event.windowTitle ?? event.title ?? '',
          url:      event.url ?? null,
        }
        // Wake detection — fire morning brief on first activity of the day
        import('../recommendations/wakeDetector.js').then(m =>
          m.feedWakeSignal({ kind: 'mac_activity', ts: event.ts ?? new Date().toISOString() })
        ).catch(() => {})
        // Anticipation: coding session starting after a real break → focus-mix offer
        if (/\b(code|cursor|xcode|terminal|iterm|warp)\b/i.test(event.app || '')) {
          import('./proactiveHooks.js').then(m => m.onCodingStart?.()).catch(() => {})
        }
      }

      // Only synthesize on genuinely new content
      if (event.event !== 'typing') {
        synthesizeActivity(event.event, event).catch(() => {})

        if (event.event === 'app_switch' || event.event === 'focus_change') {
          // Detect call apps and write inCall into activity section
          const inCall = detectCallFromActivity(event.app ?? '', event.windowTitle ?? '')
          updateState('activity', {
            app:         event.app,
            bundleId:    event.bundleId,
            windowTitle: event.windowTitle,
            category:    event.deepContext?.app_context ?? 'unknown',
            hasError:    event.deepContext?.has_error   ?? false,
            errorText:   event.deepContext?.error_text  ?? null,
            contact:     event.deepContext?.contact     ?? null,
            newMessages: event.deepContext?.recent_messages ?? null,
            inCall,
          })

          // Proactive trigger: only on significant transitions (30+ min session ending)
          const prevState = getState()
          const sessionMins = prevState.activity?.sessionMinutes ?? 0
          if (event.event === 'app_switch' && sessionMins > 30) {
            triggerProactive(TRIGGERS.APP_TRANSITION).catch(() => {})
          }

          // Proactive trigger: error detected in VS Code
          if (event.deepContext?.has_error && event.deepContext?.error_text) {
            triggerProactive(TRIGGERS.CODING_ERROR).catch(() => {})
          }

          // Track contact across all platforms — WhatsApp, iMessage, Telegram, Instagram web, etc.
          if (event.deepContext?.contact) {
            const preview = event.deepContext.recent_messages?.slice(-1)?.[0] ?? null
            updateContactSeen(event.deepContext.contact, event.app ?? 'unknown', { messagePreview: preview })
          }

          // Proactive trigger: new important message
          if (event.deepContext?.contact && event.deepContext?.recent_messages?.length) {
            triggerProactive(TRIGGERS.NEW_MESSAGE).catch(() => {})
          }
        }
      }
    }
  } catch {}
})

if (IS_ENTRY) console.log('[events] focus_events watcher started')

// Calendar auto-polling removed — was triggering macOS "access data from other apps" popup
// on every pm2 restart. Calendar tools still work on-demand when user asks Junior directly.

// ── Git commit trigger ────────────────────────────────────────────────────────
// gitWatcher emits shell_command events with domain='work'; detect commit lines

import { getTodayEvents } from '../events/logEvent.js'
import { MODELS } from '../constants.js'

let _lastKnownCommitCount = 0
if (IS_ENTRY) setInterval(() => {
  try {
    const workEvents = getTodayEvents('work')
    const commits = workEvents.filter(e => e.event === 'shell_command' &&
      (e.data?.command ?? '').startsWith('git commit'))
    if (commits.length > _lastKnownCommitCount) {
      _lastKnownCommitCount = commits.length
      triggerProactive(TRIGGERS.GIT_COMMIT).catch(() => {})
    }
  } catch {}
}, 30 * 1000)

// ── Long-idle check ───────────────────────────────────────────────────────────
// Every 30 min: if state hasn't updated in 2h, trigger proactive

if (IS_ENTRY) setInterval(() => {
  try {
    const state = getState()
    const lastUpdate = new Date(state.updatedAt || 0)
    const idleMins = (Date.now() - lastUpdate) / 60000
    if (idleMins > 120) {
      triggerProactive(TRIGGERS.LONG_IDLE).catch(() => {})
    }
  } catch {}
}, 30 * 60 * 1000)

// ── Ambient check — periodic proactive pulse ──────────────────────────────────
// Every 35 min during waking hours. triggerProactive decides whether anything is worth saying.
// Longer interval = more selective, less spammy.

function isWakingHours() {
  const h = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false })
  const hr = parseInt(h, 10)
  return hr >= 7 && hr < 25  // 7am to 1am
}

if (IS_ENTRY) setInterval(() => {
  if (!isWakingHours()) return
  triggerProactive(TRIGGERS.AMBIENT).catch(() => {})
}, TIMING.AMBIENT_INTERVAL_MS)

// ── Recommendation checks — every 15 min ─────────────────────────────────────
// Hydration, focus, workout, music mood etc. — all gated by their own cooldowns.

if (IS_ENTRY) setInterval(() => {
  if (!isWakingHours()) return
  runRecommendationChecks().catch(() => {})
}, TIMING.RECS_INTERVAL_MS)

// ── Open loop check — once per hour during waking hours ───────────────────────
if (IS_ENTRY) setInterval(() => {
  if (!isWakingHours()) return
  checkOpenLoops().catch(() => {})
}, 60 * 60 * 1000)

// ── Initial synthesis on startup ──────────────────────────────────────────────

if (IS_ENTRY) setTimeout(() => {
  synthesizeActivity(TRIGGERS.STARTUP).catch(() => {})
}, 3000)

// First ambient check 5 min after startup (not immediately)
if (IS_ENTRY) setTimeout(() => {
  if (isWakingHours()) triggerProactive(TRIGGERS.AMBIENT).catch(() => {})
}, TIMING.CALENDAR_CACHE_MS)

// ── Smart proactive: new email + new jobs ─────────────────────────────────────

let _lastEmailCheck = 0
let _lastEmailTs    = ''
let _lastJobCount   = 0

if (IS_ENTRY) setInterval(async () => {
  if (!isWakingHours()) return
  const now = Date.now()
  if (now - _lastEmailCheck < 10 * 60 * 1000) return  // check every 10 min
  _lastEmailCheck = now

  try {
    // Check for new important emails since last check
    const { searchEmails } = await import('../tools/email.js')
    const result = await searchEmails({ query: 'is:unread newer_than:15m', maxResults: 5 })
    const emails = Array.isArray(result) ? result : result?.emails ?? []
    if (emails.length > 0) {
      const latestTs = emails[0]?.date ?? ''
      if (latestTs && latestTs !== _lastEmailTs) {
        _lastEmailTs = latestTs
        const senders = emails.map(e => e.from?.split('<')[0].trim() || e.from).slice(0, 2).join(', ')
        const subject  = emails[0]?.subject ?? 'new message'
        // Inject context so proactiveEngine can reference it
        process.env._PROACTIVE_EMAIL_HINT = `New email from ${senders}: "${subject}"${emails.length > 1 ? ` (+${emails.length - 1} more)` : ''}`
        await triggerProactive(TRIGGERS.NEW_EMAIL).catch(() => {})
        delete process.env._PROACTIVE_EMAIL_HINT
      }
    }
  } catch {}

  try {
    // Check if job discovery found new matches since last check
    const { FILES } = await import('../constants.js')
    const { readFileSync, writeFileSync } = await import('fs')
    let rawJobs = '[]'
    try { rawJobs = readFileSync(FILES.SEEN_JOBS, 'utf-8') } catch {}
    const jobs = JSON.parse(rawJobs)
    if (!Array.isArray(jobs)) return
    const unnotified = jobs.filter(j => (j.score ?? 0) >= 3 && !j._notified)
    if (unnotified.length > 0) {
      const top = unnotified[0]
      // Mark ALL unnotified high-score jobs as notified now — prevents re-fire on restart
      for (const j of unnotified) j._notified = true
      try { writeFileSync(FILES.SEEN_JOBS, JSON.stringify(jobs, null, 2)) } catch {}
      process.env._PROACTIVE_JOB_HINT = `New job match: ${top.title ?? 'role'} at ${top.company ?? 'company'} (score ${top.score})`
      await triggerProactive(TRIGGERS.NEW_JOB).catch(() => {})
      delete process.env._PROACTIVE_JOB_HINT
    }
  } catch {}
}, 60 * 1000)  // poll every 1 min, but email check is rate-limited to 10 min

// ── Junior Help — triggered by "junior help ..." typed in any textbox ─────────

// ── Draft validation ──────────────────────────────────────────────────────────

function autoFixDraft(raw) {
  let d = raw.trim()
  d = d.replace(/^["']|["']$/g, '').trim()
  d = d.replace(/^(draft|reply|here is|here's|message)\s*:\s*/i, '').trim()
  return d
}

function validateDraft(draft, style) {
  const d = draft.trim()
  if (!d) return 'empty'
  if (d.length > Math.max(120, (style?.avgLength || 40) * 3)) return 'too_long'
  if (/draft|reply|here is|here's|\*\*|:\s*$/i.test(d.split('\n')[0]) && d.split('\n').length > 1) return 'has_labels'
  if (/[ऀ-ॿ]{10,}/.test(d) &&
      style?.language === 'punjabi_hinglish' &&
      !style.examples?.some(e => /[ऀ-ॿ]/.test(e))) return 'wrong_script'
  return null
}

export async function handleJuniorHelp(triggerEvent) {
  const { callLLM }                        = await import('../agent/callLLM.js')
  const { speak }                          = await import('../tools/tts.js')
  const { logInteraction, wasDeliveredWithin } = await import('../memory/interactionLedger.js')

  // 1. Read screen context
  let screenCtx = {}
  try { screenCtx = JSON.parse(fs.readFileSync(FILES.SCREEN_CONTEXT, 'utf8')) } catch {}

  // 1a. Extract active chat name early — needed for dedup key before any async work
  let activeChatName = null
  {
    const controls = screenCtx.controls || []
    for (const c of controls) {
      const m = (c.label || '').match(/Start (?:voice|video) call with (.+)$/u)
      if (m) { activeChatName = m[1].trim(); break }
    }
    if (activeChatName)
      activeChatName = activeChatName.replace(/[‎‏‪-‮]/g, '').trim()
    if (!activeChatName) {
      const windowTitle = triggerEvent.windowTitle || screenCtx.windowTitle || ''
      const stripped = windowTitle.replace(/\s*[-–|]?\s*WhatsApp\s*$/i, '').trim()
      if (stripped && !/^whatsapp$/i.test(stripped)) activeChatName = stripped
    }
  }

  // 2. Get WhatsApp session + live messages
  let activeSession   = null
  let sessionCtx      = null
  let personProfile   = null
  let manvirStyle     = ''
  let liveMessages    = []
  let styleObj        = null
  const isWhatsApp = (triggerEvent.windowTitle || '').toLowerCase().includes('whatsapp')
  if (isWhatsApp) {
    try {
      console.log('[junior] active chat detected:', activeChatName || 'unknown')

      // FIX 3: Hard stop — never guess which chat is open
      if (!activeChatName) {
        speak("I can't tell which chat is open").catch(() => {})
        return
      }
      // Privacy control: he told Junior to stay out of this chat
      try {
        const { isChatExcluded } = await import('../config/controls.js')
        if (isChatExcluded(activeChatName)) {
          speak("You told me not to read this chat, so I won't.").catch(() => {})
          return
        }
      } catch {}

      // Fetch live messages — hard stop on failure, never fall back to a different person
      const waRes = await fetch(
        `http://localhost:3850/history-by-name/${encodeURIComponent(activeChatName)}?limit=30`
      ).catch(() => null)

      if (!waRes?.ok) {
        speak("I can't read this chat yet").catch(() => {})
        return
      }

      const waData = await waRes.json()
      liveMessages = waData.messages || []

      // Find session file for style + profile enrichment (no fallback to wrong person)
      const sessDir = path.join(JUNIOR_DIR, 'sessions')
      if (fs.existsSync(sessDir)) {
        const files = fs.readdirSync(sessDir).filter(f => f.endsWith('.json'))
        const allSessions = files.map(f => {
          try { return JSON.parse(fs.readFileSync(path.join(sessDir, f), 'utf8')) } catch { return null }
        }).filter(Boolean)
        activeSession = allSessions.find(s =>
          s.chatName?.toLowerCase().includes(activeChatName.toLowerCase()) ||
          activeChatName.toLowerCase().includes(s.chatName?.toLowerCase() || ''))
      }

      // Minimal stub if no session file yet — enough to run the pipeline
      if (!activeSession) {
        activeSession = { chatName: waData.chatName || activeChatName, personKey: null, messages: [] }
      }

      // Style examples (only if personKey known)
      if (activeSession.personKey) {
        const { getPersonStyle } = await import('../whatsapp/styleAnalyzer.js')
        styleObj = await getPersonStyle(activeSession.personKey).catch(() => null)
        if (styleObj?.examples?.length > 0) {
          manvirStyle = `\nHow Manvir writes to ${activeSession.chatName} specifically:\n${styleObj.examples.map(m => `"${m}"`).join('\n')}\nMatch this EXACT style — same language (${styleObj.language}), same avg length (~${styleObj.avgLength} chars), same casualness.`
        }

        // Relationship profile
        const { readPerson } = await import('../memory/memoryManager.js')
        const person = readPerson(activeSession.personKey)
        if (person) {
          personProfile = `Relationship with ${activeSession.chatName}:
- Type: ${person.relationship_type || 'unknown'}
- Dynamic: ${person.dynamic?.trust_level || 'unknown'}
- Note: ${person.junior_note || 'none'}`
        }
      }
    } catch (e) {
      console.warn('[junior] WhatsApp context failed:', e.message)
      speak("I can't read this chat yet").catch(() => {})
      return
    }
  }

  // 3. Strip "junior help" prefix
  const rawInstruction = (triggerEvent.instruction || '').trim()
  const instruction = rawInstruction.replace(/^junior\s+help\s*/i, '').trim()

  // Double-fire guard — absorbs ax_helper regex re-fires from the same typing session
  const helpKey = `draft:${triggerEvent.app || 'unknown'}:${activeChatName || 'nochat'}:${instruction.slice(0, 30)}`
  if (wasDeliveredWithin(helpKey, 15_000)) {
    console.log('[junior] duplicate trigger suppressed:', helpKey)
    return
  }
  logInteraction({ type: 'help_trigger', topicKey: helpKey })

  const hasPersonalData = isWhatsApp ||
    !!(triggerEvent.windowTitle || '').match(/mail|messages|notes/i)

  // 4. Build context string
  const contextParts = [
    `Active app: ${triggerEvent.app || 'unknown'}`,
    `Window: ${triggerEvent.windowTitle || 'unknown'}`,
  ]
  if (screenCtx.content) {
    contextParts.push(`Screen content:\n${screenCtx.content.slice(0, 1500)}`)
  }
  if (screenCtx.controls?.length > 0) {
    contextParts.push(`Available controls: ${screenCtx.controls.map(c => c.label).filter(Boolean).join(', ')}`)
  }
  if (sessionCtx) {
    contextParts.push(`Conversation context:\n${sessionCtx}`)
  }

  // 4.5. Gate: nothing to reply to if the last message is ours
  //       (skip when user gave an explicit instruction — they may want a follow-up)
  if (isWhatsApp && !instruction && liveMessages.length > 0) {
    const lastMsg = liveMessages[liveMessages.length - 1]
    if (lastMsg?.isFromMe) {
      try {
        const { broadcastSSE } = await import('../api/server.js')
        const spoken = `You sent the last message — waiting on ${activeChatName} now.`
        speak(spoken).catch(() => {})
        broadcastSSE({ type: 'junior_help_stream', token: spoken })
        broadcastSSE({ type: 'junior_help_done' })
        logInteraction({ type: 'draft_skipped', topicKey: helpKey,
          reason: 'last_message_is_mine', chatName: activeChatName })
      } catch {}
      return
    }
  }

  // 5. Signal Mac app — Junior is thinking
  try {
    const { broadcastSSE } = await import('../api/server.js')
    broadcastSSE({ type: 'junior_help_stream', token: '' })
  } catch {}

  // 6. Speak intent while thinking
  speak(instruction ? 'On it.' : 'Let me see what you\'re working on.').catch(() => {})

  const MODEL = MODELS.GEMMA

  async function llm(messages, temp = 0) {
    let r = await callLLM(messages, [], MODEL, temp)
    if (typeof r !== 'string') r = r?.content ?? ''
    return r
  }

  let fullResponse = ''

  if (isWhatsApp && activeSession) {
    // ── STEP A: classify conversation mood (multiple choice) ──────────────────
    const moodMap = { A: 'banter', B: 'serious', C: 'question needing answer', D: 'emotional warmth' }
    let mood = 'B'

    const classifyPrompt = `Conversation:
${liveMessages.slice(-8).map(m => `[${m.time}] ${m.from}: ${m.text}`).join('\n')}

Classify this conversation's current mood. Reply with EXACTLY one letter:
A = banter/jokes between friends
B = serious discussion
C = someone asked a question needing an answer
D = emotional, needs warmth
Letter:`

    try {
      let moodResp = await llm([{ role: 'user', content: classifyPrompt }])
      moodResp = moodResp.trim().toUpperCase()
      if (!['A', 'B', 'C', 'D'].includes(moodResp[0])) {
        moodResp = await llm([
          { role: 'user', content: classifyPrompt },
          { role: 'assistant', content: moodResp },
          { role: 'user', content: 'Your last answer was invalid. Reply with only the letter A, B, C, or D.' },
        ])
        moodResp = moodResp.trim().toUpperCase()
      }
      if (['A', 'B', 'C', 'D'].includes(moodResp[0])) mood = moodResp[0]
    } catch {}

    // ── STEP B: transform — closed-book, example-adaptation ──────────────────
    const lastMessage = liveMessages.filter(m => !m.isFromMe).slice(-1)[0]?.text || ''

    // Mood C = the chat is waiting on a real ANSWER. A style-adapted reply with no
    // facts is useless there — pull web results first and let the draft carry them.
    let webFacts = ''
    if (mood === 'C' && lastMessage.length > 8) {
      try {
        const { webSearch } = await import('../tools/webSearch.js')
        const results = await webSearch(lastMessage.slice(0, 120), 4)
        if (results.length) {
          webFacts = `\nFacts from a quick web search (use them if they answer the question):\n` +
            results.slice(0, 3).map(r => `- ${r.title}: ${(r.snippet || '').slice(0, 160)}`).join('\n')
          console.log(`[junior] help: mood C — ${results.length} web results pulled`)
        }
      } catch {}
    }

    // Load style examples: try cache by personKey (derive from activeChatName if stub),
    // then supplement with live sent messages from this conversation
    if (!styleObj && activeChatName) {
      const derivedKey = activeChatName.toLowerCase()
        .replace(/[^a-z0-9]/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '')
      const { getPersonStyle } = await import('../whatsapp/styleAnalyzer.js')
      styleObj = await getPersonStyle(derivedKey).catch(() => null)
    }

    const liveStyleExamples = liveMessages
      .filter(m => m.isFromMe && m.text && m.text.length < 80)
      .slice(-8)
      .map(m => m.text)

    const cachedExamples   = styleObj?.examples || []
    const mergedExamples   = [...new Set([...liveStyleExamples, ...cachedExamples])].slice(0, 10)
    const examplesText     = mergedExamples.length > 0
      ? mergedExamples.map(e => `"${e}"`).join('\n')
      : '(no style examples yet)'

    const transformPrompt = `Here are real replies Manvir sent in this chat:
${examplesText}

Conversation mood: ${moodMap[mood]}
Last message from ${activeSession.chatName}: "${lastMessage}"
${webFacts}
Pick the example whose pattern fits best and adapt it into a reply to that last message. Output ONLY the reply text — same language and length as the examples.`

    async function getDraft(extraMessages = []) {
      return llm([{ role: 'user', content: transformPrompt }, ...extraMessages], 0.3)
    }

    try {
      let draft = await getDraft()
      draft = autoFixDraft(draft)

      const violation = validateDraft(draft, styleObj)
      if (violation) {
        const retryDraft = autoFixDraft(await getDraft([
          { role: 'assistant', content: draft },
          { role: 'user', content: `Your reply was rejected: ${violation}. Output only the message text, nothing else.` },
        ]))
        const retryViolation = validateDraft(retryDraft, styleObj)
        if (retryViolation) {
          speak("I couldn't draft something good enough").catch(() => {})
          logInteraction({ type: 'draft_failed', topicKey: helpKey, violation: retryViolation })
          try {
            const { broadcastSSE } = await import('../api/server.js')
            broadcastSSE({ type: 'junior_help_done' })
          } catch {}
          return
        }
        fullResponse = retryDraft
      } else {
        fullResponse = draft
      }
    } catch (e) {
      console.warn('[junior] WhatsApp draft error:', e.message)
      fullResponse = ''
    }

  } else {
    // ── Non-WhatsApp: single general-purpose call ─────────────────────────────
    const now     = new Date()
    const timeStr = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
    const dateStr = now.toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' })

    const systemPrompt = `You are Junior, Manvir's personal AI co-worker.
He triggered "junior help" while using ${triggerEvent.app || 'an app'}.
${hasPersonalData ? 'This involves personal data — be warm and contextual.' : 'This is a technical task — be precise and direct.'}
Be concise. Max 3 sentences unless a draft or detailed answer is clearly needed.
If in Terminal — give the exact command to run.
If in Notes/Mail — refine or draft the content directly.
Never explain what you're doing — just do it.
Current time: ${timeStr} IST, ${dateStr}.`

    // Fact-shaped instructions ("price of…", "latest…", "when is…") get real web data —
    // E4B alone would confidently invent it.
    const NEEDS_WEB_RE = /\b(price|cost|latest|news|today|score|when is|release[ds]?|compare|vs\.?|best|review|weather|kitn[ae]|kya hai|kaun|deadline|schedule)\b/i
    if (instruction && NEEDS_WEB_RE.test(instruction)) {
      try {
        const { webSearch } = await import('../tools/webSearch.js')
        const results = await webSearch(instruction.slice(0, 120), 4)
        if (results.length) {
          contextParts.push('Web search results (fresh, use these for facts):\n' +
            results.slice(0, 4).map(r => `- ${r.title}: ${(r.snippet || '').slice(0, 180)} [${r.url || ''}]`).join('\n'))
          console.log(`[junior] help: ${results.length} web results added for instruction`)
        }
      } catch {}
    }

    const fullPrompt = instruction
      ? `${instruction}\n\nContext:\n${contextParts.join('\n\n')}`
      : `Help me with what I am currently doing.\n\nContext:\n${contextParts.join('\n\n')}`

    try {
      fullResponse = await llm([{ role: 'system', content: systemPrompt }, { role: 'user', content: fullPrompt }], 0.3)
    } catch (e) {
      console.warn('[junior] callLLM error:', e.message)
      fullResponse = 'Sorry, I ran into an issue.'
    }
  }

  // 8. Stream response to Mac app overlay
  try {
    const { broadcastSSE } = await import('../api/server.js')
    broadcastSSE({ type: 'junior_help_stream', token: fullResponse })
    broadcastSSE({ type: 'junior_help_done' })
  } catch {}

  // 9. Inject into active textbox (WhatsApp, Notes, Mail, Pages)
  if (fullResponse && (isWhatsApp || (triggerEvent.app || '').match(/notes|mail|pages/i))) {
    try {
      const { execSync } = await import('child_process')
      execSync(`printf '%s' ${JSON.stringify(fullResponse)} | pbcopy`)
      await new Promise(r => setTimeout(r, 300))
      execSync(`osascript -e 'tell application "System Events" to keystroke "v" using command down'`)
      console.log('[junior] ✅ injected into textbox')
      if (isWhatsApp) {
        logInteraction({ type: 'draft', topicKey: helpKey, chatName: activeSession?.chatName, draft: fullResponse.slice(0, 200) })
      }
    } catch (e) {
      console.warn('[junior] inject error:', e.message)
    }
  }

  // 10. Speak the response — strip any label prefixes before speaking
  const cleanSpoken = fullResponse
    .replace(/^(draft|reply|here is|here's|message)\s*:\s*/i, '')
    .replace(/^\*\*[^*]+\*\*\s*/g, '')
    .trim()
  const spoken = cleanSpoken.length > 200 ? cleanSpoken.slice(0, 200) + '...' : cleanSpoken
  speak(spoken).catch(() => {})

  console.log('[junior] ✅ help complete:', fullResponse.slice(0, 100))
}

if (IS_ENTRY) {
  console.log('[junior-events] started')
  console.log('[junior-events] ax_helper:          event-driven (AXObserver)')
  console.log('[junior-events] nowplaying_watcher: event-driven (MRMediaRemote)')
  console.log('[junior-events] shell:              watching ~/.zsh_history')
  console.log('[junior-events] git:                watching .git folders')
  console.log('[junior-events] iCloud:             watching Scriptable folder')
}
