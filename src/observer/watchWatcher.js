/**
 * watchWatcher.js — turns activity sessions into a watch history.
 *
 * Junior always SAW Netflix/YouTube/VLC in window titles (ax_helper even extracts
 * show names) but nothing persisted them — so months of watching left zero trace in
 * memory. This module rides finalizeSession() in observer/index.js: consecutive
 * sessions on the same platform (title flickers, quick app switches) merge into one
 * watch session, flushed to ~/.junior/watch_history.jsonl when the user moves on.
 *
 * Consumed by: /memory-browser ("watching" section) + memorySynthesizer
 * (preferences.watching) — that's how movies finally reach Junior's memory.
 */

import fs from 'fs'
import path from 'path'
import { FILES, JUNIOR_DIR } from '../constants.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const PLATFORMS = [
  { name: 'Netflix',     re: /netflix/i },
  { name: 'YouTube',     re: /youtube/i },
  { name: 'Prime Video', re: /primevideo|prime video/i },
  { name: 'Hotstar',     re: /hotstar|jiocinema/i },
  { name: 'VLC',         re: /^vlc$/i, appMatch: true },
]

// Titles that name the platform but not the content ("Netflix", "Home", playback tabs)
const GENERIC_RE = /^(netflix|youtube|home|browse|browsing|watch|prime video|hotstar|vlc)$/i

const MERGE_GAP_MS  = 10 * 60 * 1000  // brief WhatsApp check mid-movie doesn't split the session
const MIN_WATCH_SEC = 180             // <3 min = browsing, not watching

let current = null  // { platform, title, startedAt, lastActiveAt, accumSec }

function detectPlatform(session) {
  const hay = `${session.title || ''} ${session.url || ''}`
  if (/youtube music|music\.youtube/i.test(hay)) return null  // that's listening, not watching
  for (const p of PLATFORMS) {
    if (p.appMatch ? p.re.test(session.app || '') : p.re.test(hay)) return p.name
  }
  return null
}

// Netflix playback tabs are titled just "Netflix - Audio playing" — but ax_helper's
// screen reader extracts the actual show name into screen_context.json. Use it when
// the window title gave us nothing.
function showFromScreenContext(platform) {
  if (platform !== 'Netflix') return null
  try {
    const sc = JSON.parse(fs.readFileSync(FILES.SCREEN_CONTEXT, 'utf8'))
    if (sc.app_context === 'netflix' && sc.show && !GENERIC_RE.test(sc.show) && sc.show !== 'browsing') {
      return sc.show
    }
  } catch {}
  return null
}

// Pull the content name out of a tab title; null when it only names the platform.
function meaningfulTitle(session, platform) {
  if (platform === 'VLC') {
    const t = (session.media_title || session.title || '').replace(/\.[a-z0-9]{2,4}$/i, '').trim()
    return t && !GENERIC_RE.test(t) ? t : null
  }
  let t = session.title || ''
  t = t.replace(/ [-–—] (Google Chrome|Safari|Brave|Microsoft Edge)\b.*$/i, '')
  t = t.replace(/ [-–—|] (Netflix|YouTube|Prime Video|Hotstar).*$/i, '')
  t = t.replace(/^watch\b[: ]*/i, '').trim()
  if (!t || GENERIC_RE.test(t) || /audio playing|official site/i.test(t)) return null
  return t
}

