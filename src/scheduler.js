import './utils/processGuard.js'
import cron from 'node-cron'
import { readFileSync, existsSync, statSync } from 'fs'
import { spawn } from 'child_process'
import path from 'path'
import os from 'os'

const SPOTIFY_TASTE = path.join(os.homedir(), '.junior', 'spotify_taste.json')

// CRITICAL: these crons are top-level SIDE EFFECTS, so EVERY process that imports this file (junior-bot
// imports startScheduler from here via index.js) was starting the WHOLE cron suite — including the
// proactive reasoner — so Junior ran it in multiple processes and DOUBLE-SPOKE. Only the dedicated
// junior-scheduler entrypoint (node src/scheduler.js) should run them. Elsewhere, `schedule` is a no-op.
// pm2 runs scripts through a wrapper, so process.argv[1] is pm2's launcher, not our script — the real
// entry is in process.env.pm_exec_path. Check both so this works under pm2 AND when run directly.
const _entry = process.env.pm_exec_path || process.argv[1] || ''
const RUN_CRONS = _entry.endsWith('scheduler.js')
const schedule = RUN_CRONS ? cron.schedule.bind(cron) : () => ({ stop() {}, start() {} })
console.log(RUN_CRONS
  ? `[scheduler] ✅ CRONS ACTIVE (scheduler process, entry: ${_entry})`
  : `[scheduler] crons disabled — imported by another process (entry: ${_entry})`)

// ── Day ledger — "what did Manvir do today" synthesis ────────────────────────────
// Timeline blocks, away gaps, category totals, music-while-doing-what, watch list.
// Rebuilt every 30 min so chat/memory answers stay near-live; yesterday finalised at
// 03:10 IST (his day often crosses midnight).
schedule('*/30 * * * *', async () => {
  try {
    const { buildDayLedger } = await import('./observer/dayLedger.js')
    buildDayLedger()
  } catch (e) { console.warn('[scheduler] day ledger error:', e.message) }
  // Keep the accurate place context fresh (reverse-geocode current coords → real place name + type:
  // village/town/city). Universal + LEARNED per user, never hardcoded — so Junior reasons about where
  // he ACTUALLY is (e.g. his real village, not the town km away) and what that place is like.
  try {
    const { refreshPlaceContext } = await import('./tools/geo.js')
    await refreshPlaceContext()
  } catch (e) { console.warn('[scheduler] place context error:', e.message) }
})

// Keep the home-screen greeting READY (Manvir: "junior has all the data, keep the lines ready and
// write it"). Recomposes only when the context signature changed, so it's cheap and stable — the
// phone types the ready line instantly and only re-types when something real changed. Every 6 min so
// morning↔afternoon↔evening turns and fresh sync (sleep, weather, going out) land promptly.
schedule('*/6 * * * *', async () => {
  try {
    const { refreshHeroGreeting } = await import('./api/heroGreeting.js')
    await refreshHeroGreeting()
  } catch (e) { console.warn('[scheduler] hero greeting error:', e.message) }
})
schedule('10 3 * * *', async () => {
  try {
    const { buildDayLedger } = await import('./observer/dayLedger.js')
    const y = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    buildDayLedger(y)
    console.log('[scheduler] yesterday ledger finalised')
  } catch (e) { console.warn('[scheduler] ledger finalise error:', e.message) }
})

// ── NIGHTLY MEMORY LIFECYCLE SWEEP (3:15am) — retire dead open loops (backdated to last real contact)
// and turn stale projects into "still on this?" Decisions-Center asks. The staleness killer.
schedule('15 3 * * *', async () => {
  try {
    const { runLifecycleSweep } = await import('./memory/lifecycleSweep.js')
    await runLifecycleSweep()
  } catch (e) { console.warn('[scheduler] lifecycle sweep error:', e.message) }
})

// ── NIGHTLY MEMORY BATTERY (3:05am) — the 41-check regression suite from the 2026-07-28 audit runs in
// a sandbox ($HOME override, real stores untouched). A red run means a memory-integrity fix regressed —
// logged loudly so the behavior monitor / supervisor surfaces it.
schedule('5 3 * * *', async () => {
  try {
    const { execFile } = await import('child_process')
    const { fileURLToPath } = await import('url')
    const script = fileURLToPath(new URL('../scripts/memory_battery.mjs', import.meta.url))
    execFile('node', [script], { timeout: 120000 }, (err, stdout) => {
      const tail = String(stdout || '').trim().split('\n').pop() || ''
      if (err) console.error(`[scheduler] MEMORY BATTERY RED: ${tail} — a memory-integrity guard regressed`)
      else console.log(`[scheduler] memory battery: ${tail}`)
    })
  } catch (e) { console.warn('[scheduler] memory battery error:', e.message) }
})

// ── NIGHTLY HABIT ADHERENCE (3:25am) — check the habits Manvir declared (habitGoals) against his REAL
// data (sleep vs his target, steps, etc.) and log a progress note, so coaching is grounded in truth.
schedule('25 3 * * *', async () => {
  try {
    const { runHabitAdherence } = await import('./recommendations/habitAdherence.js')
    const r = await runHabitAdherence()
    console.log(`[scheduler] habit adherence: ${JSON.stringify(r)}`)
  } catch (e) { console.warn('[scheduler] habit adherence error:', e.message) }
})

// ── NIGHTLY KNOWLEDGE SYNTHESIS (3:30am) — distill what Manvir READ today into the durable per-topic
// knowledge index (topic_knowledge.json), BEFORE the size-triggered screen_memory rotation can drop old
// raw captures. This is what lets Junior know what he's already studied so it stops re-researching his
// own tabs and re-explaining things he read (Manvir: "he never knows what I've already studied").
schedule('30 3 * * *', async () => {
  try {
    const { runKnowledgeSynthesis } = await import('./observer/knowledgeSynthesizer.js')
    const r = await runKnowledgeSynthesis()
    console.log(`[scheduler] knowledge synthesis: ${JSON.stringify(r)}`)
  } catch (e) { console.warn('[scheduler] knowledge synthesis error:', e.message) }
})

// ── NIGHTLY RELIABILITY CHECK (3:47am) — run the 16-gate harness against the live system and
// alert Manvir ONLY if something's red. Catches a regression while he sleeps instead of him
// hitting it live. Result logged to ~/.junior/reliability_history.jsonl either way.
schedule('47 3 * * *', async () => {
  try {
    const { spawn } = await import('child_process')
    const { join } = await import('path'); const { homedir } = await import('os'); const fs = await import('fs')
    const script = join(homedir(), 'Documents', 'junior', 'scripts', 'reliability_test.mjs')
    if (!fs.existsSync(script)) return
    const ps = spawn('node', [script], { timeout: 10 * 60 * 1000 })
    let out = ''
    ps.stdout.on('data', d => { out += d })
    ps.on('close', async (code) => {
      const summary = (out.match(/\d+\/\d+ passing.*/) || ['(no summary)'])[0]
      const failed = (out.match(/FAILED: (.+)/) || [])[1] || ''
      try { fs.appendFileSync(join(homedir(), '.junior', 'reliability_history.jsonl'), JSON.stringify({ ts: new Date().toISOString(), code, summary, failed }) + '\n') } catch {}
      console.log(`[scheduler] nightly reliability: ${summary}`)
      if (code !== 0 && failed) {
        const { deliver } = await import('./utils/deliver.js')
        await deliver(`Overnight check: one part of me isn't responding right (${failed}). Everything else is fine — want me to try fixing it?`, { topic: 'system', title: '🔧 Junior', transactional: true,
          blocks: [{ type: 'question', question: 'Try an automatic fix?', options: [ { label: 'Fix it now', command: 'heal yourself' }, { label: 'Leave it', command: null } ] }] })
      }
    })
  } catch (e) { console.warn('[scheduler] nightly reliability error:', e.message) }
})

