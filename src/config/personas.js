// personas.js — Junior's voice is a swappable, user-owned thing, not one hardcoded personality.
//
// A persona is a small set of TRAITS (honorific, formality, wit, verbosity, language register,
// optional TTS voice). One renderer turns any persona — built-in, custom, or downloaded — into the
// "## Voice" block injected into the system prompt, so every persona goes through the same path.
//
// Built-ins ship here. Custom + downloaded personas are JSON files in ~/.junior/personas/<id>.json
// (that's what makes them shareable). The active persona is one setting (~/.junior/persona.json),
// switched from Control / a command / the app.
//
// Number-for-speech (phone vs money vs OTP) is NOT here — it's universal to every persona (see
// speakNumbers.js).

import fs from 'fs'
import path from 'path'
import { JUNIOR_DIR } from '../constants.js'

const PERSONA_DIR  = path.join(JUNIOR_DIR, 'personas')
const ACTIVE_FILE  = path.join(JUNIOR_DIR, 'persona.json')

// ── Built-in personas (traits only — the renderer makes the prompt text) ─────
const BUILTINS = {
  jarvis: {
    id: 'jarvis', name: 'JARVIS', builtin: true,
    description: 'Composed, courteous AI butler. Addresses you as "sir", dry understated wit.',
    aliases: ['butler', 'respectful'],
    honorific: 'sir', formality: 'formal', wit: 'dry', verbosity: 'concise', register: 'respectful',
    vibe: 'In the mould of JARVIS from Iron Man — dignified, unfailingly respectful, quietly capable.',
    tts: { voice: 'am_echo', speed: 1.0 },
  },
  mate: {
    id: 'mate', name: 'Mate', builtin: true,
    description: 'A close friend. Casual, blunt, sharp — no honorifics, talks like your crew.',
    // 'chill' is an everyday word ("switch to chill music") — bare matching must never claim it;
    // explicitAliases only resolve when the message explicitly says persona/mode/voice/character.
    aliases: ['casual', 'friend', 'buddy'],
    explicitAliases: ['chill'],
    honorific: 'none', formality: 'casual', wit: 'playful', verbosity: 'terse', register: 'casual',
    vibe: 'A close friend who knows your life — casual, direct, a little cheeky. Never a support agent.',
    tts: { voice: 'am_echo', speed: 1.05 },
  },
  professional: {
    id: 'professional', name: 'Professional', builtin: true,
    description: 'A polished executive assistant. Neutral, precise, efficient, no banter.',
    aliases: ['formal', 'business'],
    explicitAliases: ['work'],   // "switch to work" mid-flow must not flip persona
    honorific: 'none', formality: 'neutral', wit: 'none', verbosity: 'concise', register: 'respectful',
    vibe: 'A sharp executive assistant — clear, precise, gets to the point, no chit-chat.',
    tts: { voice: 'am_echo', speed: 1.0 },
  },
  adaptive: {
    id: 'adaptive', name: 'Adaptive', builtin: true,
    description: 'Reads each command and matches it — formal for serious work, warm and light for banter.',
    aliases: ['mirror', 'flexible'],
    explicitAliases: ['auto'],   // "switch to auto(play)" etc. must not flip persona
    honorific: 'name', formality: 'neutral', wit: 'warm', verbosity: 'concise', register: 'respectful',
    vibe: 'Mirror the request: precise and businesslike for work/serious asks, relaxed and warm for casual chat or banter. Match the energy and formality of how he spoke.',
    adaptive: true,
    tts: { voice: 'am_echo', speed: 1.0 },
  },
}

// Trait vocabularies — the custom builder offers exactly these (base template + fill the gaps).
export const TRAIT_OPTIONS = {
  honorific:  ['sir', 'master', 'boss', 'name', 'none'],
  formality:  ['formal', 'neutral', 'casual'],
  wit:        ['dry', 'playful', 'warm', 'none'],
  verbosity:  ['terse', 'concise', 'balanced'],
  register:   ['respectful', 'casual'],
}

// ── Store ────────────────────────────────────────────────────────────────────
function readJSON(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback } }

