/**
 * playerControl.js — control a PLAYING web video: seek, volume, pause/play, mute, speed, fullscreen.
 *
 * Every streaming site uses an HTML5 <video> element, so ONE generic control layer works across ZEE5,
 * YouTube, Netflix, Prime, Hotstar, Chaupal, anything. Two channels (Manvir chose BOTH):
 *   1. Junior's OWN pilot window (Playwright page.evaluate) — full control, primary.
 *   2. Manvir's Chrome via AppleScript `execute javascript` — for videos he opened himself
 *      (needs Chrome ▸ View ▸ Developer ▸ "Allow JavaScript from Apple Events" ticked once).
 *
 * TARGETING RULE (2026-07-05, after the Netflix incident): in Chrome we only ever touch
 *   (a) the tab whose URL matches the video JUNIOR itself opened (recordWebVideo),
 *   (b) a tab whose video is actually PLAYING,
 *   (c) the active tab of the front window (what he's looking at).
 * Never a paused video in a background tab — that scan once seeked/unmuted/2×'d Manvir's
 * half-watched Netflix episode.
 */

import { execFile } from 'child_process'
import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const LAST_VIDEO_FILE = join(homedir(), '.junior', 'last_web_video.json')
const LAST_VIDEO_FRESH_MS = 12 * 3600 * 1000

// Any code path that opens a web video for Manvir (playYouTubeVideo, future openers) records it
// here so control commands target THAT tab first.
export function recordWebVideo(url) {
  try { fs.writeFileSync(LAST_VIDEO_FILE, JSON.stringify({ url: String(url), ts: Date.now() })) } catch {}
}
function readWebVideo() {
  try {
    const d = JSON.parse(fs.readFileSync(LAST_VIDEO_FILE, 'utf8'))
    if (d?.url && Date.now() - (d.ts || 0) < LAST_VIDEO_FRESH_MS) return d.url
  } catch {}
  return null
}
// A stable needle for tab-URL matching (yt watch ids survive redirects; else host+path).
function urlNeedle(url) {
  try {
    const u = new URL(url)
    const v = u.searchParams.get('v')
    if (v) return `v=${v}`
    return u.hostname.replace(/^www\./, '') + u.pathname
  } catch { return url }
}

// The in-page routine: find the RIGHT video, apply an op, and report back state. Written as a
// plain expression string so it works in Playwright AND Chrome AppleScript.
// opts.needle  — only act if location.href contains it (the tab Junior opened)
// opts.playingOnly — only act on a video that is actually playing
function jsFor(op, value, { needle = null, playingOnly = false } = {}) {
  const clamp01 = 'x=>Math.max(0,Math.min(1,x))'
  const OPS = {
    forward:    `v.currentTime = Math.min((v.duration||1e9), v.currentTime + ${Number(value) || 10})`,
    back:       `v.currentTime = Math.max(0, v.currentTime - ${Number(value) || 10})`,
    seekto:     `v.currentTime = ${Number(value) || 0}`,
    seekpct:    `if(isFinite(v.duration)) v.currentTime = v.duration * ${(Number(value) || 0) / 100}`,
    pause:      `v.pause()`,
    play:       `v.play&&v.play()`,
    mute:       `v.muted = true`,
    unmute:     `v.muted = false; if(v.volume<0.05)v.volume=0.5`,
    volset:     `v.muted=false; v.volume = (${clamp01})(${(Number(value) || 0) / 100})`,
    volup:      `v.muted=false; v.volume = (${clamp01})(v.volume + ${(Number(value) || 10) / 100})`,
    voldown:    `v.volume = (${clamp01})(v.volume - ${(Number(value) || 10) / 100})`,
    speed:      `v.playbackRate = ${Number(value) || 1}`,
    fullscreen: `(v.requestFullscreen||v.webkitRequestFullscreen||function(){}).call(v)`,
    restart:    `v.currentTime = 0; v.play&&v.play()`,
  }
  const action = OPS[op] || OPS.pause
  const needleGuard = needle
    ? `if(location.href.indexOf(${JSON.stringify(needle)})===-1) return 'no-video';`
    : ''
  const pick = playingOnly
    ? `var v=vids.filter(function(x){return !x.paused})[0]; if(!v) return 'no-video';`
    : `var v=vids.filter(function(x){return !x.paused})[0] || vids.sort(function(a,b){return (b.clientWidth*b.clientHeight)-(a.clientWidth*a.clientHeight)})[0];`
  return `(function(){
    try{
      ${needleGuard}
      var vids=[].slice.call(document.querySelectorAll('video')).filter(function(v){return v.readyState>=1 && v.clientWidth>40});
      if(!vids.length) return 'no-video';
      ${pick}
      ${action};
      return JSON.stringify({ok:true, t:Math.round(v.currentTime), dur:Math.round(v.duration||0), vol:Math.round(v.volume*100), paused:v.paused, muted:v.muted, rate:v.playbackRate});
    }catch(e){ return 'err:'+e.message }
  })()`
}

