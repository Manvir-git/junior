// screenShare.js — mirror the WHOLE Mac screen to the phone and control EVERYTHING from it.
//
// Manvir: "the system is unusable" — the old path spawned `screencapture` + `sips` EVERY frame
// (~209ms, two process forks, hammering WindowServer). This now drives ONE long-lived Swift helper
// (mirror.swift → ScreenCaptureKit): the GPU downscales, idle frames are skipped, and it streams
// length-prefixed JPEG on stdout. ~6% of a core while the screen moves, ~0% when it's static.
//
// Control is unchanged in spirit: a phone tap → a real CGEvent click via mac_control, so it works on
// ANY app. We no longer grab-after-action — the live stream already shows the result.

import { spawn, execFile } from 'child_process'
import { join } from 'path'
import { existsSync } from 'fs'
import { mac } from './macControl.js'

// Signal every capturer process (matched by binary path so nothing else is touched). TERM lets the
// mirror gracefully stopCapture() → macOS clears the recording indicator (the purple dot); KILL is a
// hard clean-slate for start. SIGKILL alone left the dot stuck because the stream never got released.
function killStrayMirrors(sig = 'TERM') { try { execFile('pkill', [`-${sig}`, '-f', 'src/tools/screen/mirror'], () => {}) } catch {} }

const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mirror')

// DISPLAY WAKE — the field bug: with the Mac awake but the DISPLAY asleep (black screen), the stream
// went black and taps did nothing; Manvir had to walk over and press a key. And mid-session the
// 10-min displaysleep kicked in → "no refresh, no click, nothing works". Two pieces:
//  • wakeDisplay(): `caffeinate -u -t 2` = a synthetic key-press — lights a dark display, shows the
//    lock screen (which the mirror can stream). Fired on session start + before discrete inputs.
//  • holdDisplay(pid): `caffeinate -d -w <mirror pid>` — display cannot sleep while THIS mirror
//    lives, and the holder exits with the mirror automatically (no orphan, no leak).
function wakeDisplay() { try { execFile('caffeinate', ['-u', '-t', '2'], () => {}) } catch {} }
function holdDisplay(pid) { try { spawn('caffeinate', ['-d', '-w', String(pid)], { stdio: 'ignore', detached: true }).unref() } catch {} }

// Quality = the size / fps / jpeg dial (higher = crisper small text + smoother, more CPU + data).
const QUALITY = {
  low:    { width: 1000, fps: 8,  quality: 0.45 },
  medium: { width: 1400, fps: 12, quality: 0.60 },
  high:   { width: 1900, fps: 16, quality: 0.72 },
}
let S = null   // { child, parse, latest, ts, pW, pH, quality, err, frames }

export async function startScreenShare({ quality = 'medium' } = {}) {
  const q = QUALITY[quality] ? quality : 'medium'
  if (S?.child) { if (S.quality !== q) { setScreenQuality(q) }; return { ok: true, already: true, w: S.pW, h: S.pH, quality: q } }
  if (!existsSync(BIN)) return { ok: false, error: 'mirror helper not built — run: swiftc -O mirror.swift -o mirror …' }
  const info = await mac.screenInfo().catch(() => null)
  const pW = info?.pointsW || 1512, pH = info?.pointsH || 982
  killStrayMirrors('KILL')   // clean slate — hard-clear any orphan capturer before starting a fresh one
  S = { child: null, parse: Buffer.alloc(0), latest: null, ts: 0, pW, pH, quality: q, err: null, frames: 0, stopping: false, restarts: 0, watchdog: null }
  await new Promise(res => setTimeout(res, 150))   // let the kill land so we don't double up
  spawnMirror()
  startWatchdog()
  // Give it a beat to fail fast on a permission error, so the phone gets a clear message.
  await new Promise(res => setTimeout(res, 400))
  if (S && S.err && !S.latest) { const err = S.err; return { ok: false, error: err } }
  return { ok: true, w: pW, h: pH, quality: q }
}

// Self-heal: the mirror can crash (display reconfig, memory) or stall (SCStream wedges). Without this
// the phone freezes on the last frame forever. The keepalive refreshes ts every ~1.3s while alive, so
// a >6s gap means a real stall (not a static screen) → kick it.
function startWatchdog() {
  if (!S || S.watchdog) return
  S.watchdog = setInterval(() => {
    if (!S || S.stopping) return
    if (!S.child) { spawnMirror(); return }
    if (S.ts && Date.now() - S.ts > 6000) { try { S.child.kill('SIGKILL') } catch {} ; S.child = null; spawnMirror() }
  }, 2000)
}

