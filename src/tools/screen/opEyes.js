// OmniParser EYES — Junior's dedicated local grounding layer (the 5th abstraction, first PROVEN one:
// A/B 0/3 → 3/3 on the two-search-box trap). Splits the two jobs the field says must be split:
//   EYES (this): screenshot → numbered, DESCRIBED elements (YOLO detect + Florence-2 caption, on MPS)
//   BRAIN (gemma): picks the element by number — planning only, no more guessing what things are.
// RAM CAP (Manvir: "gemma alone ~12GB — cap it, don't reduce quality"): the parser process lives ONLY
// while a task runs (spawn per task, ~2.1GB peak, killed at task end → 0GB idle). Quality untouched —
// full models at fp16; the cap is residency, not degradation.
// 100% local: YOLO 39MB + Florence-2 1GB, both on-device. Nothing leaves the Mac.
import { spawn } from 'child_process'
import { join } from 'path'

const PY = join(process.cwd(), 'vendor', 'op-venv', 'bin', 'python')
const BRIDGE = join(process.cwd(), 'src', 'tools', 'screen', 'op_parse.py')

let proc = null
let ready = null

// Spawn the eyes (once per task). Resolves when models are loaded (~6s cold, instant if already up).
export async function openEyes() {
  if (proc && !proc.killed && ready) return ready
  proc = spawn(PY, [BRIDGE], { env: { ...process.env, OP_SERVE: '1', OP_BATCH: '16' }, stdio: ['pipe', 'pipe', 'pipe'] })
  proc.on('exit', () => { proc = null; ready = null })
  let buf = ''
  ready = new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('eyes load timeout')), 120000)
    proc.stdout.on('data', function onData(d) {
      buf += d.toString()
      const lines = buf.split('\n'); buf = lines.pop()
      for (const line of lines) {
        try {
          const j = JSON.parse(line)
          if (j.ready) { clearTimeout(to); proc.stdout.off('data', onData); resolve(true); return }
        } catch {}
      }
    })
    proc.on('error', (e) => { clearTimeout(to); reject(e) })
    proc.on('exit', () => { clearTimeout(to); reject(new Error('eyes exited during load')) })
  })
  return ready
}

// Parse one screenshot (point-resolution PNG) → elements. Optionally saves the Set-of-Mark annotated
// image (numbered boxes drawn on) — THAT is what gemma must SEE (the marks are what won the A/B).
// crop = [x,y,w,h] (image px): parse ONLY that region (e.g. the browser's web-content area — browser
// chrome physically can't appear in the elements). Returned coords are relative to the crop.
export async function see(imgPath, annotatedPath = null, crop = null) {
  if (!proc || proc.killed) await openEyes()
  await ready
  return new Promise((resolve, reject) => {
    let buf = ''
    const to = setTimeout(() => { proc.stdout.off('data', onData); reject(new Error('parse timeout')) }, 60000)
    const onData = (d) => {
      buf += d.toString()
      const lines = buf.split('\n'); buf = lines.pop()
      for (const line of lines) {
        let j = null
        try { j = JSON.parse(line) } catch { continue }
        if (j && (j.ok === true || j.ok === false) && !j.ready) {
          clearTimeout(to); proc.stdout.off('data', onData); resolve(j); return
        }
      }
    }
    proc.stdout.on('data', onData)
    proc.stdin.write(`${imgPath}\t${annotatedPath || ''}\t${crop ? crop.map(Math.round).join(',') : ''}\n`)
  })
}

// Kill the eyes (task end) — this IS the RAM cap: 2.1GB → 0.
export function closeEyes() {
  if (proc && !proc.killed) { try { proc.stdin.write('exit\n') } catch {}; setTimeout(() => { try { proc?.kill() } catch {} }, 800) }
  proc = null; ready = null
}