// ── Price watch — daily sweep on things he wants to buy + gentle resurfacing ─────
schedule('20 * * * *', async () => {
  if (hourIST() !== 11) return
  try {
    const { checkPrices, resurfaceWants } = await import('./observer/priceWatch.js')
    await checkPrices()
    await resurfaceWants()
  } catch (e) { console.warn('[scheduler] price watch error:', e.message) }
})

// ── Momentum-vs-Nifty alert — daily 21:45 IST, just AFTER the tradebot's 21:30 NAV mark ──
// Reads the freshly-marked edge_pct; nudges once on a fresh crossing of the configured threshold.
schedule('45 * * * *', async () => {
  if (hourIST() !== 21) return
  try {
    const { checkMomentumAlert } = await import('./observer/momentumWatch.js')
    await checkMomentumAlert()
  } catch (e) { console.warn('[scheduler] momentum alert error:', e.message) }
})

// ── Weekly trend story — "watching up, coding down — trade?" ─────────────────────
// Sunday 19:00 IST once enough ledger days exist. renderTrendStory returns null until
// a comparable previous week is banked, so this stays silent for the first ~10 days.
schedule('0 * * * 0', async () => {
  if (hourIST() !== 19) return
  try {
    const { getControl } = await import('./config/controls.js')
    if (!getControl('brief.trends')) return
    const { renderTrendStory } = await import('./observer/dayLedger.js')
    const story = renderTrendStory()
    if (!story) return
    const { deliver } = await import('./utils/deliver.js')
    await deliver(`Your week, in trends: ${story}`, { topic: 'week trends', title: 'Junior · trends' })
    console.log('[scheduler] weekly trend story delivered')
  } catch (e) { console.warn('[scheduler] trend story error:', e.message) }
})

