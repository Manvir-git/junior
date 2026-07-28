import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { FILES, MEMORY_FILES, TIMING, JUNIOR_DIR } from '../constants.js'
import { ownerName } from '../profile.js'
import { ollamaInFlight } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const FOCUS_FILE         = FILES.FOCUS_EVENTS
const MAC_ACTIVITY_FILE  = FILES.MAC_ACTIVITY
const ACTIVITY_FILE      = FILES.CURRENT_ACTIVITY
const SCREEN_FILE        = FILES.SCREEN_CONTEXT
const DRAFT_FILE         = FILES.CHAT_DRAFT
const STATE_FILE         = FILES.STATE
const MODE_FILE          = FILES.MODE
const LIFE_LOG_FILE      = FILES.LIFE_LOG
const COMMAND_QUEUE_FILE = FILES.COMMAND_QUEUE

let _lastSpeakTs = 0
let _synthTimer  = null

// ── Brain state — tracks what Junior currently understands ────────────────────
let _errorText     = null    // error text currently active in VS Code
let _errorSince    = 0       // when that error first appeared
let _lastLLMCallTs = 0       // last time deepUnderstand() was called
let _lastDraftText = null    // last draft text sent to LLM
let _lastDraftTs   = 0       // when draft LLM was last called
let _musicSession  = []      // songs played in current music session

const LLM_COOLDOWN    = TIMING.CALENDAR_CACHE_MS  // 5 min between understand calls
const STUCK_THRESHOLD = TIMING.CALENDAR_CACHE_MS  // 5 min stuck = offer help
const DRAFT_COOLDOWN  = 30 * 1000                 // 30s between draft LLM calls

// ── LLM helpers ───────────────────────────────────────────────────────────────

// ── Two-model, two-pass local inference ──────────────────────────────────────
// Pass 1 (always):   hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M   — plain text summary, no JSON pressure
// Pass 2 (gated):    hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M + Ollama JSON schema constraint
//                    Only runs when keyword pre-filter detects likely action.
//                    Schema constraint = model CANNOT output invalid JSON.

async function ollamaChat(model, messages, maxTokens, schema = null, timeoutMs = 12000) {
  // think:false — capped calls otherwise burn the whole num_predict budget in the E4B thinking channel
  // and return EMPTY content (the 2026-07-16 silent-empty bug).
  const body = { model, messages, stream: false, think: false, options: { temperature: 0, num_predict: maxTokens } }
  if (schema) body.format = schema
  const res = await fetch(OLLAMA_URL + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) return null
  const data = await res.json()
  return data.message?.content?.trim() || null
}

// Legacy wrapper — called by existing code with single prompt string
// Internally splits into 2-pass approach for chat understanding
async function callLocalLLM(prompt, maxTokens = 200, timeoutMs = 12000) {
  // Simple pass: used for non-chat contexts (code, terminal, browser, nightly synthesis)
  // These still use hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M with JSON extraction
  const res = await ollamaChat(MODELS.GEMMA, [{ role: 'user', content: prompt }], maxTokens, null, timeoutMs)
  if (!res) return null
  const match = res.match(/\{[\s\S]*\}/)
  try { return match ? JSON.parse(match[0]) : null } catch { return null }
}

function patchActivityFile(patch) {
  try {
    const act = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    const updated = { ...act, ...patch }
    const tmp = ACTIVITY_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(updated, null, 2))
    fs.renameSync(tmp, ACTIVITY_FILE)
  } catch {}
}

// ── Life memory — builds Manvir's long-term model from observed facts ────────
// Every chat read that produces a summary runs passive extraction.
// Every fired action logs a structured fact.
// Nightly synthesis rolls all of this into manvir_profile.json.

// Dedup: same category+text won't log again within 30 minutes
const _loggedFacts = new Map()  // key → timestamp

function logLifeFact(category, text, meta = {}) {
  try {
    const key = `${category}:${text.slice(0, 60)}`
    const last = _loggedFacts.get(key) || 0
    if (Date.now() - last < 30 * 60 * 1000) return  // already logged within 30min
    _loggedFacts.set(key, Date.now())
    const entry = { ts: new Date().toISOString(), category, text, ...meta }
    fs.appendFileSync(LIFE_LOG_FILE, JSON.stringify(entry) + '\n')
    console.log(`[memory] ${category}: ${text.slice(0, 70)}`)
  } catch {}
}

