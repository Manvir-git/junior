// intentRouter.js — SHADOW-MODE semantic intent router.
//
// The point: prove whether understanding-based routing is accurate BEFORE it controls anything. This is
// NOT fuzzy semantic search (embeddings/cosine). The model gets a FIXED menu of capabilities and CHOOSES
// one (constrained classification into ~25 labeled buckets) + a confidence. Choosing from a closed list
// is reliable even for a 4B model; open-ended generation is the unreliable thing, and we never do it.
//
// In shadow mode this only CLASSIFIES + LOGS (to ~/.junior/intent_shadow.jsonl). No behavior change. We
// read the log to measure how often it agrees with the current regex routing / is obviously right, and
// only later (a separate step) let it actually route the long-tail the fast-paths miss.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { MODELS, OLLAMA_URL } from '../constants.js'

const SHADOW_LOG = path.join(homedir(), '.junior', 'intent_shadow.jsonl')

// THE CAPABILITY REGISTRY — plain-language descriptions. Adding a capability = one entry here, not a
// regex gate. Keep ids stable (the log/metrics key on them).
export const CAPABILITIES = [
  { id: 'answer_fact',      desc: 'Answer a factual/knowledge question the user just wants the ANSWER to — math, a definition, general knowledge, weather, a rating, who won a match. Not asking to SEE a page.' },
  { id: 'web_display',      desc: 'OPEN a live web page ON SCREEN so the user can SEE it: "show me / pull up / open / bring up X on screen" (a scorecard, a site, live info). They want to look at it, not just be told.' },
  { id: 'ott_play',         desc: 'Play a specific movie/show/episode on a streaming service (Netflix, JioHotstar, Prime, ZEE5): "put on X", "play <movie> on hotstar", "show me the trailer".' },
  { id: 'music_play',       desc: 'Play MUSIC — a song, artist, playlist, or mood: "play some punjabi music", "play despacito", "put on lofi".' },
  { id: 'media_control',    desc: 'Control playback ALREADY happening — pause, resume, skip/next, previous, seek, volume, mute the current song/video.' },
  { id: 'shop',             desc: 'Find, compare, or buy a PRODUCT across shopping sites: "buy a mouse", "find the best headphones under 3000", "order groceries".' },
  { id: 'web_action',       desc: 'Do a task on a specific NON-streaming NON-shopping website — log in, check an account, navigate, fill a form, download: "log into leetcode", "how many problems have I solved on leetcode", "download my electricity bill".' },
  { id: 'in_page_action',   desc: 'Act on the page ALREADY open in the browser — scroll, like, comment, follow, mute, or DM someone on the current page.' },
  { id: 'screen_read',      desc: 'Read/describe what is CURRENTLY on the user\'s screen: "what\'s on my screen", "read this".' },
  { id: 'screen_control',   desc: 'Click/type/press something on the current screen by description, using the real cursor.' },
  { id: 'device_query',     desc: 'Report device state — battery, storage, wifi, now-playing, screen time.' },
  { id: 'device_control',   desc: 'Change a device setting — volume, brightness, wifi, bluetooth, do-not-disturb.' },
  { id: 'reminder_set',     desc: 'Set a reminder or alarm: "remind me to X at Y", "wake me at 7".' },
  { id: 'calendar_query',   desc: 'Query the calendar — what\'s on today/this week, upcoming events.' },
  { id: 'email',            desc: 'Check, read, summarize, or reply to email.' },
  { id: 'message_send',     desc: 'Send or draft a message to a PERSON (WhatsApp/iMessage/text): "text mom I\'m late".' },
  { id: 'money_query',      desc: 'Answer about spending/budget/transactions: "how much did I spend this month".' },
  { id: 'health_query',     desc: 'Anything about the user\'s OWN body/health data — sleep, steps, heart rate, recovery. Includes casual REPORTS or questions about how they slept/moved ("how did I sleep", "my sleep was off last night", "meri neend theek nahi si"). A statement about last night\'s sleep is this, NOT habit_capture.' },
  { id: 'habit_capture',    desc: 'The user states EXPLICIT intent to START or CHANGE/FIX a habit going forward: "I want to fix my sleep", "help me eat better", "I want to keep my room clean". Requires a want-to-change; a mere report of how something went (e.g. "I slept badly") is health_query, not this.' },
  { id: 'memory_recall',    desc: 'Recall PAST conversations or what the user has been studying/reading: "what did we talk about", "what have I been learning".' },
  { id: 'people_query',     desc: 'Anything about a specific PERSON the user knows — facts, or a KINSHIP/relationship question ("what do you know about Karam", "how is Amrit related to me", "who is X to me"). Relationship questions in Hindi/Punjabi ("Amrit meri kii lagdi aa", "X kaun lagta hai mera") are this, not general_chat.' },
  { id: 'news',             desc: 'Get news/headlines on a topic or in general.' },
  { id: 'research',         desc: 'Deep, multi-source research or planning: "research the best laptops under 80k", "compare X and Y", "plan a 3-day trip".' },
  { id: 'plan_task',        desc: 'A multi-step LOCAL/computer task — files, compute, run a command, chain actions: "write X to a file then show me", "make a QR code", "screenshot and save it".' },
  { id: 'reasoning_advice', desc: 'A judgment/recommendation needing reasoning about the user\'s real context: "should I go for a run now?", "what should I eat?", "is it a good time to head out?".' },
  { id: 'general_chat',     desc: 'Greeting, opinion, small talk, or anything that clearly fits none of the above.' },
]