// ── Commitment nudges — "lets meet at 5pm" becomes a 4:15 push, not just a memory ──
// Extraction (commitmentTracker via the WhatsApp reader) fills commitments.jsonl with
// dueDate/dueTime; until now NOTHING acted on the time — commitments only surfaced in
// the morning brief and chat context. This cron closes the loop.
const NUDGED_FILE = path.join(os.homedir(), '.junior', 'commitment_nudges.json')
schedule('*/10 * * * *', async () => {
  try {
    const { getControl } = await import('./config/controls.js')
    if (!getControl('proactive.commitmentNudges')) return
    const { getOpenCommitments } = await import('./memory/commitmentTracker.js')
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    let nudged = {}
    try { nudged = JSON.parse(readFileSync(NUDGED_FILE, 'utf8')) } catch {}
    for (const c of getOpenCommitments(3)) {
      if (c.dueDate !== today || !c.dueTime || nudged[c.id]) continue
      const due = new Date(`${c.dueDate}T${c.dueTime}:00+05:30`).getTime()
      const minsLeft = (due - Date.now()) / 60000
      // PRE-QUEUE the nudge on the phone while the Mac is awake — a local notification fires
      // at due−40min even if the Mac is asleep by then (Manvir's enqueue-ahead design).
      if (minsLeft > 50 && !nudged[`pre_${c.id}`]) {
        try {
          const who2 = c.person ? c.person.replace(/_/g, ' ') : 'someone'
          const h = parseInt(c.dueTime); const m2 = c.dueTime.split(':')[1] || '00'
          const t = `${h % 12 === 0 ? 12 : h % 12}${m2 !== '00' ? ':' + m2 : ''}${h < 12 ? 'am' : 'pm'}`
          const { FILES } = await import('./constants.js')
          const act = JSON.parse(readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
          const dev = Object.entries(act?.context?.devices ?? {})
            .filter(([, d]) => d.online)
            .sort((a, b) => new Date(b[1].lastSeen) - new Date(a[1].lastSeen))[0]
          if (dev) {
            const { enqueueDeviceCommand } = await import('./features/media/deviceCommands.js')
            enqueueDeviceCommand(dev[0], 'schedule_local', JSON.stringify({
              rid: `commit_${c.id}`, at: (due - 40 * 60e3) / 1000,
              title: 'In 40 min', body: `${c.what}${c.person ? ` — with ${who2}` : ''} at ${t}`,
            }))
            nudged[`pre_${c.id}`] = new Date().toISOString()
          }
        } catch {}
      }
      if (minsLeft < -10 || minsLeft > 45) continue   // nudge inside the 45-min window
      const who = c.person ? c.person.replace(/_/g, ' ') : 'someone'
      const title = minsLeft < 0 ? 'Happening now' : `In ${Math.round(minsLeft)} min`
      const h24 = parseInt(c.dueTime); const min = c.dueTime.split(':')[1] || '00'
      const t12 = `${h24 % 12 === 0 ? 12 : h24 % 12}${min !== '00' ? ':' + min : ''} ${h24 < 12 ? 'am' : 'pm'}`
      const body = `${c.what}${c.direction === 'them' ? ` (${who} promised)` : c.direction === 'mutual' ? ` — with ${who}` : ''} at ${t12}`
      try {
        const { sendApnsPush, isApnsConfigured } = await import('./tools/apnsPush.js')
        if (isApnsConfigured()) await sendApnsPush({ title, body, data: { kind: 'commitment', id: c.id } })
      } catch {}
      console.log(`[scheduler] commitment nudge: ${body}`)
      nudged[c.id] = new Date().toISOString()
    }
    // keep the nudged map small
    const keep = Object.entries(nudged).slice(-100)
    const fsMod = await import('fs')
    fsMod.writeFileSync(NUDGED_FILE, JSON.stringify(Object.fromEntries(keep)))
  } catch (e) { console.warn('[scheduler] commitment nudge error:', e.message) }
})

// ── Battery guardian — deterministic, no LLM ─────────────────────────────────────
// Phones push battery every few minutes (context.devices in current_activity.json); until now
// NOTHING watched it. Two rules:
//   1. Tiered low-battery pushes (20/10/5%, not charging) — one push per tier, reset on charge.
//   2. Going-out check: an open commitment in the next 4h + phone under 50% → "charge before
//      you leave", once per commitment.
// Give proactive lines a VOICE: the API process holds the phone SSE connections, so crons
// hand it the line over localhost; a connected phone speaks it. Best-effort — APNs banner
// (sent separately) remains the fallback that reaches a dead/asleep app.
async function sayOnPhone(text) {
  try {
    await fetch('http://127.0.0.1:4521/internal/say', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
  } catch {}
}

const BATTERY_NUDGE_FILE = path.join(os.homedir(), '.junior', 'battery_nudges.json')
schedule('*/5 * * * *', async () => {
  try {
    const { getControl } = await import('./config/controls.js')
    if (!getControl('proactive.all') || !getControl('proactive.goingOut')) return
    const { FILES } = await import('./constants.js')
    let act; try { act = JSON.parse(readFileSync(FILES.CURRENT_ACTIVITY, 'utf8')) } catch { return }
    const devices = act?.context?.devices ?? {}
    let st = {}
    try { st = JSON.parse(readFileSync(BATTERY_NUDGE_FILE, 'utf8')) } catch {}
    const push = async (title, body) => {
      try {
        const { sendApnsPush, isApnsConfigured } = await import('./tools/apnsPush.js')
        if (isApnsConfigured()) await sendApnsPush({ title, body, data: { kind: 'battery' } })
      } catch {}
      await sayOnPhone(`${title}. ${body}`)
      console.log(`[scheduler] battery: ${title} — ${body}`)
    }
    const TIERS = [0.20, 0.10, 0.05]
    const friendly = id => id.replace(/^iphone_/, 'iPhone ').replace(/_/g, ' ')
    const isSim = id => /sim|simulator|emulator|fake|test/i.test(String(id))
    for (const [id, dev] of Object.entries(devices)) {
      if (isSim(id)) continue   // the iOS simulator reports a permanent 0% — never nag about it
      const b = dev.battery
      if (!b || b.level == null) continue
      const fresh = dev.lastSeen && (Date.now() - new Date(dev.lastSeen).getTime()) < 45 * 60e3
      if (!fresh) continue
      const s = st[id] ?? { tier: -1 }
      if (b.charging || b.level > 0.25) { st[id] = { tier: -1 }; continue }
      let tierIdx = -1
      for (let i = TIERS.length - 1; i >= 0; i--) if (b.level <= TIERS[i]) { tierIdx = i; break }
      if (tierIdx > (s.tier ?? -1)) {
        const pct = Math.round(b.level * 100)
        const urgency = tierIdx >= 2 ? 'is about to die' : tierIdx === 1 ? 'is critically low' : 'is getting low'
        await push(`${friendly(id)} ${urgency}`, `${pct}% and not charging — plug it in.`)
        st[id] = { tier: tierIdx, at: new Date().toISOString() }
      }
    }
    // Going-out: commitment soon + phone not topped up
    try {
      const { getOpenCommitments } = await import('./memory/commitmentTracker.js')
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
      for (const c of getOpenCommitments(3)) {
        if (c.dueDate !== today || !c.dueTime) continue
        const due = new Date(`${c.dueDate}T${c.dueTime}:00+05:30`).getTime()
        const minsLeft = (due - Date.now()) / 60000
        if (minsLeft < 30 || minsLeft > 240) continue
        for (const [id, dev] of Object.entries(devices)) {
          if (isSim(id)) continue   // never nag about the simulator's fake 0%
          const b = dev.battery
          if (!b || b.level == null || b.charging || b.level >= 0.5) continue
          const key = `out_${c.id}_${id}`
          if (st[key]) continue
          const who = c.person ? c.person.replace(/_/g, ' ') : 'someone'
          const h24 = parseInt(c.dueTime); const t12 = `${h24 % 12 === 0 ? 12 : h24 % 12}${h24 < 12 ? 'am' : 'pm'}`
          await push('Charge before you head out',
            `${friendly(id)} is at ${Math.round(b.level * 100)}% and you're meeting ${who} at ${t12} — top it up now.`)
          st[key] = new Date().toISOString()
        }
      }
    } catch {}
    const fsMod = await import('fs')
    const entries = Object.entries(st).slice(-60)
    fsMod.writeFileSync(BATTERY_NUDGE_FILE, JSON.stringify(Object.fromEntries(entries)))
  } catch (e) { console.warn('[scheduler] battery guardian error:', e.message) }
})

// ── Get-ready reminders — commitment minus (dress + VERIFIED travel) ─────────────
// "Meet Manjot at 5" should become: at ~4:15, "get dressed — 15 min to get ready, 22 min
// drive to Banga (live route), leave by 4:38". Travel time is NOT guessed: the phone runs an
// Apple Maps route (device command "eta") from its real location and acks the minutes back.
const GETREADY_FILE = path.join(os.homedir(), '.junior', 'getready_state.json')
const KNOWN_PLACES = ['banga', 'nawanshahr', 'phagwara', 'jalandhar', 'chandigarh', 'ludhiana',
                      'hoshiarpur', 'garhshankar', 'rahon', 'balachaur']
function extractPlace(text) {
  const t = String(text || '')
  for (const p of KNOWN_PLACES) {
    if (t.toLowerCase().includes(p)) return p[0].toUpperCase() + p.slice(1)
  }
  const m = /\b(?:in|at|to)\s+([A-Z][a-z]{3,})/.exec(t)
  if (m && !/^(Evening|Morning|Night|Noon|Today|Tomorrow)$/.test(m[1])) return m[1]
  return null
}
schedule('*/5 * * * *', async () => {
  try {
    const { getControl } = await import('./config/controls.js')
    if (!getControl('proactive.all') || !getControl('proactive.getReady')) return
    const { getOpenCommitments } = await import('./memory/commitmentTracker.js')
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    let st = {}
    try { st = JSON.parse(readFileSync(GETREADY_FILE, 'utf8')) } catch {}
    let acks = []
    try { acks = JSON.parse(readFileSync(path.join(os.homedir(), '.junior', 'command_acks.json'), 'utf8')) } catch {}
    for (const c of getOpenCommitments(5)) {
      if (c.dueDate !== today || !c.dueTime) continue
      const due = new Date(`${c.dueDate}T${c.dueTime}:00+05:30`).getTime()
      const minsLeft = (due - Date.now()) / 60000
      if (minsLeft < -10 || minsLeft > 120) continue
      const s = st[c.id] ?? {}
      const place = extractPlace(c.what)
      // 1. Ask a phone for the LIVE route time (once, ~90→25 min out) — verified, not guessed.
      if (place && !s.etaCmdId && minsLeft <= 90 && minsLeft > 20) {
        try {
          const { FILES } = await import('./constants.js')
          const act = JSON.parse(readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
          const devs = Object.entries(act?.context?.devices ?? {})
            .filter(([, d]) => d.online && d.location)
            .sort((a, b) => new Date(b[1].lastSeen) - new Date(a[1].lastSeen))
          if (devs.length) {
            const { enqueueDeviceCommand } = await import('./features/media/deviceCommands.js')
            const cmd = enqueueDeviceCommand(devs[0][0], 'eta', place)
            s.etaCmdId = cmd.id
            console.log(`[scheduler] get-ready: asked ${devs[0][0]} for live ETA to ${place}`)
          }
        } catch {}
      }
      // 2. Collect the phone's answer.
      if (s.etaCmdId && s.etaMin == null) {
        const ack = acks.find(a => a.commandId === s.etaCmdId && String(a.result).startsWith('eta_minutes:'))
        if (ack) s.etaMin = parseInt(String(ack.result).split(':')[1])
      }
      // 3. Compose the line once; fire at due − (15 dress + travel + 5 buffer).
      const travel = s.etaMin ?? (place ? 20 : 0)
      const lead = 15 + travel + (place ? 5 : 0)
      const h24 = parseInt(c.dueTime); const min = c.dueTime.split(':')[1] || '00'
      const t12 = `${h24 % 12 === 0 ? 12 : h24 % 12}${min !== '00' ? ':' + min : ''}${h24 < 12 ? 'am' : 'pm'}`
      const leave = new Date(due - (travel + 5) * 60e3)
      const leaveT = leave.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })
      const travelLine = place
        ? (s.etaMin != null ? ` ~${s.etaMin} min drive to ${place} (live route).` : ` ~${travel} min to ${place}.`)
        : ''
      const body = `${c.what} at ${t12} — 15 min to get ready.${travelLine}${place ? ` Leave by ${leaveT}.` : ''}`
      // 3b. PRE-QUEUE on the phone (Manvir's design): the reminder time is fixed math, so park
      // it as a LOCAL notification while the Mac is awake — iOS fires it on time even if the
      // Mac is asleep by then. Same rid replaces, so a refined live ETA just reschedules it.
      const readyAtMs = due - lead * 60e3
      const sig = String(Math.round(readyAtMs / 60e3))
      if (s.localSig !== sig && readyAtMs > Date.now() + 3 * 60e3) {
        try {
          const { FILES } = await import('./constants.js')
          const act2 = JSON.parse(readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
          const dev = Object.entries(act2?.context?.devices ?? {})
            .filter(([, d]) => d.online)
            .sort((a, b) => new Date(b[1].lastSeen) - new Date(a[1].lastSeen))[0]
          if (dev) {
            const { enqueueDeviceCommand } = await import('./features/media/deviceCommands.js')
            enqueueDeviceCommand(dev[0], 'schedule_local', JSON.stringify({
              rid: `getready_${c.id}`, at: readyAtMs / 1000, title: 'Time to get ready', body,
            }))
            s.localSig = sig
            console.log(`[scheduler] get-ready pre-queued on ${dev[0]} for ${new Date(readyAtMs).toISOString()}`)
          }
        } catch {}
      }
      if (!s.remindedAt && minsLeft <= lead) {
        try {
          const { sendApnsPush, isApnsConfigured } = await import('./tools/apnsPush.js')
          if (isApnsConfigured()) await sendApnsPush({ title: 'Time to get ready', body, data: { kind: 'getready', id: c.id } })
        } catch {}
        await sayOnPhone(`Time to get ready. ${body}`)
        console.log(`[scheduler] get-ready: ${body}`)
        s.remindedAt = new Date().toISOString()
      }
      st[c.id] = s
    }
    const keep = Object.entries(st).slice(-40)
    const fsMod = await import('fs')
    fsMod.writeFileSync(GETREADY_FILE, JSON.stringify(Object.fromEntries(keep)))
  } catch (e) { console.warn('[scheduler] get-ready error:', e.message) }
})

// ── Spotify taste refresh — SLEEP-SAFE (staleness-based, not fixed-time) ──────────
// Fires every 30 min whenever the Mac is awake; only refreshes if the data is >12h old.
// So if the Mac was asleep through the "right" time, it just catches up on the next awake
// tick — no missed run, no dependence on a wall-clock slot. Uses the saved refresh token
// (headless, no re-auth). Then rebuilds the profile so the phone gets the updated taste.
schedule('*/30 * * * *', async () => {
  try {
    const ageH = existsSync(SPOTIFY_TASTE) ? (Date.now() - statSync(SPOTIFY_TASTE).mtimeMs) / 3.6e6 : 999
    if (ageH < 12) return
    console.log(`[scheduler] spotify taste stale (${ageH.toFixed(1)}h) — refreshing`)
    await new Promise(res => {
      const p = spawn('node', ['scripts/sync_spotify_taste.mjs'], { cwd: process.cwd(), stdio: 'ignore' })
      p.on('close', res); p.on('error', res)
    })
    const { buildMusicProfile } = await import('./music/profileBuilder.js')
    buildMusicProfile()
    console.log('[scheduler] spotify taste + profile refreshed')
  } catch (e) { console.warn('[scheduler] spotify taste refresh error:', e.message) }
})

const DIGEST_FILE = path.join(os.homedir(), '.junior', 'job_digest.json')

// ── Helpers ───────────────────────────────────────────────────────────────────

function todayISTStr() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function hourIST() {
  const d = new Date()
  // Works regardless of system timezone: adds the IST offset from UTC
  const istMs = d.getTime() + (d.getTimezoneOffset() + 330) * 60000
  return new Date(istMs).getHours()
}

function isWeekdayIST() {
  const d = new Date()
  const istMs = d.getTime() + (d.getTimezoneOffset() + 330) * 60000
  const day = new Date(istMs).getDay()
  return day >= 1 && day <= 5
}

// Check job_digest.json's generatedAt — if it's from today (IST) discovery already ran
function discoveryRanToday() {
  try {
    const digest = JSON.parse(readFileSync(DIGEST_FILE, 'utf8'))
    const digestDate = new Date(digest.generatedAt)
      .toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    return digestDate === todayISTStr()
  } catch { return false }
}

async function runDiscoveryOnce(source) {
  try { const { getControl } = await import('./config/controls.js'); if (!getControl('jobs.digest')) return } catch {}
  if (discoveryRanToday()) {
    console.log(`[scheduler] discovery already ran today (trigger: ${source})`)
    return
  }
  console.log(`[scheduler] running discovery — trigger: ${source}`)
  try {
    const { runDiscovery } = await import('./jobDiscovery.js')
    await runDiscovery()
  } catch (e) {
    console.error('[scheduler] discovery error:', e.message)
  }
}

// ── Discovery: evening pre-sleep + morning fallback ───────────────────────────
// Evening window  21:00–02:00 IST: fires before Mac sleeps (freshest data).
// Morning fallback 06:00–07:00 IST: catches any day where overnight run missed.
// Once-per-day guard: discoveryRanToday() checks job_digest.json generatedAt.

schedule('*/30 * * * *', async () => {
  const h = hourIST()
  const inEveningWindow   = h >= 21 || h < 2   // 21:00–02:00 IST
  const inMorningFallback = h >= 6  && h < 7   // 06:00–07:00 IST
  if (!inEveningWindow && !inMorningFallback) return
  await runDiscoveryOnce(inEveningWindow ? 'evening_idle' : 'morning_fallback')
})

// ── Job AUTO-APPLY — weekdays 11:00 IST (Manvir's ask: draft AND send daily) ──
// runAutoApply(): discovery → auto-send the autodraft tier via the SAME path as manual
// approval (≤ dailyCap; the tracker's sentBy:'auto' entries are the cap's source of
// truth) → review-tier jobs land in the tracker as status 'review' for the app.
// Toggle/state: ~/.junior/jobs_auto.json (also POST /jobs/auto/toggle).
schedule('0 * * * *', async () => {
  if (hourIST() !== 11 || !isWeekdayIST()) return
  try {
    const { runAutoApply } = await import('./jobs/autoApply.js')
    const s = await runAutoApply({ trigger: 'cron' })
    console.log(`[auto-apply] status=${s.status} applied=${s.applied.length} review=${s.review.length} skipped=${JSON.stringify(s.skipped)}`)
  } catch (e) { console.warn('[scheduler] auto-apply error:', e.message) }
})

// ── Auto-apply evening digest — 21:00 IST via the deliver() chokepoint ───────
// "Applied to N jobs today: X @ A, Y @ B. M more waiting for your approval in the app."
// buildDailyJobDigest() returns null when nothing happened → no message, no nag.
schedule('10 * * * *', async () => {
  if (hourIST() !== 21) return
  try {
    const { buildDailyJobDigest } = await import('./jobs/autoApply.js')
    const msg = await buildDailyJobDigest()
    if (!msg) return
    const { deliver } = await import('./utils/deliver.js')
    await deliver(msg, { topic: 'jobs auto-apply', title: 'Junior · jobs', transactional: true })
    console.log('[auto-apply] evening digest delivered')
  } catch (e) { console.warn('[scheduler] auto-apply digest error:', e.message) }
})

// ── Mark stale unacknowledged proactive items as 'ignored' every 6h ──────────

schedule('0 */6 * * *', async () => {
  try {
    const { markStaleAsIgnored } = await import('./memory/interactionLedger.js')
    markStaleAsIgnored()
    console.log('[scheduler] marked stale proactive items as ignored')
  } catch (e) {
    console.warn('[scheduler] markStaleAsIgnored error:', e.message)
  }
})

// ── Expire commitments whose due window has passed ────────────────────────────

schedule('30 */6 * * *', async () => {
  try {
    const { expireStaleCommitments } = await import('./memory/commitmentTracker.js')
    expireStaleCommitments()
    console.log('[scheduler] commitment expiry check done')
  } catch (e) {
    console.warn('[scheduler] expireStaleCommitments error:', e.message)
  }
})

// ── Open-ended proactive reasoner — every 25 min, waking hours ────────────────
// Junior looks at the full picture (present moment + everything it knows about Manvir) and
// decides FREELY whether there's anything genuinely worth saying — like a real presence, not
// a rules engine. Silence is the usual, correct answer. Speaks via voice when it does.
schedule('*/10 * * * *', async () => {
  const h = hourIST()
  if (h < 8 || h >= 23) return   // don't speak at night
  try {
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('proactive-reasoner') } catch {}
    const { runProactiveReasoner } = await import('./recommendations/proactiveReasoner.js')
    const r = await runProactiveReasoner()
    if (r.spoke) console.log(`[proactive] spoke: "${r.message}"`)
    // Observability: log when a real GATE fired (value bar / fatigue / learned / quiet / cap) so we can
    // SEE the fixes working. Skip the boring routine skips ("no change" / "min gap") to avoid noise.
    else if (r.reason && !/no change|min gap|cannot speak|nothing worth/.test(r.reason)) {
      console.log(`[proactive] held back — ${r.reason}`)
    }
  } catch (e) {
    console.warn('[scheduler] proactiveReasoner error:', e.message)
  }
})

// ── Weather before going out — every 15 min, waking hours ────────────────────
// Calendar event in 30–90 min + weather that matters (heat/rain/UV) → one heads-up per event.
schedule('*/15 * * * *', async () => {
  const h = hourIST()
  if (h < 7 || h >= 22) return
  try {
    const { checkGoingOutWeather, checkHeatHydration } = await import('./observer/goingOutWeather.js')
    const { deliver } = await import('./utils/deliver.js')
    await checkGoingOutWeather(deliver)
    await checkHeatHydration(deliver)
  } catch (e) { console.warn('[scheduler] goingOutWeather error:', e.message) }
})

// ── Family care — daily at 10:30am IST ────────────────────────────────────────
// Bebe Ji's health check-ins, Asees's month milestones, birthdays. Max one nudge/day.
schedule('30 10 * * *', async () => {
  try {
    const { runFamilyCare } = await import('./family/familyCare.js')
    const { deliver } = await import('./utils/deliver.js')
    await runFamilyCare(deliver)
  } catch (e) { console.warn('[scheduler] familyCare error:', e.message) }
})

// ── Night recap — 9:45pm IST, the evening mirror of the morning brief ─────────
schedule('45 21 * * *', async () => {
  try {
    const { runNightRecap } = await import('./recommendations/nightRecap.js')
    const { deliver } = await import('./utils/deliver.js')
    await runNightRecap(deliver)
  } catch (e) { console.warn('[scheduler] nightRecap error:', e.message) }
})

// ── Money watchdog ────────────────────────────────────────────────────────────
// Daily 9am: auto-debits landing today/tomorrow. Sunday 8pm: weekly in/out summary.
// 1st of month 11am: subscription audit.
schedule('0 9 * * *', async () => {
  try {
    const { checkUpcomingDebits } = await import('./money/moneyWatchdog.js')
    const { deliver } = await import('./utils/deliver.js')
    await checkUpcomingDebits(deliver)
  } catch (e) { console.warn('[scheduler] moneyWatchdog error:', e.message) }
})
schedule('0 20 * * 0', async () => {
  try {
    const { weeklySpendSummary } = await import('./money/moneyWatchdog.js')
    const { deliver } = await import('./utils/deliver.js')
    await weeklySpendSummary(deliver)
  } catch (e) { console.warn('[scheduler] weeklySpend error:', e.message) }
})
schedule('0 11 1 * *', async () => {
  try {
    const { monthlySubscriptionAudit } = await import('./money/moneyWatchdog.js')
    const { deliver } = await import('./utils/deliver.js')
    await monthlySubscriptionAudit(deliver)
  } catch (e) { console.warn('[scheduler] subscriptionAudit error:', e.message) }
})

// ── Anticipatory auto-explore — every 5 min, waking hours ─────────────────────
// While Manvir is genuinely researching something in the browser, Junior quietly looks it up in the
// background and stashes the answer in working memory, then drops ONE light "want the rundown?" offer.
// Accepting it hands over the prefetched answer instantly. Hard-gated (rate limit + topic dedup +
// research-only signal) so it reduces his work without nagging.
schedule('*/5 * * * *', async () => {
  const h = hourIST()
  if (h < 8 || h >= 23) return
  try {
    const { runAutoExplore } = await import('./agent/autoExplore.js')
    const r = await runAutoExplore()
    if (r?.explored) console.log(`[auto-explore] prefetched + offered: "${r.topic}"`)
  } catch (e) { console.warn('[scheduler] autoExplore error:', e.message) }
})

// ── Daily routine materialiser — 05:30 IST (00:00 UTC) ───────────────────────
// If Manvir has a saved Junior-designed routine, re-create today's reminders from it so the
// schedule actually recurs every day (Apple Reminders one-offs don't repeat on their own).
schedule('0 0 * * *', async () => {   // 00:00 UTC ≈ 05:30 IST
  try {
    if (!existsSync(path.join(os.homedir(), '.junior', 'daily_routine.json'))) return
    const { materializeRoutine } = await import('./agent/taskEngine.js')
    const r = materializeRoutine({})
    if (r.total) console.log(`[scheduler] daily routine materialised — ${r.ok}/${r.total} reminders`)
  } catch (e) { console.warn('[scheduler] routine materialise error:', e.message) }
})

// ── Behavioral model refresh — every 4h ──────────────────────────────────────
// Keeps behavioral_model.json (habits/patterns → habit insights, morning brief, music) current.
// Was only written by manual/one-off runs, so it sat ~20h stale and Junior reasoned on old patterns.
schedule('15 */4 * * *', async () => {
  try {
    const { runLearningPass } = await import('./memory/behavioral/learningPass.js')
    await runLearningPass()
    console.log('[scheduler] behavioral model refreshed')
  } catch (e) { console.warn('[scheduler] learningPass error:', e.message) }
})

// ── Routine learning — daily 03:30 + on scheduler start ──────────────────────
// learnRoutine (wake/sleep/coding-minutes/place patterns from Mac activity + phone pings) lived
// in observer/index.js, which NO pm2 service runs — so it never executed and schedule.json stayed
// "{}" forever ("Junior doesn't know my routine"). The scheduler is the process that actually runs.
schedule('30 3 * * *', async () => {
  try {
    const { learnRoutine } = await import('./observer/routineObserver.js')
    const r = learnRoutine()
    console.log(`[scheduler] routine learned: wake=${r?.typical?.wake || 'need more data'} sleep=${r?.typical?.sleep || 'need more data'}`)
  } catch (e) { console.warn('[scheduler] learnRoutine error:', e.message) }
})
import('./observer/routineObserver.js')
  .then(({ learnRoutine }) => learnRoutine())
  .catch(e => console.warn('[scheduler] learnRoutine startup error:', e.message))

// ── Self-heal — every 45 min ─────────────────────────────────────────────────
// Actively probes critical tools (web/email/calendar) + repairs stale data pipelines, and tells
// Manvir (once, not nagging) about anything only he can fix (a re-auth). This is what makes the
// detection+repair code that already existed actually RUN — before, nothing did, so outages
// (WhatsApp zombie, Gmail path bug, dead webSearch) sat unnoticed until manually checked.
schedule('*/45 * * * *', async () => {
  try {
    const { runSelfHeal } = await import('./health/selfHeal.js')
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('selfheal') } catch {}
    await runSelfHeal()
  } catch (e) {
    console.warn('[scheduler] selfHeal error:', e.message)
  }
})

