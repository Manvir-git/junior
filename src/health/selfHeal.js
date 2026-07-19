// Self-heal orchestrator — the thing that was MISSING: detection + repair existed, but nothing ran
// them on a schedule, so issues (WhatsApp zombie, Gmail path bug, dead webSearch) sat unnoticed.
// This runs on a timer (see scheduler.js): actively probes critical tools, repairs stale data
// pipelines, and — crucially — tells the user (once, not nagging) about anything only THEY can fix
// (a re-auth / QR), with a one-tap path. Junior heals what it can silently and asks only when it
// genuinely needs a human.
import { probeTools } from './toolProbe.js'
import { runSupervisor } from './supervisor.js'
import { runRepair } from './repairAgent.js'
import { deliver } from '../utils/deliver.js'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const STATE = join(homedir(), '.junior', 'selfheal_state.json')
const NAG_COOLDOWN_H = 12   // don't re-notify about the same issue more than once per 12h

function loadState() { try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return {} } }
function saveState(s) { try { writeFileSync(STATE, JSON.stringify(s)) } catch {} }

export async function runSelfHeal({ notify = deliver, force = false } = {}) {
  // 1. Supervisor → stale data pipelines. Adapt to the shape runRepair expects, then let it
  //    auto-heal (restart owner / clear WhatsApp lock / escalate to a Claude proposal).
  let sup = null
  try { sup = await runSupervisor() } catch (e) { console.warn('[selfheal] supervisor error:', e.message) }
  const stale = (sup?.pipelines || []).filter(p => !p.ok).map(p => ({
    file: p.output, name: p.name, ageH: p.ageH, maxAgeH: p.maxAgeH, critical: true,
  }))
  let repair = { repaired: [], escalated: [] }
  // force=true (user explicitly asked to heal) bypasses the daily Claude budget and heals everything.
  if (stale.length) { try { repair = await runRepair({ stale }, null, { force }) } catch (e) { console.warn('[selfheal] repair error:', e.message) } }

  // 2. Active tool probe (catches dead/empty/auth failures passive scanning misses).
  const probe = await probeTools()

  // 2.5 BEHAVIOR checks — the layer liveness can't see: "ran fine but said nothing all day",
  // "repeated itself", "memory stopped moving", "same exception 20× in a log". Findings are
  // (a) told to Manvir honestly and (b) criticals escalated to Claude fix-mode — behavior bugs
  // self-heal through the same budgeted, git-backed path as pipeline failures.
  let behavior = []
  try {
    const { runBehaviorChecks } = await import('./behaviorMonitor.js')
    behavior = runBehaviorChecks()
  } catch (e) { console.warn('[selfheal] behavior checks error:', e.message) }

  // 3. Notify the user ONLY about what they must act on — and only once per cooldown.
  const state = loadState(); const now = Date.now()
  const fresh = (k, hours = NAG_COOLDOWN_H) => { const t = state[k]; return !t || (now - t) > hours * 3600e3 }

  // warn = FYI, not action. Re-telling the user the SAME known warn every 12h is the alert
  // fatigue he complained about ("I get the same error every day"). Warns re-notify at most
  // weekly; criticals keep the tight cooldown because they escalate to an actual fix.
  const cooldownFor = (issue) => issue.severity === 'critical' ? NAG_COOLDOWN_H : 24 * 7

  // Does THIS machine actually have the code-editing repair agent? On a dev box: yes. On a shipped
  // user's machine: no — so we must NOT promise "I'm getting it fixed" for a fix we can't run.
  const { escalateToClaude, hasRepairAgent } = await import('./repairAgent.js')
  const canRepair = hasRepairAgent()

  for (const issue of behavior.filter(i => fresh(`behavior:${i.key}`, cooldownFor(i)))) {
    state[`behavior:${issue.key}`] = now
    console.log(`[selfheal] behavior issue [${issue.severity}] ${issue.key}: ${issue.summary}`)
    const critical = issue.severity === 'critical'
    // The message tells the TRUTH about what happens next, per whether a repair agent exists here.
    const msg = !critical
      ? `Heads up — ${issue.summary}. I'm keeping an eye on it.`
      : canRepair
        ? `Found a problem with how I'm behaving: ${issue.summary}. I'm on it — I'll confirm once it's fixed.`
        : `Found a problem with how I'm behaving: ${issue.summary}. I can't fix this kind of thing myself on this machine — I've logged the details so it can be sorted, and I'll keep it from getting worse where I can.`
    // No repair agent + a critical → ASK (buttons, not commands: the user won't know what to say).
    // If they have a Claude subscription, one tap wires it up for real self-repair. Once per 24h.
    const fixNowBlocks = !critical ? [{
      type: 'question', question: 'Want it fixed right now?',
      options: [ { label: 'Fix it now', command: 'heal yourself' }, { label: 'Just watch it', command: null } ],
    }] : null
    const askBlocks = (critical && !canRepair && fresh('askedClaude', 24)) ? [{
      type: 'question',
      question: 'I can fix problems like this myself if Claude Code is available on this Mac. Do you have a Claude subscription?',
      options: [
        { label: 'I have Claude — set it up', command: 'use claude for repairs' },
        { label: 'Not now', command: null },
      ],
    }] : null
    if (askBlocks) state.askedClaude = now
    const blk = askBlocks || fixNowBlocks
    await notify(msg, { topic: 'system health', title: 'Junior · self-check', ...(blk ? { blocks: blk } : {}) }).catch(() => {})
    // Only attempt the code-edit escalation when the agent is actually present (else it's a lie + a no-op).
    if (critical && canRepair) {
      try {
        const r = await escalateToClaude(`Behavior monitor: ${issue.summary}`, issue.detail, force)
        if (r.ok) {
          await notify(`Fixed the problem I mentioned — everything's back to normal (and the fix is fully reversible if anything looks off).`,
            { topic: 'system health', title: 'Junior · self-heal' }).catch(() => {})
        } else if (!r.budgetSkipped) {
          console.warn(`[selfheal] behavior escalation failed: ${r.reason}`)
        }
      } catch (e) { console.warn('[selfheal] behavior escalation error:', e.message) }
    }
  }

  const authNeeds   = probe.needsAuth.filter(r => fresh(`auth:${r.name}`))
  const brokenNeeds = probe.broken.filter(r => fresh(`broken:${r.name}`))

  if (authNeeds.length) {
    const names = authNeeds.map(r => r.name).join(' and ')
    const googleish = authNeeds.some(r => /email|gmail|calendar/i.test(r.name))
    // POP-UP with buttons, not a "say fix email" hint — the user won't know commands. Tapping
    // "Sign in with Google" sends the 'fix email' command, which now runs the REAL OAuth flow.
    await notify(
      `Quick thing — ${names} ${authNeeds.length > 1 ? 'need' : 'needs'} you to sign in again. One tap and you're back.`,
      { topic: 'self-heal-auth', title: 'Junior',
        blocks: [{
          type: 'question',
          question: `${names} ${authNeeds.length > 1 ? 'have' : 'has'} lost access — reconnect?`,
          options: [
            googleish ? { label: 'Sign in with Google', command: 'fix email' }
                      : { label: `Fix ${authNeeds[0].name}`, command: `fix ${authNeeds[0].name}` },
            { label: 'Later', command: null },
          ],
        }] }
    ).catch(() => {})
    for (const r of authNeeds) state[`auth:${r.name}`] = now
  }
  if (brokenNeeds.length) {
    const names = brokenNeeds.map(r => r.name).join(', ')
    await notify(`Found an issue I'm working on: ${names}. I'll let you know if I need you.`, { topic: 'self-heal', title: 'Junior' }).catch(() => {})
    for (const r of brokenNeeds) state[`broken:${r.name}`] = now
  }

  // 2.7 CONNECTOR staleness — installed+enabled MCP connectors that are dead (bad token, crashed,
  // never signed in). Zero proactive detection existed: they silently vanished and Junior answered
  // "I can't access your Drive" as if the capability never existed. Pop-up with a one-tap reconnect.
  try {
    const { probeConnectors } = await import('../mcp/connectorManager.js')
    const dead = await probeConnectors()
    const freshDead = dead.filter(d => fresh(`connector:${d.name}`))
    if (freshDead.length) {
      // Display names + human reasons — never internal ids ('gdrive') or raw probe errors.
      let pretty = freshDead.map(d => d.name)
      try {
        const { CATALOG } = await import('../mcp/connectorManager.js')
        pretty = freshDead.map(d => CATALOG.find(c => c.id === d.name)?.name || d.name)
      } catch {}
      const names = pretty.join(' and ')
      await notify(
        `${names} ${freshDead.length > 1 ? 'have' : 'has'} stopped working — usually a sign-in or key expired.`,
        { topic: 'system health', title: 'Junior · connectors',
          blocks: [{
            type: 'question',
            question: `Reconnect ${names}?`,
            options: [
              { label: 'Reconnect now', command: 'reconnect my connectors' },
              { label: 'Not now', command: null },
            ],
          }] }
      ).catch(() => {})
      for (const d of freshDead) state[`connector:${d.name}`] = now
    }
  } catch (e) { console.warn('[selfheal] connector probe error:', e.message) }
  saveState(state)

  const okCount = probe.results.filter(r => r.ok).length
  console.log(`[selfheal] tools ${okCount}/${probe.results.length} ok | auth-needs=${probe.needsAuth.length} broken=${probe.broken.length} | pipelines healed=${repair.repaired.length} escalated=${repair.escalated.length} | behavior issues=${behavior.length}`)
  return { probe, stale, repair, behavior, healthy: probe.allOk && stale.length === 0 && behavior.length === 0 }
}
