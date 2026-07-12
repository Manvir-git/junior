// Agentic task-runner — file-backed, self-prompting orchestrator.
//
// Architecture (Manvir's design):
//   • A goal is broken into many SMALL self-contained sub-prompts. Each sub-prompt is a step.
//   • Steps form a DAG via `dependsOn` — independent steps run in PARALLEL, dependents wait.
//   • Every step writes its result to a FILE. A step's prompt is assembled from ONLY the files
//     it depends on (RAG-style retrieval) — so each LLM call gets a tiny, focused context and a
//     small local model performs like a pro and never loses the thread.
//   • State lives entirely in files under ~/.junior/tasks/<id>/ → resumable, and the
//     human-in-the-loop questions ("which hotel?") re-enter the SAME loop reading the SAME files,
//     so context never breaks.
//
// Fully local: gemma (Ollama) for reasoning + DuckDuckGo for data. No paid API, no big brain.

import http from 'http'
import fs from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'
import { webSearch, fetchPage, imageSearch, videoSearch } from '../tools/webSearch.js'
import { researchProducts } from './productResearch.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const OLLAMA = OLLAMA_URL + '/api/generate'
const MODEL  = MODELS.GEMMA
const TASKS_DIR = join(JUNIOR_DIR, 'tasks')

// ── LLM ─────────────────────────────────────────────────────────────────────
function stripThinking(text) {
  if (!text) return text
  let t = text
  const fi = t.lastIndexOf('<|channel>final')
  if (fi !== -1) { const m = t.slice(fi).match(/<\|message\|?>([\s\S]*)/); if (m) t = m[1] }
  t = t.replace(/<\|[^>]*\|?>/g, '')
  t = t.replace(/^\s*(thought\b|thinking process:?)[\s\S]*?\n\n/i, '')
  return t.trim()
}
function callGemma(prompt, { json = false, temperature = 0.3 } = {}) {
  return new Promise((resolve, reject) => {
    // think:false suppresses gemma's internal reasoning so only the clean answer is returned.
    const body = JSON.stringify({ model: MODEL, prompt, stream: false, temperature, keep_alive: '10m', think: false, ...(json ? { format: 'json' } : {}) })
    const req = http.request(OLLAMA, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { const r = JSON.parse(d).response || ''; resolve(json ? r : stripThinking(r)) } catch { reject(new Error('ollama parse')) } }) })
    req.setTimeout(150000, () => { req.destroy(); reject(new Error('ollama timeout')) })
    req.on('error', reject); req.write(body); req.end()
  })
}
function parseJSON(raw, fb) { try { const m = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/); return m ? JSON.parse(m[0]) : fb } catch { return fb } }

// ── Task file store ──────────────────────────────────────────────────────────
function taskDir(id) { return join(TASKS_DIR, id) }
function readTask(id) { try { return JSON.parse(fs.readFileSync(join(taskDir(id), 'task.json'), 'utf8')) } catch { return null } }
function writeTask(t) {
  fs.mkdirSync(taskDir(t.id), { recursive: true })
  fs.writeFileSync(join(taskDir(t.id), 'task.json'), JSON.stringify(t, null, 2))
}
function writeStepResult(taskId, stepId, data) {
  fs.mkdirSync(join(taskDir(taskId), 'steps'), { recursive: true })
  fs.writeFileSync(join(taskDir(taskId), 'steps', `${stepId}.json`), JSON.stringify(data, null, 2))
}
function readStepResult(taskId, stepId) {
  try { return JSON.parse(fs.readFileSync(join(taskDir(taskId), 'steps', `${stepId}.json`), 'utf8')) } catch { return null }
}

// ── Personalization: pull what Junior knows about people named in the goal ───
// "gift for Karam" / "what would mom like" → inject Karam's / mom's real profile so the
// plan and picks are personal, not generic.
function gatherPersonContext(goal) {
  try {
    const people = JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'memory', 'people.json'), 'utf8'))
    const g = goal.toLowerCase()
    const hits = []
    for (const [key, p] of Object.entries(people)) {
      if (key.startsWith('_') || typeof p !== 'object') continue
      const name = (p.name || key).toLowerCase()
      const first = name.split(/[\s_]/)[0]
      const firstEsc = first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')   // escape regex specials (phone-number "names" etc.)
      // Match full name, key, or a distinctive first name (>2 chars) appearing in the goal
      if (g.includes(name) || g.includes(key.replace(/_/g, ' ')) || (first.length > 2 && /[a-z]/.test(first) && new RegExp(`\\b${firstEsc}\\b`).test(g))) {
        const bits = [
          p.name || key,
          p.relationship_type && `relationship: ${p.relationship_type}`,
          p.deep_summary && `who they are: ${p.deep_summary}`,
          p.facts?.length && `facts: ${p.facts.slice(0, 8).join('; ')}`,
          p.interests?.length && `interests: ${p.interests.join(', ')}`,
          p.expertise?.length && `expertise: ${p.expertise.join(', ')}`,
          p.memories?.length && `notable: ${p.memories.slice(0, 4).map(m => m.note || m).join('; ')}`,
          p.openLoops?.length && `open loops: ${p.openLoops.join('; ')}`,
          p.junior_note && `note: ${p.junior_note}`,
        ].filter(Boolean)
        hits.push(bits.join('\n  '))
      }
    }
    return hits.join('\n')
  } catch { return '' }
}

// ── Self-context: what Junior knows about MANVIR himself ─────────────────────
// The clarify gate could never ask the smart question ("you live in a plain area — moving,
// or is the mountain bike for a trip?") because scoping only saw people NAMED in the goal,
// never Manvir's own life. This pulls the compact facts that make questions and picks personal.
function gatherSelfContext(kind = '') {
  try {
    const mem = JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'junior_memory.json'), 'utf8'))
    const id = mem.identity || {}
    const bits = [
      id.name && `${id.name}, ${id.age || ''} ${id.education || ''}`.trim(),
      id.location && `lives in ${id.location}${/punjab|nawanshahr|pathlawa|jalandhar|ludhiana/i.test(`${id.location} ${id.hometown || ''}`) ? ' (Punjab — flat plains, no mountain terrain nearby)' : ''}`,
      `devices he owns: iPhone 13 (daily), iPhone X + iPhone 6s Plus (Junior nodes), MacBook (main machine, Junior's brain)`,
      `Junior (this assistant) runs on his phone + Mac: voice, health/activity tracking, music, notifications — a wearable could become a Junior interface`,
    ]
    const goals = (mem.goals || []).map(g => g?.value).filter(Boolean).slice(0, 2)
    if (goals.length) bits.push(`goals: ${goals.join('; ')}`)
    try {
      const routine = JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'routine.json'), 'utf8'))
      if (routine?.typical?.daily_coding_mins) bits.push(`daily pattern: ~${Math.round(routine.typical.daily_coding_mins / 60)}h coding at the Mac, wakes ~${routine.typical.wake || '?'}, often sleeps ~${routine.typical.sleep || '?'}`)
    } catch {}
    // HEALTH asks get his LIVE tracked numbers — questions/advice must build on real data,
    // never ask what Junior already measures.
    if (kind === 'health') {
      try {
        const h = JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'health_snapshot.json'), 'utf8'))
        const parts = [
          h.sleep?.asleepMinutes ? `slept ${(h.sleep.asleepMinutes / 60).toFixed(1)}h last night` : null,
          h.restingHR ? `resting HR ${h.restingHR}` : null,
          h.hrv ? `HRV ${Math.round(h.hrv)}ms` : null,
          h.steps != null ? `${Math.round(h.steps)} steps today so far` : null,
          h.bloodOxygen ? `SpO2 ${h.bloodOxygen}%` : null,
        ].filter(Boolean)
        if (parts.length) bits.push(`LIVE health data Junior already tracks daily: ${parts.join(', ')}`)
      } catch {}
      try {
        const p = mem.patterns || {}
        if (p.typicalWorkEnd) bits.push(`work pattern: often codes until ~${p.typicalWorkEnd} (late nights are his norm, not an anomaly)`)
      } catch {}
    }
    // LEARNING asks get his real technical background so plans start at the right level.
    if (kind === 'learn') {
      bits.push(`background: CSE undergrad who SHIPS — built Junior end-to-end (Node.js services, Swift/iOS apps, LLM systems, CoreML wake-word models); learns fastest by building, not by watching courses`)
    }
    return bits.filter(Boolean).join('\n')
  } catch { return '' }
}

