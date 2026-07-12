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
  frontApp: () => run('frontapp'),
  screenshot: (path) => run('screenshot', path),
}

// See the screen: capture + describe/answer with vision. Uses the Claude CLI vision tier (same as
// chat images) — reliable, $0 on the subscription. Returns the model's text.
export async function screenRead(question = 'Describe what is on this screen and the key clickable things, concisely.') {
  const shot = join('/tmp', `junior_screen_${Date.now()}.png`)
  const cap = await mac.screenshot(shot)
  if (!cap.ok) return { ok: false, error: cap.error || 'screenshot failed' }
  try {
    const { claudeCLI } = await import('../../agent/claudeCLI.js')
    const r = await claudeCLI(
      `Read the screenshot at ${shot} and answer: ${question}\nReply with just the answer — no preamble, no mention of files.`,
      { model: 'claude-haiku-4-5-20251001', timeout: 60000, cwd: '/tmp' })
    return { ok: !!r?.ok, text: (r?.ok ? r.text : '').trim(), shot }
  } catch (e) { return { ok: false, error: e.message } }
}
