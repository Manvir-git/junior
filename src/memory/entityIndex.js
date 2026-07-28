// entityIndex.js — the UNIFIED ENTITY INDEX: one deterministic map of every entity Junior knows
// (people, projects) → where its knowledge lives, plus an assembler that gathers a cross-store card.
//
// The fix for Manvir's fragmentation complaint (2026-07-28): "everything is isolated — junior writes
// things in separate places and doesn't know if X is known or unknown, so it's aware of only a tiny
// slice." The stores stay where they are (138 drawers); THIS is the cross-reference that makes them one
// memory: detection tells us WHICH entities a message touches (deterministic string match — no model
// judgment, a 4B can't be trusted to decide when to recall), assembly gathers everything the drawers
// hold about them, and the caller injects it into context BEFORE the model reasons. The model never has
// to "remember to look" — and when an entity is known by name but has no substance, the card says so
// explicitly, so the model states the gap instead of hallucinating around it.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { sanitizeForPrompt } from './promptSafety.js'

const J = p => path.join(homedir(), '.junior', p)
const read = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return fb } }
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const daysSince = t => { const ms = typeof t === 'number' ? t : Date.parse(t || ''); return Number.isFinite(ms) ? (Date.now() - ms) / 86400000 : Infinity }

// Names that would fire on ordinary talk — never index these as entities.
const STOP = new Set(['junior', 'manvir', 'mac', 'phone', 'india', 'home', 'you', 'me', 'him', 'her', 'bro', 'paji', 'bhaji', 'news', 'music', 'weather'])
// Common-word collision guard (audit #12: live keys like 'medicine', 'whatsapp', 'tata', 'mentor'
// fired entity cards on ordinary sentences). A contact whose SAVED NAME is a common word only matches
// via a longer form ("tata motors guy" etc.); bare common words never trigger.
const COMMON_WORDS = new Set(('medicine whatsapp mentor doctor driver uncle aunty sir madam boss office work college school gym bank food water milk credit debit card cash paytm swiggy zomato amazon flipkart uber ola train bus flight hotel room house shop store market status updates broadcast group note notes test hello thanks please tomorrow today morning evening night birthday party wedding meeting call message video photo song movie game cricket football').split(' '))
// Non-person bookkeeping keys that live inside the person stores.
const PSEUDO_KEYS = /^_|^(talks_most_to|emergency_contact|household|status|broadcast|unknown|self)$/

let _cache = null, _cacheAt = 0
/// Writes to any person store should call this so a just-saved contact is detectable immediately
/// (the 60s cache made new contacts entity-blind for up to a minute per process).
export function invalidateIndex() { _cache = null; _cacheAt = 0 }

const personShaped = v => !!(v && typeof v === 'object' && (v.name || v.relation || v.phone || v.displayName || v.deep_summary || (v.phone_number)))

/// name(normalized) → { key, kind: 'person'|'project' }. Built from the real stores + aliases; cached 60s.
export function buildIndex() {
  if (_cache && Date.now() - _cacheAt < 60e3) return _cache
  const idx = new Map()
  const add = (name, key, kind, { allowCommon = false } = {}) => {
    const n = norm(name)
    if (n.length < 3 || STOP.has(n)) return
    if (!allowCommon && COMMON_WORDS.has(n)) return
    if (!idx.has(n)) idx.set(n, { key, kind })
  }
  const addPerson = (name, key) => {
    add(name, key, 'person')
    // FIRST-NAME expansion for multi-word names ("amrit kharar" → "amrit") — but only when the first
    // token doesn't already name a DIFFERENT person (never inject the wrong person on a bare mention).
    const first = norm(name).split(' ')[0]
    if (first && first !== norm(name)) {
      const clash = idx.get(first)
      if (!clash || clash.key === key) add(first, key, 'person')
    }
  }
  const rel = read(J('memory/facts/relationships.json'), {})
  for (const [key, v] of Object.entries(rel)) {
    if (PSEUDO_KEYS.test(key) || !personShaped(v)) continue
    addPerson(key, key); if (v?.displayName) addPerson(v.displayName, key)
  }
  const people = read(J('memory/people.json'), {})
  for (const [key, v] of Object.entries(people)) {
    if (PSEUDO_KEYS.test(key)) continue
    addPerson(key, key); if (v?.name) addPerson(v.name, key)
  }
  for (const [key, v] of Object.entries(read(J('memory/facts/people.json'), {}))) {
    if (PSEUDO_KEYS.test(key) || !personShaped(v)) continue   // thin store holds junk keys too — person-shaped only
    addPerson(key, key)
  }
  // aliases: every raw key is another NAME for its canonical person (karam_chd → karam)
  for (const [raw, canonical] of Object.entries(read(J('memory/person_aliases.json'), {}))) {
    if (PSEUDO_KEYS.test(raw)) continue
    addPerson(raw, canonical); addPerson(raw.split('_').join(' '), canonical)
  }
  for (const p of read(J('memory/projects.json'), { projects: [] }).projects || []) {
    if (p.status === 'active' || p.status === 'blocked') add(p.name, p.id, 'project', { allowCommon: false })
  }
  _cache = idx; _cacheAt = Date.now()
  return idx
}