// ── SCOPE: research the task's landscape via web BEFORE planning, and surface the
// critical unknowns to ask the user. This fixes the "gemma plans from stale training
// knowledge" problem (e.g. picking Kasol — a backpacker spot — for a family-activity trip,
// when live research surfaces Kufri/Manali as the right call).
// Per-type question discipline: each info type has its own "what's worth asking" (Manvir's
// design). Common law for all: max 2, context-aware, NEVER ask what the profile already answers.
const KIND_RULES = {
  purchase: `
QUESTION RULES for this purchase:
- Max 2 questions, and ONLY what his profile can't answer. NEVER ask something the profile above already tells you.
- Make each question CONTEXT-AWARE — show you know his life. Example: he lives in flat plains, so "I want a mountain bike for daily use" gets: "You're in plain terrain — are you moving somewhere, or is this for trips? For daily flat roads a hybrid usually beats an MTB." NOT a generic "what terrain?"
- Budget is worth asking only if the price range in the research is genuinely wide.
- If use-case + fit are already clear from his profile, ask NOTHING (empty array).`,
  health: `
QUESTION RULES for this health topic:
- Max 2. NEVER ask what the LIVE health data above already shows (sleep hours, heart rate, HRV, steps are tracked daily — USE them, don't ask about them).
- Ask only true unknowns that change the advice: symptoms, injuries, dietary constraints, what he's already tried.
- Reference his real numbers/patterns when asking (e.g. "you slept 7.6h but code till 4am — is the goal more sleep, or better quality in the hours you keep?").`,
  learn: `
QUESTION RULES for this learning goal:
- Max 2. NEVER ask his background or current level — it's in the profile (he builds production systems; start plans at intermediate+, not "what is a variable").
- Ask only: target depth/outcome or deadline, and ONLY if it genuinely changes the plan. Often ZERO questions is right.`,
  compare: `
QUESTION RULES for this comparison:
- Max 2, usually ZERO — his profile + the research should answer most criteria. Ask only if ONE unknowable criterion decides it (e.g. a hard budget line).
- Then take a SIDE in bestDirection. A comparison that ends in "it depends" is a failure.`,
  plan: `
QUESTION RULES for this plan:
- Max 2, context-aware (his location, schedule patterns, late-night coding norm). Dates/companions/budget only when they change the whole shape.`,
}

async function scopeTask(goal, personContext, selfContext = '', kind = 'info') {
  // 1. Ask gemma for a single broad discovery query for this task.
  const qPrompt = `Task: "${goal}". Give ONE web search query that discovers the BEST current options/approaches for this task (not a narrow detail). Output only the query text.`
  const scopeQuery = (await callGemma(qPrompt, { temperature: 0.2 })).split('\n')[0].slice(0, 120)

  // 2. Search it — real, current landscape.
  const hits = await webSearch(scopeQuery, 8)
  const landscape = Array.isArray(hits) && hits.length
    ? hits.map((h, i) => `[${i + 1}] ${h.title} — ${h.snippet}`).join('\n')
    : ''

  // 3. From the real landscape, identify the BEST direction + the critical questions to ask.
  // Typed tasks get the personal treatment: questions must be CONTEXT-AWARE (grounded in what
  // Junior already knows about Manvir's life/data), max 2, and never ask what memory answers.
  const rules = KIND_RULES[kind] || ''
  const maxQ = rules ? 2 : 3
  const sPrompt = `You are Junior scoping a task before doing it.
Task: "${goal}"
${selfContext ? `What Junior knows about Manvir (the user):\n${selfContext}\n` : ''}${personContext ? `What Junior knows about people involved:\n${personContext}\n` : ''}
Live web research on the best options:
${landscape || '(no results)'}

Based on the REAL research (not assumptions), output JSON:
{
 "bestDirection": "1-2 sentences on the best approach/option to pursue, grounded in the research (e.g. which destination is actually best for THIS goal and why)",
 "questions": ["up to ${maxQ} SHORT critical questions to ask the user before proceeding — only things that genuinely change the result. Empty array if the task is clear enough."]
}${rules}`
  const obj = parseJSON(await callGemma(sPrompt, { json: true }), { bestDirection: '', questions: [] })
  return { scopeQuery, bestDirection: obj.bestDirection || '', questions: (obj.questions || []).slice(0, maxQ) }
}

// ── AUTOPILOT phase 1: MAP THE TASK SPACE ────────────────────────────────────
// Before planning, understand the SPACE: the dimensions of the task and the options under
// each (for a trip: kinds, transport, durations, budget tiers). Researched from the web, not
// guessed. This is what lets autopilot fill blanks intelligently instead of blindly assuming.
async function mapTaskSpace(goal) {
  const qPrompt = `Task: "${goal}". Give ONE web search query that reveals the TYPES/VARIANTS and KEY OPTIONS to consider for this kind of task (e.g. for a trip: types of trips, transport options, durations). Output only the query.`
  const q = (await callGemma(qPrompt, { temperature: 0.2 })).split('\n')[0].slice(0, 120)
  const hits = await webSearch(q, 8)
  const landscape = Array.isArray(hits) ? hits.map((h, i) => `[${i + 1}] ${h.title} — ${h.snippet}`).join('\n') : ''

  const sPrompt = `Understand the SPACE of this task from real research.
Task: "${goal}"
Research:
${landscape || '(none)'}

Output JSON mapping the decision dimensions and their realistic options:
{"dimensions":[{"name":"e.g. trip type","options":["adventure","relaxation","..."]},{"name":"transport","options":["own car","with driver","..."]}],"notes":"any key facts (typical durations, seasons, price ranges)"}`
  return parseJSON(await callGemma(sPrompt, { json: true }), { dimensions: [], notes: '' })
}