const stripThought = (s) => String(s).replace(/<\|?channel\|?>thought[\s\S]*?<\/?channel\|?>/gi, '').replace(/```json|```/g, '').trim()

// Classify a command into ONE capability (+ confidence + extracted params). Constrained pick from the
// registry — validated against the known ids, defaults to general_chat on anything off-menu.
// Resolve whatever the model put in "capability" back to a real id: an exact id, OR a menu number
// ("11" / "11. device_query" — gemma sometimes echoes the list index), OR null if genuinely off-menu.
function resolveCapability(raw) {
  if (raw == null) return null
  const s = String(raw).trim()
  if (CAPABILITIES.some(c => c.id === s)) return s
  const numMatch = s.match(/^(\d+)/)                                  // "11" or "11. device_query"
  if (numMatch) { const idx = parseInt(numMatch[1], 10) - 1; if (CAPABILITIES[idx]) return CAPABILITIES[idx].id }
  const byName = CAPABILITIES.find(c => s.toLowerCase().includes(c.id))  // "device_query — battery"
  return byName ? byName.id : null
}

export async function classifyIntent(command, { context = '' } = {}) {
  const menu = CAPABILITIES.map((c, i) => `${i + 1}. ${c.id} — ${c.desc}`).join('\n')
  const prompt = `You are Junior's intent router. Pick the ONE capability that should handle the user's command, from this fixed list:\n${menu}\n\nThe command may be in English, Hindi, Punjabi, or a mix — classify by MEANING, not surface words or language. Do not fall back to general_chat just because a command is in Hindi/Punjabi; translate it first, then match.\n\n${context ? `Recent context: ${context}\n\n` : ''}User command: "${command}"\n\nReply with ONLY JSON, no other text. "capability" MUST be the exact id text (e.g. "device_query"), NOT its number:\n{"capability":"<exact id from the list>","confidence":<0.0-1.0 how sure you are>,"params":{<a few key extracted values, e.g. site, title, person, amount>}}\nIf nothing fits, use "general_chat".`
  try {
    // think:false + a tight num_predict are what make this a ~0.8s classifier instead of an ~18s one:
    // without them gemma emits a wall of hidden reasoning before the JSON (the reason the router timed
    // out under load and the session arbiter kept falling back to its cheap heuristic). We only need the
    // one-line JSON, so cap generation. Constrained pick from a fixed menu stays accurate at temp 0.
    const r = await fetch(OLLAMA_URL + '/api/generate', { method: 'POST', body: JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, options: { temperature: 0, num_predict: 80 } }), signal: AbortSignal.timeout(8000) })
    const txt = stripThought(((await r.json()).response || ''))
    const j = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1))
    const cap = resolveCapability(j.capability)
    return { capability: cap || 'general_chat', confidence: typeof j.confidence === 'number' ? j.confidence : 0.5, params: j.params || {}, offMenu: cap ? null : j.capability }
  } catch (e) { return { capability: 'error', confidence: 0, params: {}, error: String(e?.message || e) } }
}

// SHADOW: classify + append to the log, fully NON-BLOCKING (fires after the real reply is on its way, so
// it never slows a response). actualTag = which regex gate actually handled it, if known (for agreement).
export function shadowClassify(command, { context = '', actualTag = null } = {}) {
  if (!command || command.length < 2) return
  ;(async () => {
    try {
      const t0 = Date.now()
      const r = await classifyIntent(command, { context })
      const rec = { ts: new Date().toISOString(), ms: Date.now() - t0, cmd: command.slice(0, 200), capability: r.capability, confidence: r.confidence, params: r.params, offMenu: r.offMenu || null, actual: actualTag || null, error: r.error || null }
      fs.appendFileSync(SHADOW_LOG, JSON.stringify(rec) + '\n')
    } catch {}
  })()
}
