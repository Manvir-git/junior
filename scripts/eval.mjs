#!/usr/bin/env node
// Correctness/regression harness — the complement to bench.sh (which measures latency).
// Runs a fixed set of prompts through /command and asserts the REPLY behaves correctly: general
// knowledge answers (no refusal), system queries return real data, research returns concrete
// facts, the right path fires. Run after any change to brain/routing/tools to catch regressions.
//   node scripts/eval.mjs            (all cases)
//   node scripts/eval.mjs research   (only cases whose name includes "research")
import process from 'node:process'

const BASE = process.env.JUNIOR_BASE || 'http://localhost:4521'
const TOK = process.env.JUNIOR_TOKEN || '5cf785aa7e6a32c2728b2c95b709b30ed5591630169612d2a425777bdd8bc274'
const filter = process.argv[2]

const REFUSALS = [/i (don'?t|do not) have (a )?(tool|data|access|information)/i, /i can'?t (do|help|play|answer)/i, /as an ai/i]

// Each case: prompt + expectations. includes=substrings (any), matches=regex (any), reject=patterns
// that must NOT appear (e.g. refusals). 'soft' cases warn instead of failing (data-dependent).
const CASES = [
  { name: 'knowledge:sky', prompt: 'in one line, why is the sky blue?',
    matches: [/scatter|wavelength|blue|light/i], reject: REFUSALS },
  { name: 'knowledge:explain', prompt: 'in one line, what is quantum computing?',
    matches: [/qubit|superposition|quantum|comput/i], reject: REFUSALS },
  { name: 'refusal-guard', prompt: 'who wrote the book Dune?',
    matches: [/herbert/i], reject: REFUSALS },
  { name: 'system:disk', prompt: 'how much free disk space do i have?',
    matches: [/\d+(\.\d+)?\s?(g|t)(i|ib|b)?\b/i], reject: REFUSALS },
  { name: 'system:processes', prompt: 'what is using the most RAM right now?',
    matches: [/\d/], reject: [/i (don'?t|do not) have (a )?tool/i] },
  { name: 'research:price', prompt: 'research the current price of iphone 16 in india in one line', soft: true,
    matches: [/₹|rs|inr|\d{2,}/i], reject: [/i (don'?t|do not) have (a )?tool/i] },
  { name: 'rag:codename', prompt: 'what is the project codename?', soft: true,
    matches: [/bluefalcon/i] },
  { name: 'tool:reminder', prompt: 'remind me to call karam at 6pm',
    matches: [/reminder created|reminder set|call karam|6:00|6 ?pm/i], reject: [/push notification/i, ...REFUSALS] },
  // data-dependent (inbox/calendar vary) → soft: warn, don't fail. We assert the RIGHT PATH ran
  // (talks about email/calendar) rather than exact content, and that it didn't refuse.
  { name: 'tool:email', prompt: 'do I have any new emails today?', soft: true,
    matches: [/email|inbox|unread|message|no (new )?(email|mail)/i], reject: [/i (don'?t|do not) have (a )?tool/i] },
  { name: 'tool:calendar', prompt: "what's on my calendar today?", soft: true,
    matches: [/calendar|event|meeting|schedule|nothing|no events|you'?re free|free today/i], reject: [/i (don'?t|do not) have (a )?tool/i] },
  // memory READ (non-destructive — does not write to memory.json). loadContext should surface the name.
  { name: 'memory:read', prompt: 'what is my name?', soft: true,
    matches: [/manvir/i], reject: REFUSALS },
]

async function login() {
  const r = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOK }) })
  return (await r.json()).token
}
async function ask(jwt, prompt) {
  const t = Date.now()
  const r = await fetch(`${BASE}/command`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: prompt }) })
  const d = await r.json().catch(() => ({}))
  return { reply: d.reply || d.message || JSON.stringify(d), ms: Date.now() - t }
}
const any = (arr, reply) => !arr || arr.length === 0 || arr.some(rx => (rx instanceof RegExp ? rx.test(reply) : reply.includes(rx)))
const none = (arr, reply) => !arr || arr.every(rx => !(rx instanceof RegExp ? rx.test(reply) : reply.includes(rx)))

const run = async () => {
  const jwt = await login()
  if (!jwt) { console.error('✗ login failed — is junior-api up on', BASE, '?'); process.exit(2) }
  const cases = CASES.filter(c => !filter || c.name.includes(filter))
  let pass = 0, fail = 0, warn = 0
  console.log(`\n── Junior eval (${cases.length} cases) ──`)
  for (const c of cases) {
    const { reply, ms } = await ask(jwt, c.prompt)
    const okInc = any(c.includes, reply), okMatch = any(c.matches, reply), okRej = none(c.reject, reply)
    const ok = okInc && okMatch && okRej
    const tag = ok ? '✅ PASS' : (c.soft ? '⚠️  WARN' : '❌ FAIL')
    if (ok) pass++; else if (c.soft) warn++; else fail++
    console.log(`${tag}  ${c.name}  [${ms}ms]`)
    if (!ok) console.log(`        prompt: ${c.prompt}\n        reply:  ${reply.slice(0, 160).replace(/\n/g, ' ')}`)
  }
  console.log(`\n── ${pass} passed, ${fail} failed, ${warn} warn (soft) ──\n`)
  process.exit(fail ? 1 : 0)
}
run().catch(e => { console.error('eval error:', e.message); process.exit(2) })