// AUTOPILOT phase 2: RESOLVE DIMENSIONS from what Junior knows about Manvir.
// Returns synthetic "answers" that fill the clarifying questions using profile + sensible
// defaults, so the normal planner runs with a rich, personalized direction.
async function autopilotResolve(goal, space, personContext, questions) {
  const prompt = `You are Junior on AUTOPILOT — Manvir is unavailable, so you must decide the best direction yourself, intelligently.
Task: "${goal}"
${personContext ? `What you know about people involved:\n${personContext}\n` : ''}
Task space (dimensions + options):
${JSON.stringify(space)}
Open questions you'd normally ask Manvir: ${JSON.stringify(questions)}

Using what's known about Manvir (budget-conscious, family with kids, based in Punjab) and sensible defaults, DECIDE the best value for each dimension/question. Where a choice genuinely splits, keep it as a variant to plan.
Output JSON:
{"resolved":"a concrete paragraph stating the decided direction (type, transport, duration, budget, group) as if answering all the questions","variants":["up to 2 alternative directions worth also planning"]}`
  const obj = parseJSON(await callGemma(prompt, { json: true, temperature: 0.3 }), { resolved: '', variants: [] })
  return obj
}

// ── 1. PLAN: goal → DAG of small sub-prompts ─────────────────────────────────
async function plan(goal, context) {
  const prompt = `You are Junior, an expert agent. Break this task into small, self-contained research steps that, once all answered, give you everything needed to deliver a professional result.
Task: "${goal}"
${context ? `Context (use this — it's real):\n${context}\n` : ''}
Rules:
- 3 to 7 steps. Each step gathers ONE specific thing.
- Give each step an id ("s1","s2",...), a one-line goal, a precise web search query, and dependsOn (array of step ids whose ANSWERS this step needs; [] if independent).
- Independent steps (no dependency) will run in parallel. Only add a dependency if the step genuinely needs an earlier step's answer.
- Make queries SPECIFIC and current (include the year 2026, place names, exact model names).
- If the task is BUYING/SHOPPING for a product: you MUST include steps that (a) compare the live PRICE across multiple retailers — query each by name like "Apple Watch Series 10 price amazon.in", "...flipkart", "...croma", official Apple Store; (b) check for current/upcoming DEALS or sales so you can advise wait-vs-buy now; (c) consider strong ALTERNATIVES that may fit better. Use real retailer names in the queries.

Output ONLY JSON: {"steps":[{"id":"s1","goal":"...","query":"...","dependsOn":[]}]}`
  const obj = parseJSON(await callGemma(prompt, { json: true }), { steps: [] })
  return (obj.steps || []).slice(0, 7)
}

// ── 2. EXECUTE one step — focused prompt built from ONLY its dependencies ─────
async function executeStep(task, step) {
  // RAG: pull only the findings this step depends on (from files), not the whole history.
  const depContext = (step.dependsOn || [])
    .map(id => { const r = readStepResult(task.id, id); return r ? `From "${r.goal}": ${r.finding}` : null })
    .filter(Boolean).join('\n')

  const hits = await webSearch(step.query, 8)
  const snippets = Array.isArray(hits) && hits.length
    ? hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.snippet}\n(${h.url})`).join('\n\n')
    : '(no web results)'

  // DEEP READ: snippets rarely contain prices/specs/details. Open the top pages and pull
  // their real content so steps return concrete facts (this is the fix for "no prices found").
  let pages = ''
  if (Array.isArray(hits) && hits.length) {
    const fetched = await Promise.all(hits.slice(0, 4).map(h => fetchPage(h.url, 3000).catch(() => null)))
    pages = fetched.filter(p => p && p.text && !p.error)
      .map(p => `── PAGE: ${p.title || p.url}\n${p.text.slice(0, 2200)}`).join('\n\n')
  }
  const data = [snippets, pages && `\nFULL PAGE CONTENT (read this for prices/specs/details):\n${pages}`].filter(Boolean).join('\n')

  const prompt = `You are Junior working on: "${task.goal}".
Current step: ${step.goal}
${depContext ? `\nRelevant facts already gathered:\n${depContext}\n` : ''}
Real web data for "${step.query}" (search results + full page content):
${data}

Extract the specific useful facts and give a concrete recommendation for THIS step only.
Pull EXACT numbers from the page content — prices (₹), specs, dates, discounts. If prices appear across multiple retailers, list each with its price. Prefer trustworthy specifics over ads. Be concrete; 2-6 tight sentences.
Output ONLY the answer — no reasoning, no "Thinking Process", no headers.`
  const finding = await callGemma(prompt, { temperature: 0.2 })
  const result = { id: step.id, goal: step.goal, query: step.query, finding, sources: (Array.isArray(hits) ? hits.slice(0, 3).map(h => h.url) : []), at: new Date().toISOString() }
  writeStepResult(task.id, step.id, result)
  return result
}

// ── 3. SCHEDULER: run ready steps (deps done) in parallel, loop until complete ─
async function runSteps(task, onProgress) {
  const done = new Set(Object.keys(readDoneSteps(task.id)))
  while (done.size < task.steps.length) {
    const ready = task.steps.filter(s => !done.has(s.id) && (s.dependsOn || []).every(d => done.has(d)))
    if (!ready.length) break  // dependency deadlock / bad plan — stop gracefully
    onProgress('running', { steps: ready.map(s => s.goal), parallel: ready.length })
    // Independent steps run together. (Ollama serializes generation; web I/O parallelizes.)
    await Promise.all(ready.map(s => executeStep(task, s).catch(e => writeStepResult(task.id, s.id, { id: s.id, goal: s.goal, finding: `(failed: ${e.message})` }))))
    ready.forEach(s => done.add(s.id))
    task.completedSteps = [...done]
    writeTask(task)
  }
}
function readDoneSteps(taskId) {
  const dir = join(taskDir(taskId), 'steps')
  const out = {}
  try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) out[f.replace('.json', '')] = true } catch {}
  return out
}

