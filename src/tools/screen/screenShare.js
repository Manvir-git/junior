// screenShare.js — mirror the WHOLE Mac screen to the phone and control EVERYTHING from it
// (Manvir, 2026-07-20: "just show what's on my screen, use a start/stop button, and I could
// control everything not just the browser").
//
// Unlike remoteBrowser.js (a headless browser), this streams the REAL desktop via `screencapture`
// and drives the REAL cursor/keyboard via CGEvent (mac_control) — so a phone tap clicks anything,
// in any app, exactly where a person would. Real OS clicks also fire everything a synthetic
// headless click can miss (his earlier "some things are invisible for a headless click"). Needs
// macOS Screen Recording permission for the node process — we surface that clearly if it's missing.

import fs from 'fs'
import { execFile } from 'child_process'
import { mac } from './macControl.js'

const RAW = '/tmp/junior_screenshare.jpg'   // ONE transient file, resized in place, overwritten each frame
let S = null   // { pW, pH, buf, ts, timer, capturing, err, quality, fps }

// Dynamic quality — user-selectable; also the Mac-load / bandwidth dial (higher = crisper small
// text, more CPU + data). AUTO nudges size up when a frame stays large (text-heavy), down otherwise.
const QUALITY = {
  low:    { size: 1100, jpeg: 40, fps: 1.5 },
  medium: { size: 1500, jpeg: 52, fps: 2 },
  high:   { size: 2200, jpeg: 68, fps: 2.5 },
}
const sh = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 8000 }, (e) => res(!e)))

export async function startScreenShare({ quality = 'medium' } = {}) {
  const q = QUALITY[quality] ? quality : 'medium'
  if (S?.timer) { S.quality = q; retime(); return { ok: true, already: true, w: S.pW, h: S.pH, quality: q } }
  const info = await mac.screenInfo().catch(() => null)
  const pW = info?.pointsW || 1440, pH = info?.pointsH || 900
  S = { pW, pH, buf: null, ts: 0, timer: null, capturing: false, err: null, quality: q }
  const ok = await grab()
  if (!ok && S.err) { const err = S.err; S = null; return { ok: false, error: err } }
  retime()
  return { ok: true, w: pW, h: pH, quality: q }
}
function retime() {
  if (!S) return
  if (S.timer) clearInterval(S.timer)
  const fps = QUALITY[S.quality]?.fps || 2
  S.timer = setInterval(() => { grab().catch(() => {}) }, Math.round(1000 / fps))
}
export function setScreenQuality(quality) {
  if (!S) return { ok: false }
  if (!QUALITY[quality]) return { ok: false }
  S.quality = quality; retime()
  return { ok: true, quality }
}

async function grab() {
  if (!S || S.capturing) return false
  S.capturing = true
  try {
    const cap = await sh('screencapture', ['-x', '-C', '-t', 'jpg', RAW])   // -C = include the cursor so the phone SEES where it is; needs Screen Recording perm
    if (!cap || !fs.existsSync(RAW)) { S.err = 'screencapture failed — grant Screen Recording permission to Junior (System Settings → Privacy → Screen Recording).'; return false }
    const q = QUALITY[S.quality] || QUALITY.medium
    await sh('sips', ['-Z', String(q.size), '-s', 'formatOptions', String(q.jpeg), RAW])   // resize IN PLACE (one file)
    S.buf = fs.readFileSync(RAW); S.ts = Date.now(); S.err = null
    return true
  } catch (e) { S.err = e.message; return false }
  finally { if (S) S.capturing = false }
}

export function latestScreenFrame() { return S ? { buf: S.buf, w: S.pW, h: S.pH, ts: S.ts, err: S.err } : null }
export function screenStatus() {
  if (!S) return { active: false }
  return { active: true, w: S.pW, h: S.pH, hasFrame: !!S.buf, ts: S.ts, err: S.err,
           quality: S.quality, bytes: S.buf?.length || 0 }
}

// A phone tap at NORMALIZED (0..1) → a real CGEvent click at the mapped screen POINT.
export async function screenTap(xNorm, yNorm, { kind = 'click' } = {}) {
  if (!S) return { ok: false, error: 'screen share not started' }
  const x = Math.round(Math.max(0, Math.min(1, Number(xNorm))) * S.pW)
  const y = Math.round(Math.max(0, Math.min(1, Number(yNorm))) * S.pH)
  const r = kind === 'double' ? await mac.doubleClick(x, y)
          : kind === 'right' ? await mac.rightClick(x, y)
          : await mac.click(x, y)
  await new Promise(res => setTimeout(res, 250)); await grab()
  return { ok: r?.ok !== false, at: { x, y } }
}
// Park the REAL cursor at a normalized point WITHOUT clicking — so the phone's target reticle and the
// Mac cursor line up (with -C the user then SEES the real cursor sitting where they aimed) before they
// commit the click. This is what makes "I can't see the cursor / don't know where it is" go away.
export async function screenMove(xNorm, yNorm) {
  if (!S) return { ok: false, error: 'screen share not started' }
  const x = Math.round(Math.max(0, Math.min(1, Number(xNorm))) * S.pW)
  const y = Math.round(Math.max(0, Math.min(1, Number(yNorm))) * S.pH)
  await mac.move(x, y)
  await new Promise(res => setTimeout(res, 120)); await grab()
  return { ok: true, at: { x, y } }
}
export async function screenScroll(dx = 0, dy = 0) {
  if (!S) return { ok: false }
  await mac.scroll(Math.round(dx), Math.round(dy)); await new Promise(res => setTimeout(res, 150)); await grab()
  return { ok: true }
}
export async function screenType(text) {
  if (!S || !text) return { ok: false }
  await mac.type(String(text)); await grab(); return { ok: true }
}
export async function screenKey(combo) {   // 'return' | 'tab' | 'esc' | 'cmd+c' …
  if (!S || !combo) return { ok: false }
  await mac.key(String(combo)); await new Promise(res => setTimeout(res, 200)); await grab(); return { ok: true }
}

export function stopScreenShare() {
  if (S?.timer) clearInterval(S.timer)
  S = null
  return { ok: true }
}
