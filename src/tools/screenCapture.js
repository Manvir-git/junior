// screenCapture.js — SELECTIVE screen capture + screen RECORDING.
//
// "Screenshot the Safari window" / "just the chat area" — not the whole screen. The AX tree gives a
// window's real position+size, so `screencapture -R x,y,w,h` grabs exactly that container. Recording
// uses screencapture -V <seconds> (native, no deps). Artifacts flow to chat via mediaRegistry, and to
// WhatsApp/iMessage via the send tools like any other file.

import { execSync, execFileSync } from 'child_process'
import { run } from '../utils/osascript.js'

/** Bounds of an app's front window via AX. Returns {x,y,w,h} or null. */
async function windowBounds(appName) {
  try {
    const out = run(`
      tell application "System Events"
        tell (first application process whose name contains "${String(appName).replace(/"/g, '')}")
          set p to position of front window
          set s to size of front window
          return (item 1 of p as text) & "," & (item 2 of p as text) & "," & (item 1 of s as text) & "," & (item 2 of s as text)
        end tell
      end tell`, 8000)
    const [x, y, w, h] = String(out).split(',').map(Number)
    return [x, y, w, h].every(Number.isFinite) ? { x, y, w, h } : null
  } catch { return null }
}

/**
 * Selective screenshot: a specific APP's window, or an explicit region.
 * captureTarget({ app: "Safari" }) | captureTarget({ x,y,w,h }) | captureTarget({}) = full screen.
 */
export async function captureTarget({ app = null, x = null, y = null, w = null, h = null } = {}) {
  const file = `/tmp/junior_capture_${Date.now()}.png`
  let region = null
  if (app) {
    region = await windowBounds(app)
    if (!region) {
      // App has no window right now → open it, wait, retry once; else full screen with an honest note
      try { run(`tell application "${String(app).replace(/"/g, '')}" to activate`, 6000); await new Promise(r => setTimeout(r, 1500)); region = await windowBounds(app) } catch {}
      if (!region) {
        execFileSync('screencapture', ['-x', file], { timeout: 15000 })
        return `Screenshot saved: ${file} (couldn't isolate a "${app}" window — captured the full screen instead)`
      }
    }
    // bring it forward so the capture isn't of a hidden window
    try { run(`tell application "${String(app).replace(/"/g, '')}" to activate`, 5000) } catch {}
    await new Promise(r => setTimeout(r, 400))
  } else if ([x, y, w, h].every(v => Number.isFinite(+v))) {
    region = { x: +x, y: +y, w: +w, h: +h }
  }
  const args = ['-x']
  if (region) args.push('-R', `${region.x},${region.y},${region.w},${region.h}`)
  args.push(file)
  execFileSync('screencapture', args, { timeout: 15000 })
  return `Screenshot saved: ${file}${app ? ` (${app} window)` : region ? ' (region)' : ''}`
}

/**
 * Screen recording, native: screencapture -V <seconds>. Whole screen or an app's window region.
 * Capped at 60s — this is "show me what happens", not surveillance footage.
 */
export async function recordScreen({ seconds = 10, app = null } = {}) {
  const dur = Math.min(Math.max(Math.round(+seconds) || 10, 2), 60)
  const file = `/tmp/junior_recording_${Date.now()}.mov`
  const args = ['-x', '-V', String(dur)]
  if (app) {
    const region = await windowBounds(app)
    if (region) { args.push('-R', `${region.x},${region.y},${region.w},${region.h}`); try { run(`tell application "${String(app).replace(/"/g, '')}" to activate`, 5000) } catch {} }
  }
  args.push(file)
  // -V blocks for the duration — give it dur + margin
  execFileSync('screencapture', args, { timeout: (dur + 20) * 1000 })
  return `Recording saved: ${file} (${dur}s${app ? `, ${app} window` : ''})`
}