// ── 4. SYNTHESIZE: read all step files → final deliverable + decision points ──
async function synthesize(task) {
  const findings = task.steps.map(s => readStepResult(task.id, s.id)).filter(Boolean)
  const body = findings.map((f, i) => `STEP ${i + 1} — ${f.goal}\n${f.finding}`).join('\n\n')
  const prompt = `You are Junior delivering the finished result to Manvir.
Task: "${task.goal}"
${task.context ? `About Manvir: ${task.context}\n` : ''}
Findings:
${body}

Produce the final deliverable — specific, actionable, organized to use immediately (use real names/prices/times).
Don't just list options — EVALUATE them against the goal and clearly RECOMMEND the best one(s) and why. If something is personal (a gift/surprise for a specific person), tailor it to what's known about them. If a trip/plan, give day-by-day structure + practical notes (what to carry, what to watch for).
If BUYING a product: give a clear price comparison across the retailers found (cheapest highlighted), a direct BUY-NOW-or-WAIT verdict with the reason (any upcoming sale/deal or price trend), and 1-2 alternative products worth considering if they'd fit Manvir better.

MOST IMPORTANT — BE DECISIVE. You are the expert deciding FOR Manvir, not handing him a list to figure out. Open with a single clear verdict line: "Considering [his budget, his needs, the live prices, the timing/deals, and the alternatives] — the best choice for you is X." Weigh ALL the parameters explicitly and commit to one recommendation. He can override, but your job is to decide.

SAFETY/CONDITIONS: If the context includes VALIDATED current conditions showing a real concern (bad weather, landslide/flood advisory, unrest, closures), you MUST lead with an honest heads-up and advise postponing or an alternative — even if he asked to proceed. Only do this when the data is from credible sources (never from sensationalist news alone). If conditions are fine, say so briefly so he's reassured.
Then, on a NEW line starting with "DECISIONS:", list the choices Manvir must make to proceed (e.g. which hotel, exact dates) as a short bullet list — only real, necessary decisions.
Output ONLY the deliverable + DECISIONS. No reasoning or "Thinking Process".`
  const out = await callGemma(prompt, { temperature: 0.4 })
  const [deliverable, decisions = ''] = out.split(/\nDECISIONS:/i)
  return { deliverable: deliverable.trim(), decisions: decisions.trim() }
}

// ── Card output: distinct options as UI-renderable cards WITH media ──────────────
// Turns the findings into option cards the app shows: title, key info (members/duration/
// budget/price), details, plus a real image + a YouTube video for each. Junior also marks
// its recommended pick and writes a comparison so you can decide fast.
async function synthesizeCards(task) {
  const findings = task.steps.map(s => readStepResult(task.id, s.id)).filter(Boolean)
  const body = findings.map(f => `- ${f.goal}: ${f.finding}`).join('\n')
  const prompt = `You are Junior. From these REAL findings for the task "${task.goal}", produce up to 4 concrete OPTIONS as cards.
${task.context ? `Context: ${task.context}\n` : ''}
Findings (pull concrete facts from here — real prices, specs, names):
${body}

For each card's "info", use the KEY COMPARISON ATTRIBUTES that matter for THIS specific kind of thing, with CONCRETE values from the findings (never write "varies" or "check listings" — use the actual numbers found). Examples of good info keys:
- washing machine → {"capacity":"8 kg","type":"Front Load","energy":"5 star","price":"₹32,990"}
- bicycle → {"type":"Hybrid","gears":"21-speed","frame":"Alloy","price":"₹13,499"}
- TV → {"size":"55 inch","panel":"QLED","resolution":"4K","price":"₹41,999"}
- trip → {"duration":"4 nights","group":"family of 8","budget":"₹25k","transport":"own car"}
- advice/plan → {"timeline":"3 months","effort":"2h/day","focus":"DSA + system design"}
Pick the attributes that fit; use real values.

Output JSON:
{
 "cards":[{
   "title":"short specific option name (real product/model/place/plan)",
   "info":{ /* 3-5 domain-appropriate keys with CONCRETE values from findings */ },
   "details":"3-5 sentences: what it is, why it fits Manvir, the key pros/cons",
   "imageQuery":"best query to find a representative photo of THIS option",
   "videoQuery":"best query to find a helpful YouTube review/video about THIS option"
 }],
 "recommended":"title of the best option for Manvir",
 "comparison":"2-3 sentences comparing the options to help him decide fast"
}`
  const obj = parseJSON(await callGemma(prompt, { json: true, temperature: 0.3 }), { cards: [] })
  // Attach real media to each card (image + video).
  for (const c of (obj.cards || [])) {
    try {
      const [imgs, vids] = await Promise.all([
        imageSearch(c.imageQuery || c.title, 3),
        videoSearch(c.videoQuery || c.title, 2),
      ])
      c.image = imgs[0]?.image || null
      c.images = imgs.map(i => i.image).filter(Boolean)
      c.video = vids[0]?.url || null
      delete c.imageQuery; delete c.videoQuery
    } catch {}
  }
  return { cards: obj.cards || [], recommended: obj.recommended || '', comparison: obj.comparison || '' }
}

// Map a structured product record → the card shape the app renders, carrying the NEW rich fields
// (direct buy url, real image, price, pros/cons, in-stock) the old prose cards never had.
// Marketplace titles are SEO dumps ("EooCoo Case Compatible for New Apple MacBook Air 13 inch M5
// 2026-2022 M4 M3 M2, A3449 A3240 A3113 A2681 with Touch ID... : Amazon.in: Computers &
// Accessories"). Strip site suffixes and model-number spam so the card/verdict read human.
function cleanTitle(name) {
  let t = String(name || '')
    .replace(/\s*[:|–—-]\s*(amazon|flipkart|croma|reliance digital|myntra|snapdeal)\b.*$/i, '')
    .replace(/\s*:\s*(computers?|electronics?|home|kitchen)\b.*$/i, '')
  // cut at the model-number spam: a run of 2+ alnum codes ("A3449 A3240 A3113")
  t = t.replace(/,?\s+(?:[A-Z]\d{3,}\s*){2,}.*$/, '')
  if (t.length > 72) t = t.slice(0, 72).replace(/[,;–—-]\s*\S*$/, '').trim() + '…'
  return t.trim()
}

function productToCard(p) {
  return {
    title: cleanTitle(p.name),
    info: p.specs || {},
    price: (p.price != null) ? `${p.currency || ''} ${p.price}`.trim() : null,
    details: p.oneLiner || '',
    pros: p.pros || [],
    cons: p.cons || [],
    url: p.url || null,                       // DIRECT product/buy link
    image: p.image || (p.images || [])[0] || null,
    images: (p.images && p.images.length) ? p.images : (p.image ? [p.image] : []),
    inStock: p.inStock,
    rating: p.rating || null,
    reviewSummary: p.reviewSummary || null,   // what real reviewers say
    warranty: p.warranty || null,
    sizes: p.sizes || [],
    colors: p.colors || [],
    variations: (p.variations || []).map(v => v.price != null ? `${v.name} — ₹${v.price}` : v.name).slice(0, 12),
    video: p.video || null,                   // YouTube review
  }
}