// ── omniEnum: the MERGED perception call (drop-in for computerUse's runEnum) ─────────────────────
// screenshot → resize to points (Retina 1:1) → CROP to the AX web-content area (browser chrome —
// tabs/profile/URL bar — physically cannot appear) → OmniParser detects+describes+draws numbered
// marks → AX supplies the TRUE label where it has one (fixes Florence mislabels like the Maps
// "Directions" diamond captioned "Forward"; fixes OCR truncations like "Se"→"Search").
// INVARIANT: element index i == the number DRAWN on the SoM image (gemma sees matching marks).
// FAIL-SAFE: browser page not isolated (web:false) → returns notIsolated, NO elements — never lets
// the model act on an un-isolated screen (that's where the window-spraying flail began).
export async function omniEnum() {
  const { join } = await import('path')
  const { execFile } = await import('child_process')
  const { promisify } = await import('util')
  const { mac } = await import('./macControl.js')

  // 1. AX read (labels, waFrame, page text) — same binary the AX path uses.
  const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
  let ax = { ok: false, elements: [], text: [] }
  try {
    const { stdout } = await promisify(execFile)(BIN, ['enumerate'], { timeout: 15000 })
    ax = JSON.parse(stdout.trim().split('\n').pop())
  } catch {}
  const isBrowser = /chrome|safari|firefox|edge|brave|arc|chromium/i.test(ax.app || '')
  if (isBrowser && ax.web === false) return { ok: true, notIsolated: true, app: ax.app, elements: [], text: [] }

  // 2. Screenshot at point resolution (the existing Retina-fix pattern: coords map 1:1 to clicks).
  const shot = join('/tmp', 'junior_eyes.png')
  const som = join('/tmp', 'junior_eyes_som.png')
  const cap = await mac.screenshot(shot)
  if (!cap.ok) return { ok: false, elements: [], text: [] }
  try {
    const si = await mac.screenInfo()
    if (si?.ok) { const { execFileSync } = await import('child_process'); execFileSync('sips', ['-z', String(si.pointsH), String(si.pointsW), shot], { timeout: 8000 }) }
  } catch {}

  // 3. Parse — cropped to the page on a browser, full screen on a native app.
  const wa = (isBrowser && ax.waFrame && ax.waFrame.w) ? ax.waFrame : null
  let parsed
  try { parsed = await see(shot, som, wa ? [wa.x, wa.y, wa.w, wa.h] : null) } catch (e) { parsed = { ok: false, error: e.message } }
  if (!parsed.ok) return { ok: false, elements: [], text: [], error: parsed.error }
  const dx = wa ? wa.x : 0, dy = wa ? wa.y : 0

  // 4. Merge: nearest AX element within 28pt lends its REAL label + field-ness.
  const axEls = (ax.elements || []).filter(e => e.label)
  const nearestAx = (x, y) => {
    let best = null, bd = 28
    for (const a of axEls) { const d = Math.hypot(a.x - x, a.y - y); if (d < bd) { bd = d; best = a } }
    return best
  }
  const elements = (parsed.elements || []).map(e => {
    const x = e.cx + dx, y = e.cy + dy
    const a = e.interactive ? nearestAx(x, y) : null
    const label = (a && a.label && a.label.length > 2 ? a.label : e.content) || '(unlabeled)'
    return {
      i: e.i,                       // == the number drawn on the SoM image — do NOT re-index
      role: !e.interactive ? 'Text' : (a?.field || /search|find |jump to|enter |type |input|ask |write|email|password|address/i.test(label)) ? 'TextField' : (a?.role || 'Button'),
      label, x, y,
      field: e.interactive && Boolean(a?.field || /search|find |jump to|enter |type |input|ask |write|email|password|address/i.test(label)),
      interactive: Boolean(e.interactive),
    }
  })

  // 5. Page words: AX text is the richer read-the-words channel; omni statics fill when AX has none.
  const text = (ax.text && ax.text.length) ? ax.text : elements.filter(e => !e.interactive && e.label !== '(unlabeled)').map(e => ({ s: e.label, y: e.y }))
  return { ok: true, app: ax.app, web: ax.web !== false, waFrame: ax.waFrame, elements, text, som, ms: parsed.ms }
}