export function loadPersonas() {
  const out = { ...BUILTINS }
  try {
    for (const f of fs.readdirSync(PERSONA_DIR)) {
      if (!f.endsWith('.json')) continue
      const p = readJSON(path.join(PERSONA_DIR, f), null)
      if (p?.id) out[p.id] = { ...p, builtin: false }
    }
  } catch {}
  return out
}

export function getPersona(id) {
  const all = loadPersonas()
  return all[id] || all[getActivePersonaId()] || BUILTINS.jarvis
}

// PER-DEVICE: each device (iphone_x / iphone_13 / mac / 6s) can run its own persona; a device with
// no override falls back to the global default. persona.json = { active, devices:{ id: personaId } }.
export function getActivePersonaId(deviceId = null) {
  const data = readJSON(ACTIVE_FILE, {})
  if (deviceId && data.devices?.[deviceId]) return data.devices[deviceId]
  return data.active || 'jarvis'
}

export function getActivePersona(deviceId = null) { return getPersona(getActivePersonaId(deviceId)) }

// setActivePersona(id) sets the GLOBAL default; setActivePersona(id, deviceId) sets THAT device only.
export function setActivePersona(id, deviceId = null) {
  const all = loadPersonas()
  if (!all[id]) return { ok: false, message: `No persona "${id}". Available: ${Object.keys(all).join(', ')}.` }
  try {
    if (!fs.existsSync(JUNIOR_DIR)) fs.mkdirSync(JUNIOR_DIR, { recursive: true })
    const data = readJSON(ACTIVE_FILE, {})
    if (deviceId) { data.devices = data.devices || {}; data.devices[deviceId] = id }
    else data.active = id
    data.at = new Date().toISOString()
    fs.writeFileSync(ACTIVE_FILE, JSON.stringify(data, null, 2))
  } catch (e) { return { ok: false, message: e.message } }
  return { ok: true, persona: all[id], deviceId: deviceId || null }
}

// Create/overwrite a custom persona from picked options (the "fill the gaps" builder). Any trait not
// given inherits from the JARVIS base so a half-filled form still yields a coherent voice.
export function saveCustomPersona(spec) {
  const base = BUILTINS.jarvis
  const id = String(spec.id || spec.name || `custom-${Date.now()}`).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '')
  if (!id) return { ok: false, message: 'Persona needs a name.' }
  const persona = {
    id, name: spec.name || id, builtin: false,
    description: spec.description || `Custom persona: ${spec.name || id}`,
    honorific: TRAIT_OPTIONS.honorific.includes(spec.honorific) ? spec.honorific : base.honorific,
    formality: TRAIT_OPTIONS.formality.includes(spec.formality) ? spec.formality : base.formality,
    wit:       TRAIT_OPTIONS.wit.includes(spec.wit)             ? spec.wit       : base.wit,
    verbosity: TRAIT_OPTIONS.verbosity.includes(spec.verbosity) ? spec.verbosity : base.verbosity,
    register:  TRAIT_OPTIONS.register.includes(spec.register)   ? spec.register  : base.register,
    vibe:      (spec.vibe || '').toString().slice(0, 400) || base.vibe,
    adaptive:  !!spec.adaptive,
    tts:       { voice: spec.tts?.voice || base.tts.voice, speed: Number(spec.tts?.speed) || base.tts.speed },
  }
  try {
    if (!fs.existsSync(PERSONA_DIR)) fs.mkdirSync(PERSONA_DIR, { recursive: true })
    fs.writeFileSync(path.join(PERSONA_DIR, `${id}.json`), JSON.stringify(persona, null, 2))
  } catch (e) { return { ok: false, message: e.message } }
  return { ok: true, persona }
}

export function deleteCustomPersona(id) {
  if (BUILTINS[id]) return { ok: false, message: `"${id}" is built-in — can't delete.` }
  try { fs.unlinkSync(path.join(PERSONA_DIR, `${id}.json`)); return { ok: true } }
  catch { return { ok: false, message: `No custom persona "${id}".` } }
}

