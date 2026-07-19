// Behavior monitor — the layer the self-healer was missing.
//
// Everything else in src/health/ measures LIVENESS: is the process online, is the file fresh,
// did the tool's last call succeed. That catches crashes — it is structurally blind to the
// failure class Manvir actually hit in July 2026: the system runs perfectly and ACTS wrong.
// Proactive gates silently eating every message for days, the same news delivered every
// morning, the memory ledger frozen while its pipeline shows green — all invisible to
// liveness checks, because nothing died.
//
// This module measures OUTCOMES — what Manvir experiences:
//   1. proactive-silence     Junior said nothing for a whole day (gates ate it / no candidates)
//   2. repeat-escape         near-identical messages delivered on multiple days (dedup leak)
//   3. category-starvation   one category owns every delivery while others are all held
//   4. memory-frozen         memory changelog stopped moving while source data is fresh
//   5. error-bursts          a repeated new exception signature in ANY pm2 process log
//
// Data source for 1–3: ~/.junior/delivery_outcomes.jsonl, written by deliver() on EVERY verdict.
// All checks are deterministic (no LLM, no latency). runSelfHeal() runs this every 45 min and
// escalates findings to the Claude repair agent — behavior bugs become fixable, not just crashes.

import { readFileSync, writeFileSync, statSync, readdirSync, openSync, readSync, closeSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { JUNIOR_DIR, FILES } from '../constants.js'
import { categoryOf, factsOf, wordOverlap } from '../recommendations/proactiveDedup.js'
import { checkHeartbeats, beat as capBeat } from './capabilityHeartbeat.js'

const OUTCOMES = join(JUNIOR_DIR, 'delivery_outcomes.jsonl')
const STATE    = join(JUNIOR_DIR, 'behavior_monitor_state.json')
const PM2_LOGS = join(homedir(), '.pm2', 'logs')
const H = 3_600_000

function loadState() { try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return { logOffsets: {} } } }
function saveState(s) { try { writeFileSync(STATE, JSON.stringify(s)) } catch {} }