// ── Continuous world-monitoring — hourly, waking hours ────────────────────────
// Junior scans a rotating slice of his watchlist (Manvir's field, projects, places, things he
// wants, plus world/India/tech/markets lanes) against CREDIBLE sources only. Fresh, validated
// developments land in world_feed.json, which the proactive reasoner reads and tells Manvir about.
// All local (qwen + DuckDuckGo) — no paid API. Rotation spreads a full sweep across the day.
schedule('20 */1 * * *', async () => {
  const h = hourIST()
  if (h < 7 || h >= 24) return   // scan through the day; reasoner gates when it actually speaks
  try {
    const { getControl } = await import('./config/controls.js')
    if (!getControl('news.scan')) return
    const { scanWorld } = await import('./observer/worldMonitor.js')
    const r = await scanWorld()
    if (r.fresh) console.log(`[world] scanned ${r.scanned} topics, ${r.fresh} fresh validated developments`)
  } catch (e) {
    console.warn('[scheduler] worldMonitor error:', e.message)
  }
})

// ── World brief — the news actually reaches Manvir ────────────────────────────────
// The monitor collected validated news for weeks while 30 fresh items sat unsurfaced:
// world items only entered the proactive reasoner as raw material, competing with every
// other signal for its ONE message slot — and always losing. Jobs had their own digest
// lane, so "I only ever hear job news." News he explicitly asked for doesn't need to win
// a lottery: three deterministic drops a day, diverse categories, conversational.
schedule('40 * * * *', async () => {
  const h = hourIST()
  if (![9, 14, 20].includes(h)) return
  try {
    const { getControl } = await import('./config/controls.js')
    if (!getControl('news.worldBrief')) { console.log('[world] brief skipped — control OFF'); return }
    const { getRankedWorld, markWorldSurfaced } = await import('./observer/worldMonitor.js')
    const items = getRankedWorld({ max: 4 })
    // Loud skips: this lane fired ONCE in its life while 28 fresh items sat unsurfaced —
    // silent returns made that invisible. Every skip now says why.
    if (items.length < 2) { console.log(`[world] brief skipped — only ${items.length} rankable item(s)`); return }
    const openers = { 9: 'While you were starting your day', 14: 'Afternoon check on the world', 20: 'Evening world check' }
    // Items now carry STORIES (headline + specific facts) from the validated extractor, so the
    // brief is deterministic: headline-led lines, every hard fact intact, zero LLM rewording.
    // Legacy items without stories fall back to the LLM compressor.
    let compressed = null
    const needCompress = items.some(w => !w.stories?.length)
    if (needCompress) {
      try {
        const { callLLM } = await import('./agent/callLLM.js')
        const raw = items.map((w, i) => `${i + 1}. ${String(w.summary)}`).join('\n')
        const out = await callLLM([
          { role: 'system', content: 'Compress each numbered news item into ONE tight line (max ~22 words) that keeps every hard fact — numbers, names, places, outcomes. No fluff, no truncation, no editorializing. Reply with the same numbered list, nothing else.' },
          { role: 'user', content: raw },
        ])
        const text = typeof out === 'string' ? out : (out?.content || out?.message?.content || '')
        const got = text.split('\n').map(l => l.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean)
        if (got.length >= items.length) compressed = got.slice(0, items.length)
      } catch {}
    }
    const lines = items.map((w, i) => {
      const src = w.sources?.[0] ? ` (${String(w.sources[0]).replace(/^https?:\/\/(www\.)?/, '').split('/')[0]})` : ''
      const top = w.stories?.[0]
      const body = top ? `${top.headline} — ${top.what}` : (compressed?.[i] || String(w.summary).slice(0, 220))
      return `• ${body}${w.corroborated ? '' : ' — single source, lightly held'}${src}`
    })
    const msg = `${openers[h]} — ${items.length} things worth knowing:\n${lines.join('\n')}`
    const { deliver } = await import('./utils/deliver.js')
    await deliver(msg, { topic: 'world brief', title: 'Junior · world' })
    markWorldSurfaced(items)
    console.log(`[world] brief delivered — ${items.length} items (${items.map(i => i.cat).join(', ')})`)
  } catch (e) { console.warn('[scheduler] world brief error:', e.message) }
})

