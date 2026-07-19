import fs from 'fs'
import path from 'path'
import os from 'os'
import crypto from 'crypto'
import { resolveDue } from './timeContext.js'
import { MODELS } from '../constants.js'

const COMMITMENTS_FILE  = path.join(os.homedir(), '.junior', 'commitments.jsonl')
const STATE_FILE        = path.join(os.homedir(), '.junior', 'commitment_state.json')
const MODEL             = MODELS.GEMMA

function toPersonKey(name) {
  return (name || '').toLowerCase()
    .replace(/[^a-z0-9]/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '')
}

// ── Commitment state (last-extracted ts per person) ───────────────────────────

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}

function saveState(state) {
  try {
    const tmp = STATE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state))
    fs.renameSync(tmp, STATE_FILE)
  } catch {}
}

// ── Commitments JSONL — append-only, last entry per id wins ──────────────────

function appendCommitment(c) {
  try {
    fs.mkdirSync(path.dirname(COMMITMENTS_FILE), { recursive: true })
    fs.appendFileSync(COMMITMENTS_FILE, JSON.stringify(c) + '\n')
  } catch {}
}

export function getOpenCommitments(maxAgeDays = 14) {
  const cutoff = Date.now() - maxAgeDays * 86400000
  const byId   = new Map()
  try {
    const lines = fs.readFileSync(COMMITMENTS_FILE, 'utf8').trim().split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const c = JSON.parse(line)
        if (c.id) byId.set(c.id, c)  // last entry per id wins
      } catch {}
    }
  } catch {}
  return Array.from(byId.values()).filter(c =>
    c.status === 'open' && new Date(c.ts).getTime() > cutoff
  )
}

export function closeCommitment(id, status = 'closed') {
  const existing = getOpenCommitments(60).find(c => c.id === id)
  if (!existing) return
  appendCommitment({ ...existing, status, closedAt: new Date().toISOString() })
}

// Expire commitments whose due window has passed with no closure.
// Uses absolute dueDate when available; falls back to legacy dueHint + age math.
export function expireStaleCommitments() {
  const now = Date.now()
  const TWO_DAYS          = 2 * 86400000
  const EXPIRE_NO_DATE_MS = 21 * 86400000
  const EXPIRE_HINT = {
    today: 2 * 86400000, tomorrow: 3 * 86400000, this_week: 10 * 86400000, none: 21 * 86400000,
  }
  for (const c of getOpenCommitments(30)) {
    let shouldExpire = false
    if (c.dueDate) {
      // Absolute date stored — expire 2 days after the due date
      const dueDateMs = new Date(`${c.dueDate}T00:00:00+05:30`).getTime()
      shouldExpire = now > dueDateMs + TWO_DAYS
    } else if (c.dueHint && c.dueHint !== 'none') {
      // Legacy relative hint — use age from extraction ts
      const age   = now - new Date(c.ts).getTime()
      const limit = EXPIRE_HINT[c.dueHint] ?? EXPIRE_NO_DATE_MS
      shouldExpire = age > limit
    } else {
      shouldExpire = (now - new Date(c.ts).getTime()) > EXPIRE_NO_DATE_MS
    }
    if (shouldExpire) {
      appendCommitment({ ...c, status: 'expired', expiredAt: new Date().toISOString() })
      console.log(`[commitments] expired: ${c.what} (${c.person})`)
    }
  }
}

// Backfill existing commitments that have only a relative dueHint but no absolute dueDate.
// Safe to call repeatedly — skips entries that already have dueDate set.
export function backfillDueDates() {
  let lines
  try {
    lines = fs.readFileSync(COMMITMENTS_FILE, 'utf8').trim().split('\n').filter(Boolean)
  } catch { return }

  // Collect the latest version of each commitment (last-entry-wins)
  const byId = new Map()
  for (const line of lines) {
    try { const c = JSON.parse(line); if (c.id) byId.set(c.id, c) } catch {}
  }

  let count = 0
  for (const c of byId.values()) {
    if (c.dueDate !== undefined) continue  // already resolved
    if (!c.ts) continue
    const resolved = resolveDue(c.dueHint || 'none', c.ts, null)
    const updated = {
      ...c,
      dueHintRaw:   c.dueHint ?? null,
      dueDate:      resolved.dueDate,
      dueTime:      resolved.dueTime,
      duePrecision: resolved.precision,
    }
    delete updated.dueHint  // replaced by dueHintRaw + dueDate
    appendCommitment(updated)
    count++
  }
  if (count > 0) console.log(`[commitments] backfilled absolute dates for ${count} entries`)
}

// ── Dedup ─────────────────────────────────────────────────────────────────────

