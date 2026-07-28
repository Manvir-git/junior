#!/usr/bin/env node
// reliability_test.mjs — one command that exercises every Junior gate through the REAL /command
// API (exactly as the app hits it) and reports pass/fail. This is the "catch regressions before
// you feel them" harness. Read-only / self-targeted only: no messages to real people, no payments.
//
//   node scripts/reliability_test.mjs
//
// A test = { name, msg, expect(reply) -> bool }. expect is deliberately loose (the model phrases
// freely) — it checks the reply is on-topic and not an error/empty, which is what "reliable" means.

import { readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const PORT = process.env.JUNIOR_PORT || 4521
let TOKEN = process.env.JUNIOR_API_TOKEN
// secrets moved to ~/.junior/secrets.json (per-machine, 0600) — the old ecosystem-literal regex went
// stale and the nightly harness silently failed auth for days (found 2026-07-28).
if (!TOKEN) { try { TOKEN = JSON.parse(readFileSync(join(homedir(), '.junior', 'secrets.json'), 'utf8')).JUNIOR_API_TOKEN } catch {} }
if (!TOKEN) { try { TOKEN = readFileSync(join(homedir(), 'Documents/junior/.env'), 'utf8').match(/JUNIOR_API_TOKEN=(.+)/)?.[1]?.trim() } catch {} }
if (!TOKEN) { try { TOKEN = readFileSync(join(homedir(), 'Documents/junior/ecosystem.config.cjs'), 'utf8').match(/JUNIOR_API_TOKEN:\s*'([^']+)'/)?.[1] } catch {} }

let jwt = null
async function login() {
  const r = await fetch(`http://localhost:${PORT}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) })
  jwt = (await r.json()).token
}
async function ask(message, timeoutMs = 90000) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(`http://localhost:${PORT}/command`, {
      method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }), signal: ctrl.signal,
    })
    return (await r.json()).reply || ''
  } catch { return '' } finally { clearTimeout(t) }
}

const notEmpty = r => r && r.trim().length > 1 && !/^(sorry|error|couldn't|i can'?t|failed)\b/i.test(r.trim())
const has = (...words) => r => notEmpty(r) && words.some(w => r.toLowerCase().includes(w))

const TESTS = [
  { name: 'chat/greeting',   msg: 'hey junior',                              expect: notEmpty },
  { name: 'math',            msg: 'what is 17 times 4',                      expect: has('68', 'sixty-eight', 'sixty eight') },
  { name: 'identity',        msg: 'who are you',                             expect: has('junior') },
  { name: 'date',            msg: 'what is the date today',                  expect: has('202', 'july', 'june', 'aug') },
  { name: 'memory-recall',   msg: 'whats my favourite food',                expect: notEmpty },
  { name: 'reminders-list',  msg: 'list my reminders',                       expect: notEmpty },
  { name: 'calendar',        msg: "what's on my calendar this week",         expect: notEmpty },
  { name: 'email-latest',    msg: 'check my latest email',                   expect: notEmpty },
  { name: 'weather',         msg: 'what is the weather right now',           expect: has('°c', 'degree', 'humid', 'rain') },
  { name: 'web-fact',        msg: 'who is the ceo of google',                expect: has('pichai', 'sundar') },
  { name: 'system-battery',  msg: 'whats the battery level',                 expect: has('%', 'percent', 'charg') },
  { name: 'system-disk',     msg: 'how much disk space is free',             expect: has('gb', 'gi', 'free', 'disk') },
  { name: 'files-find',      msg: 'find my resume file',                     expect: notEmpty },
  { name: 'music-current',   msg: 'whats playing right now',                 expect: notEmpty },
  { name: 'connectors-live', msg: null, direct: async () => { const r = await fetch(`http://localhost:${PORT}/connectors`, { headers: { Authorization: `Bearer ${jwt}` } }); const d = await r.json(); return (d.installed || []).some(c => c.connected) }, expect: ok => ok },
  { name: 'readiness',       msg: null, direct: async () => { const r = await fetch(`http://localhost:${PORT}/setup/ready`, { headers: { Authorization: `Bearer ${jwt}` } }); return (await r.json()).ready }, expect: ok => ok },
]

const run = async () => {
  await login()
  if (!jwt) { console.error('❌ could not authenticate — is junior-api up?'); process.exit(1) }
  console.log(`\n🔧 Junior reliability suite — ${TESTS.length} gates\n${'─'.repeat(48)}`)
  let pass = 0, fail = []
  for (const t of TESTS) {
    const t0 = Date.now()
    let ok = false, out = ''
    try {
      if (t.direct) { const v = await t.direct(); ok = t.expect(v); out = String(v) }
      else { out = await ask(t.msg); ok = t.expect(out) }
    } catch (e) { out = 'threw: ' + e.message }
    const ms = Date.now() - t0
    console.log(`${ok ? '✅' : '❌'} ${t.name.padEnd(18)} ${String(ms + 'ms').padStart(7)}  ${ok ? '' : '→ ' + JSON.stringify(out).slice(0, 90)}`)
    if (ok) pass++; else fail.push(t.name)
  }
  console.log(`${'─'.repeat(48)}\n${pass}/${TESTS.length} passing${fail.length ? ` — FAILED: ${fail.join(', ')}` : ' — all green ✓'}\n`)
  process.exit(fail.length ? 1 : 0)
}
run()
