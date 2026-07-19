// Front-door command dispatcher — lets Manvir give several commands in one breath and have Junior
// do them reliably: split into units, run independent ones in PARALLEL, chain dependent ones, and
// return the outputs side by side.
//
// Design rule (Manvir + me agreed): do NOT push every command through this. A single atomic command
// ("play music", "battery?") goes straight to the fast path — no decomposition tax. Only prompts that
// actually contain MORE THAN ONE unit of work get decomposed. Each unit still runs through the normal
// agent (so it can use every tool); the dispatcher only orchestrates order, parallelism, and merging.

import http from 'http'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const MODEL = MODELS.GEMMA
const MAX_PARALLEL = 4

// STRONG signal of multiple commands → always worth a decompose (handles commas/then/dependencies).
const MULTI_SIGNAL = /(,|;|\bthen\b|\balso\b|\bafter that\b|\bas well as\b|\bplus\b|\bafterwards\b)/i

// A bare "and" is ambiguous: "play music AND what's my battery" = two commands, but "call mom AND
// dad" / "explain X AND why Y" = one. We split on bare "and" ONLY when 2+ segments are clearly
// DEVICE/TOOL commands (an action verb or a device-status question) — never conversational chat.
const ACTION_SEG = /^(?:can you |please |could you |hey )?(play|pause|stop|skip|resume|open|close|quit|kill|launch|lock|unlock|mute|unmute|turn (on|off)|set (the |a |an )?(timer|alarm|reminder|brightness|volume|dark mode|light mode|do not disturb|dnd)|brightness|volume|dark mode|light mode|do not disturb|dnd|connect to|remind me|text |message |call |send |screenshot|take a screenshot|increase|decrease|raise|lower|brighten|dim|next|previous|skip|check (my )?(email|inbox|messages|notifications|calendar|schedule)|what(?:'?s| is| are)? (the |my )?(battery|weather|time|date|wifi|volume|charge|ram|storage|disk|space|schedule)|how much (disk|space|ram|memory|battery|storage)|battery|weather|the time|the date)\b/i

function callGemma(prompt) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, prompt, stream: false, think: false, keep_alive: '10m', format: 'json' })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { reject(new Error('parse')) } }) })
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')) })
    req.on('error', reject); req.write(body); req.end()
  })
}
function parseJSON(raw, fb) { try { const m = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/); return m ? JSON.parse(m[0]) : fb } catch { return fb } }

// Break a prompt into ordered units with dependencies. Returns a single unit when it's one command.
export async function decompose(prompt) {
  const text = (prompt || '').trim()
  const single = [{ id: 'u1', command: text, dependsOn: [] }]
  if (!text) return { multi: false, units: single }

  // ORCHESTRATION CHAIN — do NOT split. When later steps operate on an ARTIFACT an earlier step
  // makes (create a file → open IT → screenshot IT; write a script → run it), splitting into
  // independent commands loses the shared file. Keep it whole so the multi-step PLANNER runs it as
  // one task and threads the artifact between steps. Signals: a create/write verb + a later
  // reference to it / open / run / screenshot.
  // PLANNER-CLAIMED tasks stay WHOLE — the step planner threads results between steps (yt-link →
  // whatsapp); splitting here loses the shared data and each half gets keyword-hijacked (seen live:
  // "search youtube…, then whatsapp the link to my number" → unit1 played music, unit2 playMusic'd
  // the sentence). One authority: if the planner would claim it, don't decompose.
  try {
    const { detectPlannerTask } = await import('./agentLoop.js')
    if (detectPlannerTask(text)) return { multi: false, units: single, orchestration: true }
  } catch {}
  const t = text.toLowerCase()
  const makesArtifact = /\b(create|write|make|generate|build|save)\b.{0,40}\b(file|script|html|page|document|note|code|program|py|python|txt|json|csv|image|chart|pdf)\b/.test(t)
    || /\bhtml\b.{0,20}\b(that says|saying|which says|showing|with the text)\b/.test(t)
  // A later step that OPERATES ON the artifact just made keeps the chain whole. Includes edit-family
  // (append/replace/delete/rename) and consume-family (read/show/count/list/print/run) — anything that
  // needs the file the first step created. Missing these split dependent chains (append/count) so the
  // second unit ran blind and even hit the media "play"/"back" gates.
  const thenUsesIt = /\b(open|run|execute|launch|view|screenshot|screen ?shot|capture|show|display|read|send|append|add to|edit|modify|change|replace|update|rename|move|delete|remove|count|print|list|convert|compress|zip)\b.{0,24}\b(it|that|the file|the script|the html|the page|the document|the note|the folder|the contents?|this|them|the (lines?|words?|output))\b/.test(t)
    || /\b(then|and then|and|,)\b.{0,25}\b(open|run|execute|screenshot|capture|show|display|read|append|edit|replace|delete|rename|count|convert|print|list)\b/.test(t)
    || /\bin (the )?browser\b/.test(t)
  if (makesArtifact && thenUsesIt) {
    return { multi: false, units: single, orchestration: true }
  }

  // Bare-"and" handling: if it splits into 2+ clear DEVICE/TOOL commands, split deterministically
  // (no LLM) — this fixes "play music and what's my battery" without false-splitting "call mom and
  // dad" or conversational "explain X and why Y".
  if (!MULTI_SIGNAL.test(text) && /\sand\s/i.test(text)) {
    const segs = text.split(/\s+and\s+/i).map(s => s.trim()).filter(Boolean)
    if (segs.length >= 2 && segs.filter(s => ACTION_SEG.test(s)).length >= 2) {
      return { multi: true, units: segs.map((c, i) => ({ id: `u${i + 1}`, command: c, dependsOn: [] })) }
    }
  }
  // Fast path: no multi-command signal → treat as one command, skip the model entirely.
  if (!MULTI_SIGNAL.test(text)) return { multi: false, units: single }

  const sys = `You split a user's request into the SEPARATE actionable commands it contains, for a personal assistant. Most requests are just ONE command — return one unit then. Only split when there are genuinely multiple distinct things to do.

For each unit give:
- "id": "u1","u2",...
- "command": a clear, self-contained instruction for that one thing (rewrite pronouns so it stands alone)
- "dependsOn": ids of units whose RESULT this one needs (e.g. "draft a reply to it" depends on "read the email"). Empty if independent.

Rules:
- Independent units (no shared data) get empty dependsOn so they can run in parallel.
- Do NOT invent work. Keep it ONE unit when "and" is just joining parts of a single action or a single question. Examples that are ONE command: "play something happy and upbeat", "explain how X works and why it matters", "remind me to call mom and dad", "summarize this and keep it short".
- Only split when there are clearly DISTINCT actions/questions (different things to fetch or do), usually separated by commas, "then", or "also".

Request: "${text}"

Output JSON: {"units":[{"id":"u1","command":"...","dependsOn":[]}]}`
  let obj
  try { obj = parseJSON(await callGemma(sys), { units: single }) } catch { obj = { units: single } }
  let units = Array.isArray(obj.units) ? obj.units.filter(u => u && u.command) : single
  if (!units.length) units = single
  // Normalise ids + deps
  units = units.map((u, i) => ({ id: u.id || `u${i + 1}`, command: String(u.command).trim(), dependsOn: Array.isArray(u.dependsOn) ? u.dependsOn : [] }))
  const ids = new Set(units.map(u => u.id))
  for (const u of units) u.dependsOn = u.dependsOn.filter(d => ids.has(d) && d !== u.id)
  return { multi: units.length > 1, units }
}

