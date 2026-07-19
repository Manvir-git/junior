#!/usr/bin/env node
// NATURAL-LANGUAGE reliability run — commands phrased like a real user, validating OUTPUT QUALITY
// (not just "did a tool fire"). Prints the actual reply for every task so validity is auditable.
//
//   node scripts/reliability/natural-run.js [--only id1,id2] [--cat compute] [--skip-intrusive] [--skip-web] [--gap 3000]
//
// Validation per task: rejectGlobal (false-limitation) → fail; rejectReply → fail; expectReply must
// match; sideEffect (hard) must pass; wantImage requires an image block. Paced (default 3s) so burst
// load does not create false failures. Results + full replies → ~/.junior/reliability/natural-latest.md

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
const GAP = +(arg('gap') || 3000)

function token() { try { return fs.readFileSync(path.join(homedir(), '.junior', 'phone_jwt.txt'), 'utf8').trim() } catch { return null } }
function sh(cmd) { try { const o = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 12000, shell: '/bin/bash' }); return { ok: true, out: String(o).trim() } } catch { return { ok: false, out: '' } } }

async function send(command, tok, maxMs = 60000) {
  const t0 = Date.now()
  try {
    const res = await fetch(`${BASE}/command`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ message: command, sourceDevice: 'natural_harness' }),
      signal: AbortSignal.timeout(maxMs + 20000),
    })
    const j = await res.json().catch(() => ({}))
    return { reply: String(j.reply ?? j.message ?? ''), blocks: j.blocks || [], multi: j.multi, ms: Date.now() - t0 }
  } catch (e) { return { reply: '', blocks: [], ms: Date.now() - t0, error: e.message } }
}
const hasImage = b => Array.isArray(b) && b.some(x => (x.cards || []).some(c => c.image) || x.image || x.type === 'image')

function validate(t, reply, blocks, rejectGlobal) {
  const r = String(reply || '')
  if (t.error) return { pass: false, why: `request error: ${t.error}` }
  if (!r.trim() && !t.wantImage) return { pass: false, why: 'EMPTY reply' }
  // False-limitation / refusal is always a fail — Junior should be resourceful.
  if (rejectGlobal && new RegExp(rejectGlobal, 'i').test(r)) return { pass: false, why: 'FALSE-LIMITATION ("I can\'t / no tool")' }
  if (t.rejectReply && new RegExp(t.rejectReply, 'i').test(r)) return { pass: false, why: `bad output (matched reject /${t.rejectReply}/)` }
  if (t.wantImage && !hasImage(blocks)) return { pass: false, why: 'no image in chat' }
  // Hard side-effect proof.
  if (t.sideEffect) { if (!sh(t.sideEffect).ok) return { pass: false, why: 'side-effect NOT verified' } }
  // Output-content validity.
  if (t.expectReply && !new RegExp(t.expectReply, 'i').test(r)) return { pass: false, why: `output invalid (no /${t.expectReply}/)` }
  return { pass: true, why: 'output valid ✓' }
}

async function main() {
  const tok = token(); if (!tok) { console.error('No JWT.'); process.exit(1) }
  const suiteFile = arg('file') || 'natural-tasks.json'
  const suite = JSON.parse(fs.readFileSync(path.join(HERE, suiteFile), 'utf8'))
  const rejectGlobal = suite.rejectGlobal
  let tests = suite.tests
  const only = arg('only')?.split(','); if (only) tests = tests.filter(t => only.includes(t.id))
  if (arg('cat')) tests = tests.filter(t => t.cat === arg('cat'))
  if (flag('skip-intrusive')) tests = tests.filter(t => !t.intrusive)
  if (flag('skip-web')) tests = tests.filter(t => !t.web)

  await send('hello', tok, 60000)
  console.log(`\nNATURAL-LANGUAGE run — ${tests.length} commands (gap ${GAP}ms). Validating OUTPUT, not just execution.\n`)
  const results = []
  for (const t of tests) {
    const { reply, blocks, ms, error, multi } = await send(t.command, tok, t.maxMs || 60000)
    const v = validate({ ...t, error }, reply, blocks, rejectGlobal)
    results.push({ id: t.id, cat: t.cat, command: t.command, ms, reply: reply.slice(0, 240), img: hasImage(blocks), multi, ...v })
    console.log(`${v.pass ? '✅' : '❌'} ${t.id.padEnd(16)} ${t.cat.padEnd(10)} ${String(ms).padStart(6)}ms  ${v.why}`)
    console.log(`     ↳ "${t.command}"`)
    console.log(`     ↳ reply: ${reply.slice(0, 160).replace(/\n/g, ' ') || '(empty)'}${hasImage(blocks) ? ' [+img]' : ''}\n`)
    await new Promise(r => setTimeout(r, GAP))
  }
  const passed = results.filter(r => r.pass).length
  const byCat = {}
  for (const r of results) { byCat[r.cat] = byCat[r.cat] || { p: 0, n: 0 }; byCat[r.cat].n++; if (r.pass) byCat[r.cat].p++ }
  const ts = new Date().toISOString()
  fs.mkdirSync(OUT, { recursive: true })
  const md = [`# Junior NATURAL-LANGUAGE run — ${ts}`, '', `**${passed}/${results.length} valid**`, '',
    '| category | score |', '|---|---|', ...Object.entries(byCat).map(([c, s]) => `| ${c} | ${s.p}/${s.n} |`), '',
    '## Every task', '', ...results.map(r => `${r.pass ? '✅' : '❌'} **${r.id}** (${r.cat}) — ${r.why}\n  - cmd: ${r.command}\n  - reply: ${r.reply.replace(/\n/g, ' ') || '(empty)'}${r.img ? ' [+img]' : ''}`)]
  fs.writeFileSync(path.join(OUT, 'natural-latest.md'), md.join('\n') + '\n')
  console.log(`${passed}/${results.length} valid → ${path.join(OUT, 'natural-latest.md')}`)
  console.log('by category:', Object.entries(byCat).map(([c, s]) => `${c} ${s.p}/${s.n}`).join(' · '))
}
main()