// ── Vision title probe ─────────────────────────────────────────────────────────
// Netflix playback tabs carry no show name in the title — but Gemma-4 E4B has real
// vision (verified: verbatim screen OCR, ~9s/image, no extra RAM). When a watch
// session runs 5+ min with no title, screenshot once and ask the model what's playing.
// Throttled hard: one probe per 15 min, only while the session is actually active.
let _lastProbeAt = 0
async function probeTitleWithVision() {
  if (!current || current.title) return
  const now = Date.now()
  if (now - _lastProbeAt < 15 * 60 * 1000) return
  if (now - new Date(current.startedAt).getTime() < 5 * 60 * 1000) return
  _lastProbeAt = now
  try {
    const { execSync } = await import('child_process')
    const os = await import('os')
    const shot = path.join(os.tmpdir(), `junior_watch_${process.pid}.jpg`)
    execSync(`screencapture -x -t jpg "${shot}" && sips -Z 1100 "${shot}"`, { timeout: 10000, stdio: 'ignore' })
    const img = fs.readFileSync(shot).toString('base64')
    fs.unlinkSync(shot)
    const r = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      body: JSON.stringify({
        model: MODELS.GEMMA,
        prompt: 'A video may be playing on this screen. Reply with ONLY the show or movie name if you can identify one (from visible UI, subtitles area, or recognizable content), otherwise reply NONE. No other text.',
        images: [img], stream: false,
      }),
      signal: AbortSignal.timeout(30000),
    })
    let name = ((await r.json()).response || '')
      .replace(/<\|channel\|?>thought[\s\S]*?<channel\|?>/g, '').trim().split('\n')[0].slice(0, 80)
    if (name && !/^none/i.test(name) && !GENERIC_RE.test(name) && current) {
      current.title = name
      publishWatchState()
      console.log(`[watch] vision identified: "${name}"`)
    }
  } catch (e) { console.warn('[watch] vision probe failed:', e.message) }
}

// Cross-process signal: the proactive reasoner (scheduler process) reads this to go
// quiet while he's mid-movie — a nudge during FROM episode 7 is a nudge wasted.
function publishWatchState() {
  try {
    fs.writeFileSync(path.join(JUNIOR_DIR, 'watch_state.json'), JSON.stringify(
      current ? { active: true, platform: current.platform, title: current.title || null, since: current.startedAt } : { active: false }
    ))
  } catch {}
}

function flush(reason = '') {
  if (!current) return
  const c = current
  current = null
  publishWatchState()
  if (c.accumSec < MIN_WATCH_SEC) return
  const rec = {
    platform:  c.platform,
    title:     c.title,           // best title seen during the session (null = unknown)
    minutes:   +(c.accumSec / 60).toFixed(1),
    startedAt: c.startedAt,
    endedAt:   c.lastActiveAt,
  }
  try {
    fs.appendFileSync(FILES.WATCH_HISTORY, JSON.stringify(rec) + '\n')
    console.log(`[watch] ${rec.platform}: "${rec.title ?? '?'}" — ${rec.minutes} min${reason ? ` (${reason})` : ''}`)
  } catch (e) { console.warn('[watch] append failed:', e.message) }
}

// Called from finalizeSession() with the ENDING activity session.
let _ctlW = null
import('../config/controls.js').then(m => { _ctlW = m }).catch(() => {})
export function noteActivitySession(session, durationSec) {
  try { if (_ctlW && !_ctlW.getControl('capture.watch')) return } catch {}
  if (!session) return
  const platform = detectPlatform(session)
  const endTs = new Date(new Date(session.start).getTime() + durationSec * 1000).toISOString()

  if (!platform) {
    // Long enough away from the platform → the watch session is over.
    if (current && Date.now() - new Date(current.lastActiveAt).getTime() > MERGE_GAP_MS) flush('moved on')
    return
  }

  const gapOk = current
    && current.platform === platform
    && new Date(session.start).getTime() - new Date(current.lastActiveAt).getTime() < MERGE_GAP_MS
  if (!gapOk) {
    flush('platform change')
    current = { platform, title: null, startedAt: session.start, lastActiveAt: endTs, accumSec: 0 }
  }
  current.accumSec += durationSec
  current.lastActiveAt = endTs
  const t = meaningfulTitle(session, platform) || showFromScreenContext(platform)
  if (t) current.title = t
  publishWatchState()
  if (!current.title) probeTitleWithVision().catch(() => {})
}

// Safety net: user stops watching and walks away — no further app switches would
// ever flush the session, so sweep periodically.
setInterval(() => {
  if (current && Date.now() - new Date(current.lastActiveAt).getTime() > MERGE_GAP_MS) flush('idle')
}, 5 * 60 * 1000).unref?.()