function normalizeWhat(what) {
  return (what || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
}

function isDuplicate(personKey, what) {
  const norm = normalizeWhat(what)
  for (const c of getOpenCommitments()) {
    if (c.person !== personKey) continue
    const existing = normalizeWhat(c.what)
    if (existing === norm || existing.includes(norm) || norm.includes(existing)) return true
  }
  return false
}

// ── Intelligence: don't create/nag PETTY or DISMISSED "commitments" (Manvir: Junior keeps poking
// misparsed pleasantries like "commitment to Harmander" — be smarter). ──────────────────────────
const VAGUE_RE = /\b(hang(?:ing)?\s*out|catch(?:ing)?\s*up|meet\s*up|link\s*up|keep\s+in\s+touch|stay\s+in\s+touch|be\s+in\s+touch|see\s+(?:you|each\s*other)|talk\s+(?:soon|sometime|later)|chat\s+(?:soon|sometime|later)|call\s+(?:you\s+)?(?:soon|sometime|later)|connect\s+sometime|hang)\b/i
export function isVagueCommitment(what) {
  const w = (what || '').trim()
  if (w.length < 6) return true                                   // too thin to be a real task
  if (VAGUE_RE.test(w)) return true                               // social pleasantry, not a to-do
  if (/^(?:soon|sometime|later|maybe|possibly|eventually|whenever)\b/i.test(w)) return true
  if (!/[a-z]{3,}\s+[a-z]{2,}/i.test(w)) return true              // needs at least a verb + object
  return false
}
// Person|what keys of DISMISSED commitments — suppress re-creation + proactive surfacing forever.
export function dismissedKeys() {
  const set = new Set()
  try {
    const byId = new Map()
    fs.readFileSync(COMMITMENTS_FILE, 'utf8').trim().split('\n').filter(Boolean)
      .forEach(l => { try { const c = JSON.parse(l); if (c.id) byId.set(c.id, c) } catch {} })
    for (const c of byId.values()) if (c.status === 'dismissed') set.add(`${c.person}|${normalizeWhat(c.what)}`)
  } catch {}
  return set
}
function isDismissed(personKey, what) {
  const k = `${personKey}|${normalizeWhat(what)}`
  for (const key of dismissedKeys()) {
    const [p, w] = key.split('|')
    if (p === personKey && (w === normalizeWhat(what) || w.includes(normalizeWhat(what)) || normalizeWhat(what).includes(w))) return true
  }
  return false
}
// Dismiss open commitments matching a person and/or free text (fuzzy) — Manvir's kill switch.
// Marks them 'dismissed' so they never nag again and won't be re-extracted. Returns what got dismissed.
export function dismissCommitments({ person = null, text = null } = {}) {
  const open = getOpenCommitments(60)
  const pk = person ? toPersonKey(person) : null
  const tq = text ? normalizeWhat(text) : null
  const hit = []
  for (const c of open) {
    const cw = normalizeWhat(c.what)
    const pMatch = pk && (c.person === pk || c.person.includes(pk) || pk.includes(c.person))
    const tMatch = tq && tq.length > 2 && (cw.includes(tq) || tq.includes(cw) || cw.split(' ').some(w => tq.includes(w) && w.length > 3))
    const match = (!pk && !tq) ? false : (pk && tq ? (pMatch || tMatch) : (pMatch || tMatch))
    if (match) { closeCommitment(c.id, 'dismissed'); hit.push(c) }
  }
  return hit
}

// ── Core extraction ───────────────────────────────────────────────────────────

export async function extractCommitments(personKey, rawMessages) {
  if (!rawMessages?.length) return null

  const { callLLM } = await import('../agent/callLLM.js')

  // Normalize message format — handle both session and x_messages shapes
  const messages = rawMessages.map(m => ({
    from:     (m.isFromMe ?? m.fromMe) ? 'Me' : (m.senderName || m.chatName || personKey),
    text:     m.text || m.body || '',
    isFromMe: !!(m.isFromMe ?? m.fromMe),
  })).filter(m => m.text.trim())

  const last12 = messages.slice(-12)
  const conversation = last12.map(m => `${m.from}: ${m.text}`).join('\n')
  // Full corpus for verbatim validation — all message texts joined
  const fullCorpus = messages.map(m => m.text).join('\n')

  const prompt = `Read this conversation. Find ONE concrete commitment or request, if any exists.
A commitment = someone agreed to DO something specific.

Messages:
${conversation}

Output STRICT JSON, nothing else:
{"found": false}
OR
{"found": true, "type": "i_promised|they_asked|i_asked|we_planned", "what": "<the action, short>", "who_acts": "me|them|both", "verbatim": "<exact quote from above>", "due": "today|tomorrow|this_week|none", "due_time": "<explicit time if mentioned, e.g. 5pm, 17:00, evening — or none>"}

Rules:
- "found" true ONLY for specific, actionable commitments with a clear doer
- "we should hang out sometime" = not specific = {"found": false}
- "I'll send the resume tomorrow" = specific = {"found": true}
- "verbatim" MUST be an exact substring from the messages above — no paraphrasing
- "due_time" only if an explicit time was mentioned; otherwise "none"
- Output ONLY the JSON object, no other text`

  async function ask(msgs) {
    try {
      let r = await callLLM(msgs, null, MODEL, 0)
      if (typeof r !== 'string') r = r?.content ?? ''
      // Strip markdown fences
      return r.replace(/```json|```/g, '').trim()
    } catch { return '' }
  }

  let raw = await ask([{ role: 'user', content: prompt }])

  // Parse with one retry on failure
  let parsed
  try {
    const start = raw.indexOf('{')
    const end   = raw.lastIndexOf('}')
    if (start === -1 || end === -1) throw new Error('no json')
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    raw = await ask([
      { role: 'user', content: prompt },
      { role: 'assistant', content: raw },
      { role: 'user', content: 'Output only valid JSON.' },
    ])
    try {
      const start = raw.indexOf('{')
      const end   = raw.lastIndexOf('}')
      if (start === -1 || end === -1) return null
      parsed = JSON.parse(raw.slice(start, end + 1))
    } catch { return null }
  }

  if (!parsed.found) return null

  // Structural validation
  if (!parsed.what || typeof parsed.what !== 'string') return null
  if (!['i_promised', 'they_asked', 'i_asked', 'we_planned'].includes(parsed.type)) return null
  if (!['me', 'them', 'both'].includes(parsed.who_acts)) return null
  if (!['today', 'tomorrow', 'this_week', 'none'].includes(parsed.due)) return null

  // ── VERBATIM HALLUCINATION CHECK (closed-book enforcement) ───────────────
  // The verbatim must appear as a substring in the actual message corpus.
  // If it's not there, the model invented it → reject.
  if (!parsed.verbatim || typeof parsed.verbatim !== 'string') return null
  const verbNorm = parsed.verbatim.toLowerCase().trim()
  if (verbNorm.length < 4) return null
  if (!fullCorpus.toLowerCase().includes(verbNorm)) {
    console.warn(`[commitments] verbatim hallucination rejected: "${parsed.verbatim}"`)
    return null
  }

  // Reject PETTY/pleasantry "commitments" — BUT a concrete time/date makes it real regardless of how
  // vague the words look (Manvir: "meet at 6" sounds thin but I'm really meeting them). So the vague
  // gate only applies when there's NO explicit time and NO today/tomorrow due.
  const hasConcreteDue = (parsed.due_time && parsed.due_time !== 'none') || ['today', 'tomorrow'].includes(parsed.due)
  if (!hasConcreteDue && isVagueCommitment(parsed.what)) {
    console.log(`[commitments] skipped vague (no time): "${parsed.what}" (${personKey})`)
    return null
  }
  // Never re-create something Manvir already dismissed.
  if (isDismissed(personKey, parsed.what)) {
    console.log(`[commitments] skipped dismissed: "${parsed.what}" (${personKey})`)
    return null
  }
  // Dedup
  if (isDuplicate(personKey, parsed.what)) {
    console.log(`[commitments] skipped duplicate: ${parsed.what} (${personKey})`)
    return null
  }

  // Resolve relative due-hint to absolute date AT EXTRACTION TIME
  const extractionTs = new Date().toISOString()
  const rawDueTime   = (parsed.due_time && parsed.due_time !== 'none') ? parsed.due_time : null
  const resolved     = resolveDue(parsed.due, extractionTs, rawDueTime)

  // Map who_acts + type to direction
  const direction = parsed.who_acts === 'me' ? 'me'
    : parsed.who_acts === 'them' ? 'them' : 'mutual'

  const commitment = {
    id:            crypto.randomUUID(),
    ts:            extractionTs,
    type:          parsed.type,
    what:          parsed.what,
    person:        personKey,
    direction,
    saidVerbatim:  parsed.verbatim,
    dueHintRaw:    parsed.due !== 'none' ? parsed.due : null,
    dueDate:       resolved.dueDate,
    dueTime:       resolved.dueTime,
    duePrecision:  resolved.precision,
    status:        'open',
    source:        'message_extraction',
    confidence:    0.8,
  }

  appendCommitment(commitment)
  console.log(`[commitments] extracted: ${commitment.type} — "${commitment.what}" (${personKey})`)
  return commitment
}

// ── Pipeline convenience wrapper ──────────────────────────────────────────────
// Called from messageReader after saveSummary. conv.messages may be x_messages format.

export async function extractCommitmentsFromConversation(conv) {
  if (!conv?.messages?.length) return null
  try { const { isChatExcluded } = await import('../config/controls.js'); if (isChatExcluded(conv.chatName)) return null } catch {}

  const personKey = toPersonKey(conv.chatName || '')
  if (!personKey) return null

  // Throttle: only run when there are new messages since last extraction
  const state        = loadState()
  const lastExtracted = state[personKey] || 0
  const newMessages   = conv.messages.filter(m => {
    const ts = new Date(m.timestamp || m.ts || m.receivedAt || 0).getTime()
    return ts > lastExtracted
  })
  if (newMessages.length < 2) return null  // need at least 2 msgs for a commitment

  const result = await extractCommitments(personKey, conv.messages)

  // Update watermark regardless of whether a commitment was found
  const latestTs = Math.max(...conv.messages.map(m =>
    new Date(m.timestamp || m.ts || m.receivedAt || 0).getTime()
  ))
  if (latestTs > 0) {
    state[personKey] = latestTs
    saveState(state)
  }

  return result
}

// Auto-backfill on first import — resolves existing relative dueHints to absolute dates
try { backfillDueDates() } catch {}
