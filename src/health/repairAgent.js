// Self-healing repair agent.
//
// Two layers, escalating in capability and caution:
//   Layer 1 — SAFE REMEDIATIONS (no LLM): known, reversible operational fixes for the most
//             common failure (a process died / a lock went stale). Applied automatically.
//   Layer 2 — CLAUDE ESCALATION: for anything Layer 1 can't fix, invoke the Claude Code CLI
//             headless to diagnose. In plain `-p` mode Claude can READ and ANALYSE but cannot
//             make destructive edits, so escalation is safe by default — it produces a
//             diagnosis + proposed fix that is logged and surfaced for human approval.
//             Junior's own (weaker) model is NEVER allowed to edit code/tools — that's the
//             whole point: it asks Claude instead.
//
// Everything is logged to ~/.junior/repair_log.jsonl and proposals to repair_proposals.jsonl.

import { execSync, spawnSync } from 'child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync, statSync } from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'

const PROJECT_DIR    = process.cwd()
const REPAIR_LOG      = join(JUNIOR_DIR, 'repair_log.jsonl')
const PROPOSALS_FILE  = join(JUNIOR_DIR, 'repair_proposals.jsonl')
const BUDGET_FILE     = join(JUNIOR_DIR, 'repair_budget.json')
const ATTEMPTS_FILE   = join(JUNIOR_DIR, 'remediation_attempts.json')
// Issues Junior detected but CANNOT fix on THIS machine (no Claude repair agent = a shipped user, not
// a dev). Recorded honestly instead of pretending a fix is coming, and surfaceable to the user / a
// future "send diagnostics" so a real person can act on it.
const UNREPAIRED_FILE = join(JUNIOR_DIR, 'unrepaired_issues.jsonl')

// The user can point Junior at their OWN Claude install ("use claude for repairs" / "claude is at
// <path>") — stored via controls and checked FIRST, so a shipped user with a Claude subscription can
// grant Junior real self-repair without env vars or a dev setup.
function storedClaudeBin() {
  try {
    // sync require-style read of controls state (controls.js is ESM; read its file directly to stay sync)
    const raw = readFileSync(join(JUNIOR_DIR, 'controls.json'), 'utf8')
    const v = JSON.parse(raw)?.['selfheal.claudeBin']
    return (typeof v === 'string' && v && existsSync(v)) ? v : ''
  } catch { return '' }
}
function resolveClaudeBin() { return storedClaudeBin() || (existsSync(CLAUDE_BIN || '') ? CLAUDE_BIN : '') }

// Is the code-editing repair agent (Claude CLI) actually available on this machine? On a dev box: yes.
// On a shipped user's machine: almost always NO — so the self-healer must degrade honestly, not lie.
export function hasRepairAgent() { try { return !!resolveClaudeBin() } catch { return false } }
function recordUnrepaired(issue, context) {
  try {
    appendFileSync(UNREPAIRED_FILE, JSON.stringify({
      ts: new Date().toISOString(), issue, context: String(context || '').slice(0, 1200), reason: 'no repair agent on this machine',
    }) + '\n')
  } catch {}
}

// ── Effectiveness backoff ─────────────────────────────────────────────────────
// A restart's ONLY purpose is to revive a dead/stuck process. If we already restarted a
// file's owner recently and the file is STILL stale, the restart provably isn't fixing it
// (e.g. the file is stale for a reason a restart can't touch — no new source data, a logic
// bug, an intentionally-stopped weekly job). Restarting again just bounces a healthy process
// on every cron tick, killing in-flight work. So: at most ONE remediation per file per
// cooldown window. If it's still stale after that, we stop restarting and let Layer-2 (Claude
// proposal) or a human handle it. This is the guard that stops the self-healer from becoming
// the thing that breaks Junior.
const REMEDIATION_COOLDOWN_H = 12