// Channel 1 — Junior's own playback window.
async function runInPilot(js) {
  try {
    const { getPlaybackPage } = await import('../../agent/webPilot.js')
    const page = getPlaybackPage()
    if (!page) return null
    // run in the frame that actually has the video (players are often iframed)
    for (const fr of page.frames()) {
      const r = await fr.evaluate(js).catch(() => null)
      if (r && r !== 'no-video') return r
    }
    const top = await page.evaluate(js).catch(() => null)
    return top && top !== 'no-video' ? top : null
  } catch { return null }
}

// Channel 2 — Manvir's Chrome, via AppleScript.
// activeTabOnly: touch only the front window's active tab (what he's actually looking at).
function runInChrome(js, { activeTabOnly = false } = {}) {
  return new Promise((resolve) => {
    const esc = js.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')
    const applescript = activeTabOnly ? `
      tell application "Google Chrome"
        if (count of windows) = 0 then return "no-window"
        try
          set r to (execute (active tab of front window) javascript "${esc}")
          if r is not "no-video" and r is not missing value then return r
        end try
        return "no-video"
      end tell` : `
      tell application "Google Chrome"
        if (count of windows) = 0 then return "no-window"
        repeat with w in windows
          repeat with t in tabs of w
            try
              set r to (execute t javascript "${esc}")
              if r is not "no-video" and r is not missing value then return r
            end try
          end repeat
        end repeat
        return "no-video"
      end tell`
    execFile('/usr/bin/osascript', ['-e', applescript], { timeout: 8000 }, (err, stdout) => {
      if (err) return resolve(/not allowed|Apple Events|-1743|execute javascript/i.test(err.message) ? 'applescript-disabled' : null)
      const out = (stdout || '').trim()
      resolve(out && out !== 'no-video' && out !== 'no-window' ? out : null)
    })
  })
}

// Chrome passes in the safe order: Junior-opened tab → playing video anywhere → active tab.
async function runChromePasses(op, value) {
  const last = readWebVideo()
  if (last) {
    const r = await runInChrome(jsFor(op, value, { needle: urlNeedle(last) }))
    if (r) return r
  }
  const playing = await runInChrome(jsFor(op, value, { playingOnly: true }))
  if (playing) return playing
  return runInChrome(jsFor(op, value), { activeTabOnly: true })
}

// Public: apply a player op. Junior's window first (full control), then Manvir's Chrome.
// Returns { ok, where, state } | { ok:false, reason }.
export async function controlPlayer(op, value) {
  const pilot = await runInPilot(jsFor(op, value))
  if (pilot) return { ok: true, where: 'junior', state: safeParse(pilot) }
  const chrome = await runChromePasses(op, value)
  if (chrome === 'applescript-disabled') return { ok: false, reason: 'applescript-disabled' }
  if (chrome) return { ok: true, where: 'chrome', state: safeParse(chrome) }
  return { ok: false, reason: 'no-video' }
}

function safeParse(s) { try { return JSON.parse(s) } catch { return null } }

// Is any video currently controllable? Uses the SAME targeting rule as control — a paused video
// in a background tab must not make the gate hijack music commands.
export async function hasControllableVideo() {
  const probeBody = (extra) => `(function(){try{${extra}var v=[].slice.call(document.querySelectorAll('video')).filter(function(x){return x.readyState>=1&&x.clientWidth>40});PICK}catch(e){return 'no-video'}})()`
  const anyProbe = probeBody('').replace('PICK', `return v.length?'yes':'no-video'`)
  if (await runInPilot(anyProbe)) return true
  const last = readWebVideo()
  if (last) {
    const needleProbe = probeBody(`if(location.href.indexOf(${JSON.stringify(urlNeedle(last))})===-1) return 'no-video';`).replace('PICK', `return v.length?'yes':'no-video'`)
    if (await runInChrome(needleProbe) === 'yes') return true
  }
  const playingProbe = probeBody('').replace('PICK', `return v.filter(function(x){return !x.paused}).length?'yes':'no-video'`)
  if (await runInChrome(playingProbe) === 'yes') return true
  const activeProbe = probeBody('').replace('PICK', `return v.length?'yes':'no-video'`)
  return (await runInChrome(activeProbe, { activeTabOnly: true })) === 'yes'
}

