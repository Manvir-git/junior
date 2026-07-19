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

const RAW = '/tmp/junior_screenshare_raw.jpg'
const OUT = '/tmp/junior_screenshare.jpg'
let S = null   // { pW, pH, buf, ts, timer, capturing, err }

const sh = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 8000 }, (e) => res(!e)))

export async function startScreenShare() {
  if (S?.timer) return { ok: true, already: true, w: S.pW, h: S.pH }
  const info = await mac.screenInfo().catch(() => null)
  const pW = info?.pointsW || 1440, pH = info?.pointsH || 900
  S = { pW, pH, buf: null, ts: 0, timer: null, capturing: false, err: null }
  const ok = await grab()
  if (!ok && S.err) { const err = S.err; S = null; return { ok: false, error: err } }
  S.timer = setInterval(() => { grab().catch(() => {}) }, 550)   // ~2 fps (capture ~210ms + downscale)
  return { ok: true, w: pW, h: pH }
}

async function grab() {
  if (!S || S.capturing) return false
  S.capturing = true
  try {
    // -x silent, -t jpg. screencapture is the only whole-desktop grabber; it needs Screen Recording perm.
    const cap = await sh('screencapture', ['-x', '-t', 'jpg', RAW])
    if (!cap || !fs.existsSync(RAW)) { S.err = 'screencapture failed — grant Screen Recording permission to Junior (System Settings → Privacy → Screen Recording).'; return false }
    // downscale for bandwidth (retina desktop jpgs are ~500KB-1MB → ~120-180KB at 1600px wide)
    await sh('sips', ['-Z', '1600', '-s', 'formatOptions', '55', RAW, '--out', OUT])
    const src = fs.existsSync(OUT) ? OUT : RAW
    S.buf = fs.readFileSync(src); S.ts = Date.now(); S.err = null
    return true
  } catch (e) { S.err = e.message; return false }
  finally { if (S) S.capturing = false }
}

export function latestScreenFrame() { return S ? { buf: S.buf, w: S.pW, h: S.pH, ts: S.ts, err: S.err } : null }
export function screenStatus() {
  if (!S) return { active: false }
  return { active: true, w: S.pW, h: S.pH, hasFrame: !!S.buf, ts: S.ts, err: S.err }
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
