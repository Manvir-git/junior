// Task Execution Engine — the "acting" spine. Turns a request into completed, verified steps:
//   understand → decompose (LLM, focused) → execute each step via a tool registry → verify → summarize.
// The orchestration is deterministic (this file); the model only does the language step (decompose).
// Reusable: each task TYPE supplies its own decompose prompt + tool registry. First type: life/scheduling.

import fs from 'fs'
import { callLLM } from './callLLM.js'
import { MODELS, FILES } from '../constants.js'
import { createReminder } from '../tools/reminders.js'

// ── Generic spine ────────────────────────────────────────────────────────────
// tools: { toolName: async (args) => output }  — each step names a tool + args.
// A step is verified simply by "the tool ran without throwing" (tools return a truthy result string).
export async function runTask({ request, context = '', tools, decomposePrompt }) {
  const steps = await decomposeSteps(request, context, decomposePrompt)
  if (!steps.length) return { steps: [], results: [], done: false, reply: "I couldn't turn that into concrete steps." }

  const results = []
  for (const step of steps) {
    const fn = tools[step.tool]
    if (!fn) { results.push({ step, ok: false, output: `no such tool: ${step.tool}` }); continue }
    try {
      const output = await fn(step.args || {})
      results.push({ step, ok: true, output: String(output) })
    } catch (e) {
      results.push({ step, ok: false, output: e.message })
      if (step.critical) break   // a critical failure stops the chain; others continue independently
    }
  }

  const done = results.length > 0 && results.every(r => r.ok)
  const lines = results.map(r => `${r.ok ? '✓' : '✗'} ${r.output}`)
  return { steps, results, done, reply: lines.join('\n') }
}

// The one LLM call: decompose the request into concrete { tool, args } steps.
async function decomposeSteps(request, context, promptBuilder) {
  try {
    const sys = promptBuilder(context)
    const raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: request }], null, MODELS.GEMMA, 0.2)
    const text = typeof raw === 'string' ? raw : (raw?.content || '')
    const m = text.match(/\{[\s\S]*\}/)
    const obj = m ? JSON.parse(m[0]) : {}
    return Array.isArray(obj.steps) ? obj.steps.filter(s => s && s.tool) : []
  } catch { return [] }
}

// ── Task type #1: life / scheduling ──────────────────────────────────────────
// Turns a plan ("workout at 6:30, wind down by 11") — or the strategist's own suggestion — into real
// reminders. Relative times are resolved deterministically against "now" in the prompt.
export async function runScheduleTask(request, { now = new Date() } = {}) {
  const fmt   = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
  const today = fmt.format(now)                                   // YYYY-MM-DD in IST
  const hhmm  = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(now)

  const tools = {
    createReminder: (args) => {
      if (!args?.title || !args?.time) throw new Error(`incomplete schedule item: ${JSON.stringify(args)}`)
      return createReminder({ title: args.title, date: args.date || today, time: args.time })
    },
  }

  const decomposePrompt = () => `You convert a plan or request into concrete SCHEDULED reminders.
For each distinct thing to schedule, emit one step: tool "createReminder", args { "title": short label, "time": 24h "HH:MM", "date": "YYYY-MM-DD" }.
Resolve relative times against NOW — today is ${today}, current time ${hhmm} (IST). "now/soon" = a few minutes from now; "tonight/later/this evening" = today; "tomorrow" = the next day; a bare time in the past today = tomorrow.
Only include items that have (or clearly imply) a specific time. Keep titles short and action-oriented ("Workout", "Wind down", "Call mom").
Output ONLY JSON: {"steps":[{"tool":"createReminder","args":{"title":"Workout","time":"18:30","date":"${today}"}}]}`

  return runTask({ request, tools, decomposePrompt })
}

// ── Task type #1b: routine GENERATION ────────────────────────────────────────
// The difference from runScheduleTask: the user does NOT give times. Junior DESIGNS a personalised
// daily routine (workout / walk / sleep / etc.) grounded in Manvir's real patterns — his wake time,
// most-common workout, recent step deficit, peak-focus hours — then schedules it and SAVES it so it
// recurs every day (materialised each morning by the scheduler). This is "make me a schedule".

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }

// Holistic grounding — Junior weighs EVERYTHING it knows: sleep, work, projects, health/energy,
// weather, today's fixed calendar events, free time & breaks, location. Returns labelled sections
// so the planner can reason about trade-offs, not just fill a template.
function routineContext() {
  const bm = readJson(FILES.BEHAVIORAL_MODEL) ?? {}
  const ws = readJson(FILES.WORLD_STATE) ?? {}
  const s = bm.sleep ?? {}, w = bm.work ?? {}, h = bm.health ?? {}
  const l7 = ws.health?.last7 ?? {}, liveH = ws.health ?? {}, wx = ws.weather ?? {}
  const cal = ws.calendar ?? {}, act = ws.activity ?? {}, loc = ws.location ?? {}

  const sec = []

  // Sleep
  const sleep = []
  if (s.typicalWakeTime)  sleep.push(`wakes ~${s.typicalWakeTime}`)
  if (s.typicalSleepTime) sleep.push(`sleeps ~${s.typicalSleepTime}`)
  if (l7.avgSleep != null) sleep.push(`last-7d avg sleep ${Math.round(l7.avgSleep)} min`)
  sec.push(`SLEEP: ${sleep.join(', ') || 'unknown — assume wake ~07:30, bed ~23:30'}`)

  // Work + projects + focus
  const work = []
  if (w.typicalStartTime) work.push(`usual work window ${w.typicalStartTime}–${w.typicalEndTime || '?'}`)
  if (Array.isArray(w.peakFocusHours) && w.peakFocusHours.length) work.push(`peak focus hours ${w.peakFocusHours.join('/')}h (protect these for deep work)`)
  if (w.avgSessionLengthMinutes) work.push(`avg deep-work session ${w.avgSessionLengthMinutes} min (so slot a break after ~one session)`)
  if (w.distractionPattern) work.push(`distraction pattern: ${w.distractionPattern}`)
  const project = w.currentProjectFocus || act.today?.mainTopic || act.now?.what
  if (project) work.push(`current project focus: ${project}`)
  if (act.today?.deepWorkMinutes != null) work.push(`deep work so far today ${act.today.deepWorkMinutes} min`)
  sec.push(`WORK/PROJECTS: ${work.join(', ') || 'unknown'}`)

  // Health / energy — drives intensity + whether to push a workout or a recovery day
  const health = []
  if (h.mostCommonWorkout)   health.push(`preferred exercise ${h.mostCommonWorkout}`)
  if (h.workoutFrequencyPerWeek != null) health.push(`typically ${h.workoutFrequencyPerWeek} workouts/wk`)
  if (l7.workoutDays != null) health.push(`workouts last 7d: ${l7.workoutDays}`)
  if (h.avgDailySteps != null) health.push(`avg steps ${h.avgDailySteps}`)
  if (l7.avgSteps != null)   health.push(`last-7d avg steps ${Math.round(l7.avgSteps)} (step deficit → real walk slot)`)
  if (liveH.hrv != null && liveH.baseline?.avgHRV != null)
    health.push(`HRV ${liveH.hrv} vs baseline ${liveH.baseline.avgHRV} (${liveH.hrv < liveH.baseline.avgHRV ? 'below → lighter day/recovery' : 'ok → normal intensity'})`)
  if (liveH.steps != null) health.push(`steps so far today ${liveH.steps}`)
  sec.push(`HEALTH/ENERGY: ${health.join(', ') || 'unknown'}`)

  // Weather — affects OUTDOOR timing (avoid rain/UV peak; move walks indoors if needed)
  if (wx.weatherDesc || wx.temp_C != null) {
    const bits = []
    if (wx.temp_C != null) bits.push(`${Math.round(wx.temp_C)}°C`)
    if (wx.weatherDesc) bits.push(wx.weatherDesc)
    if (wx.uvIndex != null) bits.push(`UV ${Math.round(wx.uvIndex)}`)
    if (wx.humidity != null) bits.push(`humidity ${wx.humidity}%`)
    sec.push(`WEATHER: ${bits.join(', ')} — adapt outdoor activities (rain/high-UV → move indoors or reschedule to a clearer slot)`)
  }

  // Today's fixed commitments — the routine must fit AROUND these, never on top of them
  const events = Array.isArray(cal.todayEvents) ? cal.todayEvents : []
  if (events.length) sec.push(`FIXED TODAY (schedule around, don't overlap): ${events.map(e => `${e.title}${e.minsAway != null ? ` (~${e.minsAway}m away)` : ''}`).join('; ')}`)
  else sec.push('FIXED TODAY: no calendar events — the day is open, so free time is plentiful')

  // Location context
  if (loc.context || loc.area) sec.push(`LOCATION: ${loc.area || '?'} (${loc.context || 'unknown'})`)

  return sec.join('\n')
}