/// Which known entities does this text mention? Deterministic word-boundary match, longest names first
/// (so "karam paji" wins over "karam"), deduped by canonical key. Cap 3.
export function entitiesInText(text) {
  const t = ` ${norm(text)} `
  const idx = buildIndex()
  const hits = [], seen = new Set()
  for (const name of [...idx.keys()].sort((a, b) => b.length - a.length)) {
    if (!t.includes(` ${name} `)) continue
    const e = idx.get(name)
    const id = `${e.kind}:${e.key}`
    if (seen.has(id)) continue
    seen.add(id); hits.push({ ...e, matched: name })
    if (hits.length >= 3) break
  }
  return hits
}

/// Everything the drawers hold about one entity, as a compact card. Empty-but-known → an explicit
/// "no stored details" line (the anti-hallucination absence signal).
export function assembleEntity({ key, kind }) {
  if (kind === 'project') {
    const p = (read(J('memory/projects.json'), { projects: [] }).projects || []).find(x => x.id === key || norm(x.name) === norm(key))
    if (!p) return null
    const bits = [`${p.name} — ${p.kind}, ${p.status}`]
    if (p.why) bits.push(`aim: ${p.why}`)
    if (p.nextAction) bits.push(`next: ${p.nextAction}`)
    const up = (p.updates || []).slice(-2).map(u => u.note)
    if (up.length) bits.push(`latest: ${up.join(' → ')}`)
    if (p.people?.length) bits.push(`with: ${p.people.join(', ')}`)
    return bits.join('. ')
  }
  const lines = []
  const rel = read(J('memory/facts/relationships.json'), {})[key]
  if (rel) lines.push(`${rel.displayName || key} — ${rel.relation || 'relation unknown'}${rel.family ? ' (family)' : ''}${rel.phone ? `, ${rel.phone}` : ''}`)
  const rich = read(J('memory/people.json'), {})[key]
  if (rich) {
    if (!rel) lines.push(rich.name || key)
    if (rich.facts?.length) lines.push(`facts: ${rich.facts.slice(0, 3).map(f => sanitizeForPrompt(f, 90)).join('; ')}`)
    // only FRESH loops, quoted with age — the stale ones were lifecycled out, don't resurrect them here
    const loops = (rich.openLoops || []).filter(l => daysSince(rich.openLoopsMeta?.[l]) <= 21).slice(0, 2)
    if (loops.length) lines.push(`open with them: ${loops.map(l => sanitizeForPrompt(l, 80)).join('; ')}`)
    const ds = sanitizeForPrompt(String(rich.deep_summary || '').split(/(?<=[.!?])\s/)[0], 140)
    if (ds) lines.push(ds)
  }
  // thin saved-contact store — a person "known by name only" often has a phone number here, so the
  // card should carry it instead of falling through to the absence line (audit medium)
  const thin = read(J('memory/facts/people.json'), {})[key]
  if (thin && typeof thin === 'object') {
    const bits = Object.entries(thin)
      .filter(([k, v]) => !['last_updated', 'source', 'history', 'aliases'].includes(k) && (typeof v === 'string' || typeof v?.value === 'string'))
      .slice(0, 3).map(([k, v]) => `${k}: ${typeof v === 'object' ? v.value : v}`)
    if (bits.length) lines.push(bits.join(', '))
  }
  const recency = read(J('contact_recency.json'), {})
  for (const [rk, v] of Object.entries(recency)) {
    if (norm(rk) === norm(key) || norm(v?.name) === norm(key)) {
      const d = daysSince(v.lastContactAt || v.lastInboundAt)
      if (d < 90) lines.push(`last contact ~${Math.max(0, Math.round(d))}d ago${v.lastDirection ? ` (${v.lastDirection})` : ''}`)
      break
    }
  }
  // known by name only → say so explicitly, so the model states the gap instead of inventing
  if (!lines.length) return `${key}: known by name only — no stored details. If asked about them, say you don't have more rather than guessing.`
  return lines.join('. ')
}

/// The one-call API for the prompt path: detect entities in the message, assemble their cards.
export async function entityCardsFor(text) {
  const hits = entitiesInText(text)
  const cards = []
  for (const h of hits) {
    let card = assembleEntity(h)
    if (h.kind === 'person' && card) {
      try {
        const { projectsForPerson } = await import('./projects.js')
        const projs = projectsForPerson(h.key).filter(p => p.status === 'active' || p.status === 'blocked')
        if (projs.length) card += `. In-flight together: ${projs.map(p => p.name).join(', ')}`
      } catch {}
    }
    if (card) cards.push({ ...h, card })
  }
  return cards
}
