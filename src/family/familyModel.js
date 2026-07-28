// Family model — who the user's family is, seeded from THEIR OWN address book.
//
// Nothing is invented: the user's saved contact names carry the kinship (Dad, Bebe Ji, Nani,
// Navi Mami, Baldeep Bhabi…) — Punjabi/Hindi honorifics included. Every seeded entry is a
// CANDIDATE (needs_confirmation: true) until the user confirms it in chat; only confirmed
// entries are stated as fact. The store is the existing relationships fact category, so the
// prompt's Key People lookup and memory-mode loadContext see relations with zero new plumbing.
//
// Emergency contact: a designated relationships key (`emergency_contact`). Junior proposes a
// candidate from confirmed close family; the user's word sets it.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { addressBookEntries } from '../utils/addressBook.js'
import { writeJsonAtomic, readJsonSafe } from '../utils/atomicWrite.js'
import { originOf } from '../utils/phoneOrigin.js'

const FACTS = path.join(homedir(), '.junior', 'memory', 'facts', 'relationships.json')

// Kinship patterns in the user's saved names — EN + romanized Punjabi/Hindi.
// Order matters: specific before generic. `sure` = the term is unambiguous kinship;
// bhaji/paji/veer are ALSO used for male friends → candidate only, never auto-confirmed.
const KINSHIP = [
  { re: /\b(dad|papa|father|pita ?ji)\b/i,            rel: 'father',                sure: true },
  { re: /\b(mom|mum|mummy|mata ?ji|bibi)\b/i,         rel: 'mother',                sure: true },
  { re: /\b(bebe( ?ji)?)\b/i,                          rel: 'grandmother (paternal, Bebe Ji)', sure: true },
  { re: /\b(nani( ?ji)?)\b/i,                          rel: 'grandmother (maternal, Nani)',    sure: true },
  { re: /\b(nana( ?ji)?)\b/i,                          rel: 'grandfather (maternal, Nana)',    sure: true },
  { re: /\b(dadi( ?ji)?)\b/i,                          rel: 'grandmother (paternal, Dadi)',    sure: true },
  { re: /\b(dada( ?ji)?)\b/i,                          rel: 'grandfather (paternal, Dada)',    sure: true },
  { re: /\b(mami|mamiji)\b/i,                          rel: 'aunt (maternal uncle\'s wife, Mami)', sure: true },
  { re: /\b(mama( ?g| ?ji)?)\b/i,                      rel: 'uncle (maternal, Mama)',          sure: true },
  { re: /\b(massi|masi|maasi)\b/i,                     rel: 'aunt (maternal, Massi)',          sure: true },
  { re: /\b(bhua|phua|bua)\b/i,                        rel: 'aunt (paternal, Bhua)',           sure: true },
  { re: /\b(phupha|fufad|fufar|phuphar)\b/i,           rel: 'uncle (father\'s sister\'s husband — Fufar/Phupha)', sure: true },
  { re: /\b(masar|massar|mausa)\b/i,                   rel: 'uncle (Massi\'s husband, Masar)', sure: true },
  { re: /\b(chacha|chachu)\b/i,                        rel: 'uncle (paternal, Chacha)',        sure: true },
  { re: /\b(chachi)\b/i,                               rel: 'aunt (Chacha\'s wife, Chachi)',   sure: true },
  { re: /\b(taya|tayaji)\b/i,                          rel: 'uncle (paternal elder, Taya)',    sure: true },
  { re: /\b(tayi)\b/i,                                 rel: 'aunt (Taya\'s wife, Tayi)',       sure: true },
  { re: /\b(bhabi|bhabhi)\b/i,                         rel: 'sister-in-law (Bhabi)',           sure: true },
  { re: /\b(jiju|jija)\b/i,                            rel: 'brother-in-law (Jiju)',           sure: true },
  { re: /\b(didi|dii)\b/i,                             rel: 'elder sister (Didi)',             sure: false },
  { re: /\b(bhaji|paji|pahji|veer( ?ji)?|bhaii?)\b/i,  rel: 'elder brother or close friend (Bhaji/Paji — ambiguous)', sure: false },
]

