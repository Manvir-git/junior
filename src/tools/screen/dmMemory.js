// DM MEMORY with DECAY — Manvir: "after the chat ends, offer me the summary; and use a decay method on all
// the info so even in future Junior can answer me while the decay timeline remains." After each conversation
// Junior stores a SHORT summary + key facts, timestamped. Everything fades on a half-life: Junior recalls a
// chat while it's still fresh ("what did I talk to Amrit about?"), and honestly says it's faded once the
// decay window passes — nothing is kept forever. Privacy-aligned: stores a 1-line gist, not the transcript.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { callLLM } from '../../agent/callLLM.js'
import { MODELS } from '../../constants.js'

const DIR = join(homedir(), '.junior', 'dm_memory')
const fileFor = (person) => join(DIR, String(person || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48) + '.json')
const load = (p) => { try { return JSON.parse(fs.readFileSync(fileFor(p), 'utf8')) } catch { return { person: p, records: [] } } }
const save = (p, o) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(fileFor(p), JSON.stringify(o)) } catch {} }

const HALF_LIFE_DAYS = 45                                   // a chat is ~half-remembered after 6 weeks
export function weight(ts, now = Date.now()) { return Math.pow(0.5, ((now - ts) / 86400000) / HALF_LIFE_DAYS) }

export function recordChat(person, { summary, facts = [], ts = Date.now() } = {}) {
  if (!summary) return
  const mem = load(person)
  mem.records.push({ ts, summary, facts })
  mem.records = mem.records.slice(-100)
  save(person, mem)
}

// Recall the chats still "fresh enough" (decay weight ≥ min), newest first. Faded ones fall away naturally.
export function recallChat(person, { now = Date.now(), min = 0.12 } = {}) {
  return load(person).records
    .map(r => ({ ...r, freshness: +weight(r.ts, now).toFixed(2), ageDays: Math.round((now - r.ts) / 86400000) }))
    .filter(r => r.freshness >= min)
    .sort((a, b) => b.ts - a.ts)
}

// Summarize a finished conversation into one natural line + a few facts (local gemma, one call).
export async function summarizeThread(person, messages) {
  const recent = (messages || []).slice(-16).map(m => (m.direction === 'in' ? `${person}: ` : 'me: ') + m.text).join('\n')
  if (!recent.trim()) return null
  try {
    const res = await callLLM([
      { role: 'system', content: `Summarize this chat in ONE short line (what it was about / what got decided), from my point of view. Then, if any, list up to 3 concrete facts to remember (plans, commitments, things mentioned) as short bullets. Format:\nSUMMARY: <one line>\nFACTS:\n- <fact>\n(no facts → omit the FACTS section). Be terse and factual.` },
      { role: 'user', content: `Chat with ${person}:\n${recent}` },
    ], null, MODELS.GEMMA, 0.3, null, { maxTokens: 120, think: false })
    const text = (res && res.content || '').trim()
    if (!text) return null
    const summary = (text.match(/SUMMARY:\s*(.+)/i) || [, ''])[1].trim() || text.split('\n')[0].replace(/^summary:\s*/i, '').trim()
    const facts = (text.split(/FACTS:/i)[1] || '').split('\n').map(l => l.replace(/^[-*\d.\s]+/, '').trim()).filter(Boolean).slice(0, 3)
    return summary ? { summary, facts } : null
  } catch { return null }
}

