// Activity-driven chat observer.
// Does NOT run on a timer. Fires when the main observer detects that
// Manvir just used WhatsApp or iMessage (chat_trigger.json written on app-leave).
// Reads only messages from that session window, extracts relationship signals.

import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { recordContact } from './contactRecency.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const JUNIOR_DIR   = path.join(os.homedir(), '.junior')
const TRIGGER_FILE = path.join(JUNIOR_DIR, 'chat_trigger.json')
const STATE_FILE   = path.join(JUNIOR_DIR, 'chat_observer_state.json')
const IMESSAGE_DB  = path.join(os.homedir(), 'Library/Messages/chat.db')
const WHATSAPP_DB  = path.join(os.homedir(), 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite')
// Write to the LIVE memory store, not the repo copy. This was path.resolve(process.cwd(),'src/memory'),
// so chatObserver's inferred relation/topics landed in src/memory/people.json — which the runtime brain
// NEVER reads (it reads ~/.junior/memory) — and showed up as spurious git churn. Now it reaches the brain.
const MEMORY_DIR   = path.join(os.homedir(), '.junior', 'memory')

const SKIP_NAMES = new Set(['you', 'me', 'manvir', 'manvir singh', 'yourself'])

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }
  catch { return {} }
}

function saveState(s) {
  const tmp = STATE_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
  fs.renameSync(tmp, STATE_FILE)
}

function queryDB(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return []
  try {
    const escaped = sql.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const raw = execSync(`sqlite3 -json "${dbPath}" "${escaped}"`, {
      encoding: 'utf8', timeout: 10000, stdio: 'pipe',
    })
    return raw.trim() ? JSON.parse(raw) : []
  } catch (e) {
    if (!e.message?.includes('unable to open')) console.error(`[chat-obs] db error: ${e.message?.slice(0, 80)}`)
    return []
  }
}

function loadPeople() {
  try { return JSON.parse(fs.readFileSync(path.join(MEMORY_DIR, 'people.json'), 'utf8')) }
  catch { return {} }
}

function savePeople(data) {
  const file = path.join(MEMORY_DIR, 'people.json')
  const tmp  = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, file)
}

function normKey(name) {
  return name.toLowerCase().trim().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '').slice(0, 24) || 'unknown'
}

async function analyzeContact(contactName, messages, source) {
  if (messages.length < 3) return null

  const lines = messages.slice(-60).map(m =>
    `${m.is_from_me ? 'Me' : contactName}: ${String(m.text ?? '').replace(/\n/g, ' ').slice(0, 120)}`
  ).join('\n')

  const prompt = `Analyze these recent chat messages between Manvir and ${contactName} on ${source}.

Messages:
${lines}

Return ONLY a JSON object:
{
  "person_facts": [{"field": "snake_case", "value": "..."}],
  "relation": "close_friend|family|colleague|formal|acquaintance",
  "communication_style": "casual|formal|affectionate|professional|mixed",
  "how_addressed": "...",
  "common_topics": ["..."],
  "note": "one sentence about relationship dynamic"
}

Rules:
- person_facts: only concrete facts clearly stated (lives_in, works_at, age, etc.)
- Omit fields you cannot determine
- Valid JSON only, no explanation`

  try {
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        messages: [
          { role: 'system', content: 'Return only valid JSON. No markdown, no explanation.' },
          { role: 'user',   content: prompt },
        ],
        stream: false,
        options: { temperature: 0 },
      }),
    })
    const data  = await res.json()
    const raw   = data.message?.content?.trim() ?? ''
    const match = raw.match(/\{[\s\S]*\}/)
    return match ? JSON.parse(match[0]) : null
  } catch { return null }
}

function applyInsights(contactName, insights, source) {
  if (!insights) return
  const people = loadPeople()
  const key    = normKey(contactName)
  if (!people[key]) people[key] = {}
  const p = people[key]

  if (insights.relation)              p.relation            = insights.relation
  if (insights.communication_style)   p.communication_style = insights.communication_style
  if (insights.how_addressed)         p.how_addressed       = insights.how_addressed
  if (insights.note)                  p.note                = insights.note
  if (insights.common_topics?.length) p.common_topics       = insights.common_topics

  for (const { field, value } of (insights.person_facts ?? [])) {
    if (field && value) p[field] = value
  }

  p.chat_sources = [...new Set([...(p.chat_sources ?? []), source])]
  p.last_updated = new Date().toISOString()
  if (!p.display_name) p.display_name = contactName

  savePeople(people)
  console.log(`[chat-obs] ${key} (${source}): ${insights.relation ?? '?'} — ${insights.person_facts?.length ?? 0} facts, topics: ${insights.common_topics?.join(', ') || 'none'}`)
}

// ── WhatsApp ─────────────────────────────────────────────────────────────────

