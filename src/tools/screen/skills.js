// skills — LOCAL, deterministic UI primitives (Manvir: "these are predefined roles, not something
// new to discover — how to fill a field, set a date, browse files and upload"). 100% on-device: they
// use the accessibility tree (labels + real point coordinates) via mac_control. NO cloud, NO
// screenshots leaving the Mac, NO pixel-guessing. gemma just calls these with your data.
//
// The core fix for "typed into the wrong box": skills find the target by WHAT IT IS (label/role
// matching the intent), not by a model guessing an element number. "the destination field" reliably
// resolves to Uber's "Dropoff location", never Safari's address bar.

import { mac } from './macControl.js'

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function enumerate() {
  const { execFile } = await import('child_process'); const { promisify } = await import('util')
  const { join } = await import('path')
  const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
  try { const { stdout } = await promisify(execFile)(BIN, ['enumerate'], { timeout: 15000 }); return (JSON.parse(stdout.trim().split('\n').pop()).elements) || [] }
  catch { return [] }
}

// Score how well an element matches the intent hints. Browser chrome (address/search bar, URLs) is
// pushed DOWN so "destination" never resolves to Safari's toolbar. Exact/whole-word > substring.
const CHROME = /smart search|address (bar|and search)|search or (enter|type)|https?:\/\/|reload this page|show sidebar|back button|forward button/i
function scoreMatch(el, hints, wantField) {
  const label = (el.label || '').toLowerCase()
  if (!label) return -1
  let s = 0
  for (const h of hints) {
    const hw = h.toLowerCase()
    if (label === hw) s += 10
    else if (new RegExp(`\\b${hw.replace(/[^\w ]/g, '')}\\b`).test(label)) s += 6
    else if (label.includes(hw)) s += 3
  }
  if (s === 0) return -1
  if (wantField && el.field) s += 3
  if (wantField && !el.field) s -= 1
  if (CHROME.test(label)) s -= 8              // deprioritise the browser's own chrome
  return s
}

// Find the single best element for an intent. hints = words describing it ("destination","where to").
export async function findElement(hints, { field = false, els = null } = {}) {
  const elements = els || await enumerate()
  let best = null, bestScore = 0
  for (const el of elements) {
    const sc = scoreMatch(el, Array.isArray(hints) ? hints : [hints], field)
    if (sc > bestScore) { best = el; bestScore = sc }
  }
  return best
}

// Fill a field found by intent. Returns { ok, el } — ok:false if no matching field (caller STOPS,
// never guesses).
export async function fillField(hints, text, { els = null } = {}) {
  const el = await findElement(hints, { field: true, els })
  if (!el) return { ok: false, reason: `no field matching ${JSON.stringify(hints)}` }
  await mac.click(el.x, el.y); await sleep(150)
  // clear anything already there, then type
  await mac.key('cmd+a'); await sleep(60); await mac.type(String(text))
  return { ok: true, el }
}

// Click a control (button/link/menu item) found by intent.
export async function clickControl(hints, { els = null } = {}) {
  const el = await findElement(hints, { field: false, els })
  if (!el) return { ok: false, reason: `no control matching ${JSON.stringify(hints)}` }
  await mac.click(el.x, el.y)
  return { ok: true, el }
}

// Search-and-select: fill a field, wait for suggestions, pick the FIRST via keyboard (the reliable
// pattern for autocompletes — dropdown items rarely expose clean clickable labels).
export async function searchSelect(fieldHints, query, { waitMs = 1600 } = {}) {
  const f = await fillField(fieldHints, query)
  if (!f.ok) return f
  await sleep(waitMs)
  await mac.key('down'); await sleep(400); await mac.key('return')
  await sleep(1200)
  return { ok: true, el: f.el }
}

// Wait until an element matching hints appears (a page/state has loaded). Returns the element or null.
export async function waitFor(hints, { field = false, timeoutMs = 8000, everyMs = 700 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const el = await findElement(hints, { field })
    if (el) return el
    await sleep(everyMs)
  }
  return null
}

// Is a control present (e.g. the Request/Confirm button is on screen) — without clicking it.
export async function isPresent(hints, { field = false } = {}) {
  return !!(await findElement(hints, { field }))
}

// Upload a file through a native "Choose File" open-panel: click the trigger, then drive the panel
// (Cmd-Shift-G → type path → Go → Open). Predefined role, exactly as Manvir described.
export async function uploadFile(triggerHints, filePath) {
  const t = await clickControl(triggerHints)
  if (!t.ok) return t
  await sleep(1200)
  await mac.key('cmd+shift+g'); await sleep(500)      // "Go to folder"
  await mac.type(filePath); await sleep(400)
  await mac.key('return'); await sleep(600)            // resolve the path
  await mac.key('return'); await sleep(600)            // open/choose it
  return { ok: true }
}
