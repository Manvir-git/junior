import { getOpenItems, logInteraction, recordFeedback } from './interactionLedger.js'
import { callLLM } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'

// Open-items cache — 60s TTL to avoid scanning on every message
let _openItemsCache = null
let _openItemsCacheTs = 0
const CACHE_TTL = 60_000

function getCachedOpenItems() {
  if (_openItemsCache && (Date.now() - _openItemsCacheTs) < CACHE_TTL) return _openItemsCache
  _openItemsCache = getOpenItems()
  _openItemsCacheTs = Date.now()
  return _openItemsCache
}

function invalidateCache() {
  _openItemsCache = null
}

function toPersonKey(name) {
  return (name || '').toLowerCase()
    .replace(/[^a-z0-9]/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '')
}

function personMatches(a, b) {
  const ka = toPersonKey(a)
  const kb = toPersonKey(b)
  if (!ka || !kb) return false
  return ka === kb || ka.includes(kb) || kb.includes(ka)
}

export function describeObservation(obs) {
  switch (obs.kind) {
    case 'outgoing_message':
      return `sent a message to ${obs.person || 'someone'}: "${(obs.text || '').slice(0, 50)}"`
    case 'meeting_window':
      return `joined a meeting app (${obs.app || obs.windowTitle || 'unknown'}) at ${new Date(obs.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })}`
    case 'workout':
      return `logged a workout`
    case 'app_session':
      return `opened ${obs.app || 'an app'}`
    case 'incoming_message':
      return `received a message from ${obs.person || 'someone'}`
    default:
      return `performed action: ${obs.kind}`
  }
}

async function closeItem(item, obs, confidence) {
  const evidence = describeObservation(obs)
  logInteraction({ type: 'closure', topicKey: item.topicKey, closedBy: 'observed_action', evidence, confidence })
  recordFeedback(item.topicKey, 'acted_on')
  invalidateCache()
  console.log(`[closure] ✅ ${item.topicKey} (confidence ${confidence}) — ${evidence}`)
}

async function judgeAmbiguous(item, obs) {
  const prompt = `Junior reminded Manvir: "${item.message}"
Then this happened: Manvir ${describeObservation(obs)}
Did this action complete what the reminder asked?
Reply EXACTLY one letter:
A = yes, completed
B = no, unrelated
C = partially / unclear
Letter:`

  async function ask(messages) {
    try {
      let r = await callLLM(messages, null, MODELS.GEMMA, 0)
      if (typeof r !== 'string') r = r?.content ?? ''
      return r.trim().toUpperCase()
    } catch { return 'B' }
  }

  let resp = await ask([{ role: 'user', content: prompt }])
  if (!['A', 'B', 'C'].includes(resp[0])) {
    resp = await ask([
      { role: 'user', content: prompt },
      { role: 'assistant', content: resp },
      { role: 'user', content: 'Your last answer was invalid. Reply with only the letter A, B, or C.' },
    ])
  }
  return ['A', 'B', 'C'].includes(resp[0]) ? resp[0] : 'B'
}

// ── Completion phrase detector (deterministic gate) ───────────────────────────
// English + transliterated Hindi/Punjabi completion phrases.
const COMPLETION_RE = /\b(done|finished|sent|complete(?:d)?|kar\s*diya|kr\s*diya|ho\s*ga[iy]a|bhej\s*diya|de\s*diya|khatam)\b/i

async function judgeRaw(prompt) {
  try {
    let r = await callLLM([{ role: 'user', content: prompt }], null, MODELS.GEMMA, 0)
    if (typeof r !== 'string') r = r?.content ?? ''
    return r.trim()
  } catch { return '' }
}

// Exported: call before building the system prompt on every incoming user message.
// Returns the closed commitment object if one was closed, null otherwise.
// Zero model calls when userText contains no completion phrase.
export async function checkExplicitClosure(userText) {
  if (!COMPLETION_RE.test(userText)) return null

  const { getOpenCommitments, closeCommitment } = await import('./commitmentTracker.js')
  const candidates = getOpenCommitments().filter(c => c.direction === 'me')
  if (candidates.length === 0) return null

  let chosen = null

  if (candidates.length === 1) {
    const c = candidates[0]
    const prompt = `Manvir sent this message to Junior: "${userText}"
Junior has exactly ONE open task for Manvir: "${c.what}"${c.person ? ` (re: ${c.person})` : ''}
Manvir is saying he completed something. With only one open task, does this message close it?
Default to A unless the message clearly refers to something different.
Reply EXACTLY one letter — A = yes close it, B = clearly unrelated.
Letter:`
    const resp = await judgeRaw(prompt)
    if (resp.trimStart()[0]?.toUpperCase() === 'A') chosen = c
  } else {
    const list = candidates.map((c, i) => `${i + 1}. "${c.what}"${c.person ? ` (re: ${c.person})` : ''}`).join('\n')
    const prompt = `Manvir told Junior: "${userText}"
Open tasks:
${list}
Which task did Manvir just complete? Reply with only the NUMBER, or N for none.
Answer:`
    const resp = await judgeRaw(prompt)
    const trimmed = resp.trim()
    if (trimmed.toUpperCase() !== 'N') {
      const n = parseInt(trimmed, 10)
      if (!isNaN(n) && n >= 1 && n <= candidates.length) chosen = candidates[n - 1]
    }
  }

  if (!chosen) return null

  closeCommitment(chosen.id, 'closed')
  logInteraction({
    type: 'closure',
    topicKey: `commitment:${chosen.id}`,
    closedBy: 'explicit_user_statement',
    evidence: userText.slice(0, 100),
    confidence: 0.9,
  })
  invalidateCache()
  console.log(`[closure] verbal: "${chosen.what}" (${chosen.person || '—'}) ← "${userText.slice(0, 40)}"`)
  return chosen
}