// ── Price watches — twice a day (10:00 & 18:30 IST) ───────────────────────────
// Every purchase inquiry auto-creates a watch (purchase intelligence, 2026-07-12). This tick
// re-probes prices and pings ONLY on a real ≥5% drop or an opening India sale window.
schedule('30 4,13 * * *', async () => {
  try {
    const { tickWatches } = await import('./intelligence/priceWatch.js')
    const r = await tickWatches()
    if (r.checked) console.log(`[priceWatch] checked ${r.checked} watch(es), ${r.pinged} ping(s)`)
  } catch (e) { console.warn('[scheduler] priceWatch error:', e.message) }
})

// ── Deep person-profile enrichment — nightly 2:40 IST ─────────────────────────
// Distils each person's conversation history into a deep profile (facts, memories,
// interests, expertise, open loops) so Junior actually KNOWS people for personal tasks.
schedule('40 2 * * *', async () => {   // 02:40 IST — node-cron uses LOCAL time; '40 21' ran at 21:40 IST prime-time (audit)
  try {
    const { enrichAllPeople } = await import('./observer/personEnricher.js')
    const r = await enrichAllPeople({ limit: 80 })
    console.log(`[scheduler] enriched ${r.enriched} people profiles`)
    // Reconcile split-brain keys right after enrichment folds the summary-derived key (karam_chd) into
    // the curated one (karam), so Junior's knowledge of a person is never cut in half. Conservative
    // (prefix + exact-phone only) so it never conflates two different people.
    const { reconcilePeople } = await import('./memory/personResolver.js')
    const rec = reconcilePeople()
    if (rec.merged) console.log(`[scheduler] reconciled ${rec.merged} split-brain person keys`)
  } catch (e) {
    console.warn('[scheduler] personEnricher error:', e.message)
  }
})