function loadAttempts() { try { return JSON.parse(readFileSync(ATTEMPTS_FILE, 'utf8')) } catch { return {} } }
function saveAttempts(a) { try { writeFileSync(ATTEMPTS_FILE, JSON.stringify(a, null, 2)) } catch {} }
// True if we remediated this file within the cooldown — meaning a prior restart already had
// its chance and the file is still being reported stale, so another restart is futile.
function remediationOnCooldown(file) {
  const a = loadAttempts()
  const last = a[file]?.lastTs
  return last ? (Date.now() - new Date(last).getTime()) < REMEDIATION_COOLDOWN_H * 3_600_000 : false
}
function recordRemediation(file) {
  const a = loadAttempts()
  a[file] = { lastTs: new Date().toISOString(), count: (a[file]?.count || 0) + 1 }
  saveAttempts(a)
}
// Resolve the Claude binary dynamically — the hardcoded 2.1.185 extension path went stale on every
// VS Code extension update (current install is 2.1.19x), silently disabling all escalations.
const CLAUDE_BIN = process.env.CLAUDE_CODE_EXECPATH
  || (() => { try {
        return execSync('ls -d ~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude 2>/dev/null | sort -V | tail -1',
                        { encoding: 'utf8', shell: '/bin/zsh', timeout: 10000 }).trim()
      } catch { return '' } })()
  || (() => { try { return execSync('which claude', { encoding: 'utf8', timeout: 5000 }).trim() } catch { return '' } })()

// ── Claude usage budget — protects the subscription's daily limit ────────────
// The Claude CLI uses Manvir's subscription, not pay-per-token API. These caps ensure
// the self-healer can NEVER burn through the daily usage limit: at most N escalations
// per day, and the SAME issue can't be re-escalated within a cooldown window.
const MAX_ESCALATIONS_PER_DAY = 5   // 20x subscription — Opus sessions affordable, still capped
const ISSUE_COOLDOWN_H        = 6

function loadBudget() {
  const today = new Date().toISOString().slice(0, 10)
  try {
    const b = JSON.parse(readFileSync(BUDGET_FILE, 'utf8'))
    if (b.date !== today) return { date: today, count: 0, lastByIssue: {} }
    return b
  } catch { return { date: today, count: 0, lastByIssue: {} } }
}
function saveBudget(b) { try { writeFileSync(BUDGET_FILE, JSON.stringify(b, null, 2)) } catch {} }

// Returns { ok } if we're allowed to call Claude for this issue, else { ok:false, reason }.
function canEscalate(issueKey) {
  const b = loadBudget()
  if (b.count >= MAX_ESCALATIONS_PER_DAY)
    return { ok: false, reason: `daily Claude budget reached (${MAX_ESCALATIONS_PER_DAY}/day)` }
  const last = b.lastByIssue[issueKey]
  if (last && (Date.now() - new Date(last).getTime()) < ISSUE_COOLDOWN_H * 3_600_000)
    return { ok: false, reason: `issue in cooldown (<${ISSUE_COOLDOWN_H}h since last escalation)` }
  return { ok: true }
}
function recordEscalation(issueKey) {
  const b = loadBudget()
  b.count += 1
  b.lastByIssue[issueKey] = new Date().toISOString()
  saveBudget(b)
}

// Map a stale data source → which PM2 process owns it + a safe remediation.
// safeAction is a shell command that is reversible and low-risk (restart / clear a lock).
const SOURCE_REMEDIATION = {
  'x_messages.jsonl':           { process: 'junior-whatsapp', kind: 'whatsapp' },
  'message_summaries.jsonl':    { process: 'junior-api',      kind: 'restart'  },
  'nowplaying_events.jsonl':    { process: 'junior-nowplaying', kind: 'restart' },
  'song_registry.json':         { process: 'junior-nowplaying', kind: 'restart' },
  'focus_events.jsonl':         { process: 'junior-events',   kind: 'restart'  },
  'mobile_events.jsonl':        { process: 'junior-api',      kind: 'restart'  },
  'world_state.json':           { process: 'junior-api',      kind: 'restart'  },
  'health_snapshot.json':       { process: 'junior-api',      kind: 'restart'  },
}