function keyOf(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

// NOT the user's own family: possessives ("Dev's Mom", "Ramneet's Bebe"), Punjabi possessive
// "X di/da Y" ("Gora Di Mami" = Gora's Mami), neighbours, shops/occupations. And "<Name> Mom"
// (two-worders ending in mom/bebe where the first word is another person's name).
const NOT_OWN_FAMILY = [
  /['’]s\b/i,
  /\w+\s+d[iae]\s+\w+/i,
  /\b(neighbour|neighbor|motors|plumber|mistri|shop|wala|store|driver|halwai|class|college|office|work)\b/i,
]
function looksLikeSomeoneElses(name, rel) {
  if (NOT_OWN_FAMILY.some(re => re.test(name))) return true
  // "<OtherName> Mom" / "<OtherName> Bebe" — possessive without the apostrophe
  if (/^(?!mom|mum|mummy|bibi|bebe)\w+\s+(mom|mum|mummy|bebe)$/i.test(name.trim())) return true
  return false
}

// Scan the address book, propose family candidates, merge into the relationships store.
// Never overwrites a user-confirmed entry; re-runs are idempotent.
export function seedFamilyFromContacts() {
  const entries = addressBookEntries()
  let rels = {}
  rels = readJsonSafe(FACTS, {})   // corrupt → quarantined + .bak-restored, never silently 'empty'

  const seeded = [], skipped = []
  const seen = new Set()
  for (const e of entries) {
    if (seen.has(e.name)) continue
    seen.add(e.name)
    const hit = KINSHIP.find(k => k.re.test(e.name))
    if (!hit) continue
    if (looksLikeSomeoneElses(e.name, hit.rel)) { skipped.push(`${e.name} (someone else's)`); continue }
    const key = keyOf(e.name)
    const existing = rels[key]
    if (existing?.confirmed_by_user) { skipped.push(e.name); continue }
    rels[key] = {
      ...(existing || {}),
      displayName: e.name,
      relation: hit.rel,
      relation_confidence: hit.sure ? 'high (kinship term in saved name)' : 'low (term also used for friends)',
      phone: e.number,
      phone_origin: originOf(e.number),
      family: hit.sure,               // ambiguous terms are NOT marked family until confirmed
      needs_confirmation: true,
      confirmed_by_user: existing?.confirmed_by_user ?? false,
      source: 'addressbook_kinship_seed',
      last_updated: new Date().toISOString(),
    }
    seeded.push(`${e.name} → ${hit.rel}`)
  }

  fs.mkdirSync(path.dirname(FACTS), { recursive: true })
  writeJsonAtomic(FACTS, rels)
  return { seeded, skippedConfirmed: skipped }
}

// Confirm/correct one family member from the user's words. Sets confirmed_by_user and clears
// needs_confirmation — after this the entry is stated as fact, never re-seeded over.
export function confirmFamilyMember(key, { relation = null, livesWithUser = null, age = null, emergency = null } = {}) {
  let rels = {}
  rels = readJsonSafe(FACTS, {})   // corrupt → quarantined + .bak-restored, never silently 'empty'
  const k = keyOf(key)
  const entry = rels[k]
  if (!entry) return null
  if (relation) entry.relation = relation
  if (livesWithUser != null) entry.lives_with_user = livesWithUser
  if (age != null) entry.age = age
  entry.family = true
  entry.confirmed_by_user = true
  entry.needs_confirmation = false
  entry.last_updated = new Date().toISOString()
  if (emergency) {
    rels.emergency_contact = {
      value: `${entry.displayName} (${entry.relation}) — ${entry.phone}`,
      name: entry.displayName, phone: entry.phone,
      source: 'user', confirmed_by_user: true, last_updated: new Date().toISOString(),
    }
  }
  writeJsonAtomic(FACTS, rels)
  return entry
}

// The user said "not family" — record the rejection so seeding never re-proposes this entry.
export function rejectFamilyMember(key) {
  let rels = {}
  rels = readJsonSafe(FACTS, {})   // corrupt → quarantined + .bak-restored, never silently 'empty'
  const k = keyOf(key)
  const entry = rels[k]
  if (!entry) return null
  entry.family = false
  entry.confirmed_by_user = true                     // confirmed as NOT family — final
  entry.needs_confirmation = false
  entry.last_updated = new Date().toISOString()
  writeJsonAtomic(FACTS, rels)
  return entry
}

// Top pending-confirmation entries with their KEYS (for decision cards, not just display strings).
export function pendingFamily(limit = 2) {
  let rels = {}
  rels = readJsonSafe(FACTS, {})   // corrupt → quarantined + .bak-restored, never silently 'empty'
  return Object.entries(rels)
    .filter(([, r]) => r && typeof r === 'object' && r.needs_confirmation && r.displayName)
    .sort(([, a], [, b]) => (/father|mother|grand/i.test(b.relation) ? 1 : 0) - (/father|mother|grand/i.test(a.relation) ? 1 : 0))
    .slice(0, limit)
    .map(([key, r]) => ({ key, name: r.displayName, relation: r.relation, confidence: r.relation_confidence }))
}

// The open questions Junior should ask the user — PRIORITISED by who they actually talk to
// (confirming Dad and Bebe Ji matters; a Kuwait uncle called once in years can wait), capped
// so the user is never flooded.
export async function familyQuestions(limit = 10) {
  let rels = {}
  rels = readJsonSafe(FACTS, {})   // corrupt → quarantined + .bak-restored, never silently 'empty'
  let activeNames = []
  try {
    const { getTopContacts } = await import('../observer/contactRecency.js')
    activeNames = getTopContacts(90, 40).map(c => c.name.toLowerCase())
  } catch {}
  const pending = Object.values(rels)
    .filter(r => r && typeof r === 'object' && r.needs_confirmation && r.displayName)
    .sort((a, b) => {
      // Core family (parents/grandparents) confirms first no matter the call volume,
      // then by how much they actually communicate.
      const core = r => /father|mother|grand/i.test(r.relation) ? -500 : 0
      const ai = activeNames.indexOf(a.displayName.toLowerCase())
      const bi = activeNames.indexOf(b.displayName.toLowerCase())
      return (core(a) + (ai === -1 ? 999 : ai)) - (core(b) + (bi === -1 ? 999 : bi))
    })
  const qs = pending.slice(0, limit).map(r => `${r.displayName} — is "${r.relation}" right? Do they live with you?`)
  if (!rels.emergency_contact) qs.unshift('Who should Junior treat as your EMERGENCY contact? (name + it will pick the number from your contacts)')
  return { questions: qs, remaining: Math.max(0, pending.length - limit) }
}
