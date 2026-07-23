// macControl — Node bridge to the mac_control Swift helper (Junior's hands on the real screen).
// Every call drives the REAL cursor/keyboard/frontmost app, so it works on ANY app and Manvir
// sees it happen. Pair with screenRead() (screenshot + vision) for the see→decide→act loop.

import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { existsSync, readFileSync, unlinkSync } from 'fs'
import { MODELS, OLLAMA_URL } from '../../constants.js'
const pexec = promisify(execFile)

// E4B emits <|channel>thought…<channel|> reasoning blocks — strip to the answer.
function stripThought(s) {
  return String(s).replace(/<\|?channel\|?>thought[\s\S]*?<\/?channel\|?>/gi, '')
    .replace(/```json|```/g, '').trim()
}

const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')

export function screenControlAvailable() { return existsSync(BIN) }

async function run(...args) {
  if (!existsSync(BIN)) return { ok: false, error: 'mac_control not built' }
  try {
    const { stdout } = await pexec(BIN, args.map(String), { timeout: 20000 })
    try { return JSON.parse(stdout.trim().split('\n').pop()) } catch { return { ok: true, raw: stdout.trim() } }
  } catch (e) { return { ok: false, error: (e.stderr || e.message || '').slice(0, 120) } }
}

export const mac = {
  move: (x, y) => run('move', x, y),
  click: (x, y) => (x != null ? run('click', x, y) : run('click')),
  rightClick: (x, y) => run('rightclick', x, y),
  doubleClick: (x, y) => run('doubleclick', x, y),
  type: (text) => run('type', text),
  key: (combo) => run('key', combo),
  scroll: (dx, dy) => run('scroll', dx, dy),
  findClick: (label) => run('findclick', label),        // press a control by its accessibility label — no coordinates
  activate: (appName) => run('activate', appName),        // raise an app to front (re-focus after HUD steals focus)
  missionControl: () => run('missioncontrol'),            // show all windows (shortcut-independent)
  frontApp: () => run('frontapp'),
  screenInfo: () => run('screeninfo'),                     // logical point size + scale (for coord mapping)
  screenshot: (path) => run('screenshot', path),
}

// See the screen: capture + describe/answer with vision. Uses the Claude CLI vision tier (same as
// chat images) — $0 on the subscription. `model` picks the brain: haiku for quick reads, a stronger
// model (sonnet/opus) for computer-use DECISIONS where GUI reasoning must be precise.
export async function screenRead(question = 'Describe what is on this screen and the key clickable things, concisely.', { model = 'claude-haiku-4-5-20251001', timeout = 60000 } = {}) {
  const shot = join('/tmp', `junior_screen_${Date.now()}.png`)
  const cap = await mac.screenshot(shot)
  if (!cap.ok) return { ok: false, error: cap.error || 'screenshot failed' }
  // RETINA FIX: the screenshot is native pixels (e.g. 3024w) but clicks use logical POINTS (1512w).
  // Resize the shot to point dimensions so any coordinate the model reads off it maps 1:1 to a
  // click — no fragile 2x scaling (vision models also internally resize, making a fixed ÷2 wrong).
  try {
    const si = await run('screeninfo')
    if (si?.ok && si.pointsW) {
      const { execFileSync } = await import('child_process')
      execFileSync('sips', ['-z', String(si.pointsH), String(si.pointsW), shot], { timeout: 8000 })
    }
  } catch {}
  // LOCAL-FIRST vision: read the shot with the local multimodal model (gemma-E4B via ollama) — no
  // external CLI, no API key, works offline. (The old claudeCLI path silently failed under pm2 because
  // `claude` wasn't on its PATH, and its error was dropped → "Couldn't read the screen — undefined".)
  try {
    let img
    try { await pexec('sips', ['-Z', '1200', shot], { timeout: 8000 }) } catch {}
    try { img = readFileSync(shot).toString('base64') } catch (e) { return { ok: false, error: `screenshot unreadable: ${e.message}`, shot } }
    const resp = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      body: JSON.stringify({ model: MODELS.GEMMA, prompt: `${question}\nReply with just the answer — no preamble.`, images: [img], stream: false, options: { temperature: 0 } }),
      signal: AbortSignal.timeout(timeout),
    })
    if (!resp.ok) return { ok: false, error: `vision model ${resp.status}`, shot }
    const text = stripThought(((await resp.json()).response || '').trim())
    return text ? { ok: true, text, shot } : { ok: false, error: 'vision model returned nothing', shot }
  } catch (e) { return { ok: false, error: (e?.message || String(e)).slice(0, 120), shot } }
}