export async function runRoutineTask(request, { now = new Date() } = {}) {
  const fmt   = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
  const today = fmt.format(now)
  const ctx   = routineContext()

  const wake = readJson(FILES.BEHAVIORAL_MODEL)?.sleep?.typicalWakeTime || '07:30'
  const sys = `You are Junior, designing a realistic DAILY routine for Manvir. Weigh EVERYTHING you know about him — don't fill a template.

WHAT YOU KNOW ABOUT HIM RIGHT NOW:
${ctx}

HOW TO REASON (use every section above):
- WORK/PROJECTS: reserve his PEAK-FOCUS hours for deep project work, protected and unbroken. Name the project if you know it.
- BREAKS & FREE TIME: after a long work block put a real break (~10–15 min) or a meal; leave genuine free/leisure time — a routine is not a cage. Use open calendar gaps as free time.
- FIXED TODAY: schedule strictly AROUND any fixed calendar events — never overlap them.
- HEALTH/ENERGY: if HRV is below baseline or sleep was short, make it a lighter/recovery day; if steps are low, add a real walk. Match his preferred exercise.
- WEATHER: adapt outdoor items — rain/thunderstorm or high UV → move a walk/workout indoors or to a clearer time.
- SLEEP: anchor a consistent wind-down and bedtime so sleep stays regular.

TIMELINE RULES:
- Day STARTS at his wake time (~${wake}); nothing before it. Morning items right after waking. Wind-down late evening (~22:00–23:00); bedtime is the LAST item (~23:00–00:00).
- Times must strictly increase and read like a sane day.
- 5 to 8 items covering: what he asked for + protected work block(s) + breaks/meals + movement + wind-down/sleep. Realistic, not minute-by-minute.
- 24h "HH:MM" times. Short action titles ("Morning walk", "Deep work: <project>", "Lunch break", "Workout", "Wind down", "Lights out").

Output ONLY JSON: {"routine":[{"title":"Morning walk","time":"07:45"},{"title":"Deep work: Junior","time":"21:00"},{"title":"Break","time":"22:00"},{"title":"Wind down","time":"23:00"},{"title":"Lights out","time":"23:45"}],"summary":"one friendly sentence explaining how it fits his day"}`

  let routine = [], summary = ''
  try {
    const raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: request }], null, MODELS.GEMMA, 0.4)
    const text = typeof raw === 'string' ? raw : (raw?.content || '')
    const m = text.match(/\{[\s\S]*\}/)
    const obj = m ? JSON.parse(m[0]) : {}
    routine = Array.isArray(obj.routine) ? obj.routine.filter(x => x?.title && /^\d{1,2}:\d{2}$/.test(x.time || '')) : []
    summary = obj.summary || ''
  } catch { /* fall through to empty */ }

  if (!routine.length) return { routine: [], done: false, reply: "I couldn't design a routine from that — tell me what you'd like it to cover (workouts, walks, sleep) and I'll build it." }

  // Persist so it recurs — the scheduler materialises this into reminders each morning.
  routine.sort((a, b) => a.time.localeCompare(b.time))
  try { fs.writeFileSync(FILES.DAILY_ROUTINE, JSON.stringify({ updatedAt: new Date().toISOString(), source: request, summary, routine }, null, 2)) } catch {}

  const created = materializeRoutine({ routine, date: today })
  const list = routine.map(r => `• ${r.time} — ${r.title}`).join('\n')
  return { routine, done: created.ok === routine.length, reply: `${summary ? summary + '\n\n' : ''}${list}\n\nScheduled ${created.ok}/${routine.length} for today, and I'll keep it going daily.` }
}

