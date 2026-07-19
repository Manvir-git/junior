// meetingNotes.js — turn a meeting/call transcript into structured notes, on the local brain.
//
// The bridge feature: meeting notes are the single largest proven paid market (Otter $100M+ ARR),
// and Junior already has the transcription pipeline (phone Sarvam/Groq STT + Mac stt_server via
// tools/audio.js). This is the last mile — transcript → { summary, decisions, action items } —
// done LOCALLY (zero API cost, nothing leaves the Mac), which is the whole differentiator.
//
// Input is a transcript STRING (from any source: phone long-record, an uploaded recording run
// through transcribeAudio, or pasted text). Long transcripts are map-reduced so a small model
// never has to hold the whole thing at once.

import { callLLM } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'

// Rough token budget for the brain's context — keep one chunk comfortably inside it.
const CHUNK_CHARS = 6000

function chunk(text, size = CHUNK_CHARS) {
  const words = text.split(/\s+/)
  const out = []
  let buf = ''
  for (const w of words) {
    if (buf.length + w.length + 1 > size) { out.push(buf); buf = '' }
    buf += (buf ? ' ' : '') + w
  }
  if (buf) out.push(buf)
  return out
}

function safeJSON(s) {
  if (!s) return null
  const m = s.match(/\{[\s\S]*\}/)
  if (!m) return null
  try { return JSON.parse(m[0]) } catch { return null }
}

// One chunk → its own mini-summary (map step). Kept terse so the reduce step stays small.
async function summariseChunk(text, idx, total) {
  const sys = `You are a precise meeting-notes taker. Summarise THIS PART (${idx + 1} of ${total}) of a transcript. Output JSON only:
{"points": ["key point", ...], "decisions": ["decision made", ...], "actions": [{"who": "name or 'unassigned'", "what": "task", "when": "due or ''"}], "speakers": ["names mentioned"]}
Rules: only what's actually said — never invent. Empty arrays are fine. No prose outside the JSON.`
  const r = await callLLM(
    [{ role: 'system', content: sys }, { role: 'user', content: text }],
    null, MODELS.GEMMA, 0, null, { think: false }
  )
  return safeJSON(r.content) || { points: [], decisions: [], actions: [], speakers: [] }
}

// Merge the per-chunk notes into one clean result (reduce step).
async function reduceNotes(parts, meta) {
  const merged = {
    points: parts.flatMap(p => p.points || []),
    decisions: parts.flatMap(p => p.decisions || []),
    actions: parts.flatMap(p => p.actions || []),
    speakers: [...new Set(parts.flatMap(p => p.speakers || []))],
  }
  // For a short single-chunk meeting, the map output is already clean — just add a headline.
  const sys = `You are finalising meeting notes. Given the collected raw notes JSON, produce the final notes JSON:
{"title": "short descriptive title", "tl_dr": "2-3 sentence summary", "decisions": [...], "action_items": [{"who":"","what":"","when":""}], "key_points": [...], "attendees": [...]}
De-duplicate, merge near-identical items, keep it tight and factual. Only what the raw notes contain. JSON only.`
  const r = await callLLM(
    [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify(merged) }],
    null, MODELS.GEMMA, 0, null, { think: false }
  )
  const final = safeJSON(r.content) || {}
  return {
    title: final.title || meta.title || 'Meeting notes',
    tl_dr: final.tl_dr || '',
    decisions: final.decisions || merged.decisions,
    action_items: final.action_items || merged.actions,
    key_points: final.key_points || merged.points,
    attendees: final.attendees || merged.speakers,
    generatedAt: meta.now || null,
    source: meta.source || 'transcript',
  }
}

/**
 * transcript (string) → structured meeting notes.
 * opts: { title?, source?, now? (ISO string — pass in; scripts can't call Date) }
 */
export async function meetingNotesFromTranscript(transcript, opts = {}) {
  const text = String(transcript || '').trim()
  if (text.length < 20) return { error: 'Transcript too short to summarise.' }
  const chunks = chunk(text)
  const parts = []
  for (let i = 0; i < chunks.length; i++) {
    parts.push(await summariseChunk(chunks[i], i, chunks.length))
  }
  return reduceNotes(parts, opts)
}

/** Render notes as a clean markdown block for chat/delivery. */
export function renderMeetingNotes(n) {
  if (n.error) return n.error
  const L = []
  L.push(`## ${n.title}`)
  if (n.tl_dr) L.push(n.tl_dr)
  if (n.attendees?.length) L.push(`**Who:** ${n.attendees.join(', ')}`)
  if (n.decisions?.length) {
    L.push(`\n**Decisions**`)
    for (const d of n.decisions) L.push(`- ${d}`)
  }
  if (n.action_items?.length) {
    L.push(`\n**Action items**`)
    for (const a of n.action_items) {
      const who = a.who && a.who !== 'unassigned' ? `**${a.who}** — ` : ''
      const when = a.when ? ` _(${a.when})_` : ''
      L.push(`- ${who}${a.what}${when}`)
    }
  }
  if (n.key_points?.length) {
    L.push(`\n**Notes**`)
    for (const p of n.key_points) L.push(`- ${p}`)
  }
  return L.join('\n')
}