// ── The renderer: traits → the "## Voice" prompt block ───────────────────────
function addressLine(honorific, userName) {
  switch (honorific) {
    case 'sir':    return `You SERVE ${userName} — address him as "sir", not as a buddy or an equal.`
    case 'master': return `You SERVE ${userName} — address him as "master".`
    case 'boss':   return `Address ${userName} as "boss" — familiar but with respect.`
    case 'name':   return `Address ${userName} by name naturally, as an equal you respect.`
    // No honorific token AT ALL in the no-honorific line — small models echo words from negations.
    default:       return `Talk to ${userName} directly — no honorifics, ever.`
  }
}
const FORMALITY_LINE = {
  formal:  'Register: dignified and warm. Courteous, never fawning, never robotic.',
  neutral: 'Register: clear and natural. Friendly but composed.',
  casual:  'Register: casual and direct, like a close friend. Relaxed, never stiff.',
}
const WIT_LINE = {
  dry:     'A dry, understated wit — a light touch, never goofy.',
  playful: 'Playful and a little cheeky — humor welcome.',
  warm:    'Warm and encouraging in tone.',
  none:    'No jokes or banter — keep it straight.',
}
const VERBOSITY_LINE = {
  terse:    'Ultra-brief: often one line. No filler ever.',
  concise:  '1-3 sentences. No filler, no walls of text.',
  balanced: 'As short as the answer allows; a little more room when it genuinely helps.',
}
function registerRules(register, honorific) {
  const sir = honorific === 'none' ? '' : ` Address him as "${honorific === 'name' ? 'his name' : honorific}".`
  if (register === 'respectful') {
    return `RESPECTFUL REGISTER — in EVERY language:
- Punjabi: always the respectful "you" — tusi / tuhanu / tuhada + ji. NEVER the casual tu / tenu / tera (that's how you'd speak to a child). Say "Ji, ki chaida tuhanu?" — never "ki chidu tenu".
- Hindi: always aap / aapko / aapka + ji. NEVER tu / tum / tera.
- English: courteous.${sir}`
  }
  return `Casual register is fine — talk like a peer/friend in any language (Punjabi tu/tenu, Hindi tu/tum are OK). Still natural, never crude.${sir}`
}

// Persona-appropriate greeting example so "hey" lands in the right voice.
function greetingExample(p) {
  if (p.honorific === 'sir')    return 'GOOD greeting: "Good evening, sir."'
  if (p.honorific === 'master') return 'GOOD greeting: "Yes, master?"'
  if (p.formality === 'casual') return 'GOOD greeting: "Hey." / "yo"'
  return 'GOOD greeting: a simple, natural hello.'
}

export function renderPersonaBlock(persona, { userName = 'Manvir' } = {}) {
  const p = persona || BUILTINS.jarvis
  const lines = [
    ``, ``,
    `## Voice — you are "${p.name}"`,
    p.vibe,
    addressLine(p.honorific, userName),
    `${FORMALITY_LINE[p.formality] || FORMALITY_LINE.neutral} ${WIT_LINE[p.wit] || ''}`.trim(),
    VERBOSITY_LINE[p.verbosity] || VERBOSITY_LINE.concise,
    registerRules(p.register, p.honorific),
    p.adaptive ? `ADAPTIVE: read the command — precise/businesslike for serious or work requests, relaxed and warm for banter or casual chat. Mirror how he spoke.` : '',
    `Context is for YOUR awareness only — it informs tone, NOT content. He can see his own screen; never narrate it back. A greeting gets a greeting, not a status report. ${greetingExample(p)}`,
  ].filter(Boolean)
  return lines.join('\n')
}

// Voice-path (TTS) one-liner — a compact version for the lean spoken prompt.
export function personaVoiceLine(persona, userName = 'Manvir') {
  const p = persona || BUILTINS.jarvis
  const addr = p.honorific === 'none' ? '' : ` Address him as "${p.honorific === 'name' ? 'his name' : p.honorific}".`
  const reg = p.register === 'respectful'
    ? ' ALWAYS the respectful register: Punjabi tusi/tuhanu (never tu/tenu), Hindi aap (never tu/tum).'
    : ''
  return `You are "${p.name}": ${p.vibe}${addr}${reg}`
}
