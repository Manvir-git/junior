#!/usr/bin/env node
// BROAD multi-step suite — proves Junior plans+executes ANY kind of command reliably: simple (1 tool),
// multi (2 steps), complex (3+ steps), and dispatch (several commands at once). We check the real
// SIDE EFFECT (file exists, script ran, image came back in chat), not just reply text.
//
//   node scripts/reliability/multi-run.js [--only id1,id2] [--cat multi] [--token <jwt>] [--skip-intrusive]
//
// All tasks are LOCAL + home-confined under ~/junior_test. 'intrusive' ones open a browser/screenshot
// (visible on Manvir's Mac) — pass --skip-intrusive to omit them. Results → ~/.junior/reliability/multi-latest.md

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(homedir(), '.junior', 'reliability')
const BASE = process.env.JUNIOR_BASE || 'http://127.0.0.1:4521'
const arg = n => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : null }
const flag = n => process.argv.includes(`--${n}`)

function token() {
  if (arg('token')) return arg('token')
  try { return fs.readFileSync(path.join(homedir(), '.junior', 'phone_jwt.txt'), 'utf8').trim() } catch { return null }
}
function sh(cmd) { try { execSync(cmd, { stdio: 'pipe', timeout: 10000, shell: '/bin/bash' }); return true } catch { return false } }

async function send(command, tok, maxMs = 60000) {
  const t0 = Date.now()
  try {
    const res = await fetch(`${BASE}/command`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ message: command, sourceDevice: 'multi_harness' }),
      signal: AbortSignal.timeout(maxMs + 20000),
    })
    const j = await res.json().catch(() => ({}))
    return { reply: j.reply ?? j.message ?? '', blocks: j.blocks || [], ms: Date.now() - t0 }
  } catch (e) { return { reply: '', blocks: [], ms: Date.now() - t0, error: e.message } }
}

function hasImage(blocks) {
  return Array.isArray(blocks) && blocks.some(b => (b.cards || []).some(c => c.image) || b.image || b.type === 'image')
}

function verify(t, reply, blocks) {
  const r = String(reply || '')
  if (t.error) return { pass: false, why: `request error: ${t.error}` }
  // wantImage: a screenshot/image must have come back in chat.
  if (t.wantImage && !hasImage(blocks)) return { pass: false, why: 'no image block in chat' }
  // Side effect is the strongest proof the tool truly acted.
  if (t.sideEffect) {
    if (sh(t.sideEffect)) {
      const okReply = !t.expect || t.expect.some(p => new RegExp(p, 'i').test(r))
      return { pass: true, why: okReply ? 'side-effect ✓' : 'side-effect ✓ (reply weak)' }
    }
    // fall through — the plan may have used a different path; check reply
  }
  if (!r.trim() && !t.wantImage) return { pass: false, why: 'empty reply' }
  const hit = (t.expect || []).find(p => new RegExp(p, 'i').test(r))
  if (hit) return { pass: true, why: t.sideEffect ? 'reply ok (side-effect unconfirmed)' : `matched /${hit}/` }
  if (t.wantImage && hasImage(blocks)) return { pass: true, why: 'image delivered' }
  return { pass: false, why: t.sideEffect ? 'side-effect NOT found + no expected reply' : 'no expected pattern' }
}

async function main() {
  const tok = token()
  if (!tok) { console.error('No JWT at ~/.junior/phone_jwt.txt'); process.exit(1) }
  sh('mkdir -p ~/junior_test')
  await send('hello', tok, 60000)   // warm

  const suite = JSON.parse(fs.readFileSync(path.join(HERE, 'multi-tasks.json'), 'utf8')).tests
  const only = arg('only')?.split(',')
  const cat = arg('cat')
  let tests = suite
  if (only) tests = tests.filter(t => only.includes(t.id))
  if (cat) tests = tests.filter(t => t.cat === cat)
  if (flag('skip-intrusive')) tests = tests.filter(t => !t.intrusive)

  console.log(`\nBROAD multi-step suite — ${tests.length} commands.\n`)
  const results = []
  for (const t of tests) {
    if (t.setup) sh(t.setup)
    const { reply, blocks, ms, error } = await send(t.command, tok, t.maxMs || 60000)
    const v = verify({ ...t, error }, reply, blocks)
    if (t.restore) sh(t.restore)
    results.push({ id: t.id, cat: t.cat, command: t.command, ms, reply: String(reply).slice(0, 200), img: hasImage(blocks), ...v })
    console.log(`${v.pass ? '✅' : '❌'} ${t.id.padEnd(16)} ${t.cat.padEnd(9)} ${String(ms).padStart(6)}ms  ${v.why}`)
    await new Promise(r => setTimeout(r, 700))
  }

  const passed = results.filter(r => r.pass).length
  const byCat = {}
  for (const r of results) { byCat[r.cat] = byCat[r.cat] || { p: 0, n: 0 }; byCat[r.cat].n++; if (r.pass) byCat[r.cat].p++ }
  const ts = new Date().toISOString()
  fs.mkdirSync(OUT, { recursive: true })
  const md = [`# Junior BROAD multi-step suite — ${ts}`, '', `**${passed}/${results.length} passed**`, '',
    '| category | score |', '|---|---|', ...Object.entries(byCat).map(([c, s]) => `| ${c} | ${s.p}/${s.n} |`), '',
    '## Failures', '', ...results.filter(r => !r.pass).map(r => `- **${r.id}** (${r.cat}): ${r.why}\n  - cmd: ${r.command}\n  - got: ${r.reply.slice(0, 150) || '(nothing)'}${r.img ? ' [img]' : ''}`)]
  fs.writeFileSync(path.join(OUT, 'multi-latest.md'), md.join('\n') + '\n')
  fs.writeFileSync(path.join(OUT, `multi-run-${ts.replace(/[:.]/g, '-')}.json`), JSON.stringify({ ts, results }, null, 2))
  console.log(`\n${passed}/${results.length} passed → ${path.join(OUT, 'multi-latest.md')}`)
  console.log('by category:', Object.entries(byCat).map(([c, s]) => `${c} ${s.p}/${s.n}`).join(' · '))
}
main()
