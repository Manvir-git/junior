#!/usr/bin/env node
// Reliability proof runner — sends each suite task to the LIVE api exactly like the phone does,
// verifies the reply, and writes a scoreboard. This is the number the product stands on:
// "Junior passed N of M real commands" — measured, not claimed.
//
//   node scripts/reliability/run.js [--only id1,id2] [--token <jwt>|--token-file <path>]
//
// Results: ~/.junior/reliability/run-<ts>.json (full detail) + latest.md (scoreboard).
// Tasks are SAFE by construction (questions only — nothing sent, ordered, or played).

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.join(homedir(), '.junior', 'reliability')
const BASE = process.env.JUNIOR_BASE || 'http://127.0.0.1:4521'

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 ? process.argv[i + 1] : null
}

function loadToken() {
  if (arg('token')) return arg('token')
  const f = arg('token-file') || path.join(homedir(), '.junior', 'phone_jwt.txt')
  try { return fs.readFileSync(f, 'utf8').trim() } catch {}
  return null
}

const REFUSAL = /\b(don'?t|do not|can'?t|cannot|couldn'?t) (know|have|see|find|access)|no (data|record|info)|not (sure|available|saved|stored)\b/i

function verifyReply(task, reply, ms) {
  const r = String(reply || '').trim()
  const v = task.verify || {}
  if (!r) return { pass: false, why: 'empty reply' }
  if (ms > (task.maxMs || 30000)) return { pass: false, why: `too slow (${ms}ms > ${task.maxMs}ms)` }
  if (v.none && v.none.some(p => new RegExp(p, 'i').test(r))) return { pass: false, why: 'matched a forbidden pattern' }
  if (task.refuseOk && REFUSAL.test(r)) return { pass: true, why: 'honest refusal (allowed for this task)' }
  if (v.any) {
    const hit = v.any.find(p => new RegExp(p, 'i').test(r))
    return hit ? { pass: true, why: `matched /${hit}/` } : { pass: false, why: 'no expected pattern in reply' }
  }
  if (v.notEmpty) return { pass: true, why: 'non-empty answer' }
  return { pass: true, why: 'no verifier (reply present)' }
}

async function waitForApi(token, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${BASE}/health`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) })
      if (r.ok) return true
    } catch {}
    await new Promise(r => setTimeout(r, 2000))
  }
  return false
}

async function runTask(task, token) {
  // A CONNECTION failure (API restarting mid-run) is infra noise, not a content failure — the whole
  // point of a "never fails on what we claim" harness is to not conflate the two. Retry the request
  // up to 3×, waiting for the API to come back each time. Only a real answer is ever judged.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const t0 = Date.now()
    try {
      const res = await fetch(`${BASE}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: task.command, sourceDevice: 'reliability_harness' }),
        signal: AbortSignal.timeout((task.maxMs || 30000) + 15000),
      })
      const ms = Date.now() - t0
      const json = await res.json().catch(() => ({}))
      const reply = json.reply ?? json.message ?? json.response ?? ''
      const verdict = verifyReply(task, reply, ms)
      return { id: task.id, domain: task.domain, command: task.command, ms, reply: String(reply).slice(0, 400), attempts: attempt, ...verdict }
    } catch (e) {
      const isConn = /fetch failed|ECONNREFUSED|socket|network|terminated/i.test(e.message)
      if (isConn && attempt < 3) {
        console.log(`   … ${task.id}: connection blip, waiting for API to recover (attempt ${attempt})`)
        await waitForApi(token)
        continue
      }
      return { id: task.id, domain: task.domain, command: task.command, ms: Date.now() - t0, reply: '', pass: false, why: `request failed: ${e.message}`, infra: isConn }
    }
  }
}

function scoreboardMd(results, ts) {
  const passed = results.filter(r => r.pass)
  const byDomain = {}
  for (const r of results) {
    byDomain[r.domain] = byDomain[r.domain] || { pass: 0, total: 0 }
    byDomain[r.domain].total++
    if (r.pass) byDomain[r.domain].pass++
  }
  const lines = [
    `# Junior reliability scoreboard — ${ts}`,
    '',
    `**${passed.length}/${results.length} passed** (${Math.round(passed.length / results.length * 100)}%) · median latency ${median(results.map(r => r.ms))}ms`,
    '',
    '| domain | score |', '|---|---|',
    ...Object.entries(byDomain).map(([d, s]) => `| ${d} | ${s.pass}/${s.total} |`),
    '',
    '## Failures', '',
    ...results.filter(r => !r.pass).map(r => `- **${r.id}** (${r.ms}ms): ${r.why}\n  - asked: ${r.command}\n  - got: ${r.reply.slice(0, 200) || '(nothing)'}`),
  ]
  return lines.join('\n') + '\n'
}
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] || 0 }

async function main() {
  const token = loadToken()
  if (!token) { console.error('No JWT. Pass --token/--token-file or put one at ~/.junior/phone_jwt.txt'); process.exit(1) }
  const suite = JSON.parse(fs.readFileSync(path.join(HERE, 'tasks.json'), 'utf8')).tasks
  const only = arg('only')?.split(',')
  const tasks = only ? suite.filter(t => only.includes(t.id)) : suite

  // Warm the API + model FIRST so the first real tasks aren't judged against a cold prefill (a
   // just-restarted API + unloaded model can take 20-30s on the first call — infra, not a Junior
   // failure). Wait for health, then a throwaway command to load the model into memory.
  process.stdout.write('Warming up (health + model load)… ')
  await waitForApi(token)
  try {
    await fetch(`${BASE}/command`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'hello', sourceDevice: 'reliability_harness' }), signal: AbortSignal.timeout(60000),
    })
  } catch {}
  console.log('ready.\n')

  console.log(`Running ${tasks.length} tasks against ${BASE} (sequential — one live brain)…`)
  const results = []
  for (const t of tasks) {
    const r = await runTask(t, token)
    results.push(r)
    console.log(`${r.pass ? '✅' : '❌'} ${r.id.padEnd(18)} ${String(r.ms).padStart(6)}ms  ${r.why}`)
  }

  const ts = new Date().toISOString()
  fs.mkdirSync(OUT_DIR, { recursive: true })
  fs.writeFileSync(path.join(OUT_DIR, `run-${ts.replace(/[:.]/g, '-')}.json`), JSON.stringify({ ts, base: BASE, results }, null, 2))
  fs.writeFileSync(path.join(OUT_DIR, 'latest.md'), scoreboardMd(results, ts))
  const passed = results.filter(r => r.pass).length
  console.log(`\n${passed}/${results.length} passed → ${path.join(OUT_DIR, 'latest.md')}`)
  process.exit(passed === results.length ? 0 : 2)
}
main()
