// System supervisor — one holistic, checkbox-style view of the WHOLE Junior system.
// Answers: what's running, where data flows, what's fresh, what stopped, which tools error.
//
// Used three ways:
//   1. Manual:   `node src/health/supervisor.js`  → printed checkbox report
//   2. Repair:   the repair agent feeds this report to Claude as full-picture context
//   3. Agent:    Junior can call runSupervisor() to answer "is everything working?"
//
// It's a DIFFERENT PERSPECTIVE from the data monitor: the monitor checks freshness only;
// the supervisor cross-checks freshness AGAINST the owning process and the data-flow graph,
// so it can say "output stale AND its process is down" vs "output stale but process is up
// (logic bug)" — which is exactly what helps diagnosis.

import { execSync } from 'child_process'
import { statSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { JUNIOR_DIR, OLLAMA_URL } from '../constants.js'

const now = () => Date.now()
const ageH = (file) => {
  try { return (now() - statSync(join(JUNIOR_DIR, file)).mtimeMs) / 3_600_000 } catch { return Infinity }
}

// Processes and whether they're expected to be online (vs cron-stopped).
const PROCESSES = {
  'junior-api': true, 'junior-whatsapp': true, 'junior-events': true, 'junior-nowplaying': true,
  'junior-voice': true, 'junior-voice-watcher': true, 'junior-webhook': true, 'junior-dashboard': true,
  'junior-scheduler': true, 'junior-tunnel': true, 'junior-bot': true,
  'junior-summarizer': false,  // weekly cron — stopped is normal
}

// The data-flow graph: each pipeline ties an output file to its owning process + freshness.
const PIPELINES = [
  { name: 'WhatsApp ingestion',  owner: 'junior-whatsapp',   output: 'x_messages.jsonl',            maxAgeH: 36 },
  { name: 'Message extraction',  owner: 'junior-api',        output: 'message_summaries.jsonl',     maxAgeH: 168 },
  { name: 'People model',        owner: 'junior-whatsapp',   output: 'memory/people.json',          maxAgeH: 120 },
  { name: 'Music now-playing',   owner: 'junior-nowplaying', output: 'nowplaying_events.jsonl',     maxAgeH: 48 },
  { name: 'Song registry',       owner: 'junior-nowplaying', output: 'song_registry.json',          maxAgeH: 72 },
  { name: 'Activity / focus',    owner: 'junior-events',     output: 'focus_events.jsonl',          maxAgeH: 12 },
  { name: 'Mobile sensors',      owner: 'junior-api',        output: 'mobile_events.jsonl',         maxAgeH: 24 },
  { name: 'Health snapshot',     owner: 'junior-api',        output: 'health_snapshot.json',        maxAgeH: 24 },
  { name: 'World-state synth',   owner: 'junior-api',        output: 'world_state.json',            maxAgeH: 6 },
  { name: 'Behavioral learning', owner: 'junior-bot',        output: 'memory/behavioral_model.json', maxAgeH: 48 },
]

const REQUIRED_MODELS = ['gemma-4-E4B', 'nomic-embed-text']

function pmStatus() {
  try {
    const list = JSON.parse(execSync('pm2 jlist', { encoding: 'utf8', timeout: 10000 }))
    const map = {}
    for (const p of list) map[p.name] = p.pm2_env?.status || 'unknown'
    return map
  } catch { return null }
}

function isErr(result) {
  return /^❌|\berror\b|\bfailed\b|not found|undefined/i.test(String(result ?? '').slice(0, 80))
}

// Pass-through / best-effort tools whose "errors" are usually the request's fault (a bad
// shell command, a search with no hits) — not the tool being broken. Excluded from the
// broken-tool detection so the supervisor doesn't false-flag them.
const NOISY_TOOLS = new Set(['runShellCommand', 'searchFiles', 'findFile', 'fetchEmail', 'searchEmails'])

// MCP read/search tools (github search_issues, slack search, db query …) are best-effort just
// like the local search tools above: their errors are almost always request-level (a bad query,
// no results, a 422 validation) rather than the connector being down. A genuinely dead connector
// returns "not connected" (which isErr ignores) or fails on EVERY call (repeated errors) — a lone
// isolated failure is the request's fault. Since a process restart can't fix a bad query, flagging
// one just yields an un-remediable escalation, so we treat an isolated such error as best-effort.
const MCP_READONLY = /^mcp__.+?__(search|list|get|find|read|query|lookup)/i

// External send / UI-automation tools (WhatsApp/iMessage/email). Like the MCP read tools above,
// an ISOLATED failure is request- or environment-level — a contact not in Contacts, WhatsApp
// desktop not logged in, a transient compose-focus miss, a missing Accessibility grant or a
// Messages-window AX path that shifted across a macOS version (deleteIMessageChat) — none of which
// a process restart can fix, so flagging one just yields an un-remediable escalation (seen live
// 2026-07-18: a lone sendWhatsAppMessage failure looped the repair agent forever). A tool that is
// genuinely broken fails on EVERY call (repeated errors) and is still flagged.
const BEST_EFFORT_SEND = new Set(['sendWhatsAppMessage', 'sendWhatsAppImage', 'sendIMessage', 'sendEmail', 'deleteIMessageChat'])

// Only flags a tool as broken if its MOST RECENT call failed — a tool that errored a few
// times then started succeeding (e.g. after a fix) is NOT a current problem. This avoids
// the supervisor crying wolf over historical errors still sitting in the trajectory window.
function toolErrorScan(limit = 80) {
  try {
    const lines = readFileSync(join(JUNIOR_DIR, 'tool_trajectory.jsonl'), 'utf8').trim().split('\n').slice(-limit)
    let total = 0, errors = 0
    const lastOutcome = {}   // tool → 'ok' | 'err' (chronological; last wins)
    const recentErrCount = {}
    for (const l of lines) {
      try {
        const t = JSON.parse(l)
        total++
        const err = isErr(t.result)
        if (err) { errors++; recentErrCount[t.tool] = (recentErrCount[t.tool] || 0) + 1 }
        lastOutcome[t.tool] = err ? 'err' : 'ok'   // chronological → latest call wins
      } catch {}
    }
    // A tool is "broken" only if its latest call errored AND it isn't a pass-through tool
    // whose failures are request-level (bad command / no search hits).
    const broken = {}
    for (const [tool, outcome] of Object.entries(lastOutcome)) {
      if (outcome !== 'err' || NOISY_TOOLS.has(tool)) continue
      // Best-effort tools (MCP reads, external sends): ignore an ISOLATED failure (request-/env-level,
      // un-restartable), but still flag a genuinely broken one, which shows up as repeated (>1) errors.
      if ((MCP_READONLY.test(tool) || BEST_EFFORT_SEND.has(tool)) && (recentErrCount[tool] || 0) <= 1) continue
      broken[tool] = recentErrCount[tool] || 1
    }
    return { total, errors, broken, rate: total ? errors / total : 0 }
  } catch { return { total: 0, errors: 0, broken: {}, rate: 0 } }
}

function ollamaUp() {
  try { execSync(`curl -s -m 3 ${OLLAMA_URL}/api/tags`, { encoding: 'utf8' }); return true } catch { return false }
}
// WhatsApp ingestion is EVENT-DRIVEN — x_messages.jsonl only grows when a message actually
// arrives, so a stale file can't tell "client died" from "no one messaged for a day". Probe the
// live connection instead. Returns true (linked), false (server up but not linked), null (unknown).
function whatsappConnected() {
  try { return JSON.parse(execSync('curl -s -m 3 http://localhost:3850/status', { encoding: 'utf8' })).ready === true }
  catch { return null }
}
// Now-playing is EVENT-DRIVEN too: nowplaying_events.jsonl / song_registry.json only grow when a
// song actually CHANGES while playing, so a stale mtime can't tell "watcher died" from "no music
// played for a day". The watcher writes current_state.json's music section on EVERY 2s poll (even
// with nothing playing), so a fresh music.asOf proves it's alive and polling. Returns true (alive),
// false (music state also stale → watcher not polling), null (unknown).
function nowplayingWatcherAlive() {
  try {
    const s = JSON.parse(readFileSync(join(JUNIOR_DIR, 'current_state.json'), 'utf8'))
    const asOf = s?.music?.asOf
    if (!asOf) return null
    return (now() - new Date(asOf).getTime()) < 10 * 60 * 1000   // polled within 10 min = alive
  } catch { return null }
}
function modelsPresent() {
  try {
    const out = execSync('ollama list', { encoding: 'utf8', timeout: 8000 })
    return REQUIRED_MODELS.map(m => ({ model: m, present: out.includes(m) }))
  } catch { return REQUIRED_MODELS.map(m => ({ model: m, present: false })) }
}
function diskFreePct() {
  try {
    const out = execSync("df -k / | tail -1", { encoding: 'utf8' })
    const cols = out.trim().split(/\s+/)
    const used = parseInt(cols[2]), avail = parseInt(cols[3])
    return Math.round((avail / (used + avail)) * 100)
  } catch { return null }
}

// ── Main ────────────────────────────────────────────────────────────────────
export async function runSupervisor() {
  const pm = pmStatus()
  const checkedAt = new Date().toISOString()

  // Processes
  const processes = Object.entries(PROCESSES).map(([name, shouldRun]) => {
    const status = pm ? (pm[name] || 'missing') : 'unknown'
    const ok = shouldRun ? status === 'online' : true
    return { name, status, expected: shouldRun ? 'online' : 'cron/stopped', ok }
  })

  // Pipelines — cross-check freshness against the owning process
  const pipelines = PIPELINES.map(p => {
    const a = ageH(p.output)
    const fresh = a <= p.maxAgeH
    const ownerOnline = pm ? pm[p.owner] === 'online' : null
    let ok = fresh, note = ''
    // WhatsApp ingestion is event-driven: stale mtime only means "broken" if the client is actually
    // disconnected. Connected + quiet (no messages arrived) is HEALTHY — don't let the self-healer
    // bounce a live session (or clear its Chrome lock) and escalate a non-problem to Claude.
    if (!fresh && p.output === 'x_messages.jsonl') {
      const connected = whatsappConnected()
      if (connected === true) { ok = true; note = `${Math.round(a)}h since last message but WhatsApp client is CONNECTED → quiet, not broken` }
      else if (connected === false) { ok = false; note = `WhatsApp client is UP but NOT linked (${Math.round(a)}h stale) → needs a QR re-link` }
      else { ok = false; note = `output ${Math.round(a)}h stale and WhatsApp /status unreachable` }
    }
    // Now-playing is event-driven: stale mtime only means "broken" if the watcher stopped polling.
    // Alive + quiet (no music played) is HEALTHY — don't let the self-healer bounce a live process
    // and escalate a non-problem to Claude (a restart can't manufacture a song play).
    else if (!fresh && p.owner === 'junior-nowplaying') {
      const alive = nowplayingWatcherAlive()
      if (alive === true) { ok = true; note = `${Math.round(a)}h since last song but junior-nowplaying is polling live (music state fresh) → no music played, not broken` }
      else if (alive === false) { ok = false; note = `junior-nowplaying is UP but not polling — music state ${Math.round(a)}h stale → watcher stuck` }
      else { ok = false; note = `output ${Math.round(a)}h stale and music watcher liveness unknown` }
    }
    else if (!fresh && ownerOnline === false) { ok = false; note = `output ${Math.round(a)}h stale AND ${p.owner} is DOWN` }
    else if (!fresh && ownerOnline === true) { ok = false; note = `output ${Math.round(a)}h stale but ${p.owner} is UP → likely logic bug` }
    else if (!fresh) { ok = false; note = `output ${Math.round(a)}h stale (max ${p.maxAgeH}h)` }
    return { name: p.name, owner: p.owner, output: p.output, ageH: Math.round(a * 10) / 10, maxAgeH: p.maxAgeH, ownerOnline, ok, note }
  })

  // Tools, dependencies
  const tools = toolErrorScan()
  const deps = {
    ollama: ollamaUp(),
    models: modelsPresent(),
    diskFreePct: diskFreePct(),
  }

  const fails =
    processes.filter(p => !p.ok).length +
    pipelines.filter(p => !p.ok).length +
    Object.keys(tools.broken).length +
    (deps.ollama ? 0 : 1) +
    deps.models.filter(m => !m.present).length
  const summary = { fails, ok: fails === 0 }

  return { checkedAt, processes, pipelines, tools, deps, summary }
}

// Printable checkbox report.
export function formatReport(r) {
  const box = (ok) => ok ? '✅' : '❌'
  const L = []
  L.push(`\n┌─ JUNIOR SYSTEM SUPERVISOR ── ${r.checkedAt.slice(0, 19).replace('T', ' ')} ─┐`)
  L.push(`│ Overall: ${r.summary.ok ? '✅ ALL SYSTEMS HEALTHY' : `❌ ${r.summary.fails} issue(s)`}`)

  L.push(`│`)
  L.push(`│ PROCESSES`)
  for (const p of r.processes) L.push(`│   ${box(p.ok)} ${p.name.padEnd(22)} ${p.status} (expect ${p.expected})`)

  L.push(`│`)
  L.push(`│ DATA-FLOW PIPELINES`)
  for (const p of r.pipelines) {
    L.push(`│   ${box(p.ok)} ${p.name.padEnd(22)} ${p.output}`)
    if (!p.ok) L.push(`│        ↳ ${p.note}`)
  }

  L.push(`│`)
  const brokenTools = Object.entries(r.tools.broken)
  L.push(`│ TOOLS (last ${r.tools.total} calls)`)
  L.push(`│   ${box(brokenTools.length === 0)} ${brokenTools.length === 0 ? 'all tools working (latest call OK)' : `${brokenTools.length} tool(s) currently failing`}`)
  for (const [t, c] of brokenTools) L.push(`│        ↳ ${t}: latest call failed (${c} recent error(s))`)

  L.push(`│`)
  L.push(`│ DEPENDENCIES`)
  L.push(`│   ${box(r.deps.ollama)} Ollama reachable`)
  for (const m of r.deps.models) L.push(`│   ${box(m.present)} model ${m.model}`)
  if (r.deps.diskFreePct != null) L.push(`│   ${box(r.deps.diskFreePct > 8)} disk ${r.deps.diskFreePct}% free`)
  L.push(`└${'─'.repeat(50)}┘`)
  return L.join('\n')
}

// Compact text summary for feeding to Claude / agent context.
export function reportForLLM(r) {
  const issues = []
  r.processes.filter(p => !p.ok).forEach(p => issues.push(`process ${p.name} is ${p.status} (expected ${p.expected})`))
  r.pipelines.filter(p => !p.ok).forEach(p => issues.push(`pipeline "${p.name}": ${p.note}`))
  if (Object.keys(r.tools.broken).length) issues.push(`tools currently failing: ${JSON.stringify(r.tools.broken)}`)
  if (!r.deps.ollama) issues.push('Ollama unreachable')
  r.deps.models.filter(m => !m.present).forEach(m => issues.push(`model ${m.model} missing`))
  return issues.length ? issues.join('\n') : 'All systems healthy.'
}

// CLI: node src/health/supervisor.js
if (import.meta.url === `file://${process.argv[1]}`) {
  runSupervisor().then(r => { console.log(formatReport(r)); process.exit(r.summary.ok ? 0 : 1) })
}