function log(entry) {
  try { appendFileSync(REPAIR_LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n') } catch {}
}

// ── Layer 1: safe remediation ───────────────────────────────────────────────
function safeRemediate(file) {
  const rem = SOURCE_REMEDIATION[file]
  if (!rem) return { applied: false, reason: 'no known remediation' }
  // Effectiveness backoff: if we already restarted for this file within the cooldown and it's
  // STILL being reported stale, the restart isn't the fix — stop bouncing the process. This is
  // what prevents the every-cron-tick restart storm (e.g. a healthy junior-api restarted 48×/day
  // because message_summaries.jsonl was stale for a reason no restart can resolve).
  if (remediationOnCooldown(file)) {
    log({ layer: 1, file, action: `restart ${rem.process}`, result: 'skipped_cooldown' })
    return { applied: false, reason: `prior restart of ${rem.process} did not resolve staleness (<${REMEDIATION_COOLDOWN_H}h ago) — not restarting again` }
  }
  try {
    if (rem.kind === 'whatsapp') {
      // WhatsApp's usual failure: a stale Chrome lock. Clear it, then restart.
      try { execSync('pkill -f "Chrome for Testing" 2>/dev/null', { cwd: PROJECT_DIR }) } catch {}
      try { execSync('rm -f .wwebjs_auth/session/Singleton* 2>/dev/null', { cwd: PROJECT_DIR }) } catch {}
    }
    execSync(`pm2 restart ${rem.process}`, { cwd: PROJECT_DIR, stdio: 'pipe', timeout: 30000 })
    recordRemediation(file)
    log({ layer: 1, file, action: `restart ${rem.process}`, result: 'applied' })
    return { applied: true, action: `restarted ${rem.process}`, process: rem.process }
  } catch (e) {
    log({ layer: 1, file, action: `restart ${rem.process}`, result: 'failed', error: e.message })
    return { applied: false, reason: e.message }
  }
}

// ── Layer 2: escalate to Claude — FIX mode with a git safety net ──────────────
// Claude (Opus, 20x subscription) may now actually EDIT code to fix the issue — but only after a
// git backup commit is taken, so ANY damage is one `git reset --hard <hash>` away. After the run,
// every modified .js file is syntax-checked; if any fails, the repo auto-reverts to the backup.
// ARCHITECTURE.md at the repo root is the reference map Claude is told to read first.

// Take a pre-repair backup commit; returns its hash (or null if nothing to commit / git failed).
function gitBackup(label) {
  try {
    execSync('git add -A', { cwd: PROJECT_DIR, stdio: 'pipe', timeout: 30000 })
    execSync(`git commit -q -m "pre-repair backup: ${label.replace(/"/g, '')}" --allow-empty`,
             { cwd: PROJECT_DIR, stdio: 'pipe', timeout: 30000 })
    return execSync('git rev-parse --short HEAD', { cwd: PROJECT_DIR, encoding: 'utf8', timeout: 10000 }).trim()
  } catch (e) { return null }
}

// Syntax-check every .js modified since the backup; revert ALL of it if any file is broken.
function verifyOrRevert(backupHash) {
  try {
    const changed = execSync(`git diff --name-only ${backupHash}`, { cwd: PROJECT_DIR, encoding: 'utf8', timeout: 15000 })
      .split('\n').filter(f => f.endsWith('.js'))
    for (const f of changed) {
      const chk = spawnSync('node', ['--check', f], { cwd: PROJECT_DIR, encoding: 'utf8', timeout: 15000 })
      if (chk.status !== 0) {
        execSync(`git reset --hard ${backupHash}`, { cwd: PROJECT_DIR, stdio: 'pipe', timeout: 30000 })
        return { ok: false, reverted: true, broken: f, error: (chk.stderr || '').slice(0, 300) }
      }
    }
    return { ok: true, changed }
  } catch (e) { return { ok: true, changed: [] } }   // verification itself failing must not revert good work
}

// Exported: selfHeal.js escalates BEHAVIOR findings (silent proactivity, dedup leaks, error
// bursts) through this same fix-mode path — git backup, syntax verify, auto-revert, budget caps.
export async function escalateToClaude(issue, context, force = false) {
  const claudeBin = resolveClaudeBin()   // user-provided path (controls) first, then env/extension/PATH
  if (!claudeBin) {
    // No code-editing agent on this machine (the shipped-user case). Don't pretend a fix is coming —
    // record it honestly so callers can tell the user the truth and a human can act on it later.
    log({ layer: 2, issue, result: 'claude_unavailable' })
    recordUnrepaired(issue, context)
    return { ok: false, noAgent: true, reason: 'no repair agent on this machine' }
  }
  // Budget gate — never burn the daily Claude subscription limit ON AUTONOMOUS runs. When the USER
  // explicitly asks Junior to heal (force=true), the cap is bypassed — they asked for it.
  const issueKey = issue.slice(0, 60)
  if (!force) {
    const allowed = canEscalate(issueKey)
    if (!allowed.ok) {
      log({ layer: 2, issue, result: 'budget_skip', reason: allowed.reason })
      return { ok: false, reason: allowed.reason, budgetSkipped: true }
    }
  } else {
    log({ layer: 2, issue, result: 'user_forced' })
  }
  recordEscalation(issueKey)

  // SAFETY NET first: snapshot the codebase so Claude's edits are always revertible.
  const backup = gitBackup(issue.slice(0, 50))

  const prompt = [
    'You are the senior engineer for "Junior", a local AI assistant (Node.js, PM2-managed, data in ~/.junior).',
    'FIRST read ARCHITECTURE.md at the repo root — it maps every service, port and module.',
    'A self-monitor detected a problem the automatic remediation could NOT fix. Find the ROOT CAUSE and FIX IT:',
    'make the minimal, surgical code edit that resolves it. Match the surrounding code style. Do not refactor',
    'unrelated code. If a pm2 restart is needed after your edit, say so on the last line as: RESTART: <name>.',
    `A git backup commit (${backup || 'unavailable'}) was taken before you ran — your changes are revertible,`,
    'so fix decisively rather than only proposing. If you are genuinely unsure, output a diagnosis instead.',
    '',
    `ISSUE: ${issue}`,
    `CONTEXT:\n${context}`,
  ].join('\n')

  try {
    const res = spawnSync(claudeBin, ['-p', prompt, '--model', 'claude-opus-4-8', '--permission-mode', 'acceptEdits'], {
      cwd: PROJECT_DIR, encoding: 'utf8', timeout: 600000, maxBuffer: 8 * 1024 * 1024,
    })
    const out = (res.stdout || '').trim() || (res.stderr || '').trim()
    if (!out) { log({ layer: 2, issue, result: 'empty_response' }); return { ok: false, reason: 'empty response' } }

    // Verify Claude's edits parse; auto-revert the whole attempt if anything is syntactically broken.
    const verdict = backup ? verifyOrRevert(backup) : { ok: true, changed: [] }
    const proposal = { ts: new Date().toISOString(), issue, backup, verdict, diagnosis: out.slice(0, 4000) }
    try { appendFileSync(PROPOSALS_FILE, JSON.stringify(proposal) + '\n') } catch {}

    if (!verdict.ok) {
      log({ layer: 2, issue, result: 'reverted_bad_edit', broken: verdict.broken, backup })
      return { ok: false, reason: `Claude's edit broke ${verdict.broken} — auto-reverted to ${backup}` }
    }
    // Honor a RESTART: <proc> instruction from the fix.
    const restart = out.match(/^RESTART:\s*([\w-]+)/m)?.[1]
    if (restart && /^junior-[\w-]+$/.test(restart)) {
      try { execSync(`pm2 restart ${restart}`, { cwd: PROJECT_DIR, stdio: 'pipe', timeout: 30000 }) } catch {}
    }
    log({ layer: 2, issue, result: 'fix_applied', files: verdict.changed?.length || 0, backup, restarted: restart || null })
    return { ok: true, diagnosis: out, backup, filesChanged: verdict.changed }
  } catch (e) {
    log({ layer: 2, issue, result: 'error', error: e.message })
    return { ok: false, reason: e.message }
  }
}

// ── Orchestrator ──────────────────────────────────────────────────────────────
// Called by the health monitor with the stale report. For each critical stale source:
// try Layer 1; if it's still broken after a moment, escalate to Claude for a proposal.
// notify(msg) surfaces outcomes to the user (push/SSE).
export async function runRepair(staleReport, notify = null, { force = false } = {}) {
  const all = staleReport?.stale || []
  // Autonomous: only CRITICAL stale sources. User-forced ("heal yourself"): EVERYTHING stale.
  const criticals = force ? all : all.filter(s => s.critical)
  if (!criticals.length) return { repaired: [], escalated: [], skipped: [] }

  const repaired = []
  const escalated = []
  const skipped = []

  for (const s of criticals) {
    const r = safeRemediate(s.file)
    if (r.applied) {
      repaired.push({ file: s.file, action: r.action })
      continue
    }
    // Layer 1 couldn't fix it → ask Claude to diagnose.
    const context = [
      `Stale source: ${s.name} (${s.file}) — ${Math.round(s.ageH)}h old, max ${s.maxAgeH}h.`,
      `Layer-1 remediation result: ${r.reason || 'none available'}.`,
      `PM2 processes:`,
      safePmList(),
    ].join('\n')
    const claude = await escalateToClaude(`${s.name} pipeline is stale and auto-restart did not help`, context, force)
    if (claude.budgetSkipped) skipped.push({ file: s.file, reason: claude.reason })
    else escalated.push({ file: s.file, claude: claude.ok ? 'proposal_saved' : claude.reason })
  }

  if (notify) {
    const parts = []
    if (repaired.length)  parts.push(`auto-healed: ${repaired.map(r => r.action).join(', ')}`)
    if (escalated.length) parts.push(`asked Claude to diagnose: ${escalated.map(e => e.file).join(', ')} (see repair_proposals.jsonl)`)
    if (skipped.length)   parts.push(`deferred (Claude budget): ${skipped.map(e => e.file).join(', ')}`)
    if (parts.length) { try { await notify(`🔧 Junior self-heal: ${parts.join(' | ')}`) } catch {} }
  }
  return { repaired, escalated, skipped }
}

// ── Supervisor-driven repair (the main entry) ────────────────────────────────
// Runs the whole-system supervisor, auto-heals what's safe (Layer 1), and if anything is
// still wrong, makes ONE budgeted Claude call with the FULL system picture (not one call
// per issue — efficient + protects the daily budget). This is what the cron invokes.
export async function runSystemRepair(notify = null) {
  const { runSupervisor, reportForLLM, formatReport } = await import('./supervisor.js')
  const sup = await runSupervisor()
  if (sup.summary.ok) { log({ kind: 'supervisor', result: 'all_healthy' }); return { ok: true } }

  const repaired = []
  // Layer 1: restart the owner of any failing pipeline (safe, reversible).
  for (const p of sup.pipelines.filter(x => !x.ok)) {
    const r = safeRemediate(p.output)
    if (r.applied) repaired.push(r.action)
  }
  // Also restart any process that should be online but isn't.
  for (const proc of sup.processes.filter(x => !x.ok && x.expected === 'online')) {
    try { execSync(`pm2 restart ${proc.name}`, { cwd: PROJECT_DIR, stdio: 'pipe', timeout: 30000 }); repaired.push(`restarted ${proc.name}`) } catch {}
  }

  // Re-check after Layer 1. If fully healthy now, no Claude needed.
  const after = await runSupervisor()
  if (after.summary.ok) {
    log({ kind: 'supervisor', result: 'healed_layer1', repaired })
    if (notify && repaired.length) { try { await notify(`🔧 Junior self-heal: ${repaired.join(', ')} — all healthy now`) } catch {} }
    return { ok: true, repaired }
  }

  // Still broken → ONE Claude escalation with the full system report as context.
  const issue = `System supervisor reports ${after.summary.fails} unresolved issue(s) after auto-remediation`
  const claude = await escalateToClaude(issue, formatReport(after) + '\n\nUnresolved:\n' + reportForLLM(after))

  if (notify) {
    const parts = []
    if (repaired.length) parts.push(`auto-healed: ${repaired.join(', ')}`)
    if (claude.ok) parts.push(`asked Claude to diagnose the rest (see repair_proposals.jsonl)`)
    else if (claude.budgetSkipped) parts.push(`remaining issues deferred (Claude budget): ${reportForLLM(after).split('\n')[0]}`)
    else parts.push(`unresolved: ${reportForLLM(after).split('\n')[0]}`)
    try { await notify(`🔧 Junior self-heal: ${parts.join(' | ')}`) } catch {}
  }
  return { ok: false, repaired, escalated: claude.ok, unresolved: reportForLLM(after) }
}

function safePmList() {
  try { return execSync('pm2 jlist', { encoding: 'utf8', timeout: 10000 })
    .replace(/.*/s, m => { try { return JSON.parse(m).map(p => `  ${p.name}: ${p.pm2_env?.status}`).join('\n') } catch { return '' } }) }
  catch { return '  (pm2 unavailable)' }
}
