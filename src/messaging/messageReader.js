'use strict'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import https from 'https'
import http from 'http'
import { homedir } from 'os'
import { readPerson, writePerson } from '../memory/memoryManager.js'
import { FILES, MEMORY_FILES, MODELS, OLLAMA_URL as OLLAMA_BASE } from '../constants.js'
import {
  toPersonKey, assignTags, extractKeywords, extractEntities,
  scoreImportance, detectOpenLoops, buildPersonNameMap,
} from './summaryUtils.js'

const JUNIOR_HOME        = path.join(homedir(), '.junior')
const X_MESSAGES_FILE    = path.join(JUNIOR_HOME, 'x_messages.jsonl')
const SUMMARIES_FILE     = path.join(JUNIOR_HOME, 'message_summaries.jsonl')
const SUMMARIES_DIR      = path.join(JUNIOR_HOME, 'summaries')
const PEOPLE_DIR         = path.join(SUMMARIES_DIR, 'people')
const GROUPS_DIR         = path.join(SUMMARIES_DIR, 'groups')
const OPEN_LOOPS_FILE    = path.join(SUMMARIES_DIR, '_open_loops.jsonl')
const STATE_FILE         = path.join(JUNIOR_HOME, 'message_reader_state.json')
const OLLAMA_URL         = OLLAMA_BASE + '/api/generate'
const MODEL              = MODELS.GEMMA
const CONVERSATION_GAP_MS       = 30 * 60 * 1000
const MIN_MESSAGES_TO_PROCESS   = 2
const MAX_MESSAGES_PER_CONVERSATION = 50

// ── Punjabi/Hindi glossary ──────────────────────────────────────────────────────
// Grounds the LLM with real meanings of Romanized Punjabi words instead of letting it
// guess. A one-time investment that grows; lookup is a few ms per conversation.
let GLOSSARY = {}
try {
  GLOSSARY = JSON.parse(fs.readFileSync(new URL('./punjabi_glossary.json', import.meta.url), 'utf8'))
  delete GLOSSARY._comment
} catch (e) { console.warn('[messageReader] glossary load failed:', e.message) }

// Returns a meanings block for only the Punjabi/Hindi words that appear in this conversation,
// so the prompt stays small but grounded. Empty string if none found.
function buildGlossaryHint(messages) {
  const text = ' ' + messages.map(m => (m.text || '').toLowerCase()).join('  ') + ' '
  const found = []
  for (const [word, meaning] of Object.entries(GLOSSARY)) {
    const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`(^|[^a-z])${esc}([^a-z]|$)`, 'i').test(text)) found.push(`  ${word} = ${meaning}`)
  }
  if (!found.length) return ''
  return `\nGLOSSARY — exact meanings of Romanized Punjabi/Hindi words found in THIS conversation. Use these meanings; do not guess:\n${found.join('\n')}\n`
}

// ── State ─────────────────────────────────────────────────────────────────────

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return { lastProcessedLine: 0, lastRunAt: null, notifiedItems: [] }
  }
}

function saveState(state) {
  const tmp = STATE_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
  fs.renameSync(tmp, STATE_FILE)
}

// ── Read new messages ─────────────────────────────────────────────────────────

export function readNewMessages(startLine) {
  try {
    const raw = fs.readFileSync(X_MESSAGES_FILE, 'utf8')
    const lines = raw.split('\n').filter(l => l.trim())
    const slice = lines.slice(startLine)
    const messages = []
    let badCount = 0
    for (const line of slice) {
      try {
        messages.push(JSON.parse(line))
      } catch {
        badCount++
      }
    }
    if (badCount > 0) console.warn(`[messageReader] skipped ${badCount} malformed lines`)
    return { messages, newLineCount: slice.length }
  } catch {
    return { messages: [], newLineCount: 0 }
  }
}

// ── Group into conversations ──────────────────────────────────────────────────