// ── Conversation fact-miner — every 4h, waking hours ──────────────────────────
// Makes memory GROW: reviews recent chat for durable facts Manvir stated and writes them through
// the same validation everything else uses. Watermarked (no reprocessing). Garbage can't get in
// (validateFact + nightly sanitize). New facts are source:'conversation' (lower trust, expiring).
schedule('40 */4 * * *', async () => {
  const h = hourIST()
  if (h < 9 || h >= 23) return
  try {
    const { mineConversationFacts } = await import('./memory/conversationMiner.js')
    const r = await mineConversationFacts()
    if (r.written) console.log(`[scheduler] conversation miner — ${r.written} new fact(s) from ${r.scanned} msgs`)
  } catch (e) {
    console.warn('[scheduler] conversationMiner error:', e.message)
  }
})

// ── Habit analysis + change explanation — nightly 2:20 IST ────────────────────
// Refresh the longitudinal habit trends (focus/health/sleep), then explain any SIGNIFICANT shift
// (the "why did my habits change" layer) and stash insights for the proactive reasoner to surface.
schedule('50 20 * * *', async () => {   // 20:50 UTC ≈ 02:20 IST
  try {
    const { runHabitAnalysis } = await import('./recommendations/habitTracker.js')
    await runHabitAnalysis().catch(() => {})
    const { runHabitChangeAnalysis } = await import('./recommendations/habitChangeExplainer.js')
    const r = await runHabitChangeAnalysis()
    if (r.insights?.length) console.log(`[scheduler] habit insights: ${r.insights.map(i => `${i.metric} ${i.direction} ${Math.abs(i.pctChange)}%`).join(', ')}`)
  } catch (e) {
    console.warn('[scheduler] habit analysis error:', e.message)
  }
})