// Is Mac music (Spotify / Apple Music) audibly playing right now? Used by the agent gate so an
// ambiguous "pause"/"volume up" prefers the MUSIC that's actually sounding over a silent video.
export function isMacMusicPlaying() {
  return new Promise((resolve) => {
    const script = `
      set out to "no"
      try
        if application "Spotify" is running then
          tell application "Spotify" to if player state is playing then set out to "yes"
        end if
      end try
      try
        if out is "no" and application "Music" is running then
          tell application "Music" to if player state is playing then set out to "yes"
        end if
      end try
      return out`
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 5000 }, (err, stdout) => {
      resolve(!err && (stdout || '').trim() === 'yes')
    })
  })
}

// Map a natural phrase → { op, value }. Returns null if it isn't a player command.
const MUSIC_NOUN_RE = /\b(music|songs?|gaana|gaane|track|playlist|spotify|apple\s*music)\b/i
const VIDEO_NOUN_RE = /\b(video|movie|film|episode|show|player|trailer|youtube|netflix|zee5|hotstar|prime|chaupal|screen)\b/i
export function parsePlayerCommand(text) {
  const m = String(text || '').toLowerCase().trim()
  // "pause the music", "next song" are MUSIC commands — a web video must not swallow them
  // (a Chrome tab hijacked "pause the music" from Spotify, seen live 2026-07-05).
  if (MUSIC_NOUN_RE.test(m) && !VIDEO_NOUN_RE.test(m)) return null
  const num = (re, d) => { const x = m.match(re); return x ? parseInt(x[1], 10) : d }
  // seek
  // "forward"/"skip 30s"/"skip ahead" = video SEEK. But a BARE "skip" (no time, no direction word)
  // is a MUSIC command — skip to the NEXT track — so it must NOT be read as a seek (Manvir: "skip can
  // be used in music as well"). Only seek when an explicit forward-direction OR a time is present.
  // ("skip the intro/ad/song/track" is always music, never a seek.)
  {
    const hasTime = /(\d+)\s*(s|sec|second|min|minute)/.test(m)
    const forwardDir = /\b(forward|fast ?forward|ffwd|ahead|aage)\b/.test(m)
    if ((forwardDir || (/\bskip\b/.test(m) && hasTime)) && !/\bskip (the )?(intro|ad|song|track)\b/.test(m))
      return { op: 'forward', value: num(/(\d+)\s*(s|sec|second|min|minute)/, 10) * (/min/.test(m) ? 60 : 1) }
  }
  if (/\b(rewind|back|go back|rewnd|peeche|replay last)\b/.test(m)) return { op: 'back', value: num(/(\d+)\s*(s|sec|second|min|minute)/, 10) * (/min/.test(m) ? 60 : 1) }
  if (/\b(restart|start over|from (the )?beginning|shuru se)\b/.test(m)) return { op: 'restart' }
  if (/\bseek to|go to|jump to\b/.test(m)) { const mm = m.match(/(\d+)\s*[:.]\s*(\d+)/); if (mm) return { op: 'seekto', value: (+mm[1]) * 60 + (+mm[2]) } }
  // volume
  const vset = m.match(/\b(?:set\s+)?(?:volume|vol|sound)\s+(?:to\s+)?(\d+)\s*%?/)
  if (vset) return { op: 'volset', value: +vset[1] }
  if (/\b(volume|vol|sound)\b.*\b(up|increase|zyada|badhao|louder|raise)\b|\b(up|increase|louder)\b.*\b(volume|vol|sound)\b/.test(m)) return { op: 'volup', value: 15 }
  if (/\b(volume|vol|sound)\b.*\b(down|decrease|kam|ghatao|lower|quieter)\b|\b(down|decrease|lower|quieter)\b.*\b(volume|vol|sound)\b/.test(m)) return { op: 'voldown', value: 15 }
  if (/\b(mute|silent|chup)\b/.test(m) && !/\bun ?mute\b/.test(m)) return { op: 'mute' }
  if (/\bun ?mute\b/.test(m)) return { op: 'unmute' }
  // transport
  if (/\b(pause|hold|ruk|rok)\b/.test(m)) return { op: 'pause' }
  if (/\b(resume|unpause|continue|play again|chalu|chala)\b/.test(m)) return { op: 'play' }
  // speed
  const sp = m.match(/\b(?:speed|playback)\s+(0?\.\d+|\d(?:\.\d+)?)x?\b|\b(0?\.5|1\.25|1\.5|2)x\b/)
  if (sp) return { op: 'speed', value: parseFloat(sp[1] || sp[2]) }
  if (/\bfaster\b/.test(m)) return { op: 'speed', value: 1.5 }
  if (/\b(normal speed|slower)\b/.test(m)) return { op: 'speed', value: 1 }
  if (/\bfull ?screen\b/.test(m)) return { op: 'fullscreen' }
  return null
}