async function processWhatsApp(since) {
  const state = loadState()
  // WhatsApp ZSENTDATE: seconds since 2001-01-01
  const sinceWA = since
    ? (new Date(since).getTime() / 1000 - 978307200) - 30  // 30s buffer
    : (state.whatsapp_last_date ?? 0)

  const rows = queryDB(WHATSAPP_DB, `
    SELECT z.ZTEXT, z.ZISFROMME as is_from_me, z.ZSENTDATE as date,
           s.ZPARTNERNAME as contact_name
    FROM ZWAMESSAGE z
    LEFT JOIN ZWACHATSESSION s ON z.ZCHATSESSION = s.Z_PK
    WHERE z.ZTEXT IS NOT NULL AND z.ZMESSAGETYPE = 0
      AND z.ZSENTDATE > ${sinceWA}
    ORDER BY z.ZSENTDATE ASC
    LIMIT 400
  `)

  if (!rows.length) return

  const byContact = {}
  let maxDate = sinceWA
  for (const row of rows) {
    const name = row.contact_name ?? ''
    if (!name || name.includes('@') || name.includes('-')) continue
    if (SKIP_NAMES.has(name.toLowerCase())) continue
    if (!byContact[name]) byContact[name] = []
    byContact[name].push({ text: row.ZTEXT, is_from_me: row.is_from_me })
    if (row.date > maxDate) maxDate = row.date
  }

  for (const [name, messages] of Object.entries(byContact)) {
    if (messages.length < 3) continue
    const insights = await analyzeContact(name, messages, 'whatsapp')
    applyInsights(name, insights, 'whatsapp')
    await new Promise(r => setTimeout(r, 400))
  }

  state.whatsapp_last_date = maxDate
  saveState(state)
  if (rows.length) console.log(`[chat-obs] WhatsApp: ${rows.length} msgs, ${Object.keys(byContact).length} contacts`)
}

// ── iMessage ─────────────────────────────────────────────────────────────────

async function processIMessage(since) {
  const state = loadState()
  // iMessage date: nanoseconds since 2001-01-01
  const sinceIM = since
    ? (new Date(since).getTime() / 1000 - 978307200) * 1e9
    : (state.imessage_last_date ?? 0)

  const rows = queryDB(IMESSAGE_DB, `
    SELECT h.id as handle_id, m.text, m.is_from_me, m.date,
           c.display_name
    FROM message m
    JOIN handle h ON m.handle_id = h.rowid
    LEFT JOIN chat_message_join cmj ON m.rowid = cmj.message_id
    LEFT JOIN chat c ON cmj.chat_id = c.rowid
    WHERE m.text IS NOT NULL AND m.date > ${sinceIM}
    ORDER BY m.date ASC
    LIMIT 400
  `)

  if (!rows.length) return

  const people = loadPeople()
  const phoneMap = {}
  for (const [, p] of Object.entries(people)) {
    if (p.phone) phoneMap[p.phone.replace(/\D/g, '')] = p.display_name
  }

  const byContact = {}
  let maxDate = sinceIM
  for (const row of rows) {
    let name = row.display_name
    if (!name) {
      const digits = (row.handle_id ?? '').replace(/\D/g, '')
      name = phoneMap[digits] || row.handle_id
    }
    if (!name || SKIP_NAMES.has(name.toLowerCase())) continue
    if (!byContact[name]) byContact[name] = []
    byContact[name].push({ text: row.text, is_from_me: row.is_from_me })
    // Feed the recency ledger for EVERY message (not gated by the 3-msg insights threshold), with the
    // real iMessage time — so "pinged you X ago" reflects iMessage too, not just WhatsApp. This is the
    // fix for Junior reporting a 15h-old message as current when the recent text came via iMessage.
    const msgTime = new Date((row.date / 1e9 + 978307200) * 1000).toISOString()
    recordContact(name, { fromMe: !!row.is_from_me, preview: row.text, source: 'imessage', at: msgTime })
    if (row.date > maxDate) maxDate = row.date
  }

  for (const [name, messages] of Object.entries(byContact)) {
    if (messages.length < 3) continue
    const insights = await analyzeContact(name, messages, 'imessage')
    applyInsights(name, insights, 'imessage')
    await new Promise(r => setTimeout(r, 400))
  }

  state.imessage_last_date = maxDate
  saveState(state)
  if (rows.length) console.log(`[chat-obs] iMessage: ${rows.length} msgs, ${Object.keys(byContact).length} contacts`)
}

// ── Trigger watcher ───────────────────────────────────────────────────────────

let _lastTriggerTs = 0
let _processing = false

async function checkTrigger() {
  if (_processing) return
  try {
    if (!fs.existsSync(TRIGGER_FILE)) return
    const trigger = JSON.parse(fs.readFileSync(TRIGGER_FILE, 'utf8'))
    if (!trigger.ts || trigger.ts <= _lastTriggerTs) return

    _lastTriggerTs = trigger.ts
    _processing = true

    console.log(`[chat-obs] triggered by ${trigger.app} session (${trigger.duration_sec}s)`)

    if (trigger.app === 'whatsapp') await processWhatsApp(trigger.since)
    if (trigger.app === 'imessage') await processIMessage(trigger.since)

    _processing = false
  } catch (e) {
    _processing = false
    console.error('[chat-obs] trigger error:', e.message)
  }
}

// ── Startup: process last 7 days on first run ─────────────────────────────────

const state = loadState()
if (!state.whatsapp_last_date && !state.imessage_last_date) {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  state.imessage_last_date = (sevenDaysAgo.getTime() / 1000 - 978307200) * 1e9
  state.whatsapp_last_date = (sevenDaysAgo.getTime() / 1000 - 978307200)
  saveState(state)
  console.log('[chat-obs] first run — bootstrapping from last 7 days')
  processWhatsApp().catch(() => {})
  processIMessage().catch(() => {})
}

// Poll for trigger file every 3 seconds — very lightweight
setInterval(checkTrigger, 3000)
console.log('[chat-obs] watching for activity triggers...')
