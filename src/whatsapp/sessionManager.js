import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { getPersonSummaries, getOpenLoops } from '../messaging/summaryRetrieval.js'

const SESSIONS_DIR        = path.join(homedir(), '.junior', 'sessions')
const PEOPLE_FILE         = path.join(import.meta.dirname, '../memory/people.json')
const SESSION_GAP_MS      = 4 * 60 * 60 * 1000
const MAX_SESSIONS        = 10
const MAX_SESSION_MESSAGES = 200

fs.mkdirSync(SESSIONS_DIR, { recursive: true })

// ── Internal helpers ──────────────────────────────────────────────────────────

function readSession(personKey) {
  try {
    return JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, `${personKey}.json`), 'utf8'))
  } catch {
    return null
  }
}

function writeSession(personKey, session) {
  const file = path.join(SESSIONS_DIR, `${personKey}.json`)
  const tmp  = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2))
  fs.renameSync(tmp, file)
}

function enforceSessionLimit() {
  try {
    const files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json'))
    if (files.length < MAX_SESSIONS) return

    const sessions = files.map(f => {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'))
        return { file: f, lastActive: s.lastActive || 0 }
      } catch { return null }
    }).filter(Boolean)

    sessions.sort((a, b) => new Date(a.lastActive) - new Date(b.lastActive))
    const toDelete = sessions.slice(0, sessions.length - MAX_SESSIONS + 1)
    toDelete.forEach(s => {
      try { fs.unlinkSync(path.join(SESSIONS_DIR, s.file)) } catch {}
    })
  } catch {}
}

function readPerson(personKey) {
  try {
    const people = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'))
    return people[personKey] || null
  } catch { return null }
}

function toPersonKey(chatName) {
  return chatName.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '')
}

function formatTime(ts) {
  const d = new Date(ts)
  return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0')
}

// ── Exports ───────────────────────────────────────────────────────────────────

export async function getOrCreateSession(chatId, chatName) {
  const personKey = toPersonKey(chatName)
  const existing  = readSession(personKey)
  if (existing) return existing

  // Fetch current session messages with expanding window
  let messages = []
  let limit = 30
  while (limit <= MAX_SESSION_MESSAGES) {
    const { getChatHistory } = await import('./whatsappClient.js')
      .catch(() => ({ getChatHistory: async () => [] }))
    const raw = await getChatHistory(chatId, limit).catch(() => [])
    const formatted = raw
      .filter(m => m.body && m.body.trim())
      .map(m => ({
        from:      m.fromMe ? 'me' : (chatName || 'them'),
        text:      m.body,
        time:      formatTime(m.timestamp * 1000),
        timestamp: m.timestamp * 1000,
        isFromMe:  m.fromMe,
      }))

    // Find session boundary from newest end
    let boundaryIdx = 0
    for (let i = formatted.length - 1; i > 0; i--) {
      if ((formatted[i].timestamp - formatted[i - 1].timestamp) > SESSION_GAP_MS) {
        boundaryIdx = i
        break
      }
    }

    messages = formatted.slice(boundaryIdx)

    // If we hit the boundary before the limit, we found it — stop expanding
    if (boundaryIdx > 0 || formatted.length < limit) break
    limit += 30
  }

  // Historical context
  let recentSummaries = []
  let openLoops = []
  try { recentSummaries = getPersonSummaries(personKey, 3) } catch {}
  try { openLoops = getOpenLoops(personKey) } catch {}
  const personData      = readPerson(personKey)
  const relationshipNote = personData?.junior_note || personData?.description || null

  const now = new Date().toISOString()
  const session = {
    chatId,
    chatName,
    personKey,
    lastActive:       now,
    createdAt:        now,
    sessionStartedAt: messages[0] ? new Date(messages[0].timestamp).toISOString() : now,
    messages,
    historicalContext: { recentSummaries, openLoops, relationshipNote },
    sessionSummary:   null,
    detectedIntent:   null,
    messageCount:     messages.length,
  }

  enforceSessionLimit()
  writeSession(personKey, session)
  console.log(`[session] created for ${chatName} — ${messages.length} messages`)
  return session
}

export function appendToSession(personKey, message) {
  const session = readSession(personKey)
  if (!session) return

  const now = Date.now()
  const lastMsg = session.messages[session.messages.length - 1]

  if (lastMsg && (message.timestamp - lastMsg.timestamp) > SESSION_GAP_MS) {
    session.messages = []
    session.sessionStartedAt = new Date(now).toISOString()
    session.sessionSummary = null
    console.log(`[session] new session started for ${personKey}`)
  }

  session.messages.push(message)
  if (session.messages.length > MAX_SESSION_MESSAGES) {
    session.messages = session.messages.slice(-MAX_SESSION_MESSAGES)
  }

  session.lastActive    = new Date(now).toISOString()
  session.messageCount  = session.messages.length
  writeSession(personKey, session)
}

export function getSession(personKey) {
  return readSession(personKey)
}

export function getSessionContext(personKey) {
  const session = readSession(personKey)
  if (!session) return null

  const msgs = session.messages
    .slice(-30)
    .map(m => `[${m.time}] ${m.from}: ${m.text}`)
    .join('\n')

  const loops = (session.historicalContext.openLoops || [])
    .filter(l => l.status === 'pending')
    .slice(0, 3)
    .map(l => `- ${l.description}`)
    .join('\n')

  const summaries = (session.historicalContext.recentSummaries || [])
    .map(s => `[${s.startedAt?.slice(0, 10)}] ${s.topic}: ${s.summary}`)
    .join('\n')

  return `=== Current Session with ${session.chatName} ===
${msgs}

=== Recent History ===
${summaries || 'None'}

=== Open Items ===
${loops || 'None'}`.trim()
}