// Run units respecting dependencies: each "wave" is the set whose deps are all done — run in parallel.
async function executeUnits(units, runUnit, onUnitDone) {
  const results = {}
  const pending = new Map(units.map(u => [u.id, u]))
  while (pending.size) {
    let ready = [...pending.values()].filter(u => (u.dependsOn || []).every(d => results[d] !== undefined))
    if (!ready.length) ready = [[...pending.values()][0]]   // broken/cyclic dep → drain one to make progress
    ready = ready.slice(0, MAX_PARALLEL)
    await Promise.all(ready.map(async u => {
      const depCtx = (u.dependsOn || []).map(d => `Result of an earlier step ("${pending.get(d)?.command || results[d]?.command || d}"):\n${results[d]?.output || ''}`).join('\n\n')
      let out
      try { out = await runUnit(u, depCtx) } catch (e) { out = { output: '', error: e.message } }
      results[u.id] = typeof out === 'string' ? { command: u.command, output: out } : { command: u.command, output: out.output || '', error: out.error }
      pending.delete(u.id)
      try { onUnitDone?.(u, results[u.id]) } catch {}
    }))
  }
  return results
}

// Default unit runner: send the unit (with any dependency context) through the normal agent loop.
async function agentRunUnit(unit, depCtx, baseOpts = {}) {
  const { agentLoop } = await import('./agentLoop.js')
  const msg = depCtx ? `${unit.command}\n\n[Context from earlier steps you can use:]\n${depCtx}` : unit.command
  const responses = []
  const reply = await agentLoop(msg, baseOpts.userId || 'app', {
    send: (m) => { responses.push(String(m)); return Promise.resolve() },
    signal: baseOpts.signal,
    sourceDevice: baseOpts.sourceDevice || null,
  })
  return { output: reply || responses.join('\n') || '✓' }
}

// Public entry. Returns { multi, units:[{id, command, output, error}] } in ORIGINAL order (side by side).
// Pass runUnit to override execution (used in tests). onUnitDone fires as each finishes (for live UI).
export async function dispatch(prompt, { runUnit, onUnitDone, baseOpts } = {}) {
  const { multi, units } = await decompose(prompt)
  const runner = runUnit || ((u, ctx) => agentRunUnit(u, ctx, baseOpts || {}))
  const results = await executeUnits(units, runner, onUnitDone)
  return { multi, units: units.map(u => ({ id: u.id, command: u.command, dependsOn: u.dependsOn, ...results[u.id] })) }
}

// Convenience for single-string callers: dispatch and merge into one side-by-side reply.
export async function dispatchToText(prompt, opts = {}) {
  const r = await dispatch(prompt, opts)
  if (!r.multi) return r.units[0]?.output || ''
  return r.units.map((u, i) => `**${i + 1}. ${u.command}**\n${u.error ? '⚠️ ' + u.error : u.output}`).join('\n\n')
}
