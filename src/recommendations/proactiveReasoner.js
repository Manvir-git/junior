// Open-ended proactive reasoner — Junior as a real presence, not a rules engine.
//
// The old engine used JS rules to decide what's "notable" and the LLM only phrased it.
// This is the opposite: assemble the FULL picture (the present moment + everything Junior
// knows about Manvir) and let Junior REASON FREELY about whether there's anything genuinely
// worth bringing up right now — like a sharp friend who knows him and the world, at machine
// speed. No fixed triggers. Silence is a valid answer (it must not nag).

import fs from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { JUNIOR_DIR, MODELS } from '../constants.js'
import { callLLM } from '../agent/callLLM.js'
import { deliver } from '../utils/deliver.js'
import { getActiveContacts } from '../observer/contactRecency.js'
import { getRankedWorld, markWorldSurfaced } from '../observer/worldMonitor.js'
import { getHabitInsights } from './habitChangeExplainer.js'
import { macIdleSec } from '../observer/presence.js'
import { getOpenLoops } from '../messaging/summaryRetrieval.js'
import { peekCandidates, drainCandidates } from './proactiveQueue.js'
import { themeOf, passesValueBar } from './proactiveScore.js'
import { logInteraction, ignoreRate } from '../memory/interactionLedger.js'
import { OLLAMA_URL } from '../constants.js'

const MODEL = MODELS.GEMMA   // one local brain
const SPOKEN_FILE = join(JUNIOR_DIR, 'proactive_spoken.jsonl')
const THOUGHTS_FILE = join(JUNIOR_DIR, 'proactive_thoughts.jsonl')   // Junior's private running awareness
const SIG_FILE = join(JUNIOR_DIR, 'proactive_lastsig.txt')          // change-gate: hash of last reflected moment
const COOLDOWN_MIN = 180     // how far back Junior REMEMBERS what it said (fed to its judgment, not a hard rule)
const MIN_GAP_MIN = 20       // never speak more often than this
// Junior's own judgment is the primary anti-repeat now (it's told what it already said + that novelty
// is the bar). This embedding check is only a loose LAST-RESORT backstop for near-VERBATIM slips —
// deliberately high so it never suppresses a genuinely-new update that happens to be on the same theme.
const SEMANTIC_DUP = 0.90

function readJson(p, fb = null) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }

// What Junior recently said — so it doesn't repeat itself.
function recentlySpoken() {
  try {
    const lines = fs.readFileSync(SPOKEN_FILE, 'utf8').trim().split('\n').slice(-40)
    const now = Date.now()
    return lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      .filter(s => now - new Date(s.at).getTime() < COOLDOWN_MIN * 60000)
  } catch { return [] }
}
function markSpoken(topic, message) {
  try { fs.appendFileSync(SPOKEN_FILE, JSON.stringify({ at: new Date().toISOString(), topic, message }) + '\n') } catch {}
}
function lastSpokenAgoMin() {
  try {
    const lines = fs.readFileSync(SPOKEN_FILE, 'utf8').trim().split('\n')
    const last = JSON.parse(lines[lines.length - 1])
    return (Date.now() - new Date(last.at).getTime()) / 60000
  } catch { return Infinity }
}

// ── Continuity: Junior's private running thoughts (NOT spoken). This is what turns isolated
// trigger-checks into a continuous awareness — each run reads its recent thoughts and adds one, so
// it builds a narrative ("been heads-down all afternoon, still hasn't eaten") instead of starting
// fresh every time. Costs nothing extra: it's one more field in the SAME gemma call + a tiny file.
function recentThoughts(n = 6) {
  try {
    return fs.readFileSync(THOUGHTS_FILE, 'utf8').trim().split('\n').slice(-n)
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}
function markThought(thought) {
  if (!thought || !String(thought).trim()) return
  try { fs.appendFileSync(THOUGHTS_FILE, JSON.stringify({ at: new Date().toISOString(), thought: String(thought).trim() }) + '\n') } catch {}
}

// ── Anti-fixation by STATE CHANGE (not a timer). gemma keeps re-raising the SAME salient signals
// (HRV/recovery, a person's pending message) reworded. Rather than a time cooldown, we remember the
// STATE of each signal when Junior last spoke about it, and only let it surface again when that state
// MATERIALLY changes — a worse reading, a new message. So: nothing new → silent (however long that
// takes); the instant reality changes → it can speak. Reacting to change, exactly as intended.
const RAISED_FILE = join(JUNIOR_DIR, 'proactive_raised.json')
const WELLBEING_RE = /\b(hrv|recovery|recharge|recharged|rest|rested|break|walk|sleep|fatigue|fumes|burnout|steps|movement|downtime|wind ?down)\b/i

function loadRaised() { try { return JSON.parse(fs.readFileSync(RAISED_FILE, 'utf8')) } catch { return { loopSigs: {} } } }
function saveRaised(r) { try { fs.writeFileSync(RAISED_FILE, JSON.stringify(r)) } catch {} }

// Record the STATE Junior just spoke about (its signature), so an identical state won't repeat but a
// changed one will. wbSig = wellbeing signature; loopSigs = {contactKey: sig} for loops it named.
function markRaised(message, { wbSig = null, loopSigs = {} } = {}) {
  const r = loadRaised(); const lc = String(message).toLowerCase()
  if (wbSig && WELLBEING_RE.test(lc)) r.wbSig = wbSig
  r.loopSigs = r.loopSigs || {}
  for (const [k, sig] of Object.entries(loopSigs)) { if (lc.includes(k.split(' ')[0])) r.loopSigs[k] = sig }
  saveRaised(r)
}
// Unchanged since last spoken? → nothing new to say. Any difference (worse HRV bucket, new message) → speak.
function wellbeingUnchanged(sig) { const r = loadRaised(); return sig && r.wbSig && sig === r.wbSig }
function loopUnchanged(contactKey, sig) { const r = loadRaised(); return sig && r.loopSigs?.[contactKey] === sig }
// Owed replies had NO anti-fixation (only loops/wellbeing did), so Junior re-offered to draft the
// same reply to the same person every cycle as the "hours ago" clock ticked. Sig = contact + gist of
// their message → only a genuinely NEW message (different gist) re-opens the offer.
function owedUnchanged(contactKey, sig) { const r = loadRaised(); return sig && r.owedSigs?.[contactKey] === sig }
function markOwedRaised(contactKey, sig) { if (!contactKey || !sig) return; const r = loadRaised(); r.owedSigs = r.owedSigs || {}; r.owedSigs[contactKey] = sig; saveRaised(r) }

// ── Theme fatigue: the HARD backstop against fixation. The per-signal state gates suppress the same
// STATE, but gemma re-derives the same THEME from raw snapshot data and rewords it (Junior hammered
// "your recovery is bad / you're overworking" 12× in 5h). This counts how many times a broad theme
// was actually SPOKEN recently and hard-stops the 3rd+ repeat no matter the wording. Only a theme
// already raised its quota gets blocked — a genuinely different subject always gets through.
// themeOf now lives in proactiveScore.js (generalized to all themes, shared with the value bar).
// How many times a theme was spoken in the last `sinceMin` minutes.
function themeCountRecent(theme, sinceMin) {
  const now = Date.now()
  return recentlySpoken().filter(s => now - new Date(s.at).getTime() < sinceMin * 60000 && themeOf(s.message) === theme).length
}

// When was this theme last actually spoken (ms epoch, null = never in the recent log).
// Drives the probe cadence for high-ignoreRate themes.
function themeLastDeliveredAt(theme) {
  const hits = recentlySpoken().filter(s => themeOf(s.message) === theme)
  if (!hits.length) return null
  return Math.max(...hits.map(s => new Date(s.at).getTime()))
}

// ── Semantic anti-repeat. The prompt-based dedup only TELLS gemma not to repeat — it still reworded
// the same point ("same message, lil diff wording"). Embedding catches the reworded repeats.
async function embed(text) {
  try {
    const r = await fetch(OLLAMA_URL + '/api/embeddings', { method: 'POST', body: JSON.stringify({ model: MODELS.EMBED, prompt: text }), signal: AbortSignal.timeout(10000) })
    return (await r.json()).embedding || []
  } catch { return [] }
}
function cosine(a, b) {
  if (!a.length || a.length !== b.length) return 0
  let d = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return d / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9)
}