export function groupIntoConversations(messages) {
  // Deduplicate iMessage by rowid, WhatsApp by chatJid+timestamp
  const seenSMSKeys = new Set()
  const seenWAKeys  = new Set()
  const deduped = []
  for (const m of messages) {
    if (m.source === 'imessage_x' || m.source === 'imessage') {
      const key = `${m.contact}__${m.rowid}`
      if (seenSMSKeys.has(key)) continue
      seenSMSKeys.add(key)
    } else {
      const key = `${m.chatJid}__${m.timestamp}`
      if (seenWAKeys.has(key)) continue
      seenWAKeys.add(key)
    }
    deduped.push(m)
  }

  // Group by thread key
  const threads = {}
  for (const m of deduped) {
    const isWA = m.source === 'whatsapp_x' || m.source === 'whatsapp' || m.source === 'whatsapp_web'
    const threadKey = isWA ? (m.chatJid || m.senderJid || 'unknown') : (m.contact || 'unknown')
    // Skip channels, newsletters, and status broadcasts — these are one-way spam/announcements,
    // not personal conversations. Ingesting them pollutes people models (e.g. a job-spam channel
    // getting attributed to a family member). Also skip the 'unknown' bucket, which merges
    // unrelated senders that lack a resolvable thread key.
    if (/@newsletter|@broadcast|status@broadcast/i.test(threadKey)) continue
    if (threadKey === 'unknown') continue
    if (!threads[threadKey]) threads[threadKey] = []
    threads[threadKey].push(m)
  }

  const conversations = []
  for (const [threadKey, msgs] of Object.entries(threads)) {
    msgs.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))

    // Split by time gap
    const segments = [[]]
    for (const m of msgs) {
      const seg = segments[segments.length - 1]
      if (seg.length > 0) {
        const gap = new Date(m.timestamp) - new Date(seg[seg.length - 1].timestamp)
        if (gap > CONVERSATION_GAP_MS) segments.push([])
      }
      segments[segments.length - 1].push(m)
    }

    for (const seg of segments) {
      if (!seg.length) continue
      const first = seg[0]
      const last  = seg[seg.length - 1]
      const isWA  = first.source === 'whatsapp_x' || first.source === 'whatsapp' || first.source === 'whatsapp_web'
      const trimmed = seg.slice(-MAX_MESSAGES_PER_CONVERSATION)
      conversations.push({
        contact:      isWA ? (first.senderJid || threadKey) : (first.contact || threadKey),
        chatName:     first.chatName || first.contact || threadKey,
        source:       isWA ? 'whatsapp' : 'imessage',
        isGroup:      first.isGroup === true,
        startedAt:    first.timestamp,
        endedAt:      last.timestamp,
        messageCount: seg.length,
        messages:     trimmed.map(m => ({
          text:      m.text || '',
          isFromMe:  m.isFromMe === true,
          timestamp: m.timestamp,
        })),
      })
    }
  }
  return conversations
}

// ── Ollama call ───────────────────────────────────────────────────────────────

function callOllama(prompt) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, prompt, stream: false, keep_alive: 0 })
    const parsed = new URL(OLLAMA_URL)
    const lib = parsed.protocol === 'https:' ? https : http
    const req = lib.request({
      hostname: parsed.hostname,
      port:     parseInt(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80),
      path:     parsed.pathname,
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data)
          resolve(parsed.response || '')
        } catch { reject(new Error('Ollama response parse failed')) }
      })
    })
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('Ollama timeout')) })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// ── Extract conversation via LLM ──────────────────────────────────────────────

