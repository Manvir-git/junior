/**
 * controls.js — Manvir's master switchboard.
 *
 * His rule: "whatever Junior does, we make it changeable via commands (or app buttons)".
 * Every flow declares a switch here; subsystems check their switch before acting; a
 * deterministic chat gate flips them ("I don't want political news" → news.politics off,
 * "don't read my chat with Karam" → that chat excluded). State lives in
 * ~/.junior/controls.json — the app can render/toggle the same registry as buttons
 * (GET/POST /controls).
 *
 * Adding a control = one REGISTRY entry + one getControl() check at the flow it governs.
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { loadPersonas, getActivePersona, setActivePersona } from './personas.js'

const FILE = path.join(homedir(), '.junior', 'controls.json')

// ── Registry: every switch Junior honors ─────────────────────────────────────
// aliases = what Manvir might call it in EN/Hinglish; keep them generous.
export const REGISTRY = [
  // News / world
  { key: 'news.politics',        desc: 'Political news (world + India) in feeds and briefs', default: true,
    aliases: ['political news', 'politics', 'politics news', 'rajniti', 'political'] },
  { key: 'news.worldBrief',      desc: 'World-brief drops (9am / 2pm / 8pm)', default: true,
    aliases: ['world brief', 'world briefs', 'news drops', 'world news updates', 'news updates'] },
  { key: 'brief.world',          desc: 'World section inside the morning brief', default: true,
    aliases: ['world in morning brief', 'morning world news'] },
  { key: 'brief.morning',        desc: 'The morning brief itself', default: true,
    aliases: ['morning brief', 'daily brief', 'morning briefing'] },
  { key: 'brief.trends',         desc: 'Weekly Sunday trend story', default: true,
    aliases: ['weekly trends', 'trend story', 'week trends', 'weekly report'] },
  // Proactive behaviours
  { key: 'proactive.all',        desc: 'All proactive messages (master switch)', default: true,
    aliases: ['proactive messages', 'proactive', 'nudges', 'suggestions', 'apne aap bolna'] },
  { key: 'proactive.codingMusic', desc: 'Focus-mix offer when a coding session starts', default: true,
    aliases: ['coding music offer', 'focus mix offer', 'music offers', 'coding music'] },
  { key: 'proactive.goingOut',   desc: 'Heading-out reminders (battery, pending things)', default: true,
    aliases: ['going out reminders', 'heading out reminders', 'leaving home reminders'] },
  { key: 'proactive.commitmentNudges', desc: 'Push ~45 min before a due commitment', default: true,
    aliases: ['commitment nudges', 'meeting reminders', 'commitment reminders', 'plan reminders'] },
  { key: 'proactive.getReady', desc: 'Get-ready push before a commitment (dress time + live route ETA)', default: true,
    aliases: ['get ready reminders', 'getting ready reminders', 'leave time reminders'] },
  { key: 'proactive.momentumAlert', desc: 'Alert when a momentum fund beats the Nifty by the set threshold', default: true,
    aliases: ['momentum alerts', 'stock momentum alerts', 'midcap alerts', 'nifty edge alerts', 'market momentum alerts'] },
  // COACH MODE — OFF by default (Manvir: "it should be if the user wants it, not by default"). When ON,
  // Junior becomes an accountability coach: it may observe the day-shape (watched a lot / worked little),
  // suggest good-habit actions (workout, sleep, deep-work blocks), and — with consent — SET IT UP
  // (reminders/alarms, focus blocks) and hold him to habits he agreed to. Still grounded + capped, never
  // naggy. Off = the restrained butler that only acts/informs.
  { key: 'proactive.coach', desc: 'Coach mode — proactive accountability: day-shape callouts, good-habit suggestions, and setting up reminders/alarms to hold you to them', default: false,
    aliases: ['coach mode', 'be my coach', 'accountability mode', 'trainer mode', 'push me', 'hold me accountable', 'coach me'] },
  // Capture pipelines
  { key: 'capture.chats',        desc: 'Reading/learning from chats (WhatsApp, iMessage)', default: true,
    aliases: ['chat reading', 'reading my chats', 'chat learning', 'message reading'] },
  { key: 'capture.calls',        desc: 'Call-log capture from the iPhone', default: true,
    aliases: ['call log', 'call tracking', 'call capture', 'calls'] },
  { key: 'capture.notifications', desc: 'Phone/Mac notification capture + mining', default: true,
    aliases: ['notification capture', 'notification tracking', 'notifications', 'notification mining'] },
  { key: 'capture.location',     desc: 'Location history (places, visits)', default: true,
    aliases: ['location tracking', 'location history', 'location', 'meri location'] },
  { key: 'capture.watch',        desc: 'Watch history (Netflix/YouTube sessions)', default: true,
    aliases: ['watch tracking', 'watch history', 'netflix tracking', 'watching history'] },
  { key: 'capture.activity',     desc: 'Mac app/screen activity tracking', default: true,
    aliases: ['activity tracking', 'screen tracking', 'app tracking', 'mac tracking'] },
  // Voice & speech
  { key: 'voice.macTTS',         desc: 'Junior speaking aloud on the Mac', default: true,
    aliases: ['mac voice', 'speaking on mac', 'mac speech', 'talking on mac', 'bolna mac'] },
  { key: 'voice.followUp',       desc: 'Wake-free follow-up window after Junior replies', default: true,
    aliases: ['follow up window', 'followup window', 'conversation window', 'follow-up replies'] },
  { key: 'voice.sampleUpload',   desc: 'Saving voice clips for training', default: true,
    aliases: ['voice samples', 'voice recording uploads', 'voice training uploads', 'sample upload'] },
  // Music command intelligence
  { key: 'music.entitySnap',     desc: 'Auto-correcting artist/song names in commands', default: true,
    aliases: ['entity snapping', 'name correction', 'artist correction', 'song name fixing'] },
  { key: 'music.fuzzyRescue',    desc: 'Rescuing garbled play commands via fuzzy match', default: true,
    aliases: ['fuzzy rescue', 'fuzzy matching', 'garbled command rescue'] },
  { key: 'music.catalogResolve', desc: 'Resolving songs against the full Spotify catalog', default: true,
    aliases: ['catalog resolve', 'catalog search', 'spotify resolve'] },
  // Memory & learning
  { key: 'memory.factExtraction', desc: 'Learning facts about you from chat', default: true,
    aliases: ['fact extraction', 'memory learning', 'learning from chat', 'fact learning'] },
  // Jobs
  { key: 'jobs.digest',          desc: 'Nightly job discovery + digest', default: true,
    aliases: ['job digest', 'job discovery', 'job alerts', 'jobs digest'] },
  // News scanning (separate from delivery — off = stop even searching)
  { key: 'news.scan',            desc: 'Background world-news scanning', default: true,
    aliases: ['news scanning', 'world scanning', 'news monitor', 'world monitor'] },
  // Proactive fine-grain
  { key: 'proactive.wellbeing',  desc: 'Health/wellbeing notes (already capped 1/day)', default: true,
    aliases: ['wellbeing messages', 'health nudges', 'wellbeing notes', 'health notes'] },
  // Notification mining fine-grain
  { key: 'mining.money',         desc: 'Money-movement detection from notifications', default: true,
    aliases: ['money tracking', 'spending tracking', 'money mining', 'bank tracking'] },
  { key: 'mining.deliveries',    desc: 'Order/delivery detection from notifications', default: true,
    aliases: ['delivery tracking', 'order tracking', 'delivery alerts', 'order updates'] },
  // System
  { key: 'system.selfHeal',      desc: 'Self-repair agent (budgeted Claude calls)', default: true,
    aliases: ['self heal', 'self healing', 'repair agent', 'auto repair'] },
  { key: 'system.healthAlerts',  desc: 'Stale-pipeline alerts (report still written)', default: true,
    aliases: ['health alerts', 'pipeline alerts', 'system alerts', 'stale alerts'] },
  { key: 'system.latencyLog',    desc: 'Response-time measurement logging', default: true,
    aliases: ['latency logging', 'latency log', 'speed logging', 'timing log'] },
  { key: 'delivery.push',        desc: 'Push notifications to the phone', default: true,
    aliases: ['push notifications', 'phone pushes', 'pushes', 'apns'] },
  { key: 'brief.yesterday',      desc: 'Yesterday summary inside the morning brief', default: true,
    aliases: ['yesterday in brief', 'yesterday summary', 'yesterday section'] },
  { key: 'capture.screenMemory', desc: 'Searchable screen-text recall (30 days, scrubbed)', default: true,
    aliases: ['screen memory', 'screen recall', 'screen history', 'screen text memory'] },
  { key: 'proactive.screenCopilot', desc: 'Screen copilot — offers help with what\'s on screen + gentle habit nudges', default: true,
    aliases: ['screen copilot', 'screen help', 'copilot', 'screen suggestions', 'watch nudges'] },
  { key: 'ambient.memory',       desc: 'Ambient conversation memory (room audio → searchable)', default: false,
    aliases: ['ambient memory', 'ambient recording', 'conversation memory', 'room memory', 'ambient mode'] },
  { key: 'privacy.guestMode',    desc: 'Guest mode — Junior serves without ANY of the owner\'s personal data (family, habits, health, memory)', default: false,
    aliases: ['guest mode', 'guest', 'privacy mode', 'private mode', 'someone else using'] },
  { key: 'proactive.priceWatch', desc: 'Price tracking on things you want to buy', default: true,
    aliases: ['price watch', 'price tracking', 'wishlist tracking', 'deal watch'] },
  { key: 'web.pilot',            desc: 'Junior driving a browser to do web tasks', default: true,
    aliases: ['web pilot', 'web tasks', 'browser automation', 'web automation', 'doing web tasks'] },
]

// ── State ─────────────────────────────────────────────────────────────────────
function readState() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } }
function writeState(s) {
  try {
    const tmp = FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2)); fs.renameSync(tmp, FILE)
  } catch {}
}

export function getControl(key) {
  const s = readState()
  if (key in s) return s[key]
  return REGISTRY.find(r => r.key === key)?.default ?? true
}

export function setControl(key, value) {
  const s = readState()
  s[key] = value
  s._updatedAt = new Date().toISOString()
  writeState(s)
  console.log(`[controls] ${key} → ${JSON.stringify(value)}`)
  return value
}

// ── Chat exclusions (list-valued: "don't read my chat with X") ────────────────
export function excludedChats() {
  const s = readState()
  return Array.isArray(s['privacy.excludedChats']) ? s['privacy.excludedChats'] : []
}
export function excludeChat(name) {
  const s = readState()
  const list = Array.isArray(s['privacy.excludedChats']) ? s['privacy.excludedChats'] : []
  const n = String(name).trim().toLowerCase()
  if (n && !list.includes(n)) list.push(n)
  s['privacy.excludedChats'] = list
  writeState(s)
  return list
}
export function includeChat(name) {
  const s = readState()
  const n = String(name).trim().toLowerCase()
  s['privacy.excludedChats'] = (s['privacy.excludedChats'] || []).filter(x => x !== n && !x.includes(n) && !n.includes(x))
  writeState(s)
  return s['privacy.excludedChats']
}
// Fuzzy check every chat pipeline calls before touching a conversation.
export function isChatExcluded(chatName) {
  if (!getControl('capture.chats')) return true
  const n = String(chatName || '').toLowerCase()
  if (!n) return false
  return excludedChats().some(x => n.includes(x) || x.includes(n))
}

// ── News keyword excludes ("i don't want crypto news") ────────────────────────
export function newsExcludeWords() {
  const s = readState()
  return Array.isArray(s['news.excludeWords']) ? s['news.excludeWords'] : []
}
export function addNewsExclude(word) {
  const s = readState()
  const list = Array.isArray(s['news.excludeWords']) ? s['news.excludeWords'] : []
  const w = String(word).trim().toLowerCase()
  if (w && !list.includes(w)) list.push(w)
  s['news.excludeWords'] = list
  writeState(s)
  return list
}
export function removeNewsExclude(word) {
  const s = readState()
  const w = String(word).trim().toLowerCase()
  s['news.excludeWords'] = (s['news.excludeWords'] || []).filter(x => x !== w)
  writeState(s)
  return s['news.excludeWords']
}
// One check for the world pipeline: is this topic allowed right now?
export function newsTopicAllowed(topic = {}) {
  const hay = `${topic.key || ''} ${topic.query || ''} ${topic.cat || ''}`.toLowerCase()
  if (!getControl('news.politics') && /politic|election|geopolit/.test(hay)) return false
  for (const w of newsExcludeWords()) if (hay.includes(w)) return false
  return true
}

// ── Command parsing (the chat gate calls this) ────────────────────────────────
const OFF_RE = /\b(turn off|switch off|disable|stop|mute|band( kar(o| de)?)?|hata( de)?|i don'?t want|no more|nahi chahiye)\b/i
const ON_RE  = /\b(turn on|switch on|enable|start|resume|unmute|chalu( kar(o| de)?)?|wapis|i want .* (back|again)|shuru)\b/i

function matchRegistry(text) {
  const t = text.toLowerCase()
  let best = null, bestLen = 0
  for (const r of REGISTRY) {
    for (const a of r.aliases) {
      if (t.includes(a) && a.length > bestLen) { best = r; bestLen = a.length }
    }
  }
  return best
}

// Returns {handled, reply} — deterministic, no model.
export function handleControlCommand(text, deviceId = null) {
  const t = String(text || '').trim()

  // ── PERSONA: list / switch / which (per-device) ──────────────────────────────
  if (/\b(list|show|what)\b.{0,20}\b(personalit(y|ies)|personas?)\b/i.test(t)) {
    const all = Object.values(loadPersonas())
    const active = getActivePersona(deviceId).id
    const lines = all.map(p => `${p.id === active ? '▶' : '•'} ${p.name} — ${p.description}${p.builtin ? '' : ' (custom)'}`)
    return { handled: true, reply: `Personalities (say "switch to <name>"):\n${lines.join('\n')}` }
  }
  if (/\b(which|what)\b.{0,20}\b(personalit(y|ies)|persona)\b.{0,20}\b(active|now|using|are you)\b|\bwho are you being\b/i.test(t)) {
    const p = getActivePersona(deviceId)
    return { handled: true, reply: `Active personality${deviceId ? ' on this device' : ''}: ${p.name} — ${p.description}` }
  }
  {
    const explicit = /\bpersona\w*\b/i.test(t)   // the word "persona"/"personality" is present
    // "mode/voice/character" also mean the user is talking about how Junior behaves — fuzzy
    // matching is safe there too. Without any of these words, matching must be strict (below).
    const aboutPersona = explicit || /\b(?:mode|voice|character)\b/i.test(t)
    const nameMatch =
         t.match(/\b(?:to|as|like|be|become|use|adopt)\s+(?:the\s+)?([a-z][a-z0-9-]{1,20})\s+persona\w*\b/i)  // "…to X personality"
      || t.match(/\bpersona\w*\s+(?:to\s+)?([a-z][a-z0-9-]{1,20})\b/i)                                        // "personality to X" / "persona X"
      || t.match(/\b(?:talk|act|speak)\s+(?:like|as)\s+(?:the\s+)?([a-z][a-z0-9-]{1,20})\b/i)                 // "talk like X"
      || t.match(/\b(?:switch|change)\s+(?:to\s+)?(?:the\s+)?([a-z][a-z0-9-]{1,20})\b/i)                      // "switch to X"
    // Regex backtracking can capture junk: "switch to a slower voice" drops the optional
    // "to " group and captures literal "to" — which then fuzzy-hit the 'auto' alias and flipped
    // the persona to Adaptive. A candidate must be a real word: ≥3 chars and not a stopword;
    // otherwise this is NOT a persona command (voice-adjustment phrases must fall through).
    const CANDIDATE_STOPWORDS = new Set(['to', 'a', 'the', 'my', 'that'])
    const want = nameMatch ? nameMatch[1].trim().toLowerCase() : ''
    if (nameMatch && want.length >= 3 && !CANDIDATE_STOPWORDS.has(want)) {
      const all = Object.values(loadPersonas())
      const exact = all.find(p => p.id === want || p.name.toLowerCase() === want || (p.aliases || []).includes(want))
      // Loose phrasings ("switch to X") hijacked unrelated commands: "switch to chill music"
      // switched persona to Mate via the 'chill' alias, "change to workout playlist" hit
      // Professional via the 'work' substring — and handleControlCommand is a PRE gate, so the
      // real music handler never saw them. Rule: unless the message explicitly mentions
      // persona/personality/mode/voice/character, only accept an EXACT id/name/alias match AND
      // only when the captured word is the whole tail of the command ("switch to casual" ✓,
      // "switch to chill music" ✗ — words follow). Fuzzy/substring matching stays available for
      // explicit persona phrasing ("switch persona to formal"); ambiguous everyday words
      // ('chill'/'work'/'auto') live in explicitAliases and only resolve on that explicit path.
      const rest = t.slice(nameMatch.index + nameMatch[0].length).trim()
      const wholeTail = /^[?!.]*$/.test(rest)
      const hit = aboutPersona
        ? (exact
            || all.find(p => (p.explicitAliases || []).includes(want))
            || all.find(p => p.name.toLowerCase().includes(want) || p.id.includes(want)
                 || (p.aliases || []).some(a => a.includes(want) || want.includes(a))))
        : (wholeTail ? exact : null)
      if (hit) {
        setActivePersona(hit.id, deviceId)   // per-device when the command came from a specific device
        return { handled: true, reply: `Switched to ${hit.name}${deviceId ? ' on this device' : ''}. ${hit.description}` }
      }
      // Only claim it as a persona command when "persona/personality" was actually said — otherwise
      // "switch to dark mode" etc. must fall through to the real handler.
      if (explicit) return { handled: true, reply: `I don't have a "${want}" personality. Say "list personalities" to see the options.` }
    }
  }

  // "what can i control / list controls / show controls"
  if (/\b(what (all )?can i (control|turn off)|list (my )?controls|show (me )?(the )?controls|control panel)\b/i.test(t)) {
    const s = readState()
    const lines = REGISTRY.map(r => {
      const v = (r.key in s) ? s[r.key] : r.default
      return `${v ? '🟢' : '🔴'} ${r.desc}`
    })
    const chats = excludedChats()
    if (chats.length) lines.push(`🔒 Chats I don't touch: ${chats.join(', ')}`)
    const words = newsExcludeWords()
    if (words.length) lines.push(`🚫 News topics muted: ${words.join(', ')}`)
    return { handled: true, reply: `Everything you control (say "turn off <thing>" / "turn on <thing>"):\n${lines.join('\n')}` }
  }

  // chat exclusion: "don't read my chat with karam" / "stop reading karam's chat" / "ignore amrit chat
  // from now on" / "mute karam's messages". "ignore/mute X (chat)" is a MUTE PREFERENCE — it must land
  // HERE (stop surfacing that chat), never fall through to the model, which once routed it to a
  // deleteIMessageChat that tried to DESTROY the conversation. "from now on" / a platform word are just
  // context and don't affect the capture.
  let m = t.match(/(?:don'?t|do not|stop|never)\s+(?:read(?:ing)?|see(?:ing)?|watch(?:ing)?|touch(?:ing)?|show(?:ing)?|surfac(?:e|ing)|dekh(?:na)?)\s+(?:me\s+)?(?:my\s+)?(?:chats?|messages?|convo\w*)\s*(?:with|of|from|wali|de|da|ke)?\s+([a-z][a-z .']{1,30})/i)
    || t.match(/(?:leave|chhod)\s+([a-z][a-z .']{1,30})(?:'s)?\s+chats?\s+alone/i)
    || t.match(/(?:ignore|mute|hide|block)\s+(?:my\s+)?([a-z][a-z.']{1,20})(?:'s)?\s+(?:chats?|messages?|convo\w*|dms?)\b/i)  // "ignore amrit chat", "mute karam's messages"
    || t.match(/(?:ignore|mute|hide|block|stop\s+(?:showing|surfacing))\s+(?:the\s+)?(?:chats?|messages?|convo\w*)\s+(?:with|of|from|by)\s+([a-z][a-z .']{1,30})/i)  // "ignore chat with amrit"
    || t.match(/(?:stop|don'?t|do not|never)\s+(?:show(?:ing)?|surfac\w+|read(?:ing)?|bring(?:ing)?\s+up)\s+(?:me\s+)?([a-z][a-z.']{1,20})(?:'s)?\s+(?:chats?|messages?|convo\w*|dms?)\b/i)  // "stop showing me priya's chat"
  if (m) {
    const name = m[1].replace(/['.]s?$/, '').replace(/\s+(from|on|in)$/i, '').trim()
    excludeChat(name)
    return { handled: true, reply: `Done — I won't read, summarize, surface, or learn from your chat with ${name} from now on. Say "read ${name}'s chat again" to undo.` }
  }
  m = t.match(/(?:read|resume reading|start reading)\s+([a-z][a-z .']{1,30})(?:'s)?\s+chats?\s*(?:again|wapis)?/i)
  if (m && /again|wapis|resume|start/i.test(t)) {
    const name = m[1].replace(/['.]s?$/, '').trim()
    includeChat(name)
    return { handled: true, reply: `Okay — ${name}'s chat is back in.` }
  }

  // news keyword mute: "i don't want crypto news" (registry politics alias catches political)
  m = t.match(/(?:don'?t want|no more|stop|mute|band karo?)\s+(?:the\s+)?([a-z][a-z ]{2,24}?)\s+news/i)
  if (m && !matchRegistry(t)) {
    addNewsExclude(m[1].trim())
    return { handled: true, reply: `Muted — no more ${m[1].trim()} news in your feeds. Say "i want ${m[1].trim()} news again" to bring it back.` }
  }
  m = t.match(/(?:want|resume|unmute|start)\s+(?:the\s+)?([a-z][a-z ]{2,24}?)\s+news\s*(?:again|back|wapis)?/i)
  if (m && /again|back|wapis|resume|unmute/i.test(t) && !matchRegistry(t)) {
    removeNewsExclude(m[1].trim())
    return { handled: true, reply: `${m[1].trim()} news is back on.` }
  }

  // registry switches
  const target = matchRegistry(t)
  if (target) {
    if (OFF_RE.test(t)) {
      setControl(target.key, false)
      return { handled: true, reply: `Off — ${target.desc.toLowerCase()}. Say "turn on ${target.aliases[0]}" whenever.` }
    }
    if (ON_RE.test(t)) {
      setControl(target.key, true)
      return { handled: true, reply: `On — ${target.desc.toLowerCase()}.` }
    }
  }
  return { handled: false }
}