function spawnMirror() {
  if (!S) return
  const cfg = QUALITY[S.quality] || QUALITY.medium
  const child = spawn(BIN, ['--width', String(cfg.width), '--fps', String(cfg.fps), '--quality', String(cfg.quality)], { stdio: ['ignore', 'pipe', 'pipe'] })
  S.child = child
  S.parse = Buffer.alloc(0)
  wakeDisplay()               // a black display streams black — light it before frames start
  holdDisplay(child.pid)      // and keep it lit for exactly as long as this mirror lives
  child.stdout.on('data', (chunk) => {
    if (!S || S.child !== child) return   // a respawned (quality-change) child must not feed the old buffer
    S.parse = Buffer.concat([S.parse, chunk])
    // length-prefixed frames: [4-byte BE length][JPEG]
    while (S.parse.length >= 4) {
      const len = S.parse.readUInt32BE(0)
      if (len <= 0 || len > 40_000_000) { S.parse = Buffer.alloc(0); break }   // resync on garbage
      if (S.parse.length < 4 + len) break
      S.latest = Buffer.from(S.parse.subarray(4, 4 + len)); S.ts = Date.now(); S.err = null; S.frames++; S.restarts = 0   // frames flowing → reset the crash-loop counter
      S.parse = S.parse.subarray(4 + len)
    }
  })
  child.stderr.on('data', (d) => {
    const s = String(d)
    if (/denied|permission|failed|no displays/i.test(s)) S && (S.err = 'Junior needs Screen Recording permission (System Settings → Privacy & Security → Screen Recording), then Start again.')
  })
  child.on('exit', (code) => {
    if (!S || S.child !== child) return   // a newer child (quality change) already took over
    S.child = null
    if (S.stopping) return
    S.restarts = (S.restarts || 0) + 1
    if (S.restarts > 10) { S.err = 'mirror kept restarting — check Screen Recording permission / logs'; return }
    setTimeout(() => { if (S && !S.stopping && !S.child) spawnMirror() }, 500)   // unexpected death → respawn
  })
  child.on('error', (e) => { if (S) S.err = e.message })
}

export function setScreenQuality(quality) {
  if (!S) return { ok: false }
  if (!QUALITY[quality]) return { ok: false }
  S.quality = quality
  if (S.child) { try { S.child.kill('SIGTERM') } catch {} S.child = null }
  spawnMirror()
  return { ok: true, quality }
}

export function latestScreenFrame() { return S ? { buf: S.latest, w: S.pW, h: S.pH, ts: S.ts, err: S.err } : null }
export function screenStatus() {
  if (!S) return { active: false }
  return { active: !!S.child || !!S.latest, w: S.pW, h: S.pH, hasFrame: !!S.latest, ts: S.ts, err: S.err,
           quality: S.quality, bytes: S.latest?.length || 0 }
}

// A phone tap at NORMALIZED (0..1) → a real CGEvent click at the mapped screen POINT. The reticle is
// on the phone (target-lock); the cursor only moves HERE, on the actual click — nowhere else.
export async function screenTap(xNorm, yNorm, { kind = 'click' } = {}) {
  if (!S) return { ok: false, error: 'screen share not started' }
  wakeDisplay()   // tap on a dark display = the "press a key" Manvir had to do in person — do it for him
  const x = Math.round(Math.max(0, Math.min(1, Number(xNorm))) * S.pW)
  const y = Math.round(Math.max(0, Math.min(1, Number(yNorm))) * S.pH)
  const r = kind === 'double' ? await mac.doubleClick(x, y)
          : kind === 'right' ? await mac.rightClick(x, y)
          : await mac.click(x, y)
  return { ok: r?.ok !== false, at: { x, y } }
}
// Kept for completeness; the phone no longer calls this on aim (target-lock = cursor only moves on click).
export async function screenMove(xNorm, yNorm) {
  if (!S) return { ok: false, error: 'screen share not started' }
  const x = Math.round(Math.max(0, Math.min(1, Number(xNorm))) * S.pW)
  const y = Math.round(Math.max(0, Math.min(1, Number(yNorm))) * S.pH)
  await mac.move(x, y); return { ok: true, at: { x, y } }
}
export async function screenScroll(dx = 0, dy = 0) {
  if (!S) return { ok: false }
  await mac.scroll(Math.round(dx), Math.round(dy)); return { ok: true }
}
export async function screenType(text) {
  if (!S || !text) return { ok: false }
  wakeDisplay()
  await mac.type(String(text)); return { ok: true }
}
export async function screenKey(combo) {
  if (!S || !combo) return { ok: false }
  wakeDisplay()
  const c = String(combo)
  if (c === 'missioncontrol' || c === 'mission-control') { await mac.missionControl(); return { ok: true } }
  await mac.key(c); return { ok: true }
}

export function stopScreenShare() {
  if (S) {
    S.stopping = true                                   // so the exit handler + watchdog don't respawn
    if (S.watchdog) { clearInterval(S.watchdog); S.watchdog = null }
    if (S.child) { try { S.child.kill('SIGTERM') } catch {} }   // graceful → mirror stopCapture() → dot clears
  }
  S = null
  killStrayMirrors('TERM')   // graceful TERM to any strays too; each releases its stream + self-exits
  return { ok: true }
}