// A decisive, money-aware verdict for the top of a purchase result — pick + why + cheapest source +
// buy-now-vs-wait, all from the structured research. `saleSoon` = the deterministic India sale
// calendar says a window opens within ~3 weeks — that FACT overrules the LLM's "BUY NOW" chatter
// (the two were contradicting each other in one verdict: "BUY NOW, no sales coming" next to
// "Prime Day starts tomorrow").
function buildPurchaseVerdict(cardOut, { saleSoon = false } = {}) {
  const rec = cardOut.recommended
  const pick = (cardOut.cards || []).find(c => c.title === rec) || cardOut.cards?.[0]
  if (!pick) return cardOut.comparison || ''
  const meta = cardOut.productMeta || {}
  const price = pick.price ? ` (${pick.price})` : ''
  const src = meta.source ? ` from ${meta.source}` : ''
  const lines = [`My pick${src}: ${pick.title}${price}.`, cardOut.comparison].filter(Boolean)
  // Cheapest across sites — ONLY when it actually beats the pick's price ("cheapest ₹1234" under
  // a ₹798 pick is noise, and it happened: the cross-site probe matched a different product).
  const cheapest = (meta.priceComparison || [])[0]
  const pickNum = parseInt(String(pick.price || '').replace(/[^\d]/g, ''), 10) || null
  const cheapNum = cheapest ? parseInt(String(cheapest.price || '').replace(/[^\d]/g, ''), 10) || null : null
  if (cheapest && cheapNum && (!pickNum || cheapNum < pickNum)) lines.push(`Cheapest I found online: ${cheapest.price} on ${cheapest.site}.`)
  // Buy now vs wait — only when the calendar doesn't already answer it.
  if (!saleSoon) {
    if (meta.buyAdvice?.verdict && meta.buyAdvice.verdict !== 'EITHER') lines.push(`${meta.buyAdvice.verdict}${meta.buyAdvice.reason ? ` — ${meta.buyAdvice.reason}` : ''}`)
    if (meta.buyAdvice?.deals?.length) lines.push(`Deal: ${meta.buyAdvice.deals[0]}`)
  }
  return lines.join(' ')
}

// The intelligence layer on top of ANY purchase result (fast product path OR the generic DAG
// fallback — both must carry it, or a fallback run silently loses the personal angle + watch):
//   • the JUNIOR ANGLE — what this does for HIM personally + how it plugs into Junior + skip-if
//   • deterministic sale-calendar timing + the auto price-watch ("auto-create, tell me it did")
async function purchaseEnrichment(goal, topCard, answers, selfContext, onProgress = () => {}) {
  let angle = '', watchLine = '', saleSoon = false
  try {
    onProgress('personal_fit', {})
    const raw = await callGemma(
      `Junior is Manvir's personal AI assistant (voice on phone + Mac, tracks his health/activity/music, sends him proactive help).
What Junior knows about Manvir:\n${selfContext || '(little)'}
${answers ? `His answers about this purchase: ${answers}\n` : ''}Purchase being researched: "${goal}" — recommended: ${topCard.title}${topCard.price ? ` (${topCard.price})` : ''}.
Write 2-3 SHORT sentences, direct address ("For you…"): (1) what this specifically gives HIM given his actual life/devices/patterns, (2) how it could plug into Junior itself — but ONLY if a real integration exists (a watch has sensors; a skin/case is passive — then say plainly "this doesn't connect to me"); NEVER invent an integration, (3) one honest "skip it if…" condition. No marketing fluff, no generic benefits.`,
      { temperature: 0.4 })
    angle = String(raw || '').trim().split('\n').filter(Boolean).join(' ').slice(0, 420)
  } catch {}
  try {
    const { addWatch, saleTimingLine, nextSaleWindow } = await import('../intelligence/priceWatch.js')
    const priceNum = parseInt(String(topCard.price || '').replace(/[^\d]/g, ''), 10) || null
    const w = addWatch({ product: topCard.title || goal, price: priceNum, url: topCard.url || null })
    const win = nextSaleWindow()
    saleSoon = !!win && !win.active && win.daysAway <= 21   // calendar answers buy-vs-wait
    watchLine = [saleTimingLine(), w ? `I'm watching the price — I'll ping you when it drops or a sale window opens (say "stop watching" to drop it).` : ''].filter(Boolean).join(' ')
  } catch {}
  // AUTO-SHOW: he's at the Mac right now → open the pick so he can SEE it, not just read about it.
  try {
    if (topCard.url) {
      const { autoShowIfAtMac } = await import('../tools/macActions.js')
      if (await autoShowIfAtMac(topCard.url)) watchLine = `${watchLine} Opened the pick on your Mac.`.trim()
    }
  } catch {}
  return { angle, watchLine, saleSoon }
}

// Did product research come back with NON-products (magazines, guides, listicles)? Happens on
// generic category queries ("mountain bike") where DDG surfaces editorial content. The engine
// admits it in its own words — catch that and retry with a sharper commerce query.
function looksLikeJunkResearch(cardOut) {
  if (!cardOut?.cards?.length) return true
  const admit = `${cardOut.recommended || ''} ${cardOut.comparison || ''}`
  return /no suitable|not an actual|not (a|an) (real|functional)|magazine|race guide|listicle|are both (articles|listings)/i.test(admit)
}

// Structured product cards for a purchase task — the real fix for the Do system. Brand-scoped,
// with links/images/pros-cons/comparison. Falls back to the generic prose cards if it finds nothing.
async function purchaseCards(task, onProgress = () => {}) {
  // His clarification answers ARE the requirements — they must reach the product SEARCH, not just
  // the planner ("printed minimal under ₹2000" was answered and then a crystal-clear case got
  // picked, because researchProducts only ever saw the bare goal).
  const researchGoal = task.answers ? `${task.goal} — requirements: ${task.answers}` : task.goal
  const pr = await researchProducts(researchGoal, { max: 4, onProgress }).catch(() => null)
  if (!pr || !pr.products.length) return null
  // Recommended pick first, so the best option leads in the UI (titles cleaned on both sides).
  const recClean = cleanTitle(pr.recommended || '')
  const cards = pr.products.map(productToCard)
    .sort((a, b) => (b.title === recClean ? 1 : 0) - (a.title === recClean ? 1 : 0))
  // Pick-consistency: the model sometimes names one product in `recommended` while its own
  // reasoning praises ANOTHER ("my pick: EooCoo case… the Saco vinyl is the only true skin").
  // The reasoning is the smarter signal: if it clearly argues for a different card, follow it.
  let recommended = recClean
  const whyText = [pr.why, pr.comparison].filter(Boolean).join(' ')
  if (cards.length > 1 && whyText) {
    try {
      const { callLLM } = await import('./callLLM.js')
      const raw = await callLLM([
        { role: 'system', content: 'You reconcile a product recommendation. Given the reasoning and the list of product titles, output ONLY the exact title (verbatim from the list) that the reasoning actually argues FOR. Nothing else.' },
        { role: 'user', content: `Titles:\n${cards.map(c => c.title).join('\n')}\n\nReasoning:\n${whyText.slice(0, 900)}` },
      ], null, MODELS.GEMMA, 0)
      const ans = (typeof raw === 'string' ? raw : raw?.content || '').trim()
      const hit = cards.find(c => c.title === ans) || cards.find(c => ans && c.title.toLowerCase().includes(ans.toLowerCase().slice(0, 30)))
      if (hit && hit.title !== recommended) {
        console.log(`[taskRunner] pick reconciled: "${recommended.slice(0, 40)}" → "${hit.title.slice(0, 40)}" (reasoning argued for it)`)
        recommended = hit.title
        cards.sort((a, b) => (b.title === recommended ? 1 : 0) - (a.title === recommended ? 1 : 0))
      }
    } catch {}
  }
  return {
    cards,
    recommended,
    comparison: whyText,
    productMeta: {
      brand: pr.brand, domain: pr.domain, source: pr.source, note: pr.note,
      keyFactors: pr.keyFactors || [],
      priceComparison: pr.priceComparison || [],   // same item across sites
      buyAdvice: pr.buyAdvice || null,             // buy-now-vs-wait + deals
      alternatives: pr.alternatives || [],         // competing products from other brands
    },
  }
}

