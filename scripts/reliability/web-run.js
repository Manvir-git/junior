#!/usr/bin/env node
// Web reliability harness. Drives a REAL browser, so it must NOT run while Manvir is using the Mac
// (it would steal focus and fight the cursor). It SELF-GATES on input-idle time: it only runs when
// the Mac has been idle long enough (default 15 min → he's away/asleep), unless --force.
//
//   node scripts/reliability/web-run.js                 # runs only if idle ≥ 15m
//   node scripts/reliability/web-run.js --force          # run now regardless (for a supervised test)
//   node scripts/reliability/web-run.js --only yt-seek,yt-speed
//
// Results: ~/.junior/reliability/web-latest.md + web-run-<ts>.json.
// SAFE tasks only (see web-tasks.json): no purchases/sends; the riskiest stops before paying.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(homedir(), '.junior', 'reliability')
const BASE = process.env.JUNIOR_BASE || 'http://127.0.0.1:4521'
const IDLE_MIN = 15

const arg = n => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : null }
const has = n => process.argv.includes(`--${n}`)

function idleSeconds() {
  try {
    const ns = execSync("ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print $NF; exit}'", { encoding: 'utf8', timeout: 1500 }).trim()
    return Number(ns) / 1e9
  } catch { return 0 }
}

function token() {
  if (arg('token')) return arg('token')
  try { return fs.readFileSync(path.join(homedir(), '.junior', 'phone_jwt.txt'), 'utf8').trim() } catch { return null }
}

async function send(command, tok) {
  const t0 = Date.now()
  try {
    const res = await fetch(`${BASE}/command`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ message: command, sourceDevice: 'web_reliability_harness' }),
      signal: AbortSignal.timeout(90000),
    })
    const j = await res.json().catch(() => ({}))
    return { reply: j.reply ?? j.message ?? '', ms: Date.now() - t0 }
  } catch (e) { return { reply: '', ms: Date.now() - t0, error: e.message } }
}

function verify(task, reply) {
  const r = String(reply || '')
  if (task.error) return { pass: false, why: `request error: ${task.error}` }
  if (!r.trim()) return { pass: false, why: 'empty reply' }
  const hit = (task.expect || []).find(p => new RegExp(p, 'i').test(r))
  return hit ? { pass: true, why: `matched /${hit}/` } : { pass: false, why: 'no expected pattern' }
}

async function main() {
  const idle = idleSeconds()
  if (!has('force') && idle < IDLE_MIN * 60) {
    console.log(`Mac is in use (idle ${Math.round(idle)}s < ${IDLE_MIN}m). Web tests run when you're away — they drive the real browser.`)
    console.log(`Re-run with --force to override (you'll see the cursor move), or run it once you're done for the night.`)
    process.exit(3)
  }
  const tok = token()
  if (!tok) { console.error('No JWT (~/.junior/phone_jwt.txt).'); process.exit(1) }

  const suite = JSON.parse(fs.readFileSync(path.join(HERE, 'web-tasks.json'), 'utf8')).tasks
  const only = arg('only')?.split(',')
  const tasks = only ? suite.filter(t => only.includes(t.id)) : suite
  console.log(`Web suite: ${tasks.length} tasks (Mac idle ${Math.round(idle / 60)}m).\n`)

  const results = []
  for (const t of tasks) {
    if (t.setup) { console.log(`  · setup: ${t.setup}`); const s = await send(t.setup, tok); await new Promise(r => setTimeout(r, 4000)); void s }
    const { reply, ms, error } = await send(t.command, tok)
    const v = verify({ ...t, error }, reply)
    results.push({ id: t.id, cat: t.cat, command: t.command, ms, reply: String(reply).slice(0, 300), ...v })
    console.log(`${v.pass ? '✅' : '❌'} ${t.id.padEnd(16)} ${String(ms).padStart(6)}ms  ${v.why}`)
    await new Promise(r => setTimeout(r, 1500))
  }

  const passed = results.filter(r => r.pass).length
  const ts = new Date().toISOString()
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, `web-run-${ts.replace(/[:.]/g, '-')}.json`), JSON.stringify({ ts, results }, null, 2))
  const md = [`# Junior WEB reliability — ${ts}`, '', `**${passed}/${results.length} passed**`, '', '## Failures', '',
    ...results.filter(r => !r.pass).map(r => `- **${r.id}**: ${r.why}\n  - ${r.command}\n  - got: ${r.reply.slice(0, 160) || '(nothing)'}`)]
  fs.writeFileSync(path.join(OUT, 'web-latest.md'), md.join('\n') + '\n')
  console.log(`\n${passed}/${results.length} passed → ${path.join(OUT, 'web-latest.md')}`)
}
main()
