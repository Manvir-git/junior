// macControl — Node bridge to the mac_control Swift helper (Junior's hands on the real screen).
// Every call drives the REAL cursor/keyboard/frontmost app, so it works on ANY app and Manvir
// sees it happen. Pair with screenRead() (screenshot + vision) for the see→decide→act loop.

import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { existsSync } from 'fs'
const pexec = promisify(execFile)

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
  try {
    const { claudeCLI } = await import('../../agent/claudeCLI.js')
    const r = await claudeCLI(
      `Read the screenshot at ${shot} and answer: ${question}\nReply with just the answer — no preamble, no mention of files.`,
      { model, timeout, cwd: '/tmp' })
    return { ok: !!r?.ok, text: (r?.ok ? r.text : '').trim(), shot }
  } catch (e) { return { ok: false, error: e.message } }
}