export async function extractConversation(conversation) {
  if (conversation.isGroup) return null
  if (conversation.messageCount < MIN_MESSAGES_TO_PROCESS) return null

  const formatted = conversation.messages.map(m => {
    const d = new Date(m.timestamp)
    const h = d.getHours() % 12 || 12
    const min = String(d.getMinutes()).padStart(2, '0')
    const ampm = d.getHours() >= 12 ? 'PM' : 'AM'
    const time = `${h}:${min} ${ampm}`
    const speaker = m.isFromMe ? 'Manvir' : conversation.chatName
    return `[${time}] ${speaker}: ${m.text}`
  }).join('\n')

  const glossaryHint = buildGlossaryHint(conversation.messages)

  const prompt = `You are Junior, Manvir's personal AI assistant.
Analyze this conversation and extract structured information.
Manvir is a 22-year-old CSE student in Punjab building an AI system.

Conversation with: ${conversation.chatName}
Platform: ${conversation.source}
Time: ${conversation.startedAt}

${formatted}
${glossaryHint}
Extract as valid JSON only, no other text:
{
  "topic": "one line — what this conversation is about",
  "manvir_state": "what Manvir's messages reveal about his emotional/mental state — null if unclear",
  "other_tone": "how the other person is coming across",
  "key_info": ["specific facts, plans, dates, decisions mentioned — no raw quotes"],
  "action_needed": false,
  "action_description": "what needs to happen — null if no action",
  "urgency": "low",
  "relationship_signal": "what this reveals about the relationship dynamic — null if nothing notable",
  "summary": "2-3 sentences capturing the essence — no direct quotes"
}

Rules:
- Never include exact message text anywhere in output
- Capture meaning and intent not words
- LANGUAGE: Most messages are Romanized Punjabi or Hindi (written in English letters), often mixed with English and slang. Read and understand EVERY message — mentally translate each one to English before extracting. NEVER skip or ignore a message because it isn't in English. Punjabi banter, teasing, and slang still carry real meaning, mood, and relationship signals — capture them. Examples: "ki haal aa" = how are you; "dso" = tell me; "thik aa" = it's fine; "yaar" = friend/buddy; "bhaji/paji" = elder brother; "soeyo" = sleep.
- action_needed true only if something genuinely requires Manvir's attention soon
- urgency: low / medium / high
- If conversation is trivial small talk: topic = "casual", all other fields null`

  try {
    const raw = await callOllama(prompt)
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) throw new Error('no JSON block found')
    return JSON.parse(match[0])
  } catch (e) {
    console.error(`[messageReader] extract failed for ${conversation.chatName}: ${e.message}`)
    return null
  }
}

// ── Dedup check ───────────────────────────────────────────────────────────────

function summaryExists(personFile, startedAt) {
  try {
    const lines = fs.readFileSync(personFile, 'utf8').split('\n').filter(l => l.trim())
    const targetMs = new Date(startedAt).getTime()
    return lines.some(l => {
      try {
        const e = JSON.parse(l)
        return Math.abs(new Date(e.startedAt).getTime() - targetMs) < 60000
      } catch { return false }
    })
  } catch { return false }
}

// ── Save summary ──────────────────────────────────────────────────────────────

export function saveSummary(conversation, extraction) {
  const personNameMap = buildPersonNameMap()
  const base = {
    savedAt:            new Date().toISOString(),
    contact:            conversation.contact,
    chatName:           conversation.chatName,
    source:             conversation.source,
    startedAt:          conversation.startedAt,
    endedAt:            conversation.endedAt,
    messageCount:       conversation.messageCount,
    topic:              extraction.topic,
    manvirState:        extraction.manvir_state,
    otherTone:          extraction.other_tone,
    keyInfo:            extraction.key_info || [],
    actionNeeded:       extraction.action_needed || false,
    actionDescription:  extraction.action_description || null,
    urgency:            extraction.urgency || 'low',
    relationshipSignal: extraction.relationship_signal || null,
    summary:            extraction.summary,
  }

  const entry = {
    ...base,
    id:                crypto.randomUUID(),
    tags:              assignTags(base),
    keywords:          extractKeywords(base),
    entities:          extractEntities(base, personNameMap),
    thread_id:         null,
    thread_position:   null,
    importance:        scoreImportance(base),
    stale:             false,
    manvir_mood_signal: base.manvirState || null,
  }

  // Also keep flat file for backwards compat
  fs.appendFileSync(SUMMARIES_FILE, JSON.stringify(base) + '\n')

  // Write to per-person structure
  if (conversation.isGroup) {
    fs.mkdirSync(GROUPS_DIR, { recursive: true })
    fs.appendFileSync(path.join(GROUPS_DIR, '_all_groups.jsonl'), JSON.stringify(entry) + '\n')
  } else {
    fs.mkdirSync(PEOPLE_DIR, { recursive: true })
    const key = toPersonKey(conversation.chatName || '')
    const personFile = path.join(PEOPLE_DIR, `${key}.jsonl`)
    if (summaryExists(personFile, conversation.startedAt)) return null
    fs.appendFileSync(personFile, JSON.stringify(entry) + '\n')

    // Open loops
    const loops = detectOpenLoops(base)
    if (loops.length > 0) {
      for (const loop of loops) {
        const loopEntry = {
          id:            crypto.randomUUID(),
          type:          loop.type,
          contact:       key,
          contact_name:  conversation.chatName,
          description:   loop.description,
          source_id:     entry.id,
          detectedAt:    entry.savedAt,
          days_pending:  0,
          status:        'pending',
          reminder_sent: false,
          resolvedAt:    null,
        }
        fs.appendFileSync(OPEN_LOOPS_FILE, JSON.stringify(loopEntry) + '\n')
      }
    }
  }

  return entry
}