// Classify a task so the UI knows whether an "Order" action makes sense. News/info/learning tasks
// should NEVER show a buy button — that was the "latest news shows purchase button" bug.
// Each info type gets its OWN playbook (Manvir 2026-07-12: "every info has its own type of
// varieties"). Order matters: news → purchase → health → learn → compare → plan → info.
// Only 'purchase' may ever show an Order button in the UI; new kinds are non-purchasable.
function classifyKind(goal) {
  const g = (goal || '').toLowerCase()
  if (/\b(news|latest|happening|update on|headlines|current (events|affairs|situation)|weather|forecast|score|results?)\b/.test(g)) return 'info'
  if (/\b(buy|order|purchase|shop|deal|price|cheapest|best (deal|price)|under ₹|under rs|book (a|an|the)?\s*(flight|hotel|cab|ticket))\b/.test(g)) return 'purchase'
  if (/\b(sleep|diet|nutrition|workout|exercise|protein|creatine|vitamin|supplement|weight (loss|gain)|fitness|hrv|recovery|injur\w+|pain|stress|anxiety|hydration|posture|stamina|energy levels?)\b/.test(g)) return 'health'
  if (/\b(learn|study plan|roadmap|master(ing)?|course|tutorial|teach me|prepare (for|me)|interview prep|get better at|improve my (coding|dsa|english|skills))\b/.test(g)) return 'learn'
  if (/\bvs\.?\b|\bcompare\b|\bwhich (is|one is|would be)\b.*\b(better|best)\b|\bshould i (choose|pick|go with|switch|use)\b/.test(g)) return 'compare'
  if (/\b(plan|itinerary|trip|schedule|routine|how (do|to)|advice|guide|prepare|roadmap)\b/.test(g)) return 'plan'
  return 'info'   // default to non-purchasable so we never wrongly offer to buy
}

// ── Public API ────────────────────────────────────────────────────────────────
function newId() { return `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` }