// ── Task type #3: research → action ──────────────────────────────────────────
// Chains the two halves Junior already has: RESEARCH (web) then DO something with what it found.
// Safe actions run (a reminder, a saved note); outward/irreversible ones (message someone, order) are
// NEVER auto-done — they're staged for approval, same guardrail as everything else. One LLM call splits
// the request into {research, action}; code runs the search + synthesises; then it acts or offers.
export async function runResearchAction(request, { userId, state, save, now = new Date() } = {}) {
  const fmt   = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
  const today = fmt.format(now)
  const hhmm  = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(now)

  // 1) Split intent → what to look up + what to do with it.
  const planSys = `Split the request into a web-research part and a follow-up action.
Action types: "remind" (schedule a reminder — needs title + time), "message" (text a person — needs contact), "note" (save findings for later), "none" (just answer).
Times: resolve against today ${today}, now ${hhmm} IST — "tonight"=today evening ~20:00, "tomorrow"=next day, a bare past time today=tomorrow.
Output ONLY JSON: {"research":"the search query","action":{"type":"remind|message|note|none","title":"short reminder label if remind","time":"HH:MM if remind","date":"YYYY-MM-DD if remind","contact":"name if message"}}`
  let plan = { research: request, action: { type: 'none' } }
  try {
    const raw = await callLLM([{ role: 'system', content: planSys }, { role: 'user', content: request }], null, MODELS.GEMMA, 0.1)
    const text = typeof raw === 'string' ? raw : raw?.content || ''
    const m = text.match(/\{[\s\S]*\}/); const o = m ? JSON.parse(m[0]) : null
    if (o?.research) plan = { research: o.research, action: o.action || { type: 'none' } }
  } catch {}

  // 2) Research — real web results, synthesised into a tight finding.
  let finding = '', topLink = null
  try {
    const { webSearch } = await import('../tools/webSearch.js')
    const results = await webSearch(plan.research)
    if (results?.length) {
      topLink = results[0]?.url || null
      const ctx = results.slice(0, 8).map((r, i) => `${i + 1}. ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n')
      const ans = await callLLM([
        { role: 'system', content: 'You are Junior. Using ONLY these live web results, answer in 2-5 sentences or a tight list. Be specific — real names, numbers, prices, dates. If they recommend one option, lead with it. Never invent facts.' },
        { role: 'user', content: `Question: ${plan.research}\n\nLive web results:\n${ctx}` },
      ], null, MODELS.GEMMA, 0.3)
      finding = (typeof ans === 'string' ? ans : ans?.content || '').trim()
    }
  } catch (e) { finding = '' }
  if (!finding) return { done: false, reply: `I couldn't find solid results for "${plan.research}" right now. Want me to try a different angle?` }

  // 3) Act on the finding — safe actions run, outward ones are staged for approval.
  const act = plan.action || { type: 'none' }
  let actionNote = ''
  try {
    if (act.type === 'remind' && act.title) {
      const time = act.time || '20:00'
      const date = act.date || today
      const title = topLink ? `${act.title} — ${topLink}` : act.title
      createReminder({ title, date, time })
      actionNote = `\n\n⏰ Reminder set: "${act.title}" at ${time}${topLink ? ' (with the link)' : ''}.`
    } else if (act.type === 'note') {
      const line = `[${new Date().toISOString()}] ${plan.research}\n${finding}${topLink ? `\n${topLink}` : ''}\n\n`
      fs.appendFileSync(FILES.RESEARCH_NOTES, line)
      actionNote = `\n\n📝 Saved to your research notes.`
    } else if (act.type === 'message' && act.contact) {
      // Outward → draft only, stage for approval. Never auto-sends.
      const draft = await draftMessage({ contact: act.contact, intent: `share this: ${finding.slice(0, 300)}` })
      if (draft.message) {
        if (state && userId) { state.pendingOutbound = state.pendingOutbound || {}; state.pendingOutbound[userId] = { ...draft, at: Date.now() }; if (save) save(state) }
        else { stageFollowupDraft(draft) }
        actionNote = `\n\n✉️ Draft to ${act.contact}: "${draft.message}" — say "send it" to send.`
      }
    }
  } catch (e) { actionNote = `\n\n(I found this but couldn't complete the follow-up: ${e.message})` }

  return { done: true, finding, action: act.type, reply: finding + actionNote }
}

// ── Task type #2: messaging / follow-ups ─────────────────────────────────────
// Junior drafts a message grounded in the real conversation history — then STOPS. Sending a message
// on Manvir's behalf is outward-facing, so it is NEVER auto-sent: the draft is staged for approval
// and only goes out when Manvir explicitly says yes. Covers both "text X about Y" and follow-ups
// (people who pinged and got no reply, open commitments) using the observer data we fixed.

// Find the most relevant recent conversation context for a named contact.
async function contactContext(name) {
  try {
    const { getRecentSummaries } = await import('../messaging/index.js')
    const sums = await getRecentSummaries(40)
    const n = (name || '').toLowerCase()
    const hit = sums.find(s => (s.contact || s.chatName || '').toLowerCase().includes(n))
    if (hit) return { topic: hit.topic, summary: hit.summary, action: hit.actionDescription, when: hit.endedAt }
  } catch {}
  try {
    const { getActiveContacts } = await import('../observer/contactRecency.js')
    const c = getActiveContacts(72).find(c => c.name.toLowerCase().includes((name || '').toLowerCase()))
    if (c) return { preview: c.preview, when: c.lastContactAt, minsAgo: c.minsAgo }
  } catch {}
  return null
}

// Draft a message in Manvir's voice. Returns { contact, channel, message } — does NOT send.
export async function draftMessage({ contact, intent, channel = 'whatsapp', context = null }) {
  const ctx = context ?? await contactContext(contact)
  const ctxStr = ctx ? Object.entries(ctx).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('; ') : 'no prior context on file'
  const sys = `You draft a short text message AS Manvir (first person, his voice: casual, warm, direct, lowercase-ish, no formal sign-off, no "Dear"). One or two sentences, sounds like a real person texting — not an assistant.
Recipient: ${contact}. What Manvir wants to say / why: ${intent}.
Recent context with them: ${ctxStr}.
Output ONLY the message text, nothing else.`
  const raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: intent }], null, MODELS.GEMMA, 0.5)
  let msg = (typeof raw === 'string' ? raw : raw?.content || '').trim()
  msg = msg.replace(/^["']|["']$/g, '').replace(/^(message|draft|text)\s*:\s*/i, '').trim()
  return { contact, channel, message: msg }
}

// Explicit "text/message/follow up with X (about Y)". Stages a draft for approval; never sends.
export async function runMessageTask(request, { userId, state, save } = {}) {
  const parseSys = `Extract who to message and what about, from the request.
Output ONLY JSON: {"contact":"name","intent":"what Manvir wants to convey","channel":"whatsapp|imessage"}.
If channel isn't stated, use "whatsapp". Keep intent faithful to the request.`
  let contact = '', intent = request, channel = 'whatsapp'
  try {
    const raw = await callLLM([{ role: 'system', content: parseSys }, { role: 'user', content: request }], null, MODELS.GEMMA, 0.1)
    const text = typeof raw === 'string' ? raw : raw?.content || ''
    const m = text.match(/\{[\s\S]*\}/)
    const o = m ? JSON.parse(m[0]) : {}
    if (o.contact) contact = o.contact
    if (o.intent) intent = o.intent
    if (o.channel) channel = /imessage|imsg|message app/i.test(o.channel) ? 'imessage' : 'whatsapp'
  } catch {}
  if (!contact) return { staged: false, reply: "Who should I message? Tell me the name and what to say." }

  const draft = await draftMessage({ contact, intent, channel })
  if (!draft.message) return { staged: false, reply: `I couldn't draft that message to ${contact}. Want to tell me roughly what to say?` }

  // Stage for approval — the ONLY thing that sends is an explicit yes (handled in agentLoop).
  if (state && userId) {
    state.pendingOutbound = state.pendingOutbound || {}
    state.pendingOutbound[userId] = { ...draft, at: Date.now() }
    if (save) save(state)
  }
  return { staged: true, draft, reply: `Here's a draft to ${contact} (${channel === 'imessage' ? 'iMessage' : 'WhatsApp'}):\n\n"${draft.message}"\n\nSend it, or tell me what to change.` }
}

// Send a staged draft (called only after explicit approval).
export async function sendStagedMessage(pending, userId) {
  const { executeTool } = await import('../tools/executeTool.js')
  const call = pending.channel === 'imessage'
    ? { function: { name: 'sendIMessage', arguments: JSON.stringify({ contact: pending.contact, message: pending.message }) } }
    : { function: { name: 'sendWhatsAppMessage', arguments: JSON.stringify({ contactName: pending.contact, message: pending.message }) } }
  return executeTool(call, userId)
}

// Global staged draft (from a proactive nudge — no user session). The approval gate reads this so a
// plain "send it" after Junior surfaces an owed reply works, regardless of which session replies.
export function stageFollowupDraft(draft) {
  try { fs.writeFileSync(FILES.PENDING_FOLLOWUP, JSON.stringify({ ...draft, at: Date.now() })) } catch {}
}
export function readFollowupDraft({ maxAgeMin = 30 } = {}) {
  const d = readJson(FILES.PENDING_FOLLOWUP)
  if (!d) return null
  if (Date.now() - (d.at || 0) > maxAgeMin * 60000) { clearFollowupDraft(); return null }
  return d
}
export function clearFollowupDraft() { try { fs.unlinkSync(FILES.PENDING_FOLLOWUP) } catch {} }

// Proactive: who's owed a reply / a nudge. Drafts (does not send) for the reasoner or a digest.
export async function draftFollowups({ hours = 48, limit = 3 } = {}) {
  const out = []
  try {
    const { getActiveContacts } = await import('../observer/contactRecency.js')
    // people who pinged in-window and it's been a while since — likely owed a reply
    const owed = getActiveContacts(hours).filter(c => c.pingedYou && c.minsAgo >= 60).slice(0, limit)
    for (const c of owed) {
      const d = await draftMessage({ contact: c.name, intent: `reply to their last message: "${c.preview || ''}"`, context: { preview: c.preview, minsAgo: c.minsAgo } })
      out.push({ reason: `${c.name} messaged ${Math.round(c.minsAgo / 60)}h ago, no reply yet`, ...d })
    }
  } catch {}
  try {
    const { getOpenCommitments } = await import('../memory/commitmentTracker.js')
    for (const cm of getOpenCommitments(14).slice(0, limit)) {
      if (out.some(o => o.contact === cm.person)) continue
      const d = await draftMessage({ contact: cm.person || cm.personKey || 'them', intent: cm.text || cm.description || 'follow up on what you owed them' })
      out.push({ reason: `open commitment: ${cm.text || cm.description || ''}`, ...d })
    }
  } catch {}
  return out.slice(0, limit)
}

// Create today's reminders from a routine (used by runRoutineTask now + the morning cron each day).
export function materializeRoutine({ routine, date } = {}) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
  const day = date || fmt.format(new Date())
  const items = routine || readJson(FILES.DAILY_ROUTINE)?.routine || []
  let ok = 0
  for (const r of items) {
    try { createReminder({ title: r.title, date: day, time: r.time }); ok++ } catch {}
  }
  return { ok, total: items.length }
}