export async function checkClosure(observation) {
  const openItems = getCachedOpenItems()

  // Also check open commitments
  let openCommitments = []
  try {
    const { getOpenCommitments, closeCommitment } = await import('./commitmentTracker.js')
    openCommitments = getOpenCommitments()

    for (const c of openCommitments) {
      // i_promised + outgoing_message to that person → judge
      if (c.direction === 'me' &&
          observation.kind === 'outgoing_message' &&
          personMatches(observation.person, c.person)) {
        const fakeItem = { topicKey: `commitment:${c.id}`, triggerType: 'commitment',
          message: `You said you'd ${c.what}` }
        const letter = await judgeAmbiguous(fakeItem, observation)
        if (letter === 'A') {
          closeCommitment(c.id, 'closed')
          logInteraction({ type: 'closure', topicKey: fakeItem.topicKey,
            closedBy: 'observed_action', evidence: describeObservation(observation), confidence: 0.7 })
          recordFeedback(fakeItem.topicKey, 'acted_on')
          console.log(`[closure] commitment closed: ${c.what} (${c.person})`)
        } else if (letter === 'C') {
          logInteraction({ type: 'closure_partial', topicKey: fakeItem.topicKey,
            evidence: describeObservation(observation) })
        }
      }

      // waiting on them + incoming_message from that person → judge
      if (c.direction === 'them' &&
          observation.kind === 'incoming_message' &&
          personMatches(observation.person, c.person)) {
        const fakeItem = { topicKey: `commitment:${c.id}`, triggerType: 'commitment',
          message: `Waiting on ${c.person} for ${c.what}` }
        const letter = await judgeAmbiguous(fakeItem, observation)
        if (letter === 'A') {
          closeCommitment(c.id, 'closed')
          logInteraction({ type: 'closure', topicKey: fakeItem.topicKey,
            closedBy: 'observed_action', evidence: describeObservation(observation), confidence: 0.7 })
          recordFeedback(fakeItem.topicKey, 'acted_on')
          console.log(`[closure] waiting_on resolved: ${c.what} (${c.person})`)
        }
      }
    }
  } catch {}

  if (openItems.length === 0) return  // fast path — common case

  for (const item of openItems) {
    // ── Deterministic matches (code) ──────────────────────────────

    // contact_gap:X + outgoing_message where person matches → CLOSE 1.0
    if (item.triggerType === 'contact_gap' && observation.kind === 'outgoing_message') {
      const subject = item.topicKey.replace(/^contact_gap:/, '')
      if (personMatches(observation.person, subject)) {
        await closeItem(item, observation, 1.0)
        continue
      }
    }

    // calendar/meeting + meeting_window → CLOSE 0.9
    if (/^(calendar|meeting):/.test(item.topicKey) && observation.kind === 'meeting_window') {
      await closeItem(item, observation, 0.9)
      continue
    }

    // health:workout + workout observation → CLOSE 1.0
    if (item.topicKey === 'health:workout' && observation.kind === 'workout') {
      await closeItem(item, observation, 1.0)
      continue
    }

    // ── Ambiguous: person matches but no deterministic rule ────────
    // Only when observation carries a person identity
    if (!observation.person) continue
    if (!item.message) continue
    const subject = item.topicKey.replace(/^[^:]+:/, '')
    if (!personMatches(observation.person, subject)) continue

    const letter = await judgeAmbiguous(item, observation)
    if (letter === 'A') {
      await closeItem(item, observation, 0.7)
    } else if (letter === 'C') {
      logInteraction({ type: 'closure_partial', topicKey: item.topicKey, evidence: describeObservation(observation) })
      invalidateCache()
    }
  }
}