// Run a fresh task end-to-end.
// Two-phase by design: first call SCOPES (web-informed) + personalizes (memory) and, if the
// task has critical unknowns, returns { needsClarification, questions } WITHOUT doing the full
// run. Caller passes the user's `answers` back in to actually execute. Pass skipClarify:true
// to run straight through (Junior decides best-effort).
export async function runTask(goal, { id: providedId, context = '', answers = '', skipClarify = false, onProgress = () => {} } = {}) {
  const id = providedId || newId()

  // Personalize: what Junior knows about people named in the goal — and about MANVIR himself
  // (location/terrain, devices, patterns), which is what makes purchase questions smart.
  const personContext = gatherPersonContext(goal)
  if (personContext) onProgress('personalized', { people: personContext.split('\n').length })
  const kind = classifyKind(goal)
  const isPurchase = kind === 'purchase'
  const selfContext = kind !== 'info' ? gatherSelfContext(kind) : ''

  // Scope: research the landscape + identify critical questions.
  onProgress('scoping', { goal })
  const scope = await scopeTask(goal, personContext, selfContext, kind)

  // Clarification gate — ask before doing, unless answered or in autopilot.
  if (scope.questions.length && !answers && !skipClarify) {
    const draft = { id, goal, status: 'awaiting_clarification', personContext, scope, createdAt: new Date().toISOString() }
    writeTask(draft)
    return { ok: true, id, needsClarification: true, questions: scope.questions, bestDirection: scope.bestDirection }
  }

  // AUTOPILOT: no answers + skipClarify → understand the task space, then resolve the
  // dimensions from Manvir's profile/defaults instead of asking him.
  let autopilot = null
  if (!answers && skipClarify && scope.questions.length) {
    onProgress('mapping_space', { goal })
    const space = await mapTaskSpace(goal)
    onProgress('space', { dimensions: (space.dimensions || []).map(d => d.name) })
    autopilot = await autopilotResolve(goal, space, personContext, scope.questions)
    onProgress('autopilot_resolved', { variants: (autopilot.variants || []).length })
  }

  // For travel / time-sensitive tasks, VALIDATE current conditions/safety from credible
  // sources before recommending — so Junior can push back ("don't go now, there's a landslide
  // advisory") only when the data is real, never on sensationalist news.
  let validated = null
  if (/\b(trip|travel|visit|go to|tour|vacation|holiday|trek|getaway|plan a|should i go)\b/i.test(goal)) {
    onProgress('validating', { goal })
    try {
      const { getValidatedInfo } = await import('../tools/validatedWeb.js')
      validated = await getValidatedInfo(`${goal} current safety weather advisory road conditions 2026`)
      onProgress('validated', { confidence: validated.confidence, corroborated: validated.corroborated })
    } catch {}
  }
  // HEALTH claims get the same credible-source treatment as travel safety — advice must stand on
  // evidence/guidelines, never on one blog's opinion.
  else if (kind === 'health') {
    onProgress('validating', { goal })
    try {
      const { getValidatedInfo } = await import('../tools/validatedWeb.js')
      validated = await getValidatedInfo(`${goal} medical evidence guidelines recommendations`)
      onProgress('validated', { confidence: validated.confidence, corroborated: validated.corroborated })
    } catch {}
  }

  // Assemble the real context the planner/steps will use.
  const fullContext = [
    context,
    selfContext && `What Junior knows about Manvir:\n${selfContext}`,
    personContext && `People involved:\n${personContext}`,
    scope.bestDirection && `Best direction from live research: ${scope.bestDirection}`,
    answers && `User's answers to clarifying questions: ${answers}`,
    autopilot?.resolved && `AUTOPILOT decided direction (Manvir unavailable): ${autopilot.resolved}`,
    autopilot?.variants?.length && `Also worth planning as variants: ${autopilot.variants.join(' | ')}`,
    validated?.summary && `VALIDATED current conditions (from CREDIBLE sources — sensationalist Indian TV news was distrusted; confidence: ${validated.confidence}): ${validated.summary}${validated.caution ? ' — CAUTION: ' + validated.caution : ''}`,
  ].filter(Boolean).join('\n\n')

  // ── Fast PURCHASE path — structured product research ONLY (no generic DAG) ──────
  // Shopping tasks used to run the 5-step web DAG AND product research — double the work, and the DAG
  // (serialized gemma + slow page fetches) is exactly where it hung for minutes. For a purchase we skip
  // the DAG entirely: researchProducts is the whole job (brand-scoped, links/images/pros-cons), and a
  // short verdict is written from the products. Fast, and it's what actually populates the Do cards.
  if (isPurchase) {
    onProgress('researching_products', { goal })
    const task = { id, goal, context: fullContext, personContext, scope, answers, autopilot, status: 'running', steps: [], completedSteps: [], kind: 'purchase', createdAt: new Date().toISOString() }
    writeTask(task)
    let cardOut = await purchaseCards(task, onProgress).catch(e => { console.warn('[taskRunner] purchaseCards:', e.message); return null })
    // Generic category ("mountain bike") → search surfaced magazines/guides instead of products.
    // Retry ONCE with a sharpened commerce query built from the category + his stated budget +
    // the scope's own direction (which already corrected MTB → hybrid for his plains terrain).
    if (looksLikeJunkResearch(cardOut)) {
      const category = goal.replace(/\b(i (want|need|would like) to buy|buy|purchase|get me|find me|for me)\b/gi, ' ').replace(/\s+/g, ' ').trim()
      const budget = (String(answers).match(/(\d[\d,]{3,})/) || [])[1]
      const redirect = (scope.bestDirection.match(/'([^']{3,30})'|"([^"]{3,30})"/) || [])[1]
      const better = `best ${redirect || category}${budget ? ` under ₹${budget}` : ''} India buy online`
      onProgress('research_retry', { query: better })
      console.log(`[taskRunner] product research came back junk — retrying as: "${better}"`)
      const retry = await purchaseCards({ ...task, goal: better }, onProgress).catch(() => null)
      if (retry?.cards?.length && !looksLikeJunkResearch(retry)) cardOut = retry
    }
    if (cardOut && cardOut.cards.length) {
      const enrich = await purchaseEnrichment(goal, cardOut.cards[0], answers, selfContext, onProgress)
      task.cards = cardOut.cards
      task.recommended = cardOut.recommended
      task.comparison = cardOut.comparison
      task.productMeta = { ...(cardOut.productMeta || {}), personalAngle: enrich.angle || null }
      task.deliverable = [buildPurchaseVerdict(cardOut, { saleSoon: enrich.saleSoon }), enrich.angle, enrich.watchLine].filter(Boolean).join('\n\n')
      task.status = 'done'
      writeTask(task)
      onProgress('cards', { count: cardOut.cards.length, recommended: cardOut.recommended })
      return { ok: true, id, deliverable: task.deliverable, cards: task.cards, recommended: task.recommended, comparison: task.comparison, productMeta: task.productMeta, kind: 'purchase', steps: [] }
    }
    // Nothing found via the product path → fall through to the generic DAG as a backstop.
    onProgress('planning', { goal })
  }

  onProgress('planning', { goal })
  const steps = await plan(goal, fullContext)
  if (!steps.length) return { ok: false, error: 'could not plan this task' }

  const task = { id, goal, context: fullContext, personContext, scope, answers, autopilot, status: 'running', steps, completedSteps: [], createdAt: new Date().toISOString() }
  writeTask(task)
  onProgress('plan', { steps: steps.map(s => `${s.id}:${s.goal}`) })

  await runSteps(task, onProgress)

  onProgress('synthesizing', {})
  // Purchase tasks already returned via the fast product path above; anything reaching here is a
  // plan/info task (or a purchase whose product path found nothing) → generic prose cards.
  const [{ deliverable, decisions }, cardOut] = await Promise.all([
    synthesize(task),
    synthesizeCards(task).catch(() => ({ cards: [], recommended: '', comparison: '' })),
  ])
  task.status = decisions ? 'awaiting_user' : 'done'
  task.deliverable = deliverable
  task.decisions = decisions
  task.cards = cardOut.cards
  task.recommended = cardOut.recommended
  task.comparison = cardOut.comparison
  task.productMeta = cardOut.productMeta || null
  task.kind = kind
  // A purchase that reached here came through the DAG fallback — it still gets the full
  // intelligence layer (personal angle + sale timing + auto price-watch), same as the fast path.
  // Cards may be empty even when the verdict names a pick (search variance), so fall back to the
  // recommendation named in the deliverable text (the **bold** pick) for the angle + watch.
  if (kind === 'purchase' && !decisions && task.deliverable) {
    const topCard = cardOut.cards?.[0] || {
      title: (String(task.deliverable).match(/\*\*([^*]{3,60})\*\*/) || [])[1] || cardOut.recommended || goal,
      price: null, url: null,
    }
    const enrich = await purchaseEnrichment(goal, topCard, answers, selfContext || gatherSelfContext('purchase'), onProgress)
    task.productMeta = { ...(task.productMeta || {}), personalAngle: enrich.angle || null }
    task.deliverable = [task.deliverable, enrich.angle, enrich.watchLine].filter(Boolean).join('\n\n')
  }
  // Typed enrichment for the other playbooks — the personal layer no generic search produces.
  // Health additionally gets his LIVE baseline (real numbers, zero LLM) + an honest footer.
  else if (['health', 'learn', 'plan', 'compare'].includes(kind) && !decisions && task.deliverable) {
    const ANGLE = {
      health: `(1) tie the advice to HIS live numbers/patterns quoted above — reference them explicitly, never invent numbers, (2) how Junior will actively help (I track his sleep/HR/steps daily and can remind/check in), (3) one honest caution.`,
      learn:  `(1) fit the plan to his REAL background (he ships production systems — start at his level, cut beginner filler), (2) how Junior can support daily (reminders, practice check-ins, progress tracking), (3) one honest "the hardest part will be…".`,
      plan:   `(1) fit it to his actual life (location, late-night schedule, budget reality), (2) what Junior will watch for him (timing, weather, bookings), (3) one honest risk.`,
      compare: `(1) which side fits HIM specifically and why in one line — take a side, (2) what single fact would flip the verdict, (3) one honest caveat.`,
    }
    try {
      onProgress('personal_fit', {})
      const raw = await callGemma(
        `Junior is Manvir's personal AI assistant (voice on phone + Mac, tracks his health/activity/music daily, sends proactive help).
What Junior knows about Manvir:\n${selfContext || gatherSelfContext(kind) || '(little)'}
${answers ? `His answers on this task: ${answers}\n` : ''}Task: "${goal}". The research brief he'll read is above this note.
Write 2-3 SHORT sentences, direct address ("For you…"): ${ANGLE[kind]} No fluff, no generic advice.`,
        { temperature: 0.4 })
      const angle = String(raw || '').trim().split('\n').filter(Boolean).join(' ').slice(0, 420)
      if (angle) task.deliverable = `${task.deliverable}\n\n${angle}`
    } catch {}
    if (kind === 'health') {
      try {
        const h = JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'health_snapshot.json'), 'utf8'))
        const base = [
          h.sleep?.asleepMinutes ? `sleep ${(h.sleep.asleepMinutes / 60).toFixed(1)}h` : null,
          h.restingHR ? `resting HR ${h.restingHR}` : null,
          h.hrv ? `HRV ${Math.round(h.hrv)}ms` : null,
          h.steps != null ? `${Math.round(h.steps)} steps today` : null,
        ].filter(Boolean).join(' · ')
        if (base) task.deliverable += `\n\nYour live baseline right now: ${base}. I'll keep tracking these daily.`
      } catch {}
      task.deliverable += `\n\n(Research, not medical advice — anything persistent or painful, see a doctor.)`
    }
  }
  writeTask(task)
  onProgress('cards', { count: cardOut.cards.length, recommended: cardOut.recommended })
  return { ok: true, id, deliverable: task.deliverable, decisions, cards: cardOut.cards, recommended: cardOut.recommended, comparison: cardOut.comparison, productMeta: task.productMeta || null, kind: task.kind, steps: steps.map(s => s.goal) }
}