// Runs on every English summary produced by hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M — zero LLM, pure regex
// Summary is already in English so patterns are clean and reliable
const PASSIVE_SIGNALS = [
  { cat: 'purchase_confirmed',  re: /\b(order(?:ed|s)?|bought|purchased|placed.{0,10}order|got delivered)\b/i },
  { cat: 'purchase_interest',   re: /\b(want(?:s)? to buy|need(?:s)? (?:a |an )?[\w ]{2,20}|looking for|going to (?:buy|order|get)|considering)\b/i },
  { cat: 'social_commitment',   re: /\b(will meet|going to meet|plan(?:ned)? to meet|confirmed.*meet|pakka|milte hain)\b/i },
  { cat: 'personal_commitment', re: /\b(promised|agreed to|will (?:do|call|fix|check|send|handle)|i('ll| will))\b/i },
  { cat: 'trip_plan',           re: /\b(trip|travel|going to|visiting|booking (?:flight|hotel|train))\b/i },
  { cat: 'health_note',         re: /\b(not feeling well|feeling sick|headache|fever|cold|doctor|medicine|pain)\b/i },
  { cat: 'financial',           re: /\b(got paid|received salary|received payment|paid|₹|rs\.?\s*\d[\d,]+|\d[\d,]+\s*(?:rupees?|rs))\b/i },
  { cat: 'relationship_info',   re: /\b(best friend|close friend|girlfriend|boyfriend|gf|bf|family|bro|sis)\b/i },
  { cat: 'location_visit',      re: /\b(going to|visiting|at|reached|arrived in) (?:delhi|mumbai|bangalore|chandigarh|amritsar|goa|manali|shimla|jaipur|ludhiana|jalandhar)\b/i },
]

function extractPassiveFacts(summary, contact, app) {
  if (!summary || summary.length < 10) return
  for (const { cat, re } of PASSIVE_SIGNALS) {
    if (re.test(summary)) {
      logLifeFact(cat, summary.slice(0, 150), { contact: contact || null, app, source: 'chat_summary' })
    }
  }
}

// ── Deep understanding — called when something worth thinking about happens ───

async function deepUnderstand(activity) {
  const now = Date.now()
  if (now - _lastLLMCallTs < LLM_COOLDOWN) return
  _lastLLMCallTs = now

  const n = activity.now ?? {}
  const stuckMins = _errorSince ? Math.round((now - _errorSince) / 60000) : 0

  const lines = [
    `Activity: ${n.what || n.classification}`,
    n.file    ? `File: ${n.file}`       : null,
    n.project ? `Project: ${n.project}` : null,
    `Session: ${n.sessionMinutes ?? 0} min`,
    n.hasError  ? `Error: ${n.errorText}` : null,
    stuckMins   ? `Stuck on error for: ${stuckMins} min` : null,
    n.lastCommand ? `Last terminal cmd: ${n.lastCommand}` : null,
  ].filter(Boolean).join('\n')

  const prompt = `You are Junior's reasoning core, watching ${ownerName()}'s screen.
Junior has these tools: read files, run shell commands, search web, answer coding questions, draft messages.

Current context:
${lines}

Reply ONLY as JSON:
{"understanding":"one sentence what ${ownerName()} is trying to do","canHelp":true/false,"offer":"specific Junior offer e.g. read X file and find the bug — or null","urgency":"low|medium|high"}`

  try {
    const result = await callLocalLLM(prompt, 150)
    if (!result) return
    patchActivityFile({ understanding: { ...result, updatedAt: new Date().toISOString() } })
    console.log(`[brain] ${result.understanding?.slice(0, 70)} | help:${result.canHelp} urgency:${result.urgency}`)

    // Only proactively speak if urgency=high, canHelp=true, and not spoken recently
    if (result.canHelp && result.urgency === 'high' && result.offer) {
      const minsSince = (now - _lastSpeakTs) / 60000
      if (minsSince > 20) {
        await sendProactiveMessage(`💡 ${result.offer}`).catch(() => {})
      }
    }
  } catch (e) {
    console.log('[brain] LLM error:', e.message?.slice(0, 60))
  }
}

// ── Chat: single-pass combined understanding ──────────────────────────────────
// One LLM call does everything: summary, tone, intent classification.
// No keyword gates — the model reads full context and decides what's happening.
// intent enum:
//   research       → Manvir said he'd look something up → queue full agent search
//   plan_confirmed → both parties confirmed a plan/trip/meetup
//   buy            → Manvir himself wants to buy something
//   food           → Manvir wants to eat/order something specific
//   movie          → Manvir wants to watch something
//   reminder       → Manvir has a commitment at a specific time
//   none           → casual chat, suggestions from others, notifications — do nothing

const CHAT_SCHEMA = {
  type: 'object',
  properties: {
    summary:   { type: 'string' },
    tone:      { type: 'string', enum: ['neutral','romantic','tense','playful','supportive','excited','apologetic'] },
    intent:    { type: 'string', enum: ['research','plan_confirmed','buy','food','movie','reminder','none'] },
    topic:     { type: 'string' },
    question:  { type: 'string' },
    time:      { type: 'string' },
    confirmed: { type: 'boolean' },
  },
  required: ['summary', 'tone', 'intent', 'confirmed'],
  additionalProperties: false,
}

// Fast question extractor — dedicated micro-LLM call, no keywords or regex
// Returns the question Manvir said he'd look up, or null if none found
async function extractResearchQuestion(content, contact) {
  const snippet = content.slice(-600)
  const res = await ollamaChat(
    MODELS.GEMMA,
    [{
      role: 'user',
      content: `Conversation:\n${snippet}\n\nDid ${ownerName()} (not the other person) just indicate he will look something up, check, or search for an answer to a specific question?\nIf yes: return ONLY that question on one line (exact or paraphrased from the conversation).\nIf no: return the word none\n\nReply with either the question or "none" — nothing else.`,
    }],
    50
  )
  if (!res) return null
  const q = res.trim().replace(/^["'`]|["'`]$/g, '').replace(/^(question:|q:)\s*/i, '')
  if (!q || q.toLowerCase() === 'none' || q.length < 8 || q.length > 300) return null
  return q
}

// Push a task to command_queue.json for the main bot to process with full tool access
function queueForAgent(message, meta = {}) {
  try {
    let queue = []
    try { queue = JSON.parse(fs.readFileSync(COMMAND_QUEUE_FILE, 'utf8')) } catch {}
    queue.push({
      id:        `chat_${Date.now()}`,
      message,
      source:    'chat_observer',
      meta,
      ts:        new Date().toISOString(),
      processed: false,
    })
    if (queue.length > 30) queue = queue.slice(-30)
    fs.writeFileSync(COMMAND_QUEUE_FILE, JSON.stringify(queue, null, 2))
    console.log(`[brain] queued for agent: "${message.slice(0, 80)}"`)
    return true
  } catch (e) {
    console.error('[brain] queue error:', e.message)
    return false
  }
}

async function understandChatTwoPass({ app, contact, content, focusedText }) {
  let personRelation = ''
  let memCtx = ''
  if (contact) {
    try {
      const people = JSON.parse(fs.readFileSync(MEMORY_FILES.PEOPLE, 'utf8'))
      const key    = contact.toLowerCase().split(/\s/)[0]
      const person = people[key]
      if (person) {
        personRelation = person.relation || person.relationship || ''
        const topics   = person.recent_topics?.slice(0, 3).join(', ') || ''
        memCtx = `${contact}${personRelation ? ' (' + personRelation + ')' : ''}${topics ? ', recent topics: ' + topics : ''}`
      }
    } catch {}
  }

  const snippet = content.slice(0, 1800)
  const typing  = focusedText ? `\n${ownerName()} is currently typing: "${focusedText.slice(0, 200)}"` : ''

  // ── Fast question extractor + full analysis — both LLM, no keywords ──────────
  // extractResearchQuestion (~50 tokens) resolves first; full analysis runs after.
  // Both are pure LLM — no regex, no keyword gates.

  // Single combined LLM call — summary + tone + intent in one shot
  const prompt = `You are Junior, an AI watching ${ownerName()}'s ${app} chat.
The OTHER person in this conversation is: ${contact || 'unknown'}${memCtx ? ` (${memCtx})` : ''}.
Messages are often Hinglish (Hindi in Roman script). Understand them literally.
${typing}

CONVERSATION:
${snippet}

Analyze and return JSON with:
- summary: 2-3 sentence plain English summary of what was discussed
- tone: emotional tone of the conversation
- intent: what Junior should DO based on this conversation:
    "research"       — Manvir indicated he would look something up for someone OR himself
                       (ANY phrasing: "lemme check", "dekhta hun", "bata deta", "searching", "ok let me find", etc.)
                       → Junior will search and send the answer
    "plan_confirmed" — BOTH people confirmed a plan/trip/meetup (clear agreement from Manvir's side)
    "buy"            — Manvir himself expressed intent to buy something specific
    "food"           — Manvir himself expressed intent to eat/order something specific
    "movie"          — Manvir himself wants to watch something specific
    "reminder"       — Manvir has a commitment at a specific time
    "none"           — casual conversation, other person's suggestion, notification, no clear action needed
- topic: short label (plan name, item to buy, etc.) — empty string if intent is none/research
- question: the exact question to research — only for intent="research", otherwise empty string
- time: specific time/date if intent is reminder/plan, otherwise empty string
- confirmed: true only if the intent is NOT "none" AND the action is clearly Manvir's own intent

KEY RULES:
- If the other person suggests something but Manvir doesn't agree/respond → intent="none"
- Bank messages, notifications, promotions → intent="none"
- Manvir saying he'll check something = research, even if phrased casually ("ok", "dekh leta", "haan search karta")
- Only set confirmed=true when you're certain this is something the user themself wants to do or find out`

  // Start fast extractor and full analysis simultaneously
  const fastExtractPromise = extractResearchQuestion(content, contact)
  const fullAnalysisPromise = ollamaChat(MODELS.GEMMA, [{ role: 'user', content: prompt }], 220, CHAT_SCHEMA)

  // Fast extractor resolves first (fewer tokens) — queue research immediately
  const fastQuestion = await fastExtractPromise
  if (fastQuestion) {
    const fastKey = `research:${fastQuestion.slice(0, 50)}`
    if (!_handledActions.has(fastKey)) {
      _handledActions.add(fastKey)
      persistHandledAction(fastKey)
      const ctx = contact ? ` (context: asked by ${contact})` : ''
      queueForAgent(
        `${fastQuestion}${ctx} — find the best answer and tell me directly and concisely.`,
        { trigger: 'fast_research', contact, question: fastQuestion }
      )
      console.log(`[brain] fast research queued: "${fastQuestion.slice(0, 80)}"`)
    }
  }

  const raw = await fullAnalysisPromise
  if (!raw) return

  let result
  try {
    result = typeof raw === 'object' ? raw : JSON.parse(raw)
  } catch { return }

  const summary      = (result.summary ?? '').replace(/^(here(?:'s| is) (?:a )?(?:brief )?summary[^:\n]*:\s*\n+|summary:\s*\n+)/i, '').trim()
  const emotionalTone = result.tone ?? 'neutral'

  if (!summary) return

  patchActivityFile({
    screenContext: {
      app, contentType: 'chat',
      contact: contact || null,
      preview: content.slice(0, 80).replace(/\n/g, ' ') + '…',
      summary,
      emotionalTone,
      updatedAt: new Date().toISOString(),
    }
  })
  console.log(`[brain] chat (${app}): ${summary.slice(0, 70)} | tone: ${emotionalTone} | intent: ${result.intent}`)

  if (contact) saveChatSummary(contact, app, summary, emotionalTone, content).catch(() => {})
  extractPassiveFacts(summary, contact, app)

  // Nothing to act on
  if (!result.intent || result.intent === 'none' || !result.confirmed) return
  if (!result.topic && !result.question) return

  const label    = result.topic || result.question || ''
  const dedupeKey = `${result.intent}:${label.slice(0, 50)}`
  if (_handledActions.has(dedupeKey)) return
  _handledActions.add(dedupeKey)
  persistHandledAction(dedupeKey)

  // ── Research: queue full agent search, Junior delivers the answer ────────────
  if (result.intent === 'research' && result.question) {
    const q   = result.question.slice(0, 300)
    const ctx = contact ? ` (context: asked by ${contact} in conversation)` : ''
    queueForAgent(
      `${q}${ctx} — find the best answer and send it to me concisely.`,
      { trigger: 'chat_research', contact, question: q, summary }
    )
    return
  }

  // ── Plan / buy / food / movie / reminder: confirmed Manvir intent → notify ───
  const typeMap = { plan_confirmed: 'plan', buy: 'buy', food: 'food', movie: 'movie', reminder: 'reminder' }
  const actionType = typeMap[result.intent]
  if (actionType) {
    await handleChatAction(
      { type: actionType, query: label, title: label, time: result.time || null },
      contact,
      summary
    ).catch(() => {})
  }
}

// ── Screen understanding — fires on any meaningful screen change ──────────────

async function understandScreen({ app, contentType, contact, content, focusedText, windowTitle }) {
  if (contentType === 'chat') {
    return understandChatTwoPass({ app, contact, content, focusedText })
  }

  // Non-chat: single pass with hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M (code, terminal, browser, document)
  let contextDesc, replyFormat
  if (contentType === 'code') {
    contextDesc = `${ownerName()} is coding in ${app}. Window: ${windowTitle}\n\n${content.slice(0, 1500)}${focusedText ? `\n\nCursor at: "${focusedText.slice(0, 200)}"` : ''}`
    replyFormat = `{"understanding":"one sentence on what the user is building or debugging","canHelp":true/false,"offer":"specific offer e.g. read X file, explain error — or null","hasError":true/false}`
  } else if (contentType === 'terminal') {
    contextDesc = `${ownerName()} is in terminal. Window: ${windowTitle}\n\n${content.slice(0, 1000)}`
    replyFormat = `{"understanding":"one sentence on what just ran","canHelp":true/false,"offer":"specific offer or null","hasError":true/false}`
  } else {
    contextDesc = `${ownerName()} is on ${app}. Window: ${windowTitle}\n${content.slice(0, 800)}`
    replyFormat = `{"understanding":"one sentence on what the user is doing","canHelp":true/false,"offer":"specific offer or null"}`
  }

  const prompt = `You are Junior's brain — an observer. Describe what is literally on screen.
Do NOT use background knowledge about the user. Only describe what the content actually says.

${contextDesc}

Reply ONLY as JSON: ${replyFormat}`

  try {
    const result = await callLocalLLM(prompt, 150)
    if (!result) return

    patchActivityFile({
      screenContext: {
        app, contentType,
        windowTitle,
        preview: content.slice(0, 80).replace(/\n/g, ' ') + '…',
        ...result,
        updatedAt: new Date().toISOString(),
      }
    })
    const understanding = result.understanding || ''
    console.log(`[brain] ${contentType} (${app}): ${understanding.slice(0, 70)}`)
  } catch {}
}

// ── Save chat summary to people.json + auto-extract structured facts ──────────

async function saveChatSummary(contact, app, summary, tone, rawContent) {
  try {
    // Reject junk "contacts" before they pollute the people store (audit #4: screen-scrape artifacts,
    // app names, and the user HIMSELF were being minted as people).
    const cname = String(contact || '').trim()
    const APP_NAMES = /^(whatsapp|instagram|imessage|messages|telegram|snapchat|status|broadcast|notifications?|settings|general)$/i
    if (cname.length < 2 || APP_NAMES.test(cname) || /^[\d\s+()-]+$/.test(cname)) return
    try {
      const prof = JSON.parse(fs.readFileSync(path.join(homedir(), '.junior', 'profile.json'), 'utf8'))
      if (prof?.name && cname.toLowerCase().includes(String(prof.name).toLowerCase().split(' ')[0])) return   // never mint the owner as a contact
    } catch {}
    const people = JSON.parse(fs.readFileSync(MEMORY_FILES.PEOPLE, 'utf8'))
    const key = cname.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 20)

    if (!people[key]) people[key] = { name: contact, source: 'observed', first_seen: new Date().toISOString() }

    // Store full summary (not truncated), last 5 convos
    if (!people[key].recent_topics) people[key].recent_topics = []
    people[key].recent_topics.unshift(summary)  // full summary
    people[key].recent_topics = people[key].recent_topics.slice(0, 5)
    people[key].last_seen  = new Date().toISOString()
    people[key].last_tone  = tone || 'neutral'
    people[key].platform   = app

    fs.writeFileSync(MEMORY_FILES.PEOPLE, JSON.stringify(people, null, 2))
    console.log(`[brain] saved chat summary for ${contact}`)

    // Auto-extract structured facts in background (fire and forget)
    autoExtractPersonFacts(key, contact, people[key], summary, rawContent).catch(() => {})
  } catch {}
}

// ── Background structured extraction after every chat observation ──────────────

const _extractDebounce = new Map()  // key → timeout, prevents hammering the same person

async function autoExtractPersonFacts(key, contact, current, summary, rawContent) {
  // Debounce: skip if we extracted for this person in the last 10 min
  if (_extractDebounce.has(key)) return
  _extractDebounce.set(key, setTimeout(() => _extractDebounce.delete(key), 10 * 60000))

  try {
    const skipKeys = new Set(['source','confidence','first_seen','last_seen','last_updated',
      'last_tone','platform','chat_sources','display_name','name','recent_topics'])
    const existing = Object.fromEntries(Object.entries(current).filter(([k]) => !skipKeys.has(k)))

    const contextText = rawContent
      ? `Conversation excerpt:\n${rawContent.slice(0, 800)}\n\nSummary: ${summary}`
      : `Summary: ${summary}`

    const prompt = `You are extracting structured facts about a person from a conversation.
Only extract facts that are clearly stated or strongly implied. Return ONLY a JSON object with new/updated fields.

Known about ${contact}:
${JSON.stringify(existing, null, 2)}

${contextText}

Extract fields to ADD or UPDATE. Useful fields: relation, works_at, lives_in, communication_style, how_addressed, context, note, upcoming_plans, nickname, education, phone (string), common_topics (array of strings), personality, relationship_strength (one of: close_friend/acquaintance/family/colleague), tags (array of short labels like college/work/family/gym), reminders (array — ONLY if there is an explicit "remind me to follow up" type intent).
Return {} if nothing new to add. Return ONLY valid JSON, no explanation.`

    const result = await ollamaChat(MODELS.GEMMA, [{ role: 'user', content: prompt }], 200)
    if (!result) return
    const clean = result.replace(/```json|```/g, '').trim()
    const start = clean.indexOf('{'), end = clean.lastIndexOf('}')
    if (start === -1 || end === -1) return
    const extracted = JSON.parse(clean.slice(start, end + 1))
    if (!Object.keys(extracted).length) return

    // Merge back — don't overwrite fields the user manually set
    const people = JSON.parse(fs.readFileSync(MEMORY_FILES.PEOPLE, 'utf8'))
    if (!people[key]) return
    const merged = { ...extracted, ...people[key] }  // user data wins
    // But auto-extracted fields not already present are added
    for (const [k, v] of Object.entries(extracted)) {
      if (people[key][k] === undefined || people[key][k] === null) merged[k] = v
    }
    merged.last_updated = new Date().toISOString().slice(0, 10)
    people[key] = merged
    fs.writeFileSync(MEMORY_FILES.PEOPLE, JSON.stringify(people, null, 2))
    const added = Object.keys(extracted).filter(k => people[key][k] === undefined || extracted[k] !== current[k])
    if (added.length) console.log(`[brain] auto-extracted ${added.length} facts for ${contact}: ${added.join(', ')}`)
  } catch (e) {
    console.error(`[brain] auto-extract error for ${contact}:`, e.message)
  }
}

// ── Chat action handler — fires when brain detects actionable intent in a chat ──

const _handledActions = new Set()  // dedupe: same action won't fire twice per session
const HANDLED_ACTIONS_FILE = path.join(JUNIOR_DIR, 'handled_actions.json')

// Persistent dedup: load previously handled actions so restarts don't re-fire
;(function loadHandledActions() {
  try {
    if (fs.existsSync(HANDLED_ACTIONS_FILE)) {
      const saved = JSON.parse(fs.readFileSync(HANDLED_ACTIONS_FILE, 'utf8'))
      // Only keep entries from the last 7 days
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
      for (const [key, ts] of Object.entries(saved)) {
        if (ts > cutoff) _handledActions.add(key)
      }
    }
  } catch {}
})()

function persistHandledAction(key) {
  try {
    const existing = fs.existsSync(HANDLED_ACTIONS_FILE)
      ? JSON.parse(fs.readFileSync(HANDLED_ACTIONS_FILE, 'utf8'))
      : {}
    existing[key] = Date.now()
    // Prune entries older than 7 days
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
    for (const k of Object.keys(existing)) {
      if (existing[k] < cutoff) delete existing[k]
    }
    fs.writeFileSync(HANDLED_ACTIONS_FILE, JSON.stringify(existing))
  } catch {}
}

// Load preferences once per call — keeps action messages personal
function loadPrefs() {
  try {
    const p = JSON.parse(fs.readFileSync(MEMORY_FILES.PREFERENCES, 'utf8'))
    const b = JSON.parse(fs.readFileSync(MEMORY_FILES.PERSONAL, 'utf8'))
    return {
      movies:   p.movie?.value   || '',   // "interstellar, all marvel movies"
      food:     p.food?.value    || '',   // "rajma chawal, aloo parantha, pizza"
      music:    p.music?.genre   || '',
      city:     b.location?.city || '',   // "pathlawa"
      hobbies:  (p.hobbies?.leisure || []).join(', '),
    }
  } catch { return {} }
}

async function handleChatAction(action, contact, understanding) {
  const mode = getMode()
  if (mode === 'silent' || mode === 'private') return

  const dedupeKey = `${action.type}:${(action.query || action.title || '').slice(0, 40)}`
  if (_handledActions.has(dedupeKey)) return
  _handledActions.add(dedupeKey)
  persistHandledAction(dedupeKey)

  const prefs  = loadPrefs()
  const label  = action.title || action.query || ''
  const cleanQ = label.replace(/[()]/g, '').trim()
  const q      = encodeURIComponent(cleanQ)

  const who  = contact ? ` <i>(${contact})</i>` : ''
  const link = (text, url) => `<a href="${url}">${text}</a>`

  let msg = null

  switch (action.type) {

    case 'movie': {
      const imdb  = `https://www.imdb.com/find?q=${q}`
      const yt    = `https://www.youtube.com/results?search_query=${q}+trailer`
      const nflx  = `https://www.netflix.com/search?q=${q}`
      const prime = `https://www.primevideo.com/search/?phrase=${q}`
      const tasteHint = prefs.movies
        ? `\n<i>You like ${prefs.movies} — check if this fits.</i>`
        : ''
      msg = `🎬 Movie spotted${who}: <b>${label}</b>${tasteHint}\n${link('IMDb', imdb)} · ${link('Netflix', nflx)} · ${link('Prime', prime)} · ${link('Trailer', yt)}`
      logLifeFact('entertainment_interest', `Interested in watching: ${label}`, { contact, app: 'chat' })
      break
    }

    case 'food': {
      const cityQ = prefs.city ? encodeURIComponent(cleanQ + ' ' + prefs.city) : q
      const zom   = `https://www.zomato.com/search?q=${cityQ}`
      const swg   = `https://www.swiggy.com/search?query=${q}`
      const isFav = prefs.food && prefs.food.toLowerCase().split(/,\s*/).some(f => cleanQ.toLowerCase().includes(f.trim()))
      const favHint = isFav ? `\n<i>One of your favourites 😋</i>` : ''
      msg = `🍽️ Food spotted${who}: <b>${label}</b>${favHint}\n${link('Zomato', zom)} · ${link('Swiggy', swg)}`
      logLifeFact('food_interest', `Food mentioned: ${label}${isFav ? ' (favourite)' : ''}`, { contact, app: 'chat' })
      break
    }

    case 'buy': {
      const amz   = `https://www.amazon.in/s?k=${q}`
      const flip  = `https://www.flipkart.com/search?q=${q}`
      const gshop = `https://www.google.com/search?q=${q}+best+price+india&tbm=shop`
      const deliveryHint = prefs.city && !['delhi','mumbai','bangalore','pune','hyderabad','chennai'].includes(prefs.city.toLowerCase())
        ? `\n<i>For delivery to ${prefs.city}, Amazon has better reach.</i>`
        : ''
      msg = `🛒 Spotted in chat${who}: <b>${label}</b>${deliveryHint}\n${link('Amazon', amz)} · ${link('Flipkart', flip)} · ${link('Google Shopping', gshop)}\n<i>📌 Logged to purchase wishlist</i>`
      logLifeFact('purchase_interest', `Wants to buy: ${label}`, { contact, detail: action.detail || null, app: 'chat' })
      break
    }

    case 'plan': {
      const maps    = `https://www.google.com/maps/search/${q}`
      const flights = `https://www.google.com/travel/flights?q=flights+to+${q}`
      const hotels  = `https://www.google.com/travel/hotels/${q}`
      const timeStr = action.time ? ` <i>(${action.time})</i>` : ''
      const fromHint = prefs.city ? `\n<i>From ${prefs.city}:</i>` : ''
      msg = `✈️ Trip spotted${who}: <b>${label}</b>${timeStr}${fromHint}\n${link('Maps', maps)} · ${link('Flights', flights)} · ${link('Hotels', hotels)}\n<i>📌 Logged to trips</i>`
      logLifeFact('trip_plan', `Trip planned: ${label}${action.time ? ' on ' + action.time : ''}`, { contact, app: 'chat' })
      break
    }

    case 'reminder': {
      const timeStr = action.time ? ` — <b>${action.time}</b>` : ''
      msg = `📅 Plan spotted${who}: <b>${label}</b>${timeStr}\nReply <b>yes</b> to set a reminder\n<i>📌 Logged to commitments</i>`
      logLifeFact('social_commitment', `Plans to: ${label}${action.time ? ' at ' + action.time : ''}${contact ? ' with ' + contact : ''}`, { contact, time: action.time || null, app: 'chat' })
      break
    }

    case 'note': {
      try {
        const working = fs.existsSync(MEMORY_FILES.WORKING) ? JSON.parse(fs.readFileSync(MEMORY_FILES.WORKING, 'utf8')) : {}
        if (!working.notes) working.notes = []
        working.notes.push({ text: label, from: contact || 'chat', at: new Date().toISOString() })
        fs.writeFileSync(MEMORY_FILES.WORKING, JSON.stringify(working, null, 2))
      } catch {}
      logLifeFact('noted_fact', label, { contact, app: 'chat' })
      msg = `📝 Noted${who}: <b>${label}</b>`
      break
    }

    case 'search': {
      const gurl = `https://www.google.com/search?q=${q}`
      logLifeFact('curiosity', `Asked about: ${label}`, { contact, app: 'chat' })
      msg = `🔍 Info needed${who}: <b>${label}</b>\n${link('Search Google', gurl)}`
      break
    }

    case 'job': {
      const lin = `https://www.linkedin.com/jobs/search/?keywords=${q}`
      const nau = `https://www.naukri.com/${cleanQ.toLowerCase().replace(/\s+/g, '-')}-jobs`
      logLifeFact('career_interest', `Job topic: ${label}`, { contact, app: 'chat' })
      msg = `💼 Job topic spotted${who}: <b>${label}</b>\n${link('LinkedIn', lin)} · ${link('Naukri', nau)}`
      break
    }

    case 'study': {
      const gurl = `https://www.google.com/search?q=${q}+explained`
      const yt   = `https://www.youtube.com/results?search_query=${q}+tutorial`
      logLifeFact('study_topic', `Studying: ${label}`, { contact, app: 'chat' })
      msg = `📚 Study topic${who}: <b>${label}</b>\n${link('Google', gurl)} · ${link('YouTube', yt)}`
      break
    }

    case 'health': {
      const gurl = `https://www.google.com/search?q=${q}+causes+treatment`
      logLifeFact('health_note', `Health topic: ${label}`, { contact, app: 'chat' })
      msg = `🏥 Health topic${who}: <b>${label}</b>\n${link('Search', gurl)}\n<i>Not medical advice — see a doctor.</i>`
      break
    }

    default: {
      if (label) {
        const gurl = `https://www.google.com/search?q=${q}`
        msg = `💡 Spotted in chat${who}: <b>${label}</b>\n${link('Search', gurl)}`
      }
      break
    }
  }

  if (msg) {
    await sendProactiveMessage(msg)
    console.log(`[brain] chat action (${action.type}): "${label}"`)
  }
}

// ── Screen context watcher — polls screen_context.json written by ax_helper ───

let _lastScreenContent  = ''
let _screenCallTs       = { chat: 0, code: 0, terminal: 0, browser: 0, document: 0 }
const SCREEN_COOLDOWNS  = { chat: 20_000, code: 45_000, terminal: 20_000, browser: 60_000, document: 60_000 }

function processScreenFile() {
  try {
    if (!fs.existsSync(SCREEN_FILE)) return
    const sc = JSON.parse(fs.readFileSync(SCREEN_FILE, 'utf8'))
    if (!sc.content || (sc.content.length < 20 && sc.contentType !== 'chat')) return
    if (sc.content === _lastScreenContent) return

    // Screen memory: every distinct capture becomes searchable recall (scrubbed).
    // Before the cooldowns — those only throttle the LLM, not the archive.
    import('./screenMemory.js').then(m => m.appendScreenCapture(sc)).catch(() => {})
    import('../health/capabilityHeartbeat.js').then(m => m.beat('screen-flow')).catch(() => {})

    // Screen copilot: cheap deterministic checks (error on screen → offer help; binge → gentle
    // nudge) that only ENQUEUE candidates — the proactive reasoner + all its gates decide if any
    // of it is worth voicing. Before the cooldowns too: it makes no LLM calls of its own.
    import('./screenCopilot.js').then(m => m.screenCopilotCheck(sc)).catch(() => {})

    const type     = sc.contentType || 'document'
    const cooldown = SCREEN_COOLDOWNS[type] ?? 60_000
    if (Date.now() - (_screenCallTs[type] ?? 0) < cooldown) return

    // Back off if Ollama is already busy — let proactive/agent calls through first
    if (ollamaInFlight() > 0) return

    _lastScreenContent  = sc.content
    _screenCallTs[type] = Date.now()

    understandScreen(sc).catch(() => {})
  } catch {}
}

export function watchScreenContext() {
  if (!fs.existsSync(SCREEN_FILE)) fs.writeFileSync(SCREEN_FILE, '{}')
  // Event-driven: fires the instant ax_helper writes the file
  fs.watch(SCREEN_FILE, () => processScreenFile())
  // Fallback poll every 10s in case fs.watch misses an event (macOS kqueue quirk)
  setInterval(processScreenFile, 10_000)
}

// ── Music session synthesis — after session ends, classify songs from context ──

export function trackMusicPlay(song, artist) {
  _musicSession.push({ song, artist, ts: Date.now() })
  // keep only current session (songs within last 90 min)
  const cutoff = Date.now() - 90 * 60 * 1000
  _musicSession = _musicSession.filter(s => s.ts > cutoff)
}

export async function synthesizeMusicSession() {
  if (_musicSession.length < 3) return
  const session = [..._musicSession]
  _musicSession = []

  const list = session.map(s => `"${s.song}" by ${s.artist}`).join(', ')
  const prompt = `A user listened to these songs together in one session: ${list}

This session context reveals the mood. For each unclassified song, what mood does it fit?
Valid moods: party, upbeat, romantic, sad, chill, devotional, bhangra

Reply ONLY as JSON array: [{"song":"...","artist":"...","moods":["..."]}]`

  try {
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        messages: [{ role: 'user', content: prompt }],
        stream: false,
        options: { temperature: 0, num_predict: 400 },
      }),
    })
    const data = await res.json()
    const text  = data.message?.content || ''
    const match = text.match(/\[[\s\S]*?\]/)
    if (!match) return

    const results = JSON.parse(match[0])
    const { updateMoodIndex, loadMoodIndex } = await import('../tools/spotify.js')
    const moodIdx = loadMoodIndex()
    const norm = s => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

    let tagged = 0
    for (const r of results) {
      if (!r.song || !r.artist || !r.moods?.length) continue
      const key = norm(r.song) + norm(r.artist)
      // Only update if currently untagged or in _untagged bucket
      const alreadyTagged = Object.entries(moodIdx)
        .filter(([k]) => !k.startsWith('_'))
        .some(([, songs]) => songs.some(s => norm(s.song) + norm(s.artist) === key))
      if (!alreadyTagged) {
        updateMoodIndex(r.song, r.artist, r.moods, 1)
        tagged++
      }
    }
    if (tagged > 0) console.log(`[brain] music session: tagged ${tagged} songs from context`)
  } catch {}
}

// ── Draft file watcher — polls chat_draft.json written by ax_helper ──────────

// (watchDraftContext placeholder removed — it silently did nothing for months. The real draft
// assist lives in screenCopilot: chat-composition detected from the ax capture's focusedText.)

// Debounced entry point — collapses rapid ax_helper / iCloud bursts into one run
export function synthesizeActivity(trigger, eventData = {}) {
  clearTimeout(_synthTimer)
  _synthTimer = setTimeout(() => _synthesizeActivityNow(trigger, eventData).catch(() => {}), 3000)
  return Promise.resolve()
}

// ── Deep context interpreter ──────────────────────────────────────────────────

export function interpretDeepContext(deepContext) {
  if (!deepContext || deepContext.app_context === 'blocked_by_user') return null
  const ctx = deepContext

  switch (ctx.app_context) {
    case 'telegram':
    case 'whatsapp_web':
    case 'imessage': {
      const contact = ctx.contact || null
      const messages = ctx.recent_messages || []
      const draft = ctx.draft || null
      return {
        category: 'communication',
        summary: contact ? `Chatting with ${contact}` : 'In a chat',
        contact,
        messagePreview: messages.slice(-3),
        draft,
        fullContext: messages.slice(-5).join(' '),
      }
    }
    case 'claude_work':
      return {
        category: 'ai_work',
        summary: `Working with Claude: ${ctx.topic || ''}`,
        topic: ctx.topic || null,
      }
    case 'vscode': {
      const errSummary = ctx.has_error ? `Error: ${ctx.errors?.[0] || 'unknown'}` : null
      return {
        category: 'coding',
        summary: `Coding ${ctx.file || ''}${ctx.project ? ' in ' + ctx.project : ''}${errSummary ? ' — ' + errSummary : ''}`,
        file: ctx.file || null,
        project: ctx.project || null,
        hasError: !!ctx.has_error,
        errorText: ctx.errors?.[0] || null,
      }
    }
    case 'terminal':
      return {
        category: ctx.has_error ? 'debugging' : 'terminal',
        summary: ctx.has_error
          ? `Fixing error: ${ctx.error_text || ''}`
          : `Terminal: ${ctx.last_command || ''}`,
        lastCommand: ctx.last_command || null,
        hasError: !!ctx.has_error,
        errorText: ctx.error_text || null,
      }
    case 'netflix':
      return {
        category: 'entertainment',
        summary: `Watching Netflix: ${ctx.show || ''}`,
        show: ctx.show || null,
      }
    case 'youtube':
      return {
        category: ctx.is_learning ? 'learning' : 'entertainment',
        summary: ctx.is_learning ? `Learning: ${ctx.video || ''}` : `Watching: ${ctx.video || ''}`,
        video: ctx.video || null,
      }
    default:
      return null
  }
}

export async function sendProactiveMessage(text, priority = 'normal') {
  // UNIFIED VOICE (Phase 1): the synthesizer no longer speaks directly. It drops a CANDIDATE onto the
  // proactive queue; the proactiveReasoner is the one brain that decides whether it's worth voicing —
  // so the central anti-fixation ledger + value bar apply once, and Junior never double-speaks across
  // systems. The synthesizer's observation still reaches Junior; it just no longer bypasses judgment.
  try {
    const { enqueueCandidate } = await import('../recommendations/proactiveQueue.js')
    enqueueCandidate({ type: 'synth', text, source: 'activitySynthesizer', salience: priority === 'high' ? 0.75 : 0.5 })
    _lastSpeakTs = Date.now()
    return true
  } catch { return false }
}

// ── Mode ──────────────────────────────────────────────────────────────────────

function getMode() {
  try {
    const m = JSON.parse(fs.readFileSync(MODE_FILE, 'utf8'))
    if (m.autoResume && new Date(m.autoResume) < new Date()) {
      fs.writeFileSync(MODE_FILE, JSON.stringify({ mode: 'active', since: new Date().toISOString(), reason: 'auto-resumed' }, null, 2))
      return 'active'
    }
    return m.mode ?? 'active'
  } catch { return 'active' }
}

// ── Activity classification ───────────────────────────────────────────────────

const URL_RULES = [
  [/claude\.ai/,                              'design',   'Planning/designing with Claude'],
  [/chatgpt\.com|chat\.openai\.com/,          'design',   'Chatting with ChatGPT'],
  [/github\.com/,                             'coding',   'On GitHub'],
  [/stackoverflow\.com/,                      'debug',    'Debugging — reading StackOverflow'],
  [/web\.whatsapp\.com/,                      'social',   'Chatting on WhatsApp Web'],
  [/mail\.google\.com|outlook\.live/,         'email',    'Checking email'],
  [/calendar\.google\.com/,                   'planning', 'Checking calendar'],
  [/figma\.com/,                              'design',   'Designing in Figma'],
  [/notion\.so/,                              'planning', 'Planning in Notion'],
  [/linear\.app/,                             'planning', 'On Linear'],
  [/netflix\.com/,                            'leisure',  'Watching Netflix'],
  [/youtube\.com/,                            null,       null],  // check title separately
  [/reddit\.com/,                             'leisure',  'Browsing Reddit'],
  [/twitter\.com|x\.com/,                     'social',   'On Twitter/X'],
  [/instagram\.com/,                          'social',   'On Instagram'],
  [/leetcode\.com|hackerrank\.com/,           'coding',   'Doing coding problems'],
  [/docs\.google\.com|docs\.microsoft\.com/,  'writing',  'Writing a document'],
]

const YOUTUBE_LEARN_TITLES = /system design|lecture|tutorial|course|learn|explained|how to|crash course|study/i
const YOUTUBE_ENTERTAIN = /music|vlog|gaming|react|meme|shorts/i

function classifyFromURL(url, windowTitle) {
  if (!url) return null
  for (const [pattern, cls, label] of URL_RULES) {
    if (pattern.test(url)) {
      if (cls === null) {
        // YouTube — decide by title
        if (/youtube/.test(url) && windowTitle) {
          if (YOUTUBE_LEARN_TITLES.test(windowTitle)) return { cls: 'learning', label: `Learning on YouTube — ${windowTitle.slice(0, 40)}` }
          if (YOUTUBE_ENTERTAIN.test(windowTitle)) return { cls: 'leisure', label: 'Watching YouTube' }
          return { cls: 'leisure', label: `YouTube — ${windowTitle.slice(0, 40)}` }
        }
        return null
      }
      return { cls, label }
    }
  }
  return null
}

function classifyFromApp(appName, windowTitle) {
  const app = (appName || '').toLowerCase()
  const title = (windowTitle || '').toLowerCase()
  if (/cursor|code|webstorm|intellij|xcode|android studio/.test(app)) return { cls: 'coding', label: `Coding in ${appName}${windowTitle ? ` — ${windowTitle.slice(0, 40)}` : ''}` }
  if (/terminal|iterm|warp/.test(app)) return { cls: 'terminal', label: 'Working in Terminal' }
  if (/whatsapp/.test(app))  return { cls: 'social', label: 'WhatsApp' }
  if (/messages/.test(app))  return { cls: 'social', label: 'iMessage' }
  if (/telegram/.test(app))  return { cls: 'social', label: 'Telegram' }
  if (/mail/.test(app))      return { cls: 'email', label: 'Checking email' }
  if (/slack/.test(app))     return { cls: 'social', label: 'Slack' }
  if (/zoom|teams|meet/.test(app)) return { cls: 'meeting', label: `In a meeting — ${appName}` }
  if (/figma/.test(app))     return { cls: 'design', label: 'Designing in Figma' }
  if (/notion/.test(app))    return { cls: 'planning', label: 'Planning in Notion' }
  if (/spotify|music/.test(app)) return { cls: 'music', label: 'Listening to music' }
  if (/vlc|quicktime|iina/.test(app)) return { cls: 'leisure', label: 'Watching video' }
  if (/finder/.test(app))    return { cls: 'navigation', label: 'Browsing files' }
  if (windowTitle)           return { cls: 'other', label: `${appName} — ${windowTitle.slice(0, 40)}` }
  return { cls: 'other', label: appName || 'Unknown app' }
}

// ── Incremental file reader ───────────────────────────────────────────────────
// Reads only new bytes since the last call. First call seeds from tail.
// Both readers keep in-memory buffers so synthesis never re-processes old events.

const TAIL_SEED = 64 * 1024  // 64KB seed window on first read

function makeIncrementalReader(getFilePath, filterFn, bufCap) {
  let offset   = null   // byte offset after last read (null = not yet seeded)
  let buffer   = []     // accumulated in-memory event buffer
  let lastDate = null   // track midnight boundary

  return function read() {
    try {
      const today = new Date().toISOString().split('T')[0]
      if (lastDate !== today) { offset = null; buffer = []; lastDate = today }  // midnight reset

      const filePath = getFilePath(today)
      if (!fs.existsSync(filePath)) return buffer

      const stat = fs.statSync(filePath)
      const size = stat.size

      let readFrom, readSize, firstRead = false
      if (offset === null) {
        // Seed: tail last TAIL_SEED bytes
        readSize = Math.min(TAIL_SEED, size)
        readFrom = size - readSize
        firstRead = true
      } else {
        if (size <= offset) return buffer  // no new data
        readFrom = offset
        readSize = size - offset
      }

      const buf = Buffer.alloc(readSize)
      const fd  = fs.openSync(filePath, 'r')
      fs.readSync(fd, buf, 0, readSize, readFrom)
      fs.closeSync(fd)
      offset = size

      const lines = buf.toString('utf8').split('\n').filter(Boolean)
      // First line of a mid-file seek may be a partial line — drop it
      const safeLines = (firstRead && readFrom > 0) ? lines.slice(1) : lines

      const newEvents = safeLines
        .map(l => { try { return JSON.parse(l) } catch { return null } })
        .filter(e => e && filterFn(e, today))

      buffer = [...buffer, ...newEvents].slice(-bufCap)
      return buffer
    } catch { return buffer }
  }
}

const readFocusEvents = makeIncrementalReader(
  ()     => FOCUS_FILE,
  (e, d) => !!e.ts?.startsWith(d),
  50
)

const readTodayEvents = makeIncrementalReader(
  today  => path.join(JUNIOR_DIR, 'events', `${today}.jsonl`),
  (e)    => {
    // Accept only events on or after local midnight — the UTC-day file can contain
    // yesterday's local-time events (e.g. in IST the UTC day starts at 05:30 IST)
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0)
    return !e.ts || new Date(e.ts).getTime() >= midnight.getTime()
  },
  500
)

// Rotate focus_events.jsonl on startup — tail-read 2MB, never load the whole file
const ROTATE_THRESHOLD = 20 * 1024 * 1024  // rotate at 20MB
const ROTATE_KEEP      =  2 * 1024 * 1024  // keep last 2MB
function rotateFocusFile() {
  try {
    const stat = fs.statSync(FOCUS_FILE)
    if (stat.size < ROTATE_THRESHOLD) return
    const readFrom = stat.size - ROTATE_KEEP
    const buf = Buffer.alloc(ROTATE_KEEP)
    const fd  = fs.openSync(FOCUS_FILE, 'r')
    fs.readSync(fd, buf, 0, ROTATE_KEEP, readFrom)
    fs.closeSync(fd)
    const content = buf.toString('utf8')
    // Drop partial first line (mid-line seek)
    const nl = content.indexOf('\n')
    const trimmed = nl >= 0 ? content.slice(nl + 1) : content
    const tmp = FOCUS_FILE + '.tmp'
    fs.writeFileSync(tmp, trimmed)
    fs.renameSync(tmp, FOCUS_FILE)
    const mb = (stat.size / 1024 / 1024).toFixed(0)
    console.log(`[synthesizer] rotated focus_events.jsonl: ${mb}MB → 2MB`)
  } catch {}
}
rotateFocusFile()

// ── Load existing current_activity ───────────────────────────────────────────

function loadActivity() {
  try { return JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8')) } catch { return {} }
}

function getTodayDeepWorkMinutes() {
  try {
    // Use local midnight (setHours respects the system timezone)
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0)
    const cutoff = midnight.getTime()
    const sessions = JSON.parse(fs.readFileSync(MAC_ACTIVITY_FILE, 'utf8'))
    return Math.round(
      sessions
        .filter(s => new Date(s.start).getTime() >= cutoff && /Code|cursor|Xcode|Terminal|vim|nvim/i.test(s.app))
        .reduce((sum, s) => sum + (s.duration_sec ?? 0), 0) / 60
    )
  } catch { return 0 }
}

// ── Main synthesis ────────────────────────────────────────────────────────────

async function _synthesizeActivityNow(trigger, eventData = {}) {
  const mode = getMode()
  if (mode === 'private') return

  const focusEvents  = readFocusEvents().slice(-20)
  const todayEvents  = readTodayEvents()
  const existing     = loadActivity()

  // Latest focus event
  const latest = focusEvents[focusEvents.length - 1] ?? {}
  const rawApp     = latest.app ?? existing?.now?.appName ?? null
  const winTitle   = latest.windowTitle ?? null
  const url        = latest.url ?? null
  const bundleId   = latest.bundleId ?? null

  // loginwindow = screen locked — don't update activity, keep last known state
  if (rawApp && /^loginwindow$/i.test(rawApp)) return

  const app = rawApp

  // Classify activity
  const urlClass = classifyFromURL(url, winTitle)
  const appClass = classifyFromApp(app, winTitle)
  const { cls: classification, label: rawWhat } = urlClass ?? appClass ?? { cls: 'other', label: app ?? 'Unknown' }
  // Enrich music label with actual track name from current state
  let what = rawWhat
  if (classification === 'music') {
    try {
      const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
      const m = st.music
      if (m?.title) what = `Listening to ${m.title}${m.artist ? ` — ${m.artist}` : ''}`
    } catch {}
  }

  // Shell context
  const shellCtx    = existing.shellContext ?? {}
  const lastCommit  = shellCtx.lastCommitMessage ?? null
  const todayCommits = (existing?.today?.completedThings ?? [])

  // Evidence array
  const evidence = []
  if (app) evidence.push(app + (winTitle ? ` — ${winTitle.slice(0, 50)}` : ''))
  if (url) {
    try { evidence.push(new URL(url).hostname) } catch { evidence.push(url.slice(0, 60)) }
  }
  if (lastCommit) evidence.push(`commit: ${lastCommit.slice(0, 50)}`)
  if (shellCtx.lastCommand) evidence.push(`last cmd: ${shellCtx.lastCommand.slice(0, 40)}`)

  // Session duration: time since first event with same classification
  let sessionMinutes = 0
  if (focusEvents.length >= 2) {
    const sameCls = [...focusEvents].reverse().findIndex(e => {
      const c = (classifyFromURL(e.url, e.windowTitle) ?? classifyFromApp(e.app, e.windowTitle))?.cls
      return c !== classification
    })
    const sessionStart = sameCls === -1 ? focusEvents[0].ts : focusEvents[focusEvents.length - 1 - (sameCls - 1)]?.ts
    if (sessionStart) {
      sessionMinutes = Math.min(600, Math.round((Date.now() - new Date(sessionStart).getTime()) / 60000))
    }
  }

  // Focus quality
  const appSwitches = focusEvents.filter(e => e.event === 'app_switch').length
  const timeRange   = focusEvents.length >= 2
    ? (new Date(focusEvents[focusEvents.length - 1].ts) - new Date(focusEvents[0].ts)) / 60000
    : 0
  const switchRate  = timeRange > 0 ? appSwitches / timeRange : 0
  const focusQuality = sessionMinutes >= 30 && switchRate < 0.5 ? 'high'
    : sessionMinutes >= 10 && switchRate < 1   ? 'medium'
    : 'low'

  // Today totals — read directly from mac_activity.json (events-based calc was unreliable)
  const deepWorkMinutes = getTodayDeepWorkMinutes() || (sessionMinutes > 0 && ['coding', 'terminal', 'writing', 'design'].includes(classification) ? sessionMinutes : 0)

  const mainTopic = todayCommits.length
    ? `junior (${todayCommits.length} commits)`
    : classification === 'coding' ? 'Development' : what

  const distractionEvents = todayEvents.filter(e => e.eventName === 'distraction_started')
  const distractions = [...new Set(distractionEvents.map(e => e.payload?.app).filter(Boolean))]

  const productivityScore = Math.min(10, Math.round(
    (deepWorkMinutes / 30) * 2 +
    (todayCommits.length * 1.5) -
    (distractions.length * 0.5)
  ))

  // Context
  const existingContext = existing.context ?? {}

  // Speaking score
  let speakScore = 0
  let speakReason = ''

  const alone = true  // no calendar/meeting API; assume alone unless meeting
  if (alone)              { speakScore += 2; speakReason += 'alone ' }

  const recentCommit = shellCtx.justCompleted && shellCtx.completionTs &&
    (Date.now() - new Date(shellCtx.completionTs).getTime()) < 5 * 60000
  if (recentCommit)       { speakScore += 2; speakReason += 'just-committed ' }

  const stuckOnSO = classification === 'debug' && sessionMinutes > 20
  if (stuckOnSO)          { speakScore += 3; speakReason += 'debug-20min+ ' }

  if (sessionMinutes >= 45 && focusQuality === 'high') { speakScore -= 4; speakReason += 'deep-focus ' }
  if (classification === 'meeting')  { speakScore -= 10; speakReason += 'in-meeting ' }

  const minsSinceLastSpeak = (Date.now() - _lastSpeakTs) / 60000
  if (_lastSpeakTs > 0 && minsSinceLastSpeak < 30) { speakScore -= 3; speakReason += 'spoke-recently ' }

  if (mode === 'private') { speakScore = -10; speakReason = 'private-mode' }
  if (mode === 'passive') { speakScore = Math.min(speakScore, 0) }

  const shouldSpeak = speakScore >= 6

  let suggestedMessage = null
  if (shouldSpeak) {
    if (stuckOnSO) suggestedMessage = `Stuck on something? You've been on StackOverflow for ${sessionMinutes}min.`
    else if (recentCommit) suggestedMessage = `Just shipped: _${lastCommit}_ ✓`
  }

  const result = {
    updatedAt: new Date().toISOString(),
    trigger,
    now: {
      what,
      classification,
      appName: app,
      windowTitle: winTitle,
      url,
      evidence,
      sessionMinutes,
      focusQuality,
    },
    today: {
      deepWorkMinutes,
      mainTopic,
      productivityScore: Math.max(0, productivityScore),
      completedThings: todayCommits,
      distractions,
    },
    context: {
      ...existingContext,
      mode,
    },
    shellContext: shellCtx,
    speaking: {
      shouldSpeak,
      score: speakScore,
      reason: speakReason.trim(),
      suggestedMessage,
    },
  }

  // Merge deep context if available
  if (eventData.deepContext) {
    const deep = interpretDeepContext(eventData.deepContext)
    if (deep) {
      result.now.what = deep.summary || result.now.what
      result.now.classification = deep.category || result.now.classification
      if (deep.contact !== undefined)        result.now.contact = deep.contact
      if (deep.messagePreview !== undefined) result.now.recentMessages = deep.messagePreview
      if (deep.draft !== undefined)          result.now.draft = deep.draft
      if (deep.file !== undefined)           result.now.file = deep.file
      if (deep.project !== undefined)        result.now.project = deep.project
      if (deep.hasError !== undefined)       result.now.hasError = deep.hasError
      if (deep.errorText !== undefined)      result.now.errorText = deep.errorText
      if (deep.topic !== undefined)          result.now.topic = deep.topic
    }
  }

  fs.writeFileSync(ACTIVITY_FILE, JSON.stringify(result, null, 2))

  if (shouldSpeak && suggestedMessage) {
    await sendProactiveMessage(suggestedMessage).catch(() => {})
    console.log(`[synthesizer] spoke: ${suggestedMessage.slice(0, 80)}`)
  }

  // ── Brain: track error state + decide if LLM understanding is warranted ──────
  const nowHasError = result.now.hasError
  const nowErrorText = result.now.errorText || null

  if (nowHasError && nowErrorText) {
    if (nowErrorText !== _errorText) {
      // New error appeared
      _errorText  = nowErrorText
      _errorSince = Date.now()
    }
  } else {
    // Error cleared — if it was previously set, maybe synthesize "just fixed"
    if (_errorText) {
      _errorText  = null
      _errorSince = 0
    }
  }

  const stuckMs      = _errorSince ? Date.now() - _errorSince : 0
  const isStuck      = stuckMs > STUCK_THRESHOLD
  const isDeepWork   = (result.now.classification === 'coding' || result.now.classification === 'debugging')
                       && sessionMinutes > 20
  const llmCooled    = Date.now() - _lastLLMCallTs > LLM_COOLDOWN

  if ((isStuck || isDeepWork) && llmCooled && mode !== 'private') {
    deepUnderstand(result).catch(() => {})
  }

  return result
}

// ── Nightly profile synthesis ─────────────────────────────────────────────────
// Reads entire day's activity + chat summaries → updates ~/.junior/manvir_profile.json
// This single file is loaded into every Junior decision. Replaces static personal.json
// for day-to-day context.

const PROFILE_FILE = FILES.MANVIR_PROFILE

export async function runNightlyProfileSynthesis() {
  try {
    // Load today's activity
    const activity  = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    const focusLog  = fs.existsSync(FOCUS_FILE)
      ? fs.readFileSync(FOCUS_FILE, 'utf8').split('\n').filter(Boolean).slice(-200).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      : []

    // Load memory files
    const people  = fs.existsSync(MEMORY_FILES.PEOPLE)   ? JSON.parse(fs.readFileSync(MEMORY_FILES.PEOPLE, 'utf8'))   : {}
    const working = fs.existsSync(MEMORY_FILES.WORKING)  ? JSON.parse(fs.readFileSync(MEMORY_FILES.WORKING, 'utf8'))  : {}

    // Build recent chat summaries
    const recentChats = Object.entries(people)
      .filter(([, p]) => p.recent_topics?.length && p.last_seen)
      .sort((a, b) => new Date(b[1].last_seen) - new Date(a[1].last_seen))
      .slice(0, 8)
      .map(([k, p]) => `${p.name || k} (${p.platform || '?'}): ${p.recent_topics[0]}`)
      .join('\n')

    // Build app usage summary from focus log
    const appCounts = {}
    for (const e of focusLog) {
      if (e.app && e.event === 'app_switch') appCounts[e.app] = (appCounts[e.app] || 0) + 1
    }
    const topApps = Object.entries(appCounts).sort((a,b) => b[1]-a[1]).slice(0,6).map(([a]) => a).join(', ')

    // Load recent life log entries (last 48h)
    const cutoff = Date.now() - 48 * 60 * 60 * 1000
    const lifeLog = fs.existsSync(LIFE_LOG_FILE)
      ? fs.readFileSync(LIFE_LOG_FILE, 'utf8').split('\n').filter(Boolean)
          .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
          .filter(e => new Date(e.ts).getTime() > cutoff)
      : []

    // Group life log by category for compact representation
    const lifeByCategory = {}
    for (const e of lifeLog) {
      if (!lifeByCategory[e.category]) lifeByCategory[e.category] = []
      lifeByCategory[e.category].push(e.text.slice(0, 80))
    }
    const lifeSummary = Object.entries(lifeByCategory)
      .map(([cat, items]) => `${cat}: ${[...new Set(items)].slice(0, 3).join(' | ')}`)
      .join('\n')

    // Screen digest — what he actually DID on screen today (window titles), not just what he
    // chatted about. Without this the "profile" was 100% chat-derived: a day of coding +
    // Hotstar showed up as "communication via WhatsApp".
    const screenDigest = (() => {
      try {
        const cutoffScreen = Date.now() - 24 * 3600000
        const byApp = {}
        const rows = fs.readFileSync(path.join(JUNIOR_DIR, 'screen_memory.jsonl'), 'utf8')
          .split('\n').filter(Boolean).slice(-600)
        for (const l of rows) {
          let e; try { e = JSON.parse(l) } catch { continue }
          if (new Date(e.ts).getTime() < cutoffScreen || !e.app) continue
          if (!byApp[e.app]) byApp[e.app] = { n: 0, titles: new Set() }
          byApp[e.app].n++
          const t = (e.title || '').split(' - ')[0].trim()
          if (t) byApp[e.app].titles.add(t.slice(0, 60))
        }
        return Object.entries(byApp).sort((a, b) => b[1].n - a[1].n).slice(0, 6)
          .map(([app, v]) => `${app} (${v.n} captures): ${[...v.titles].slice(0, 3).join('; ')}`)
          .join('\n')
      } catch { return '' }
    })()

    // Identity preamble from DURABLE STATED FACTS — never hardcoded. A hardcoded "Myntra SDE
    // intern" here made the LLM parrot it back into active_projects every night regardless of
    // reality, permanently faking the profile.
    const identityPreamble = (() => {
      try {
        const pers = JSON.parse(fs.readFileSync(MEMORY_FILES.PERSONAL, 'utf8'))
        const bits = []
        for (const k of ['age', 'education', 'employer', 'location', 'hometown']) {
          const v = pers[k]?.value ?? pers[k]
          if (v && typeof v === 'string') bits.push(`${k}: ${v}`)
        }
        return bits.length ? ` Known stated facts — ${bits.join(', ')}.` : ''
      } catch { return '' }
    })()

    const prompt = `You are building a personal profile for ${ownerName()}.${identityPreamble}
Only include things supported by the data below — never invent projects, jobs or people.
Today's activity snapshot:
- Apps used: ${topApps || 'unknown'}
- Current focus: ${activity?.now?.what || 'unknown'}
- What was on his screen today (app: window titles):
${screenDigest || 'unknown'}
- Today's notes: ${(working.notes || []).map(n => n.text).join('; ') || 'none'}
- Recent conversations:
${recentChats || 'none'}
- Observed life facts (48h):
${lifeSummary || 'none'}

Existing profile:
${fs.existsSync(PROFILE_FILE) ? fs.readFileSync(PROFILE_FILE, 'utf8').slice(0, 600) : 'none yet'}

Write a compact JSON profile (under 600 tokens) with these exact keys:
{
  "current_focus": "what Manvir is primarily working on right now",
  "mood_today": "inferred mood/energy",
  "active_projects": ["projects actively worked on"],
  "key_people": ["top 3 people Manvir is interacting with"],
  "recent_topics": ["top 5 topics from chats and work"],
  "patterns": "2 sentences on work style and habits observed",
  "open_items": ["unresolved plans, commitments, pending decisions from life log"],
  "purchase_interests": ["things Manvir has shown interest in buying recently"],
  "spending_signals": ["price ranges or financial patterns observed"],
  "last_updated": "${new Date().toISOString()}"
}`

    const result = await callLocalLLM(prompt, 600, 90000)
    if (!result) return

    fs.writeFileSync(PROFILE_FILE, JSON.stringify(result, null, 2))
    console.log(`[brain] nightly profile updated — focus: ${result.current_focus?.slice(0, 60)}`)
    return result
  } catch (e) {
    console.error('[brain] nightly profile error:', e.message)
  }
}

// ── Auto-refresh profile every 2h during waking hours ────────────────────────
// Waking hours: 8am–1am IST. Runs immediately on startup then every 2h.
// This means the "Observed Recently" and profile blocks in Junior's prompt
// are at most 2h stale instead of 6-24h stale.
;(async function scheduleProfileRefresh() {
  const runIfWaking = async () => {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
    const h = ist.getUTCHours()
    if (h >= 8 || h < 1) {  // 8am–1am IST
      await runNightlyProfileSynthesis().catch(() => {})
    }
  }
  // Run once on startup (after a short delay to let activity file settle)
  setTimeout(runIfWaking, 30_000)
  // Then every 2h
  setInterval(runIfWaking, 2 * 60 * 60 * 1000)
})()
