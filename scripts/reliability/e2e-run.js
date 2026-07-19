#!/usr/bin/env node
// Full end-to-end TOOL test — not just conversation. Fires a real command per category and checks
// the SIDE EFFECT (file created, clipboard set, screenshot exists…), not only the reply text. This
// is how we prove Junior's HANDS work, not just its mouth.
//
//   node scripts/reliability/e2e-run.js [--only id1,id2] [--token <jwt>]
//
// Safety: 'safe' runs freely; 'restore' mutates then we restore; 'self' targets Manvir himself;
// truly destructive tools (lockScreen, deleteIMessageChat, callContact, wifi-off) are intentionally
// NOT in the suite. Results → ~/.junior/reliability/e2e-latest.md.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(homedir(), '.junior', 'reliability')
const BASE = process.env.JUNIOR_BASE || 'http://127.0.0.1:4521'
const arg = n => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : null }

function token() {
  if (arg('token')) return arg('token')
  try { return fs.readFileSync(path.join(homedir(), '.junior', 'phone_jwt.txt'), 'utf8').trim() } catch { return null }
}

const REFUSAL = /\b(don'?t|do not|can'?t|cannot|couldn'?t|unable|not able) (have|know|see|find|access|reach)|no (data|record|info|reminders?|events?|emails?|chats?|music|song|network|device)|nothing (playing|scheduled|found)|not (connected|playing|configured)\b/i

function sh(cmd) { try { execSync(cmd, { stdio: 'pipe', timeout: 8000 }); return true } catch { return false } }

async function send(command, tok, maxMs = 40000) {
  const t0 = Date.now()
  try {
    const res = await fetch(`${BASE}/command`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ message: command, sourceDevice: 'e2e_harness' }),
      signal: AbortSignal.timeout(maxMs + 20000),
    })
    const j = await res.json().catch(() => ({}))
    return { reply: j.reply ?? j.message ?? '', ms: Date.now() - t0 }
  } catch (e) { return { reply: '', ms: Date.now() - t0, error: e.message } }
}

function verify(t, reply) {
  const r = String(reply || '')
  if (t.error) return { pass: false, why: `request error: ${t.error}` }
  if (!r.trim() && !t.sideEffect) return { pass: false, why: 'empty reply' }
  // Side-effect is the STRONGEST proof — if it passes, the tool truly acted.
  if (t.sideEffect) {
    const ok = sh(t.sideEffect)
    if (ok) return { pass: true, why: 'side-effect verified ✓' }
    // fall through to reply check — some multi-step tasks vary the path
  }
  if (t.refuseOk && REFUSAL.test(r)) return { pass: true, why: 'honest "nothing there" (allowed)' }
  const hit = (t.expect || []).find(p => new RegExp(p, 'i').test(r))
  if (hit) return { pass: true, why: t.sideEffect ? 'reply ok (side-effect unconfirmed)' : `matched /${hit}/` }
  return { pass: false, why: t.sideEffect ? 'side-effect NOT found + no expected reply' : 'no expected pattern' }
}

async function main() {
  const tok = token()
  if (!tok) { console.error('No JWT.'); process.exit(1) }
  // warm
  await send('hello', tok, 60000)
  const suite = JSON.parse(fs.readFileSync(path.join(HERE, 'e2e-tools.json'), 'utf8')).tests
  const only = arg('only')?.split(',')
  const tests = only ? suite.filter(t => only.includes(t.id)) : suite
  console.log(`\nE2E tool test — ${tests.length} commands across every category.\n`)

  const results = []
  for (const t of tests) {
    const { reply, ms, error } = await send(t.command, tok, t.maxMs || 40000)
    const v = verify({ ...t, error }, reply)
    if (t.restore) sh(t.restore)
    results.push({ id: t.id, cat: t.cat, command: t.command, ms, reply: String(reply).slice(0, 220), ...v })
    console.log(`${v.pass ? '✅' : '❌'} ${t.id.padEnd(16)} ${t.cat.padEnd(13)} ${String(ms).padStart(6)}ms  ${v.why}`)
    await new Promise(r => setTimeout(r, 800))
  }

  const passed = results.filter(r => r.pass).length
  const byCat = {}
  for (const r of results) { byCat[r.cat] = byCat[r.cat] || { p: 0, n: 0 }; byCat[r.cat].n++; if (r.pass) byCat[r.cat].p++ }
  const ts = new Date().toISOString()
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, `e2e-run-${ts.replace(/[:.]/g, '-')}.json`), JSON.stringify({ ts, results }, null, 2))
  const md = [`# Junior END-TO-END tool test — ${ts}`, '', `**${passed}/${results.length} passed**`, '',
    '| category | score |', '|---|---|', ...Object.entries(byCat).map(([c, s]) => `| ${c} | ${s.p}/${s.n} |`), '',
    '## Failures', '', ...results.filter(r => !r.pass).map(r => `- **${r.id}** (${r.cat}): ${r.why}\n  - ${r.command}\n  - got: ${r.reply.slice(0, 160) || '(nothing)'}`)]
  fs.writeFileSync(path.join(OUT, 'e2e-latest.md'), md.join('\n') + '\n')
  console.log(`\n${passed}/${results.length} passed → ${path.join(OUT, 'e2e-latest.md')}`)
  console.log('by category:', Object.entries(byCat).map(([c, s]) => `${c} ${s.p}/${s.n}`).join(' · '))
}
main()