// Continue a task after the user answers the decisions — SAME loop, reads the SAME files,
// so context is preserved. answer = the user's choices ("Hotel X, June 20-23").
export async function continueTask(id, answer, { onProgress = () => {} } = {}) {
  const task = readTask(id)
  if (!task) return { ok: false, error: 'task not found' }
  task.decisionsAnswered = answer
  // Add follow-up action steps based on the user's choice (e.g. prepare the booking).
  const followUp = { id: `act_${Date.now().toString(36)}`, goal: `Act on user's choice: ${answer}`, query: '', dependsOn: [] }
  const findings = task.steps.map(s => readStepResult(task.id, s.id)).filter(Boolean)
  const prompt = `You are Junior. Task: "${task.goal}". You gathered:
${findings.map(f => `- ${f.goal}: ${f.finding}`).join('\n')}
Manvir chose: "${answer}".
Produce the finalized plan reflecting his choice, and a clear ACTION CHECKLIST of what happens next (what Junior will do, what needs Manvir — e.g. payment). Output only that, no reasoning.`
  const result = await callGemma(prompt, { temperature: 0.3 })
  writeStepResult(task.id, followUp.id, { id: followUp.id, goal: followUp.goal, finding: result, at: new Date().toISOString() })
  task.steps.push(followUp); task.status = 'finalized'; task.finalPlan = result
  writeTask(task)
  return { ok: true, id, finalPlan: result }
}

// ── Real-time conversation over a task's findings ────────────────────────────────
// The "platform to discuss": Manvir asks anything and Junior answers like a real teacher/expert —
// explains the WHY, not just the what. It also FETCHES on demand: real images to look at, and fresh
// web info for anything the findings don't cover ("junior fetch whatever I ask for"). Never auto-buys.
export async function chatAboutTask(id, message, history = []) {
  const task = readTask(id)
  if (!task) return { ok: false, error: 'task not found' }
  const findings = task.steps.map(s => readStepResult(task.id, s.id)).filter(Boolean)
  const body  = findings.map((f, i) => `STEP ${i + 1} — ${f.goal}\n${f.finding}`).join('\n\n')
  const cards = Array.isArray(task.cards) ? task.cards : []
  const cardList = cards.map((c, i) => `${i + 1}. ${c.title}${c.price ? ` (${c.price})` : ''}`).join('; ')
  const convo = (history || []).slice(-6)
    .map(m => `${m.role === 'user' ? 'Manvir' : 'Junior'}: ${m.text}`).join('\n')

  // 1) Understand what he's asking for — so Junior can go FETCH it, not just talk from memory.
  const intent = parseJSON(await callGemma(
    `Classify what Manvir wants, so Junior can fetch the right thing.
Task: "${task.goal}". Options he's looking at: ${cardList || '(none)'}.
He said: "${message}"
Output ONLY JSON: {"wantsImages":true/false,"wantsFreshInfo":true/false,"subject":"the exact thing/product/topic he's asking about (for image or web lookup)","searchQuery":"a good web query if fresh info is needed"}`,
    { json: true }), { wantsImages: false, wantsFreshInfo: false, subject: '', searchQuery: '' })

  // 2) FETCH real images when he wants to SEE something. Prefer a matching option's own real image,
  // then widen with an image search of the exact subject — so follow-ups have real pictures too.
  let images = []
  if (intent.wantsImages) {
    const subj = intent.subject || task.goal
    const match = cards.find(c => subj && c.title?.toLowerCase().includes(subj.toLowerCase().slice(0, 12)))
    if (match?.image) images.push(match.image)
    try {
      const imgs = await imageSearch(`${subj} product`, 6)
      for (const im of imgs) if (im.image && !images.includes(im.image)) images.push(im.image)
    } catch {}
    images = images.slice(0, 6)
  }

  // 3) FETCH fresh info for anything the findings don't already cover.
  let fresh = '', sources = []
  if (intent.wantsFreshInfo) {
    try {
      const hits = await webSearch(intent.searchQuery || message, 6)
      if (Array.isArray(hits) && hits.length) {
        sources = hits.slice(0, 3).map(h => h.url)
        const pages = await Promise.all(hits.slice(0, 3).map(h => fetchPage(h.url, 2500).catch(() => null)))
        const pageText = pages.filter(p => p?.text).map(p => `── ${p.title || p.url}\n${p.text.slice(0, 1800)}`).join('\n\n')
        fresh = [hits.map((h, i) => `[${i + 1}] ${h.title} — ${h.snippet}`).join('\n'), pageText].filter(Boolean).join('\n\n')
      }
    } catch {}
  }

  // 4) Answer like a real teacher — explain, give the WHY and the trade-offs, grounded in real data.
  const prompt = `You are Junior, explaining things to Manvir the way a brilliant, warm teacher or a knowledgeable friend would — not a search box and not a dry report. Talk TO him.
Topic / task: "${task.goal}".
What you already found (real details — names, prices, specs):
${body || '(no prior findings)'}
${cardList ? `\nOptions on the table: ${cardList}\n` : ''}${task.finalPlan ? `\nYour recommendation:\n${task.finalPlan}\n` : ''}${fresh ? `\nFRESH info you just looked up for this question:\n${fresh}\n` : ''}${images.length ? `\n(You are also showing him ${images.length} real photos alongside this answer.)\n` : ''}${convo ? `\nConversation so far:\n${convo}\n` : ''}
Manvir now says: "${message}"

How to answer:
- TEACH. Give the direct answer first, then the WHY behind it and the trade-offs that matter, in plain language. Use concrete real numbers/specs from above. If you fetched fresh info, weave it in naturally.
- Match the depth to the question — a quick "which is better?" gets a crisp verdict + reason; "explain X" gets a real, structured explanation a person would actually give.
- Be conversational, not a bullet dump. Anticipate his likely next question and address it.
- If he asked you to DO something (buy, book, order, place, pay), say exactly what you'll do and ask for explicit go-ahead — NEVER buy or commit money on your own.
- If you genuinely don't know and couldn't find it, say so honestly and offer the next step.
Output ONLY the spoken-style answer.`
  const reply = await callGemma(prompt, { temperature: 0.45 })
  return { ok: true, reply: reply.trim(), images, sources }
}