function readOutcomes(sinceMs) {
  try {
    const cutoff = Date.now() - sinceMs
    return readFileSync(OUTCOMES, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(o => o && new Date(o.ts).getTime() > cutoff)
  } catch { return [] }
}

const ageH = (file) => { try { return (Date.now() - statSync(file).mtimeMs) / H } catch { return Infinity } }

// ── 1. Proactive silence ──────────────────────────────────────────────────────
// Zero non-transactional deliveries in 24h is a symptom either way: gates holding everything
// (a threshold/logic bug — say WHICH gate, the histogram is the diagnosis) or no candidates at
// all (the generating pipelines went quiet). Waking-hours nuance is ignored on purpose: 24h
// spans a full day, so "he slept" can't explain it.
function checkProactiveSilence() {
  const day = readOutcomes(24 * H)
  if (!day.length) {
    const a = ageH(OUTCOMES)
    if (!Number.isFinite(a)) return null           // ledger never written — sensor just installed
    if (a < 26) return null                        // recently active, window merely empty — not silence
    return { key: 'proactive-silence', severity: 'critical',
      summary: 'no deliver() activity recorded in 24h — proactive pipelines may not be running at all',
      detail: `delivery_outcomes.jsonl has no entries in the last 24h (file age ${Math.round(a)}h).` }
  }
  const sent = day.filter(o => o.outcome === 'sent')
  if (sent.length) return null
  const held = day.filter(o => o.outcome === 'held')
  if (!held.length) return null                    // only transactional traffic — nothing proactive tried; pipeline-quiet is check-worthy only with more history
  const hist = {}
  for (const o of held) { const r = String(o.reason || 'unknown').split(':')[0].trim(); hist[r] = (hist[r] || 0) + 1 }
  const top = Object.entries(hist).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r}×${n}`).join(', ')
  return { key: 'proactive-silence', severity: 'critical',
    summary: `proactive pipelines produced ${held.length} messages in 24h but the gates held ALL of them (${top})`,
    detail: `Hold-reason histogram (24h): ${top}. Samples:\n` + held.slice(-5).map(o => `  [${o.reason}] ${o.text}`).join('\n') }
}

// ── 2. Repeat escape ──────────────────────────────────────────────────────────
// The dedup gates exist so nothing repeats — so two DELIVERED messages on different days with
// near-identical significant words means the gate leaked (the exact bug of July 2026: 1h window).
function checkRepeatEscape() {
  const sent = readOutcomes(72 * H).filter(o => o.outcome === 'sent')
  for (let i = 0; i < sent.length; i++) {
    for (let j = i + 1; j < sent.length; j++) {
      const dayA = sent[i].ts.slice(0, 10), dayB = sent[j].ts.slice(0, 10)
      if (dayA === dayB) continue                 // same-day near-dupes are the dedup module's own job
      const a = factsOf(sent[i].text), b = factsOf(sent[j].text)
      if (a.words.length >= 4 && b.words.length >= 4 && wordOverlap(a.words, b.words) >= 0.75) {
        return { key: 'repeat-escape', severity: 'warn',
          summary: 'near-identical proactive messages delivered on different days — dedup gate is leaking',
          detail: `  ${sent[i].ts} [${sent[i].topic}] ${sent[i].text}\n  ${sent[j].ts} [${sent[j].topic}] ${sent[j].text}` }
      }
    }
  }
  return null
}

// ── 3. Category starvation ────────────────────────────────────────────────────
// Healthy proactivity is VARIED (Manvir: "I want all kinds — news, prices, whatever"). If one
// category gets every send for 3 days while others keep being generated-and-held, the variety
// gates (caps / value bar / mutes) are strangling everything but one lane.
function checkCategoryStarvation() {
  const window = readOutcomes(72 * H).filter(o => o.outcome !== 'sent-txn')
  const sent = window.filter(o => o.outcome === 'sent')
  if (sent.length < 6) return null                 // too little traffic to call it a pattern
  const cat = (o) => categoryOf(o.topic || '', o.text || '')
  const sentCats = new Set(sent.map(cat))
  const heldCats = new Set(window.filter(o => o.outcome === 'held').map(cat))
  const starved = [...heldCats].filter(c => !sentCats.has(c))
  if (sentCats.size <= 1 && starved.length >= 2) {
    return { key: 'category-starvation', severity: 'warn',
      summary: `3 days: every delivered message is "${[...sentCats][0]}" while ${starved.join(', ')} were generated but ALL held`,
      detail: `Sent categories: ${[...sentCats].join(', ')} (${sent.length} messages). Categories generated but never delivered: ${starved.join(', ')}.` }
  }
  return null
}

// ── 4. Memory frozen ──────────────────────────────────────────────────────────
// The changelog only advances when the memory browser endpoint diffs a load — so only judge it
// when the endpoint HAS been called recently (snapshot mtime) AND source data demonstrably moved
// (watching/music files fresh). Then an empty 48h changelog means synthesis or the diff broke.
function checkMemoryFrozen() {
  const snap = join(JUNIOR_DIR, 'memory_browser_snapshot.json')
  const log  = join(JUNIOR_DIR, 'memory_changelog.jsonl')
  if (ageH(snap) > 48) return null                 // app's memory tab not opened — can't judge
  const sourcesFresh = ageH(FILES.WATCH_HISTORY) < 24 || ageH(join(JUNIOR_DIR, 'nowplaying_events.jsonl')) < 24
  if (!sourcesFresh) return null                   // nothing happened → nothing SHOULD change
  let lastEntry = 0
  try {
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    lastEntry = new Date(JSON.parse(lines[lines.length - 1]).ts).getTime()
  } catch { lastEntry = 0 }
  // Never-written changelog ≠ frozen if the ledger system itself is young: anchor on the
  // snapshot's BIRTH (when memory diffing first existed), else day-one false-alarms.
  if (!lastEntry) { try { lastEntry = statSync(snap).birthtimeMs || 0 } catch {} }
  if (Date.now() - lastEntry > 48 * H) {
    return { key: 'memory-frozen', severity: 'warn',
      summary: 'memory changelog has recorded no learning in 48h while watching/music data kept flowing',
      detail: `memory_changelog.jsonl last entry: ${lastEntry ? new Date(lastEntry).toISOString() : 'never'}; snapshot age ${Math.round(ageH(snap))}h; watch_history age ${Math.round(ageH(FILES.WATCH_HISTORY))}h.` }
  }
  return null
}

// ── 6. Conversation integrity ──────────────────────────────────────────────────
// The threads/conversation store is user-facing memory of what you were talking about — yet nothing
// else in health/ ever looks at it. A corrupt threads.json / state.json (bad write, disk issue,
// external edit) silently loses parked topics, and malformed turns would poison a resume. threads.js
// auto-recovers from .bak, but a recovery event (or a still-unparseable store, or malformed turns)
// is exactly the kind of "acts wrong, isn't crashed" signal this monitor exists to surface.
function checkConversationIntegrity() {
  const THREADS = join(JUNIOR_DIR, 'threads.json')
  const problems = []
  for (const [name, p] of [['threads.json', THREADS], ['state.json', FILES.STATE]]) {
    if (ageH(`${p}.corrupt`) < 1) problems.push(`${name} hit a corruption+recovery event (.corrupt written <1h ago)`)
    let raw
    try { raw = readFileSync(p, 'utf8') } catch { continue }        // absent = feature unused, fine
    try { JSON.parse(raw) } catch (e) { problems.push(`${name} is currently UNPARSEABLE (${e.message})`) }
  }
  try {
    const store = JSON.parse(readFileSync(THREADS, 'utf8'))
    let bad = 0
    for (const t of Object.values(store.threads || {})) {
      if (!Array.isArray(t.turns)
          || t.turns.some(m => !m || typeof m.content !== 'string' || !['user', 'assistant', 'system'].includes(m.role))) bad++
    }
    if (bad) problems.push(`${bad} parked conversation(s) have malformed turns (would corrupt a resume)`)
  } catch {}
  if (!problems.length) return null
  const critical = problems.some(p => p.includes('UNPARSEABLE'))
  return { key: 'conversation-integrity', severity: critical ? 'critical' : 'warn',
    summary: `conversation store issue — ${problems[0]}`,
    detail: problems.join('\n') + `\nStore: ${THREADS}` }
}

// ── 7. Hygiene volume — the memory sweep should find NOTHING ──────────────────
// Every write-time gate (closed categories, null/episodic rejection, synonym groups, trust guard)
// exists so facts are written right the FIRST time — the nightly sweep is a verifier, not a
// garbage collector. So a sweep that keeps finding junk means a write gate is leaking (a new
// write path bypassing writeFact, a gate regression) — that's a BUG signal, not routine cleaning.
function checkHygieneVolume() {
  const log = join(JUNIOR_DIR, 'memory_hygiene_log.jsonl')
  let entries = []
  try {
    const cutoff = Date.now() - 26 * H
    entries = readFileSync(log, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)
      .filter(e => e.op === 'merge' || (e.op === 'sanitize' && /^(drop|demote)/.test(e.change || '')))
  } catch { return null }
  if (entries.length < 8) return null                 // a few stragglers (old data, edge cases) are fine
  const sample = entries.slice(-4).map(e => e.op === 'merge' ? `merge ${e.dropped}→${e.kept}` : e.change).join(', ')
  return { key: 'hygiene-volume', severity: 'warn',
    summary: `memory sweep caught ${entries.length} problems in 24h — writes should be clean at the source; a write gate may be leaking`,
    detail: `Write-time gates (categories/null/episodic/synonyms/trust) should make the nightly sweep a no-op.\nRecent catches: ${sample}\nLog: ${log}` }
}

// ── 5. Error bursts ───────────────────────────────────────────────────────────
// "Any kind of error — Junior should heal itself." Errors that don't kill the process just
// accumulate in pm2 logs where nobody looks. Scan only the NEW bytes of every *-error.log since
// the last run (offsets persisted), normalize stack lines into signatures (strip digits/paths/hex
// so the same bug at different values groups), and flag any signature repeating ≥5 times.
const SIG_LINE = /(Error|Exception|ECONN|ETIMEDOUT|ENOENT|EPIPE|Unhandled|Cannot read|is not a function|is not defined)/
// Network-facing daemons (cloudflared tunnel, ollama) log the same reconnect/timeout error
// endlessly whenever the network blips — real to see, pointless to escalate (a code fix can't
// stop a network blip, and each escalation burns Claude budget). junior-nowplaying is the same
// class for a different reason: on macOS 15.4+ (Darwin 25.x) Apple restricted the private
// MediaRemote framework nowplaying-cli needs, so its poll ETIMEDOUTs permanently — a code fix
// can't un-restrict it either, and each escalation just re-runs a repair that cannot succeed.
// Detect → warn, never critical.
const NOISY_LOGS = new Set(['junior-tunnel-error.log', 'junior-ollama-error.log', 'junior-nowplaying-error.log'])
// BENIGN lines — not even worth counting. "context canceled" / proxy-drop is a CLIENT hanging
// up mid-request (phone backgrounded, network switch): routine with mobile clients, not a fault.
// These were the "same error every day" alerts Manvir kept receiving — noise, never actionable.
const BENIGN_RE = /context canceled|Failed to proxy HTTP|broken pipe|connection reset by peer|client disconnected|ECONNRESET.*(sse|stream)|websocket: close/i
function signatureOf(line) {
  return line.replace(/\/[^\s:]+/g, '<path>').replace(/0x[0-9a-f]+/gi, '<hex>').replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ').trim().slice(0, 160)
}
// A signature that is nothing but timestamps/placeholders (the tunnel's timestamped noise
// collapsed to "<n>-<n>-<n>T<n>:<n>:<n>Z") tells a human nothing — require real words.
function meaningfulSig(sig) {
  return sig.replace(/<n>|<path>|<hex>/g, '').replace(/[^a-zA-Z]/g, '').length >= 12
}
function checkErrorBursts(state) {
  const issues = []
  let files = []
  try { files = readdirSync(PM2_LOGS).filter(f => f.endsWith('-error.log')) } catch { return issues }
  for (const f of files) {
    const p = join(PM2_LOGS, f)
    let size = 0
    try { size = statSync(p).size } catch { continue }
    let offset = state.logOffsets[f] ?? size       // first ever run: start from NOW, don't dredge history
    if (offset > size) offset = 0                  // log rotated/truncated
    const newBytes = size - offset
    state.logOffsets[f] = size
    if (newBytes <= 0) continue
    let chunk = ''
    try {
      const start = Math.max(offset, size - 512 * 1024)   // new window only, capped at 512KB
      const buf = Buffer.alloc(size - start)
      const fd = openSync(p, 'r')
      readSync(fd, buf, 0, buf.length, start)
      closeSync(fd)
      chunk = buf.toString('utf8')
    } catch { continue }
    const counts = {}
    for (const line of chunk.split('\n')) {
      if (!SIG_LINE.test(line) || /DeprecationWarning|ExperimentalWarning/.test(line)) continue
      if (BENIGN_RE.test(line)) continue
      const sig = signatureOf(line)
      counts[sig] = (counts[sig] || 0) + 1
    }
    // ONE issue per file per run, keyed per FILE — the tunnel logs several near-identical
    // signature VARIANTS, and per-signature keys minted a fresh alert for each (4 alerts in one
    // run, again the next day). Variants are detail, not separate problems.
    const bursts = Object.entries(counts)
      .filter(([sig, n]) => n >= 5 && meaningfulSig(sig))
      .sort((a, b) => b[1] - a[1])
    if (bursts.length) {
      const [topSig, topN] = bursts[0]
      const total = bursts.reduce((s, [, n]) => s + n, 0)
      issues.push({ key: `error-burst:${f}`,
        severity: NOISY_LOGS.has(f) ? 'warn' : 'critical',
        summary: `${f.replace('-error.log', '')} logged repeating errors (${total}× across ${bursts.length} signature${bursts.length > 1 ? 's' : ''}) since last check: ${topSig.slice(0, 90)}`,
        detail: `Process: ${f.replace('-error.log', '')}\nTop signature (${topN}×): ${topSig}\nAll signatures:\n${bursts.map(([s, n]) => `  ${n}× ${s.slice(0, 120)}`).join('\n')}\nLog: ${p}` })
    }
  }
  return issues
}

// ── Main ─────────────────────────────────────────────────────────────────────
export function runBehaviorChecks() {
  // heartbeat: the watchdog itself must be watchable (a dead watchdog is the worst silent death)
  try { capBeat('behavior-checks') } catch {}
  const state = loadState()
  if (!state.logOffsets) state.logOffsets = {}
  const issues = []
  for (const check of [checkProactiveSilence, checkRepeatEscape, checkCategoryStarvation, checkMemoryFrozen, checkConversationIntegrity, checkHygieneVolume]) {
    try { const r = check(); if (r) issues.push(r) } catch (e) { console.warn(`[behavior] ${check.name} error:`, e.message) }
  }
  try { issues.push(...checkErrorBursts(state)) } catch (e) { console.warn('[behavior] checkErrorBursts error:', e.message) }
  // capability heartbeats — the "silently unwired feature" detector. THE answer to "why do
  // features die and Junior never notices": unwired code emits nothing, but its heartbeat
  // going stale is loud. Flows into the same notify/escalate path as every other defect.
  try { issues.push(...checkHeartbeats()) } catch (e) { console.warn('[behavior] checkHeartbeats error:', e.message) }
  saveState(state)
  return issues
}

// CLI: node src/health/behaviorMonitor.js
if (import.meta.url === `file://${process.argv[1]}`) {
  const issues = runBehaviorChecks()
  if (!issues.length) console.log('✅ behavior: all clear (proactive flow, variety, memory motion, error logs)')
  for (const i of issues) console.log(`${i.severity === 'critical' ? '❌' : '⚠️'} [${i.key}] ${i.summary}\n${i.detail}\n`)
  process.exit(issues.some(i => i.severity === 'critical') ? 1 : 0)
}