// ── Update people model ───────────────────────────────────────────────────────

export function updatePeopleModel(conversation, extraction) {
  const key = (conversation.chatName || conversation.contact || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

  const now = new Date().toISOString()
  let person = readPerson(key)

  if (!person) {
    person = {
      _meta: {
        created:           now,
        last_updated:      now,
        interaction_count: 0,
        source:            ['x_messages'],
      },
      name:              conversation.chatName,
      key,
      relationship_type: null,
      importance:        'unknown',
      dynamic: {
        trust_level:   null,
        trust_history: [],
        who_initiates: null,
      },
      how_manvir_is_with_them: {
        openness:      null,
        topics_shared: [],
        tone:          null,
      },
      recommendations: {
        given:      [],
        follow_rate: null,
      },
      what_junior_knows: {
        context:         null,
        last_seen:       conversation.endedAt,
        pending_actions: [],
      },
      depth_levels: {
        L1_identity: null,
        L2_dynamic:  null,
        L3_pattern:  null,
        L4_reveals:  null,
        L5_insight:  null,
      },
      junior_note: null,
    }
  }

  person._meta.interaction_count = (person._meta.interaction_count || 0) + 1
  person._meta.last_updated = now
  if (!person.what_junior_knows) person.what_junior_knows = {}
  person.what_junior_knows.last_seen = conversation.endedAt

  if (extraction.topic && extraction.topic !== 'casual') {
    if (!Array.isArray(person.how_manvir_is_with_them?.topics_shared)) {
      if (!person.how_manvir_is_with_them) person.how_manvir_is_with_them = {}
      person.how_manvir_is_with_them.topics_shared = []
    }
    const topics = person.how_manvir_is_with_them.topics_shared
    if (!topics.includes(extraction.topic)) {
      topics.push(extraction.topic)
      if (topics.length > 20) topics.splice(0, topics.length - 20)
    }
  }

  if (extraction.relationship_signal) {
    if (!person.depth_levels) person.depth_levels = {}
    const existing = person.depth_levels.L2_dynamic
    if (!Array.isArray(existing)) {
      person.depth_levels.L2_dynamic = [extraction.relationship_signal]
    } else {
      existing.push(extraction.relationship_signal)
      if (existing.length > 5) existing.splice(0, existing.length - 5)
    }
  }

  writePerson(key, person)
}

// ── Update working memory ─────────────────────────────────────────────────────

export function updateWorkingMemory(summaries) {
  let working
  try {
    working = JSON.parse(fs.readFileSync(MEMORY_FILES.WORKING, 'utf8'))
  } catch {
    working = {}
  }

  if (!Array.isArray(working.pendingFollowUps)) working.pendingFollowUps = []

  const actionable = summaries.filter(s => s.actionNeeded)
  for (const s of actionable) {
    working.pendingFollowUps.push({
      contact:    s.chatName,
      action:     s.actionDescription,
      urgency:    s.urgency,
      detectedAt: s.savedAt,
      messageAt:  s.endedAt,     // when the MESSAGE happened — freshness gates use this, not savedAt
      source:     'message_reader',
    })
  }

  const newest = summaries[summaries.length - 1]
  if (newest) {
    working.activeContext = {
      topic:   newest.topic,
      contact: newest.chatName,
      updatedAt: newest.savedAt,
    }
  }

  const withState = summaries.filter(s => s.manvirState).sort(
    (a, b) => new Date(b.endedAt) - new Date(a.endedAt)
  )
  if (withState.length > 0) {
    working.todayMoodSignal = withState[0].manvirState
  }

  const tmp = MEMORY_FILES.WORKING + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(working, null, 2))
  fs.renameSync(tmp, MEMORY_FILES.WORKING)
}