// ── Memory hygiene — nightly 2:50 IST ─────────────────────────────────────────
// The full self-cleaning pass: sanitize rules (garbage/nulls/test-residue/episodic logs dropped,
// keys normalised, one-fact-one-home incl. rule-based recategorisation) THEN the semantic dedup
// sweep (synonym-groups + value-equality + embeddings merge same-fact-different-name entries;
// borderline pairs get REPORTED for Manvir to decide, never guessed). Auditable via
// ~/.junior/memory_hygiene_log.jsonl. Safe — only cleans/merges, never invents data.
schedule('50 21 * * *', async () => {   // 21:20 UTC ≈ 02:50 IST
  try {
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('memory-hygiene') } catch {}
    const { runMemoryHygiene } = await import('./memory/dedupMerge.js')
    const r = await runMemoryHygiene({ apply: true })
    const n = r.sanitize.length + r.merged.length
    if (n) console.log(`[scheduler] memory hygiene — ${r.sanitize.length} fixes, ${r.merged.length} merges, ${r.possible.length} flagged: ${[...r.sanitize.slice(0, 5), ...r.merged.map(m => `merge ${m.dropped}→${m.kept}`)].join(', ')}`)
    // Possible duplicates → ONE decision card (buttons), not silence and not a guess.
    if (r.possible.length) {
      const { deliver } = await import('./utils/deliver.js')
      const p = r.possible[0]
      // PLAIN language, no internal key names as-is, buttons carry the command invisibly.
      const ha = p.a.replace(/_/g, ' '), hb = p.b.replace(/_/g, ' ')
      await deliver(
        `I've got two notes that look like the same thing — one filed as "${ha}", one as "${hb}". Should I combine them into one?`,
        { topic: 'system health', title: 'Junior · memory', blocks: [{
          type: 'question', question: `Combine "${ha}" and "${hb}"?`,
          options: [
            { label: 'Combine them', command: `merge memory ${p.a} and ${p.b}` },
            { label: 'Keep separate', command: null },
          ],
        }] }).catch(() => {})
    }
  } catch (e) {
    console.warn('[scheduler] memory hygiene error:', e.message)
  }
})

// ── Money watchdog — track spend/receive, coupons, subscriptions (feature #2) ──
// Every 10 min: read NEW bank/transaction SMS (chat.db) → ledger; promos → offers store. AUTO —
// recording is Junior's job, no user involvement. Money-moving actions always ask (butler cards).
schedule('*/10 * * * *', async () => {
  try {
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('money-scan') } catch {}
    const { scanMessages, enrichMerchants, extractWithModel } = await import('./features/money/moneyWatchdog.js')
    const r = scanMessages()
    if (r.txns || r.offers || r.queued) console.log(`[money] +${r.txns} txns, +${r.offers} offers, ${r.queued || 0} queued for model`)
    // universality guarantee: model-extract what the deterministic parser couldn't read, then
    // teach Junior what unknown merchants ARE (local model, cached forever) — a few per cycle
    const x = await extractWithModel(3)
    if (x) console.log(`[money] model-extracted ${x} queued message(s)`)
    const n = await enrichMerchants(4)
    if (n) console.log(`[money] learned ${n} merchant(s)`)
  } catch (e) { console.warn('[money] scan error:', e.message) }
})
// Daily 10:00 IST: offers expiring within 48h → one proactive candidate (value bar applies).
schedule('30 4 * * *', async () => {   // 04:30 UTC = 10:00 IST
  try {
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('money-offers') } catch {}
    const { expiringOffers } = await import('./features/money/moneyWatchdog.js')
    const exp = expiringOffers(2)
    if (exp.length) {
      const { enqueueCandidate } = await import('./recommendations/proactiveQueue.js')
      const o = exp[0]
      enqueueCandidate({ type: 'offer', source: 'moneyWatchdog', salience: 0.7,
        subject: `${o.merchant} offer expiring`,
        text: `His ${o.value} ${o.merchant} coupon${o.code ? ` (code ${o.code})` : ''} expires ${o.expiry} — remind him to use it if he'd order anyway, with the code ready.`,
        evidence: `offers.json: ${exp.length} expiring within 48h` })
    }
  } catch (e) { console.warn('[money] offer-expiry error:', e.message) }
})
// Weekly Sunday 11:00 IST: subscription review — unused paid subs → butler cancel-cards (ASK, never auto).
schedule('30 5 * * 0', async () => {   // 05:30 UTC Sun = 11:00 IST
  try {
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('subscription-review') } catch {}
    const { subscriptionReview } = await import('./features/money/moneyWatchdog.js')
    const cards = await subscriptionReview()
    if (cards.length) console.log(`[money] subscription review → ${cards.length} cancel card(s): ${cards.join(', ')}`)
  } catch (e) { console.warn('[money] subscription review error:', e.message) }
})