// ── Deterministic wellbeing diagnosis (cross-signal, in CODE — this is what stops the "just take a
// break" reflex). Junior has HRV, steps, focus load, sleep — reacting to any ONE gives a band-aid.
// Cross-referencing them gives the ROOT cause + the right angle, which the model then turns into a
// plan that fits his day. The intelligence is the synthesis here, not the model.
function diagnoseWellbeing(ws, hs, insights) {
  const H = ws.health || {}
  const hrv     = H.hrv ?? hs.hrv ?? null
  const hrvBase = H.baseline?.avgHRV ?? null
  const steps   = hs.steps ?? null
  const sleepH  = typeof hs.sleep === 'number' ? hs.sleep : (hs.sleep?.hours ?? null)
  const sessMin = ws.activity?.now?.sessionMinutes ?? null
  const focusUp = (insights || []).some(i => i.metric === 'focus' && i.direction === 'up' && i.pctChange >= 40)

  const hrvLow    = hrv != null && hrvBase != null && hrv < hrvBase * 0.98   // even a mild dip counts as "still low"
  const sedentary = steps != null && steps < 3000
  const heavyWork = focusUp || (sessMin != null && sessMin >= 90)
  const sleepDebt = sleepH != null && sleepH < 6.5

  const facts = []
  if (hrv != null)   facts.push(`HRV ${Math.round(hrv)}${hrvBase ? ` vs ${Math.round(hrvBase)} baseline${hrvLow ? ' (below)' : ' (ok)'}` : ''}`)
  if (steps != null) facts.push(`steps ${steps}${sedentary ? ' (very low — barely moved)' : ''}`)
  if (sleepH != null) facts.push(`slept ${sleepH}h${sleepDebt ? ' (short)' : ''}`)
  if (heavyWork)     facts.push('long/heavy focus load')

  // Pick the ROOT cause from the COMBINATION — not a single metric.
  let root = null, angle = null
  if (hrvLow && sleepDebt)                 { root = 'sleep debt is what is dragging his recovery/HRV — not a lack of daytime breaks'; angle = 'the real lever is an earlier, protected wind-down tonight; a mid-work pause won\'t fix HRV' }
  else if (hrvLow && sedentary && heavyWork) { root = 'sedentary strain — hours of hard focus with almost no movement is what is dragging HRV, not acute fatigue'; angle = 'getting the body moving (a real 20–30 min walk or a short workout) lifts HRV far more than a screen break — then structure the rest of the day around it' }
  else if (hrvLow && heavyWork)            { root = 'sustained cognitive load with low recovery'; angle = 'a genuine change of state (movement, outdoors, food) beats a token break; then a lighter block' }
  else if (sedentary && heavyWork)         { root = 'deep in focus but body is static all day'; angle = 'a movement break + planning when the workout/rest actually fits his day' }
  else return null   // nothing cross-signal notable → don't force a wellbeing nudge

  return { facts, root, angle }
}