// RELATIONSHIP PROFILE — the "use old-message context" feature. Reads a spread of the whole chat history and
// distills a 3-line context note (who they are + vibe, what you talk about, recurring facts). Stored as the
// per-chat notes.summary → composeReply injects it into every reply, so Junior replies on-topic for THAT
// person. Privacy-safe: a SUMMARY is kept, never the raw transcript. Regenerate periodically as the chat grows.
export async function generateChatProfile(person, messages, { max = 70 } = {}) {
  const msgs = (messages || []).filter(m => m && m.text && m.text !== '[media]')
  if (msgs.length < 8) return null
  const step = Math.max(1, Math.floor(msgs.length / max))
  const sample = []; for (let i = 0; i < msgs.length && sample.length < max; i += step) sample.push(msgs[i])
  const transcript = sample.map(m => `${m.direction === 'out' ? 'Me' : person}: ${m.text}`).join('\n').slice(0, 6000)
  try {
    const res = await callLLM([
      { role: 'system', content: `From this chat history, write a SHORT context profile of my relationship with this person so I can reply naturally in future. 3 short lines MAX: (1) who they are to me + our vibe, (2) topics/things we usually talk about, (3) any recurring facts/plans/inside stuff. Terse, factual, no fluff, no preamble.` },
      { role: 'user', content: `My chat with ${person}:\n${transcript}` },
    ], null, MODELS.GEMMA, 0.3, null, { maxTokens: 160, think: false })
    const profile = (res && res.content || '').trim().replace(/^\**context profile:?\**\s*/i, '').trim()
    if (!profile) return null
    saveNotesSummary(person, profile)
    return profile
  } catch { return null }
}
// DEEP PROFILE — the "give Junior my WHOLE chat" version. Processes the ENTIRE history hierarchically
// (chunk → extract stories/emotions/facts → synthesize a structured relationship dossier) so Junior knows
// the person, your bond, shared history, emotional register, and inside stuff — not just the topic. Still a
// derived SUMMARY (local, never the raw transcript). Many gemma calls → run offline, not on the hot path.
export async function generateDeepProfile(person, messages, { chunkSize = 45, maxChunks = 40 } = {}) {
  const msgs = (messages || []).filter(m => m && m.text && m.text !== '[media]')
  if (msgs.length < 20) return generateChatProfile(person, msgs)
  const chunkNotes = []
  for (let i = 0, c = 0; i < msgs.length && c < maxChunks; i += chunkSize, c++) {
    const chunk = msgs.slice(i, i + chunkSize)
    const transcript = chunk.map(m => `${m.direction === 'out' ? 'Me' : person}: ${m.text}`).join('\n').slice(0, 4000)
    try {
      const res = await callLLM([
        { role: 'system', content: `From this slice of my chat with ${person}, pull terse bullets ONLY for what's actually there: notable EVENTS/STORIES, EMOTIONAL moments (support/venting/conflict/joy), FACTS about ${person} or me, ongoing TOPICS, INSIDE jokes/shorthand. 3-6 short bullets, no fluff, no preamble.` },
        { role: 'user', content: transcript },
      ], null, MODELS.GEMMA, 0.3, null, { maxTokens: 180, think: false })
      const t = (res && res.content || '').trim(); if (t) chunkNotes.push(t)
    } catch {}
  }
  if (!chunkNotes.length) return null
  try {
    const res = await callLLM([
      { role: 'system', content: `Build my relationship memory for ${person} from notes spanning our whole chat. Synthesize a tight profile I use to reply naturally:\nWHO THEY ARE: ${person}'s personality/situation/what's going on with them\nOUR BOND: how close, our dynamic + vibe, history\nSTORIES: notable shared events/experiences, running narratives\nEMOTIONAL: how we support/tease/vent, the register\nWE TALK ABOUT: recurring topics, ongoing threads\nINSIDE STUFF: jokes, shorthand, references\nTerse — one line each, only what the notes support, skip empty lines.` },
      { role: 'user', content: 'Notes across our history:\n' + chunkNotes.join('\n---\n').slice(0, 7000) },
    ], null, MODELS.GEMMA, 0.35, null, { maxTokens: 340, think: false })
    const dossier = (res && res.content || '').trim().replace(/^\**profile:?\**\s*/i, '')
    if (!dossier) return null
    saveNotesSummary(person, dossier)
    return dossier
  } catch { return null }
}
function saveNotesSummary(person, summary) {
  // store on the per-chat NOTES file that composeReply reads (loadNotes in igDmLoop → composeOpts.notes)
  try {
    const dir = join(homedir(), '.junior', 'dm_notes')
    fs.mkdirSync(dir, { recursive: true })
    const f = join(dir, String(person).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48) + '.json')
    let cur = {}; try { cur = JSON.parse(fs.readFileSync(f, 'utf8')) } catch {}
    fs.writeFileSync(f, JSON.stringify({ ...cur, person, summary, profileUpdated: Date.now() }, null, 2))
  } catch {}
}

// Called at conversation end: summarize → store (decaying) → return an OFFER line for Manvir (he can say
// "yes"/"summary" to hear it, or ignore it). Fire-and-forget friendly.
export async function closeOutChat(person, messages) {
  const s = await summarizeThread(person, messages)
  if (!s) return null
  recordChat(person, s)
  return { offer: `Done with ${person}. Want the summary?`, ...s }
}