// ── Check urgent messages ─────────────────────────────────────────────────────

export function checkUrgentMessages(summaries, state) {
  // Same freshness rule as getUnansweredActions: an urgent ping is only urgent if the MESSAGE is
  // recent — a reconnect/rewind reprocessing week-old conversations must not fire "urgent" alerts.
  const cutoff = Date.now() - 48 * 3600e3
  const urgent = summaries.filter(s =>
    s.actionNeeded &&
    (s.urgency === 'high' || s.urgency === 'medium') &&
    !s.chatName?.includes('@g.us') &&
    new Date(s.endedAt || 0).getTime() >= cutoff
  )
  const notified = Array.isArray(state.notifiedItems) ? state.notifiedItems : []
  return urgent.filter(s => {
    const key = `${s.contact}__${s.topic}__${s.startedAt}`
    return !notified.includes(key)
  })
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function runMessageReader() {
  const state = loadState()
  const { messages, newLineCount } = readNewMessages(state.lastProcessedLine)

  // No new lines at all — nothing to advance
  if (newLineCount === 0) return { processed: 0, urgent: [] }

  const allSummaries = []
  let conversations  = []
  let urgent         = []

  try {
    conversations = groupIntoConversations(messages)
    const groups  = conversations.filter(c => c.isGroup)
    const directs = conversations.filter(c => !c.isGroup)

    const { processGroupMessages } = await import('./groupMessageReader.js')
    await processGroupMessages(groups)

    for (const conv of directs) {
      // Dedup check before calling Ollama — avoids wasted LLM calls on reprocess
      const key = toPersonKey(conv.chatName || '')
      const personFile = path.join(PEOPLE_DIR, `${key}.jsonl`)
      if (summaryExists(personFile, conv.startedAt)) continue

      const extraction = await extractConversation(conv)
      if (!extraction) continue
      const summary = saveSummary(conv, extraction)
      if (!summary) continue
      updatePeopleModel(conv, extraction)
      allSummaries.push(summary)
      // Fire-and-forget commitment extraction after summary
      import('../memory/commitmentTracker.js')
        .then(m => m.extractCommitmentsFromConversation(conv).catch(() => {}))
        .catch(() => {})
    }

    if (allSummaries.length > 0) updateWorkingMemory(allSummaries)

    urgent = checkUrgentMessages(allSummaries, state)
  } catch (e) {
    console.error('[messageReader] pipeline error:', e.message)
    // DO NOT advance the cursor past messages that never got processed — the old finally-block
    // advanced unconditionally, so every run during a broken spell (e.g. the source-name mismatch)
    // consumed its lines silently and they were skipped FOREVER (summaries stale 195h while the
    // cursor sat at EOF). Retry next cycle instead. Poison-pill escape: after 3 consecutive
    // failures on the same spot, advance past it so one bad line can't wedge the pipeline.
    const fails = (state.consecutiveFails || 0) + 1
    saveState({
      ...state,
      consecutiveFails: fails,
      lastProcessedLine: fails >= 3 ? state.lastProcessedLine + newLineCount : state.lastProcessedLine,
      lastRunAt: new Date().toISOString(),
    })
    if (fails >= 3) console.error(`[messageReader] 3 consecutive failures — skipping ${newLineCount} lines (poison-pill escape)`)
    return { processed: 0, urgent: [] }
  }
  {
    const newNotifiedKeys = urgent.map(s => `${s.contact}__${s.topic}__${s.startedAt}`)
    saveState({
      lastProcessedLine: state.lastProcessedLine + newLineCount,
      lastRunAt:         new Date().toISOString(),
      notifiedItems:     [...(state.notifiedItems || []), ...newNotifiedKeys],
      consecutiveFails:  0,
    })
  }

  return { processed: conversations.length, urgent }
}

// ── Importance-gated real-time reader ────────────────────────────────────────
// Called on every /iphone/sensor POST. Only runs Ollama for important contacts.
// Others get a stub entry immediately — full extraction deferred to next cycle.

const IMPORTANT_STRENGTHS = new Set(['close_friend', 'family', 'mentor_family', 'mentor'])
const IMPORTANT_REL_RE = /family|friend|mentor|brother|sister|mom|dad|father|mother|partner|\bgf\b|\bbf\b|cousin|uncle|aunt|massi|mama|chacha|bhai|paji|bhaji|bebe|colleague|peer/i

// Decides whether a contact gets full LLM extraction (rich summary + people-model update)
// vs a cheap stub. Reads the LIVE people model (~/.junior/memory/people.json) — the previous
// version read a stale, schema-mismatched src/memory/people.json, so almost everyone failed
// the check and the people model never updated. Unknown contacts default to important so
// Junior actually LEARNS about new people instead of stubbing them forever.
function isImportantContact(chatName) {
  try {
    const key = toPersonKey(chatName || '')
    if (!key || key === 'unknown') return false
    const person = readPerson(key)
    if (!person) return true   // never seen them → learn (full extraction)
    const imp = String(person.importance || '').toLowerCase()
    if (imp === 'critical' || imp === 'high') return true
    const rel = String(person.relationship_type || person.relationship_strength || '').toLowerCase()
    if (IMPORTANT_STRENGTHS.has(rel) || IMPORTANT_REL_RE.test(rel)) return true
    // Known but low-signal (e.g. a vendor) → stub. Still re-learn if importance was never set.
    return imp === '' && !person.relationship_type
  } catch { return true }   // on error, extract rather than silently skip
}

function saveStubSummary(conversation) {
  const personNameMap = buildPersonNameMap()
  const now  = new Date().toISOString()
  const key  = toPersonKey(conversation.chatName || '')
  const base = {
    savedAt:           now,
    contact:           conversation.contact,
    chatName:          conversation.chatName,
    source:            conversation.source,
    startedAt:         conversation.startedAt,
    endedAt:           conversation.endedAt,
    messageCount:      conversation.messageCount,
    topic:             `Conversation with ${conversation.chatName}`,
    summary:           null,
    manvirState:       null,
    otherTone:         null,
    keyInfo:           [],
    actionNeeded:      false,
    actionDescription: null,
    urgency:           'low',
    relationshipSignal: null,
  }
  const entry = {
    ...base,
    id:                crypto.randomUUID(),
    tags:              assignTags(base),
    keywords:          [],
    entities:          extractEntities(base, personNameMap),
    thread_id:         null,
    thread_position:   null,
    importance:        'low',
    stale:             false,
    manvir_mood_signal: null,
    stub:              true,
  }
  fs.appendFileSync(SUMMARIES_FILE, JSON.stringify(base) + '\n')
  fs.mkdirSync(PEOPLE_DIR, { recursive: true })
  fs.appendFileSync(path.join(PEOPLE_DIR, `${key}.jsonl`), JSON.stringify(entry) + '\n')
  return entry
}

export async function runRealtimeReader() {
  const state = loadState()
  const { messages, newLineCount } = readNewMessages(state.lastProcessedLine)
  if (newLineCount === 0) return { processed: 0, urgent: [] }

  const allSummaries = []
  let conversations  = []
  let urgent         = []

  try {
    conversations = groupIntoConversations(messages)
    const groups  = conversations.filter(c => c.isGroup)
    const directs = conversations.filter(c => !c.isGroup)

    const { processGroupMessages } = await import('./groupMessageReader.js')
    await processGroupMessages(groups)

    for (const conv of directs) {
      const key        = toPersonKey(conv.chatName || '')
      // Privacy control: "don't read my chat with X" — skipped entirely (no summary,
      // no people-model update, no commitment extraction)
      try { const { isChatExcluded } = await import('../config/controls.js'); if (isChatExcluded(conv.chatName)) continue } catch {}
      const personFile = path.join(PEOPLE_DIR, `${key}.jsonl`)
      if (summaryExists(personFile, conv.startedAt)) continue

      if (isImportantContact(conv.chatName)) {
        // Full LLM extraction for important contacts
        const extraction = await extractConversation(conv)
        if (!extraction) continue
        const summary = saveSummary(conv, extraction)
        if (!summary) continue
        updatePeopleModel(conv, extraction)
        allSummaries.push(summary)
        // Fire-and-forget commitment extraction after summary
        import('../memory/commitmentTracker.js')
          .then(m => m.extractCommitmentsFromConversation(conv).catch(() => {}))
          .catch(() => {})
      } else {
        // Instant stub for everyone else
        const stub = saveStubSummary(conv)
        if (stub) allSummaries.push(stub)
      }
    }

    if (allSummaries.length > 0) updateWorkingMemory(allSummaries)
    urgent = checkUrgentMessages(allSummaries, state)
  } catch (e) {
    console.error('[realtimeReader] pipeline error:', e.message)
    // Same cursor-safety as runMessageReader: this hot path fires on every inbound message,
    // so an unconditional advance here consumes lines during a broken spell and skips them
    // FOREVER (the cursor parks at EOF and summaries go stale even after restarts). Hold the
    // cursor and retry next cycle. Poison-pill escape after 3 consecutive fails on the same spot.
    const fails = (state.consecutiveFails || 0) + 1
    saveState({
      ...state,
      consecutiveFails: fails,
      lastProcessedLine: fails >= 3 ? state.lastProcessedLine + newLineCount : state.lastProcessedLine,
      lastRunAt: new Date().toISOString(),
    })
    if (fails >= 3) console.error(`[realtimeReader] 3 consecutive failures — skipping ${newLineCount} lines (poison-pill escape)`)
    return { processed: 0, urgent: [] }
  }
  {
    const newNotifiedKeys = urgent.map(s => `${s.contact}__${s.topic}__${s.startedAt}`)
    saveState({
      lastProcessedLine: state.lastProcessedLine + newLineCount,
      lastRunAt:         new Date().toISOString(),
      notifiedItems:     [...(state.notifiedItems || []), ...newNotifiedKeys],
      consecutiveFails:  0,
    })
  }

  return { processed: conversations.length, urgent }
}

// ── Utilities ─────────────────────────────────────────────────────────────────

export async function getRecentSummaries(limit = 10) {
  try {
    const raw   = fs.readFileSync(SUMMARIES_FILE, 'utf8')
    const lines = raw.split('\n').filter(l => l.trim())
    return lines.slice(-limit).reverse().map(l => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch {
    return []
  }
}

export async function getUnansweredActions() {
  try {
    const working = JSON.parse(fs.readFileSync(MEMORY_FILES.WORKING, 'utf8'))
    // FRESHNESS GATE: only messages from the last 48h may drive a proactive "should I draft a
    // reply?". After a WhatsApp reconnect or a cursor rewind, OLD conversations get (re)processed
    // and landed here looking new — Junior twice offered to draft replies to days-old messages.
    // A follow-up's window is measured from when the MESSAGE happened, not when we processed it.
    const cutoff = Date.now() - 48 * 3600e3
    return (working.pendingFollowUps || []).filter(f => {
      if (f.source !== 'message_reader') return false
      const when = new Date(f.messageAt || f.endedAt || f.detectedAt || 0).getTime()
      return when >= cutoff
    })
  } catch {
    return []
  }
}