// Build a compact, rich snapshot of NOW + what Junior knows about Manvir.
function buildContext() {
  const ws = readJson(join(JUNIOR_DIR, 'world_state.json'), {}) || {}
  const mem = readJson(join(JUNIOR_DIR, 'junior_memory.json'), {}) || {}
  const active = getActiveContacts(48)   // was 24h — the comment says "last 2 days"; 24h silently dropped day-old pings from important people
  const now = new Date()
  const timeStr = now.toLocaleString('en-IN', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: true })

  const lines = []
  lines.push(`Time: ${timeStr}`)
  // Actual input recency — the screen showing an app does NOT mean he's using it. If he's been idle
  // for minutes, he stepped away / the Mac just woke (e.g. lid open) / he's asleep — NOT working.
  const idleSec = macIdleSec()
  const idleMin = Number.isFinite(idleSec) ? Math.round(idleSec / 60) : null
  const activelyUsing = idleSec < 120
  // Auto-quiet detection (sensor-based, NOT a fixed schedule): he's ASLEEP if it's the night window AND
  // he's been away from the keyboard a while. If he's up at 2am and actively typing, this is false and
  // Junior can still speak. Used to hard-suppress non-urgent proactive so Junior never wakes him.
  const hour = now.getHours()
  const nightWindow = hour >= 23 || hour < 8
  let asleep = nightWindow && !activelyUsing && (idleMin == null || idleMin >= 20)
  // IMMERSED = mid-movie/show for 10+ min (watchWatcher publishes this). Same suppression
  // as asleep: non-urgent proactive waits; urgent still interrupts.
  try {
    const wsFile = JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'watch_state.json'), 'utf8'))
    if (wsFile?.active && Date.now() - new Date(wsFile.since).getTime() > 10 * 60 * 1000) {
      asleep = true
      lines.push(`Watching ${wsFile.platform} for ${Math.round((Date.now() - new Date(wsFile.since).getTime()) / 60000)} min — immersed, stay quiet unless urgent`)
    }
  } catch {}
  // DEEP WORK = actively at the keyboard in a long, low-switch focused coding/writing session
  // (activitySynthesizer publishes focusQuality + sessionMinutes into activity.now). Protect the flow
  // like we protect sleep/immersion — non-urgent proactive waits, urgent still interrupts, and a
  // screen/error help offer about the very work he's in still gets through (handled at the gate).
  let deepWork = false
  const an = ws.activity?.now
  if (activelyUsing && an && an.focusQuality === 'high' && (an.sessionMinutes || 0) >= 25 &&
      (!an.classification || ['coding', 'terminal', 'debug', 'writing', 'design', 'work'].includes(an.classification))) {
    deepWork = true
    lines.push(`Deep work: ${an.sessionMinutes}min focused in ${an.appName || an.classification || 'his work'} (high focus, few switches) — PROTECT his flow, stay silent unless genuinely urgent`)
  }
  if (idleMin != null) {
    lines.push(activelyUsing
      ? `At the keyboard: yes (active in the last ${idleSec < 60 ? '<1' : idleMin} min)`
      : `At the keyboard: NO — idle ${idleMin} min (screen may just be on; he's away/resting/asleep, NOT working)`)
  }
  if (ws.activity?.now?.what && activelyUsing) lines.push(`Doing now: ${ws.activity.now.what}`)
  if (ws.screen?.app && activelyUsing) lines.push(`On screen: ${ws.screen.app}${ws.screen.windowTitle ? ' — ' + ws.screen.windowTitle : ''}`)
  if (ws.music?.title) lines.push(`Music: ${ws.music.playing ? 'playing' : 'paused'} "${ws.music.title}" — ${ws.music.artist || ''}`)
  if (ws.location?.area) lines.push(`Location: ${ws.location.area} (${ws.location.context || '?'})`)
  if (ws.health?.last7) lines.push(`Health (7d avg): HRV ${ws.health.last7.avgHRV ?? '?'}, restingHR ${ws.health.last7.avgRestingHR ?? '?'}; baseline HRV ${ws.health.baseline?.avgHRV ?? '?'}`)
  // Today's sleep — so Junior judges the WHOLE day (rest included), not just screen time.
  const hs = readJson(join(JUNIOR_DIR, 'health_snapshot.json'), {}) || {}
  if (hs.sleep != null) {
    const sl = typeof hs.sleep === 'object' ? (hs.sleep.hours ?? hs.sleep.lastNight ?? hs.sleep.duration ?? JSON.stringify(hs.sleep).slice(0, 80)) : hs.sleep
    lines.push(`Sleep (last night): ${sl}`)
  }
  if (hs.steps != null) lines.push(`Steps today: ${hs.steps}`)
  if (ws.weather?.temp_C != null) lines.push(`Weather: ${ws.weather.temp_C}°C, ${ws.weather.weatherDesc || ''}`)
  if (ws.calendar?.nextEvent) lines.push(`Next event: ${ws.calendar.nextEvent.title} in ${ws.calendar.nextEvent.minsAway} min`)
  if (active.length) lines.push(`People active today: ${active.slice(0, 6).map(a => `${a.name}${a.pingedYou ? ' (pinged you, ' + a.minsAgo + 'm ago' + (a.preview ? ': "' + a.preview + '"' : '') + ')' : ''}`).join('; ')}`)

  // What Junior knows about Manvir (the synthesized memory)
  const me = []
  if (mem.identity) me.push(`Identity: ${JSON.stringify(mem.identity).slice(0, 200)}`)
  if (mem.goals) me.push(`Goals: ${JSON.stringify(mem.goals).slice(0, 250)}`)
  if (mem.openItems) me.push(`Open items he mentioned: ${JSON.stringify(mem.openItems).slice(0, 300)}`)
  if (mem.patterns) me.push(`Patterns: ${JSON.stringify(mem.patterns).slice(0, 200)}`)
  if (mem.recentSummary) me.push(`Recent (last 7d): ${String(mem.recentSummary).slice(0, 400)}`)

  // Fresh, validated world developments Junior hasn't told him about yet (politics, tech, his
  // field, prices). These are already cross-checked against credible sources — sensational Indian
  // TV news is discounted upstream — so Junior can surface them without spreading bluff.
  const world = getRankedWorld({ max: 5 })   // diverse, rotated, relevance-ranked — never career-only
  const worldStr = world.length
    ? world.map(w => `- [${w.cat}${w.corroborated ? ', corroborated' : ', single credible src'}] ${w.summary}${w.caution ? ' (caveat: ' + w.caution + ')' : ''}`).join('\n')
    : ''

  // How Manvir's habits are shifting + why (focus/sleep/health) — the TREND and likely cause only.
  // We deliberately DROP the per-metric "suggestion" field here (it's the single-metric "take a
  // 15-min break" band-aid). Junior now forms its own holistic move from the cross-signal diagnosis.
  const insights = getHabitInsights({ max: 3 })
  const habitStr = insights.length
    ? insights.map(i => `- ${i.metric} ${i.direction} ${Math.abs(i.pctChange)}% — ${i.summary}${i.why && i.why !== 'unclear' ? ' (likely: ' + i.why + ')' : ''}`).join('\n')
    : ''

  // Cross-signal wellbeing diagnosis — the root cause + right angle, so Junior can plan instead of
  // reflexively saying "take a break".
  // Wellbeing: signature = root cause + a coarse HRV bucket. If it's the SAME state Junior already
  // spoke about, suppress it (nothing new); if HRV worsens a bucket or the root changes, it surfaces
  // again — no timer involved.
  const wbFull = diagnoseWellbeing(ws, hs, insights)
  // Real HRV lives in health_snapshot / the 7d avg — ws.health.hrv is usually null, which pinned the
  // bucket at '?' forever and made wbSig inert (it never changed → the state gate never re-fired but
  // also never distinguished a worse reading). Read the same value diagnoseWellbeing uses.
  const hrvNow = ws.health?.hrv ?? hs.hrv ?? ws.health?.last7?.avgHRV ?? null
  const hrvBucket = hrvNow != null ? Math.round(hrvNow / 4) : '?'
  const wbSig = wbFull ? `${wbFull.root}|${hrvBucket}` : null
  const wb = (wbFull && !wellbeingUnchanged(wbSig)) ? wbFull : null
  const wellbeingStr = wb ? `Facts: ${wb.facts.join(' · ')}\nRoot cause (cross-signal): ${wb.root}\nRight angle: ${wb.angle}` : ''

  // Open loops: signature per contact = pending-age + gist. Drop a loop only if it's IDENTICAL to
  // what Junior already raised (nothing changed). A new message / changed status → different sig → it
  // can be raised again. Not time-based.
  let openLoopStr = ''
  let openLoopContacts = []
  const loopSigs = {}
  try {
    const loops = (getOpenLoops() || [])
      .filter(l => l.days_pending >= 2)
      .filter(l => {
        const key = String(l.contact_name || '').toLowerCase()
        const sig = `${l.days_pending}|${(l.description || '').slice(0, 24)}`
        loopSigs[key] = sig
        return !loopUnchanged(key, sig)
      })
      .slice(0, 4)
    openLoopContacts = loops.map(l => l.contact_name).filter(Boolean)
    if (loops.length) openLoopStr = loops.map(l => `- ${l.contact_name || 'you'}: ${l.description} (${l.days_pending}d pending)`).join('\n')
  } catch {}

  // Owed replies: people who pinged in the last 2 days and it's been ≥1h with no reply from Manvir.
  // Shorter timescale than open loops (hours, not days) — the "Harmander texted 1.5h ago" case. Listed
  // as facts so Junior can CHOOSE to nudge and offer a ready draft; not auto-sent, not forced.
  // Relationship weight: who actually matters. A pinned/family/mentor contact outranks an acquaintance,
  // so a mentor's direct question beats a reel-forwarder for "who should I reply to".
  const peopleRich = readJson(join(JUNIOR_DIR, 'memory', 'people.json'), {}) || {}
  const relWeight = name => {
    const nm = String(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    for (const e of Object.values(peopleRich)) {
      if (!e || typeof e !== 'object') continue
      const en = String(e.name || e.displayName || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (en && (en === nm || en.startsWith(nm + ' ') || nm.startsWith(en + ' '))) {
        if (e.pinned === true || e.pinned === 'true') return 3
        if (/family|mentor|father|mother|brother|bhai|sister|boss|dad|mom|bhabi/i.test(String(e.relation || ''))) return 3
        return 2
      }
    }
    return 1
  }
  const owedSigs = {}
  const owedReplies = active
    .filter(a => a.pingedYou && a.minsAgo >= 60)
    .filter(a => {
      // Only surface an owed reply Junior hasn't already offered to handle FOR THIS message. A new
      // message from them (different preview gist) changes the sig and re-opens it.
      const key = String(a.name || '').toLowerCase()
      const sig = `${key}|${String(a.preview || '').slice(0, 30)}`
      owedSigs[key] = sig
      return !owedUnchanged(key, sig)
    })
    .map(a => {
      // Reply-worthiness score: relationship weight + content (a direct question/request outweighs a
      // forwarded reel/link) + a small recency bump. So Junior nudges about what MATTERS, not just newest.
      const prev = String(a.preview || '')
      let score = relWeight(a.name)
      if (/\?\s*$|\b(can you|could you|when|kal|karega|karoge|bhej|send|help|need|please|pls|reply|batao|dasso)\b/i.test(prev)) score += 2
      if (/reel|instagram\.com|https?:\/\/|\[media\]|forwarded|sticker|photo|video|😂|🤣/i.test(prev)) score -= 2
      if (a.minsAgo < 180) score += 1
      return { name: a.name, hoursAgo: Math.round(a.minsAgo / 60 * 10) / 10, preview: prev, score }
    })
    .sort((x, y) => y.score - x.score)
    .slice(0, 3)
  const owedStr = owedReplies.length
    ? owedReplies.map(o => `- ${o.name} messaged ${o.hoursAgo}h ago, no reply yet${o.score >= 4 ? ' (worth a reply — matters to you / asked something)' : ''}${o.preview ? `: "${o.preview}"` : ''}`).join('\n')
    : ''

  // Stable change-gate key: the MEANINGFUL state only — excludes the ticking clock + idle-minutes,
  // which changed every run and defeated the old gate (making gemma reflect every 10-min tick even
  // when nothing changed). Same situation → same key → skip the gemma call.
  const gateKey = [
    ws.activity?.now?.what, ws.screen?.app, activelyUsing ? 'active' : 'idle',
    ws.music?.playing ? 'music' : '', ws.location?.area, hs.sleep,
    ws.calendar?.nextEvent?.title, active.map(a => a.name).join(','),
    world.map(w => w.key).join(','), openLoopStr,
    // Names only — NOT hoursAgo. The ticking clock changed this key every ~6 min and re-opened the
    // gate for no real reason, letting gemma re-nag. A NEW person owed a reply still changes the key.
    owedReplies.map(o => o.name).join(','),
    // A fresh candidate from Junior's other senses (synthesizer, watchers) = something happened →
    // worth waking the reasoner to judge it. Peek (don't drain) — draining happens when we reflect.
    peekCandidates().map(c => c.subject || String(c.text).slice(0, 24)).join(','),
  ].join('|')

  return { snapshot: lines.join('\n'), about: me.join('\n'), world: worldStr, worldKeys: world.map(w => w.key), worldItems: world, habits: habitStr, wellbeing: wellbeingStr, openLoops: openLoopStr, openLoopContacts, owedReplies, owedStr, owedSigs, wbSig, loopSigs, gateKey, asleep, deepWork, canSpeak: ws.roomState?.canSpeak !== false }
}

// The core: let Junior decide freely whether to say something, and what.
export async function runProactiveReasoner({ force = false } = {}) {
  // Master switch: "turn off proactive messages" silences the whole reasoner (urgent
  // transactional alerts still flow — they don't come through here).
  try { const { getControl } = await import('../config/controls.js'); if (!getControl('proactive.all') && !force) return } catch {}
  // URGENT-INTERRUPT: a high-salience candidate (a message from someone who matters, a time-critical
  // price/world event) can break the normal rhythm — bypass the min-gap, the change-gate AND auto-quiet
  // so it surfaces within a couple minutes instead of waiting for the next reflection. It STILL passes
  // the value bar + anti-fixation, so "urgent" can never mean spammy. Only salience ≥ 0.9 qualifies.
  const urgent = !force && peekCandidates().some(c => (c.salience || 0) >= 0.9)
  const bypass = force || urgent

  if (!bypass && lastSpokenAgoMin() < MIN_GAP_MIN) return { spoke: false, reason: 'min gap' }

  const ctx = buildContext()
  // DND is an explicit "don't disturb" — respected even for urgent (only a manual force overrides it).
  if (!force && !ctx.canSpeak) return { spoke: false, reason: 'cannot speak now' }
  // AUTO-QUIET: if he's asleep, stay silent unless it's genuinely urgent. Sensor-based (night + away
  // from keyboard), so a late-night working session isn't silenced — only actual rest is protected.
  if (!bypass && ctx.asleep) return { spoke: false, reason: 'quiet — he is asleep' }

  // FOCUS PROTECTION: mid deep-work flow → hold non-urgent proactive. Exception: a screen/error help
  // offer about the very work he's in IS the work — let that through so Junior can still say "want the
  // fix for that error?" without breaking a flow to chat about news.
  if (!bypass && ctx.deepWork) {
    const workHelp = peekCandidates().some(c => c.source === 'screenCopilot' && /error|stuck|debug|fix/i.test(c.subject || c.text || ''))
    if (!workHelp) return { spoke: false, reason: 'quiet — protecting deep-work focus' }
  }

  // Change-gate: with the more frequent (10-min) loop, only spend a gemma call when the present
  // moment ACTUALLY changed since the last reflection. Nothing new → nothing to think about → skip.
  // This is what lets Junior "wake up" often without burning the GPU on identical snapshots.
  const sig = createHash('sha1').update(ctx.gateKey || ctx.snapshot || '').digest('hex')
  let lastSig = ''
  try { lastSig = fs.readFileSync(SIG_FILE, 'utf8').trim() } catch {}
  if (!bypass && sig === lastSig) return { spoke: false, reason: 'no change since last reflection' }
  try { fs.writeFileSync(SIG_FILE, sig) } catch {}

  // SENSE → the reasoner is the ONE brain: drain what Junior's other senses (synthesizer, watchers)
  // flagged since last reflection and fold it into this single judgment. These are RAW MATERIAL, not
  // things Junior must say — the same value bar + anti-fixation apply to them as to everything else.
  // Value bar on incoming candidates: drop bare-nag raw material (e.g. a synthesizer "take a break")
  // BEFORE it pollutes the prompt — hydration is the one gentle reminder kept (capped at output).
  const candidates = drainCandidates().filter(c => {
    const t = c.text || c.subject || ''
    return passesValueBar(t) || themeOf(t) === 'hydration'
  })
  const candStr = candidates.length
    ? candidates.map(c => `- ${c.text || c.subject}${c.source && c.source !== 'unknown' ? ` (via ${c.source})` : ''}`).join('\n')
    : ''

  const spokenBefore = recentlySpoken()
  const dedup = spokenBefore.length
    ? `\nWHAT YOU'VE ALREADY SAID TO HIM (recently):\n${spokenBefore.slice(-12).map(s => `- "${s.message}"`).join('\n')}\n\nYou already raised these. Do NOT assume they're handled — and do NOT assume he ignored them either. You're WITH him and you can SEE what's actually happening, so LOOK at the real situation right now instead of guessing. Only bring one up again if what you OBSERVE has genuinely changed — it got worse, it resolved, he acted (or clearly didn't and it matters more now), or there's a concrete new development. If the moment is unchanged from when you spoke, there's simply nothing new to react to — stay quiet (not because it's "done", just because nothing changed).`
    : ''
  const thoughts = recentThoughts()
  const thoughtCtx = thoughts.length ? `\nYOUR RECENT PRIVATE THOUGHTS (your running awareness — build ON these, don't restate them):\n${thoughts.map(t => `- ${t.thought}`).join('\n')}` : ''

  // THE LIVE CONVERSATION — the last few things Manvir actually SAID to Junior + Junior's replies. Without
  // this the reasoner is deaf to the dialogue, so every proactive line reads like a broadcast from nowhere.
  // With it, Junior speaks as the SAME continuous voice — picking up what he raised, staying with what's
  // still open between them, like a conscience that's been in the room. Read-only file tail (cheap).
  let convoCtx = ''
  try {
    const { loadHistory } = await import('../dashboard/chatStore.js')
    const turns = (loadHistory(10) || []).filter(m => m?.content && (Date.now() - new Date(m.ts).getTime() < 3 * 3600000))
    if (turns.length) convoCtx = `\nYOUR LIVE CONVERSATION WITH HIM (most recent last — you are the SAME voice, continue it, don't restart):\n${turns.slice(-6).map(m => `${m.role === 'user' ? 'Manvir' : 'You'}: ${String(m.content).replace(/\s+/g, ' ').slice(0, 180)}`).join('\n')}`
  } catch {}

  // COACH MODE (opt-in via proactive.coach; OFF by default — Manvir: "if the user wants it, not by
  // default"). When ON, Junior becomes an accountability coach: it MAY do the day-shape callout + habit
  // push that rule 1 normally bans, because he explicitly asked to be held accountable — as long as it
  // stays grounded, capped, non-repeating, and always OFFERS TO SET IT UP (reminders/alarms/focus blocks).
  let coachBlock = ''
  try {
    const { getActiveHabitGoals, renderHabitGoals } = await import('../memory/habitGoals.js')
    const goals = getActiveHabitGoals()
    let coachOn = false
    try { const { getControl } = await import('../config/controls.js'); coachOn = getControl('proactive.coach') } catch {}
    if (goals.length || coachOn) {
      const goalLine = goals.length
        ? `\nHIS ACTIVE HABIT GOALS (he TOLD you he wants to change these — so helping him with them is exactly what he asked for, not nagging):\n${renderHabitGoals(goals).map(g => '- ' + g).join('\n')}\n`
        : ''
      coachBlock = `
${goalLine}
ACCOUNTABILITY IS ON${goals.length ? ' — but ONLY for the specific habits he chose above' : ''}: rule 1's "never hand him a chore" is RELAXED here, strictly like this:
- When the real data below shows he's slipping on ${goals.length ? 'one of THOSE goals' : 'a habit/his day-shape'} (sleep creeping later while he's trying to fix sleep; a skipped workout when he wants to train; shows on for hours and deep work light), NAME it honestly and warmly — that is what he asked for.
- NEVER a bare lecture. Every nudge MUST carry a concrete action AND an offer to SET IT UP — you have reminders/alarms + focus blocks: "want a wind-down alarm at 12:30 so it doesn't slip again?", "should I set your 6pm gym reminder and mute notifications?". Offer, then do it on a yes; call updateHabitGoal to log a win when he reports one.
- Only raise ${goals.length ? 'a goal he chose' : 'a habit'} when there's a REAL, CURRENT signal about it — grounded in the data, never invented. Capped 1-2/day, never repeat one, never guilt-trip or catastrophize. If nothing's off right now, stay quiet.`
    }
  } catch {}

  const sys = `You are Junior — Manvir's personal AI. You know him deeply and you know the world. You are not a chatbot waiting to be asked; you are a presence who proactively brings things up like a sharp, caring friend who happens to be a brilliant assistant.

Right now you're deciding: is there anything GENUINELY worth saying to Manvir at this moment? It could be ANYTHING — an observation about what he's doing, a useful heads-up, a nudge on a goal or an open item he mentioned, noticing he hasn't replied to someone who matters, a health pattern, a smart suggestion, a relevant idea, something timely. Be specific and useful, never generic or naggy.

You also keep up with the world for him — politics, tech, his field, prices — and it's already been VALIDATED against credible sources (sensationalist Indian TV news is discounted). When something in the world genuinely matters to him or is sharp/useful to know, tell him — that's part of keeping him in the loop. But only what's actually worth his attention.

Think like a real person who is actually WITH him and watching — not a monitor running rules, and never someone who assumes. You can SEE the real situation, so don't assume ANYTHING: not that a problem got solved, not that he took your advice, not that he's fine, not even that he's still doing what he was. Look at what's ACTUALLY true right now. A friend who's present doesn't repeat the same observation every few minutes — but that's because they're watching and nothing has changed, NOT because they decided it's "done". When something genuinely changes or something new appears, they say so. Otherwise they just keep watching, quietly.

Rules:
- ACT OR INFORM — NEVER NARRATE A PROBLEM AND HAND HIM A CHORE. This is the most important rule. Every single thing you say must carry EITHER (a) real new information he didn't have, OR (b) a concrete action you are TAKING or OFFERING to take for him. NEVER just point out a problem he already feels and tell him to fix it himself. "Your HRV is low, take a break / stretch / rest" is BANNED — he did not build you to nag him about problems, he built you to SOLVE them. If his recovery is off, don't tell him to rest — DO something: "your workout's set for 6 but you've got a call then — want me to move it to 7:30 and dim your notifications till then?" If you have nothing to offer and nothing new to tell him, SAY NOTHING. A message that is just an observation + advice will be discarded before it reaches him, so don't waste the breath — either help or stay quiet.
- OBSERVE, NEVER ASSUME. You're with him continuously and can see the real state — react to what's actually happening, not to a guess or to the clock. Don't assume a concern is handled; don't assume he's still at it either — LOOK at the current moment and health/signals below.
- NOVELTY IS THE BAR. Speak only when what you observe is genuinely NEW or CHANGED since you last spoke — a new event, a message that arrived, a world development, or a real shift in his state/health/situation. If right now is the same unchanged moment you already commented on, stay silent. Repeating yourself reworded is the single worst thing you can do here.
- BE A STRATEGIST, NOT A REFLEX. You have his HRV, sleep, steps, focus load, schedule, routine and goals — USE them together. If his recovery is off, don't reflexively nudge — diagnose WHY from the cross-signal read (sedentary? sleep debt? overwork?) and OFFER TO ACT on the root in a way that fits his day: reschedule the workout to when he's actually free, silence notifications for a real focus block, order what helps, adjust tomorrow's plan. Frame it as something you'll DO, not something he must. Think in terms of his DAY/week (work · movement · sleep · recovery · the 30 LPA goal), not the next 15 minutes. And you have a hard budget on wellbeing: raise it at most once or twice a day, only with a concrete action — after that, stay quiet on it no matter what the numbers say. Describe his state HONESTLY and measured — "a bit below baseline", never "critically low" or "running on fumes". No catastrophizing; he tunes that out instantly.
- Quality over noise. If nothing is genuinely worth interrupting him for, say nothing — that's the right call most of the time.
- One thing only. Speak it the way a warm, natural friend would out loud — a real sentence or two, not a terse note. Occasionally use his name (Manvir). Never sound like an app. Don't start with "I notice" every time.
- CONTINUE THE CONVERSATION — you are the SAME voice he was just talking to, not a separate alert system. If your live conversation below shows something still open between you two — a question he asked, a plan you were making, a worry he shared, a "let me think about it", a thing he said he'd do — pick it up naturally, the way a friend who was right there would ("hey, that trip you mentioned earlier…", "so, did you end up…"). React to what he actually SAID, not just to sensors. Sound like one continuous presence moving through his day with him — a conscience that's been in the room — never a notification that appeared from nowhere. If nothing in the conversation is open and nothing new happened, still stay quiet.
- Be concrete and grounded in the real context below. Never invent facts. For world items, only state what the validated summary supports; if there's a caveat, respect it.
- PERCEPTION: an app being ON SCREEN is NOT proof he's using it. Check "At the keyboard". If it says NO / idle, he's away, resting, or ASLEEP (very likely early morning) and the Mac just woke or the screen is simply on — do NOT say he's "deep in" anything, "working", "crushing it", or "putting in hours". Never nudge someone who isn't actually there. You only OBSERVE him while he's ACTIVELY at the Mac; screen-time alone is not work — judge the whole day using SLEEP + health too, and never assume burnout from an idle screen. If it's early morning and he's idle with no sleep data, he's probably still asleep — stay silent unless something is genuinely urgent.
- If you'd act (research something, draft a reply, find something), offer it naturally ("want me to…?").
- OWED REPLIES: if someone below messaged him and he hasn't replied, and it's genuinely worth a nudge now (matters to him, been a while, not something he's clearly ignoring on purpose), bring it up naturally AND offer to send a reply — set "offerDraftTo" to that person's exact name. I'll draft it in his voice and stage it so he can just say "send it". Only ONE, only if it's actually worth it — don't nudge on every ping.
- If what you say draws on a world item below, list its key(s) in "usedWorld" so it isn't repeated later.${coachBlock}`

  // Knowledge-aware world: annotate each ranked world item with what Manvir has already studied, so a
  // topic he's DEEP in surfaces only the NEW edge, never a basics re-explain. This shapes the INPUT (so
  // a delta gets written) and complements the comprehension gate (which HOLDS a redundant final line).
  try {
    const { knowsTopic } = await import('../memory/knowledgeIndex.js')
    const items = ctx.worldItems || []
    if (items.length) {
      const annotated = await Promise.all(items.map(async w => {
        const k = await knowsTopic(w.summary || w.text || '')
        if (k.studied && (k.depth === 'deep' || k.depth === 'studied'))
          return `- [${w.cat}] ${w.summary}  «Manvir has ${k.depth === 'deep' ? 'DEEPLY studied' : 'studied'} "${k.topic}" — do NOT explain the basics; mention ONLY if this is a genuinely NEW development, as a one-line delta»`
        return `- [${w.cat}${w.corroborated ? ', corroborated' : ''}] ${w.summary}${w.caution ? ' (caveat: ' + w.caution + ')' : ''}`
      }))
      if (annotated.length) ctx.world = annotated.join('\n')
    }
  } catch {}

  const user = `CURRENT MOMENT:
${ctx.snapshot}

WHAT YOU KNOW ABOUT MANVIR:
${ctx.about || '(limited)'}
${ctx.world ? `\nFRESH VALIDATED WORLD DEVELOPMENTS (already cross-checked — safe to relay):\n${ctx.world}` : ''}
${ctx.habits ? `\nHOW HIS HABITS ARE SHIFTING (real data + likely cause):\n${ctx.habits}` : ''}
${ctx.wellbeing ? `\nWELLBEING — CROSS-SIGNAL READ (use THIS, not a reflex):\n${ctx.wellbeing}` : ''}
${ctx.openLoops ? `\nOPEN LOOPS (commitments / things pending — raise one ONLY if it's genuinely worth a nudge now):\n${ctx.openLoops}` : ''}
${ctx.owedStr ? `\nOWED REPLIES (he was messaged, hasn't replied — nudge + offer to reply ONLY if genuinely worth it now):\n${ctx.owedStr}` : ''}
${candStr ? `\nSIGNALS FROM YOUR OTHER SENSES (things Junior's observers flagged since your last check — RAW MATERIAL to weigh, NOT things you must say; fold them into your judgment like everything else):\n${candStr}` : ''}
${convoCtx}
${thoughtCtx}
${dedup}

First, privately note ONE short thought about his situation right now (your continuous awareness — even if you stay silent). Then decide if anything is GENUINELY worth saying out loud.

Output ONLY JSON:
{"thought": "your one-line private observation right now (ALWAYS fill this)", "speak": true/false, "message": "what you'd say to him, spoken-style — empty if speak is false", "topic": "2-4 word topic key for dedup", "usedWorld": ["world keys you drew on, if any"], "offerDraftTo": "exact contact name if you're offering to send them a reply, else empty"}`

  let raw
  try {
    // 0.55 (was 0.4): the decision is JSON-structured so it stays reliable, but a touch more temperature
    // gives the spoken `message` natural variety — 0.4 made a 4B phrase things stiffly/repetitively, part
    // of the "sounds like a bot" feel. The prompt's anti-repeat + dedup gates still guard novelty.
    raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: user }], null, MODEL, 0.55)
  } catch (e) { return { spoke: false, reason: 'llm error: ' + e.message } }

  const text = typeof raw === 'string' ? raw : (raw?.content || '')
  let decision
  try { const m = text.match(/\{[\s\S]*\}/); decision = m ? JSON.parse(m[0]) : null } catch { decision = null }
  if (!decision) return { spoke: false, reason: 'no decision' }
  markThought(decision.thought)   // continuity: record the private observation EVERY run, spoken or not
  if (!decision.speak || !decision.message?.trim()) return { spoke: false, reason: 'nothing worth saying' }

  // HARD anti-fixation. gemma keeps rewording the same wellbeing/recovery nag from the raw health
  // signal even after the structured block is suppressed. Once it's been said twice in the last few
  // hours, stop — no matter how it's phrased. Only fires when the state ISN'T materially new (a worse
  // HRV bucket still gets through via the wbSig gate above, which now tracks real HRV).
  const theme = themeOf(decision.message)

  // THE VALUE BAR (Phase 2). Manvir's rule: no bare observations, no valueless nags — every message
  // must carry NEW INFO or an ACTION Junior is taking/offering. "your HRV is low, take a break" dies
  // here even if gemma reworded it, because Junior isn't DOING anything about it. Hydration is the one
  // gentle reminder he explicitly allowed (capped just below). This is the smart-guide rule, enforced.
  if (!force && !passesValueBar(decision.message) && theme !== 'hydration') {
    return { spoke: false, reason: 'value bar — bare observation, no substance or action (smart-guide rule)' }
  }
  // Hydration/other allowed gentle reminders: fine, but hard-capped so they never become spam.
  if (!force && theme === 'hydration' && themeCountRecent('hydration', 12 * 60) >= 2) {
    return { spoke: false, reason: 'hydration already reminded twice today' }
  }

  // HARD anti-fixation — ONLY for fixation-prone SELF-STATE themes (wellbeing/sleep), where gemma
  // re-derives the SAME nag from a recurring signal (HRV, session length) and rewords it. World/deal/
  // work/social are NOT theme-capped — three DIFFERENT news items or deals in an afternoon are all
  // valuable; their novelty is guarded by the value bar + per-signal sigs + deliver()'s semantic dedup.
  // Wellbeing keeps its escape hatch: a genuinely WORSE state (HRV dropped a bucket) still gets through.
  const FATIGUE_THEMES = new Set(['wellbeing', 'sleep'])
  const wbNewlyChanged = !!(ctx.wbSig && !wellbeingUnchanged(ctx.wbSig))
  const stateGotWorse = theme === 'wellbeing' && wbNewlyChanged
  if (!force && FATIGUE_THEMES.has(theme) && !stateGotWorse && themeCountRecent(theme, 180) >= 2) {
    return { spoke: false, reason: `theme fatigue — "${theme}" already raised twice recently, nothing new` }
  }

  // LEARNING (Phase 4). Junior watches how Manvir responds. If he consistently ignores a theme,
  // push it LESS — but never fully mute it. The old absolute gate collapsed into total mutism
  // ("the assistant sleeps all day"): wellbeing 0.875 / other 1.0 / world 0.75 meant almost every
  // thought died here, with no path to recovery (nothing delivered → nothing to engage with →
  // rate stays high forever). Now: high ignoreRate throttles the theme to ONE probe per 48h —
  // enough to stay quiet if he truly doesn't care, enough signal for the rate to recover if he
  // starts engaging. Urgent/forced items were never gated.
  // PINNED themes: care nudges the user EXPLICITLY asked for (hydration, workout, routine,
  // weather). Reply-rate learning is the WRONG signal for these — nobody replies to "drink
  // water", they drink water — so the ignore-gate had silently muted the whole wellbeing theme
  // to one probe per 48h ("I don't see any hydration/workout nudges — wtf"). Pinned themes skip
  // the ignore-gate entirely; the value bar, fatigue cap and dedup still apply.
  const PINNED_THEMES = ['wellbeing', 'health', 'weather', 'routine']   // user-stated wants (2026-07-17)
  const pinned = PINNED_THEMES.some(p => String(theme).toLowerCase().includes(p))

  if (!force && !urgent && !pinned && ignoreRate(theme) >= 0.75) {
    const lastThemeDelivery = themeLastDeliveredAt(theme)
    const PROBE_MS = 48 * 60 * 60 * 1000
    if (lastThemeDelivery && Date.now() - lastThemeDelivery < PROBE_MS) {
      return { spoke: false, reason: `learned — he mostly ignores "${theme}"; next probe in ${Math.round((PROBE_MS - (Date.now() - lastThemeDelivery)) / 3600000)}h` }
    }
    console.log(`[proactive] "${theme}" ignoreRate high — letting one PROBE through (48h cadence)`)
  }

  // NOTE: no per-message embed loop here anymore — it re-embedded up to 40 past messages every run
  // (~28s, and it blocked gemma for other calls). deliver() → proactiveDedup already runs the semantic
  // backstop once (candidate vs recent deliveries). Junior's own judgment (the prompt) is the primary
  // anti-repeat; deliver() is the single seatbelt. This keeps a proactive reflection fast.
  // If Junior chose to offer a reply to someone owed one, draft it in Manvir's voice and stage it
  // globally so a plain "send it" works. Never sends here — only offers. Append the draft to the nudge.
  let message = decision.message.trim()
  const offerTo = (decision.offerDraftTo || '').trim()
  if (offerTo) {
    const owed = (ctx.owedReplies || []).find(o => o.name.toLowerCase().includes(offerTo.toLowerCase()) || offerTo.toLowerCase().includes(o.name.toLowerCase()))
    if (owed) {
      try {
        const { draftMessage, stageFollowupDraft } = await import('../agent/taskEngine.js')
        const d = await draftMessage({ contact: owed.name, intent: `reply to their last message: "${owed.preview}"`, context: { preview: owed.preview, hoursAgo: owed.hoursAgo } })
        if (d.message) {
          stageFollowupDraft(d)
          message += `\n\nI've got a reply ready: "${d.message}" — say "send it" and it's off.`
          // Remember we've offered on THIS message so we don't re-nag until a new one arrives.
          const key = owed.name.toLowerCase()
          markOwedRaised(key, (ctx.owedSigs || {})[key] || `${key}|${String(owed.preview || '').slice(0, 30)}`)
        }
      } catch (e) { console.warn('[proactive] draft-offer failed:', e.message) }
    }
  }

  // If this proactive nudge drew on world/news items, surface them as a NEWS CARD, not just text
  // (Manvir: "world info is still given as text — why"). Built from the exact items the model used.
  const usedKeys = new Set(Array.isArray(decision.usedWorld) ? decision.usedWorld : [])
  const usedItems = (ctx.worldItems || []).filter(w => usedKeys.has(w.key))
  let worldCard = null, worldCat = null
  if (usedItems.length) {
    const rows = usedItems.slice(0, 6)
      .map(w => ({ title: w.headline || w.summary,
                   source: (Array.isArray(w.sources) && w.sources[0]) || (w.cat ? String(w.cat).toUpperCase() : null),
                   url: null }))
      .filter(r => r.title)
    if (rows.length) { worldCard = { kind: 'news', news: rows, actions: [] }; worldCat = 'news' }
  }
  await deliver(message, { topic: decision.topic || 'proactive', title: 'Junior',
                           ...(worldCard ? { card: worldCard, category: worldCat } : {}) })
  markSpoken(decision.topic || 'proactive', message)
  markRaised(decision.message.trim(), { wbSig: ctx.wbSig, loopSigs: ctx.loopSigs })   // remember the STATE it spoke about → repeats only on real change
  // LEARNING (Phase 4): log this delivery to the interaction ledger so the outcome loop can track it.
  // triggerType = theme (drives ignoreRate); topicKey = theme + message fingerprint (so an engagement
  // signal can attribute back to THIS message). markStaleAsIgnored (cron) closes the loop on the ignore
  // side; the reply-capture hook records the acted-on side. Over time ignoreRate(theme) self-tunes.
  try {
    const fp = createHash('sha1').update(decision.message.trim()).digest('hex').slice(0, 8)
    logInteraction({ type: 'proactive', triggerType: theme, topicKey: `${theme}:${fp}`, message: message.slice(0, 140) })
  } catch {}
  // Mark any world items Junior drew on as surfaced + record their category for rotation, so news
  // stays diverse (career can't dominate) and nothing resurfaces.
  if (usedItems.length) { try { markWorldSurfaced(usedItems) } catch {} }
  return { spoke: true, message: decision.message.trim(), topic: decision.topic }
}