// ── VISION-LOCATE: ask the local vision model WHERE something is on screen, as click coordinates. ──
// gemma returns Gemini-style box_2d [ymin,xmin,ymax,xmax] normalized 0-1000; we map its center to logical
// POINTS (the screenshot is resized to point width so coords map 1:1 to a real click). No hardcoded
// coordinates — it SEES the target live, so it survives any layout/site. Returns {x,y} or null.
export async function visionLocate(target, { timeout = 60000 } = {}) {
  const shot = join('/tmp', `junior_vloc_${Date.now()}.png`)
  const cap = await mac.screenshot(shot)
  if (!cap.ok) return null
  let W, H
  try {
    await pexec('sips', ['-Z', '1512', shot], { timeout: 8000 })
    const d = (await pexec('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', shot], { timeout: 5000 })).stdout
    W = +(d.match(/pixelWidth: (\d+)/) || [])[1]; H = +(d.match(/pixelHeight: (\d+)/) || [])[1]
  } catch { return null }
  if (!W || !H) return null
  try {
    const img = readFileSync(shot).toString('base64')
    const prompt = `Detect "${target}" in this screenshot. Respond ONLY with JSON: {"box_2d":[ymin,xmin,ymax,xmax]} using 0-1000 normalized coordinates. If it is not visible, respond {"box_2d":null}.`
    const resp = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      body: JSON.stringify({ model: MODELS.GEMMA, prompt, images: [img], stream: false, options: { temperature: 0 } }),
      signal: AbortSignal.timeout(timeout),
    })
    if (!resp.ok) return null
    const textOut = ((await resp.json()).response || '')
    const bm = textOut.match(/box_2d"?\s*:\s*\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/i)
    if (!bm) return null
    const [ymin, xmin, ymax, xmax] = [+bm[1], +bm[2], +bm[3], +bm[4]]
    return { x: Math.round((xmin + xmax) / 2 / 1000 * W), y: Math.round((ymin + ymax) / 2 / 1000 * H), box: [ymin, xmin, ymax, xmax] }
  } catch { return null } finally { try { unlinkSync(shot) } catch {} }
}

// VISION-CLICK: SEE a target with the local model, then TELEPORT the real cursor there and REAL-click it
// (a real CGEvent click fires web handlers that an AX "press" doesn't). Works on his real screen/Chrome —
// no CDP, so Chrome 150's remote-debug block doesn't apply. This is Junior's universal "click that thing".
export async function visionClick(target, { timeout = 60000 } = {}) {
  const p = await visionLocate(target, { timeout })
  if (!p) return { ok: false, error: `couldn't see "${target}" on screen` }
  await mac.move(p.x, p.y)
  await new Promise(r => setTimeout(r, 250))
  const c = await mac.click(p.x, p.y)
  return { ok: !!c?.ok, x: p.x, y: p.y }
}

// ── HYBRID GROUNDING (Manvir's spec): get coordinates from BOTH vision and AX, cross-check, real-click. ──
// Vision (gemma box_2d) handles messy/mixed web UI where AX is blind or labels collide; AX (findClick)
// is precise for clean accessible controls. If both agree (centers within tolerance) → high confidence.
// If they disagree → prefer vision for web content. Either way we do a REAL CGEvent click (fires web
// handlers an AX "press" won't). Pass verify() to confirm the effect; on failure we retry the OTHER source.
// axLabel: the exact accessibility label if it differs from the visual description.
export async function smartClick(target, { axLabel = null, verify = null, timeout = 60000 } = {}) {
  const src = {}
  try { const f = await mac.findClick(axLabel || target); if (f?.ok && f.x != null) src.ax = { x: f.x, y: f.y } } catch {}
  try { const v = await visionLocate(target, { timeout }); if (v) src.vision = { x: v.x, y: v.y } } catch {}
  if (!src.ax && !src.vision) return { ok: false, error: `neither vision nor AX could find "${target}"` }

  // Rank the sources to try. Agreement (within ~45px) → one shot, high confidence. Else vision-first for
  // web/mixed content, AX as the cross-check fallback.
  let order
  if (src.ax && src.vision) {
    const close = Math.hypot(src.ax.x - src.vision.x, src.ax.y - src.vision.y) < 45
    order = close ? [['agree', { x: Math.round((src.ax.x + src.vision.x) / 2), y: Math.round((src.ax.y + src.vision.y) / 2) }]]
                  : [['vision', src.vision], ['ax', src.ax]]
  } else order = src.vision ? [['vision', src.vision]] : [['ax', src.ax]]

  let last = null
  for (const [how, pt] of order) {
    await mac.move(pt.x, pt.y); await new Promise(r => setTimeout(r, 250))
    const c = await mac.click(pt.x, pt.y)
    last = { ok: !!c?.ok, x: pt.x, y: pt.y, via: how }
    if (!verify) return last                       // no verifier → trust the first (agreed/vision) click
    await new Promise(r => setTimeout(r, 1500))
    try { if (await verify()) return { ...last, verified: true } } catch {}
    // no effect → fall through to the cross-check source
  }
  return { ...last, verified: false, error: 'clicked but the action had no verified effect' }
}