// ── Meeting auto-quiet — every 5 min, CACHED calendar only (zero TCC prompts) ──
// Junior goes passive during a calendar event and resumes after. Was silently DEAD for months
// (the osascript version fired permission popups on every restart, so its import was removed).
schedule('*/5 * * * *', async () => {
  try {
    const { beat } = await import('./health/capabilityHeartbeat.js'); beat('calendar-autoquiet')
    const { checkCalendarModeCached } = await import('./observer/modeManager.js'); await checkCalendarModeCached()
  }
  catch (e) { console.warn('[mode] cached calendar check error:', e.message) }
})

// ── Family model seeding — weekly Sat 10:30 IST (was built but NEVER called — registry gap) ──
// Scans the address book for kinship-named contacts (Bebe Ji, Jasvir Bhua…), seeds candidates,
// and asks about the top TWO via Decisions-Center cards — never a flood, never auto-confirmed.
schedule('0 5 * * 6', async () => {   // 05:00 UTC Sat = 10:30 IST
  try {
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('family-seed') } catch {}
    const { seedFamilyFromContacts, pendingFamily } = await import('./family/familyModel.js')
    const r = seedFamilyFromContacts()
    if (r.seeded.length) console.log(`[family] seeded ${r.seeded.length}: ${r.seeded.slice(0, 3).join('; ')}`)
    const { recordDecision } = await import('./utils/decisions.js')
    for (const p of pendingFamily(2)) {
      recordDecision({
        title: `Family: ${p.name}`,
        question: `Is ${p.name} your ${p.relation}?`,
        text: p.confidence?.startsWith('low') ? `The name suggests it, but this term is also used for friends — that's why I'm asking.` : `Their saved name suggests it — confirming so I never guess about family.`,
        options: [
          { label: `Yes — my ${p.relation.split(' ')[0]}`, command: `confirm family ${p.key} yes` },
          { label: 'Not family', command: `confirm family ${p.key} no` },
        ],
      })
    }
  } catch (e) { console.warn('[family] seeding error:', e.message) }
})

// (No platform-refresh cron — Manvir: "Junior reads news 3× daily; when something new comes up,
// adapt." worldAdapt.js runs after every news scan: notice → investigate → integrate → surface.
// refreshPlatformCatalog stays available ON-DEMAND for unknown regions / first-run seeding.)

// ── Self-healing data-source health check — every 6h ──────────────────────────
// Flags any pipeline (ingestion, music, activity, learning) that has gone stale, so a
// dead source never again fails silently for weeks.
schedule('15 */6 * * *', async () => {
  try {
    const { runDataHealthCheck } = await import('./health/dataSourceMonitor.js')
    // deliver() = feed + push + dedup in one call. (The old hook appended to
    // notifications.jsonl, which now belongs to the PHONE notification capture —
    // health alerts were about to pollute that stream and get "mined".)
    const notify = async (msg) => {
      try {
        const { deliver } = await import('./utils/deliver.js')
        await deliver(msg, { topic: 'system health', title: 'Junior · system' })
      } catch {}
    }
    const { getControl: _gc } = await import('./config/controls.js')
    await runDataHealthCheck(_gc('system.healthAlerts') ? notify : null)   // report always written; alerts switchable

    // Mail observation — subscriptions/orders/income signals distilled from inbox metadata
    // (the connect-dots layer: e.g. corroborates employment status). Every ~6h.
    try {
      const { readFileSync: _rf } = await import('fs')
      let last = 0
      try { last = new Date(JSON.parse(_rf(`${process.env.HOME}/.junior/mail_signals.json`, 'utf8')).updatedAt).getTime() } catch {}
      if (Date.now() - last > 6 * 3600000) {
        const { runMailObservation } = await import('./observer/mailObserver.js')
        await runMailObservation()
      }
    } catch (e) { console.warn('[scheduler] mail observation failed:', e.message) }

    // Face drop-folder: photos saved to ~/.junior/faces/enroll/<person>/ auto-enroll into
    // Junior's on-device face memory (family "known by face").
    try {
      const { enrollFromDropFolder } = await import('./family/faceID.js')
      const enrolled = enrollFromDropFolder()
      const ok = enrolled.filter(e => e.ok)
      if (ok.length) {
        console.log(`[faces] enrolled ${ok.length} photo(s): ${ok.map(e => e.person).join(', ')}`)
        await notify(`Junior learned ${ok.length} face photo(s): ${[...new Set(ok.map(e => e.person))].join(', ')}`)
      }
      for (const e of enrolled.filter(x => !x.ok)) console.warn(`[faces] ${e.person}/${e.file}: ${e.error}`)
    } catch {}
    try { const { beat } = await import('./health/capabilityHeartbeat.js'); beat('data-health') } catch {}
    // Whole-system self-heal: supervisor checks processes + pipelines + tools + deps,
    // auto-restarts what's safe, and makes ONE budgeted Claude call for anything left.
    const { getControl } = await import('./config/controls.js')
    if (getControl('system.selfHeal')) {
      const { runSystemRepair } = await import('./health/repairAgent.js')
      await runSystemRepair(notify)
    }
  } catch (e) {
    console.warn('[scheduler] dataHealthCheck error:', e.message)
  }
})

// ── Memory watchdog — cull runaway idevicesyslog ─────────────────────────────
// idevicesyslog (iPhone USB log streamer, from libimobiledevice/Xcode — NOT spawned by Junior and NOT
// used by it) leaks to GBs over hours and orphans to launchd, quietly eating RAM. Junior can't fix its
// spawner (it's external), so we guard the machine instead: every 20 min, kill any idevicesyslog that
// has ballooned past 400 MB. A small/fresh one (active iPhone debugging) is left alone — only runaways
// get culled, so this never disrupts a legit session, it just stops the leak from ever mattering.
schedule('*/20 * * * *', () => {
  try {
    const ps = spawn('bash', ['-c', "ps -axo pid=,rss=,comm= | grep -i idevicesyslog | grep -v grep"])
    let out = ''
    ps.stdout.on('data', d => { out += d })
    ps.on('close', () => {
      for (const line of out.trim().split('\n').filter(Boolean)) {
        const [pid, rssKb] = line.trim().split(/\s+/)
        if (Number(rssKb) > 400 * 1024) {   // >400 MB RSS = leaked
          try { process.kill(Number(pid), 'SIGTERM') ; console.log(`[watchdog] culled runaway idevicesyslog pid ${pid} (${Math.round(rssKb/1024)}MB)`) } catch {}
        }
      }
    })
  } catch (e) { console.warn('[scheduler] idevicesyslog watchdog error:', e.message) }
})

// ── Backward-compat export — scheduling is top-level now, this is a no-op ─────
export function startScheduler() {
  console.log('[scheduler] crons active — discovery: evening_idle (21-02 IST) + morning_fallback (06-07 IST)')
}
