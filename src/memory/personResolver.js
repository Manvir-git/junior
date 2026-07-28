import { writeJsonAtomic } from '../utils/atomicWrite.js'
// personResolver.js — collapse the split-brain person keys. Junior's knowledge of a person was cut in
// half: the CURATED key (e.g. "karam") holds the relation, while the SUMMARY-derived key ("karam_chd",
// from the summary filename) holds the facts / openLoops / interests / deep_summary — and they were never
// merged. This resolves a raw key to its canonical key and folds the rich data in, so Junior knows the
// WHOLE person. Universal — nothing about any specific person is hardcoded; it matches by name/phone.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const MEM = path.join(homedir(), '.junior', 'memory')
const PEOPLE = path.join(MEM, 'people.json')
const ALIASES = path.join(MEM, 'person_aliases.json')

function loadAliases() { try { return JSON.parse(fs.readFileSync(ALIASES, 'utf8')) } catch { return {} } }
function saveAliases(a) { try { writeJsonAtomic(ALIASES, a) } catch {} }   // atomic — written from read paths in multiple processes
const firstName = k => String(k || '').toLowerCase().split(/[_\s]/)[0]
const phoneOf = e => e?.phone || e?.number || null

const isPhoneKey = k => /^\+?[\d_]+$/.test(String(k || ''))
// A relation "tag" embedded in a key, so we don't merge two people who share a first name but are clearly
// different relatives (e.g. "deep_chacha" = paternal uncle vs "deep_massi" = maternal aunt).
const RELATION_TAG = /(chacha|chachi|mama|mami|massi|bhua|bua|fufar|taya|taya|nana|nani|dada|dadi|paji|bhai|bhaji|veer|didi|behen|kang|dhahan)/i
const relTag = k => (String(k || '').match(RELATION_TAG) || [null])[0]?.toLowerCase() || null

// Map a raw/summary key to its canonical key. CONSERVATIVE — only merges when it's genuinely the same
// person: (1) a persisted alias, (2) raw is an EXTENSION of an existing curated key ("karam_chd" ->
// "karam", "amrit_kharar" -> "amrit"), or (3) same first-name AND an EXACT phone match. It deliberately
// will NOT merge two same-first-name keys that carry conflicting relation tags or that are phone-number
// keys — those false-positives (a chacha folded into a massi, two numbers sharing "91") corrupt identity.
export function resolvePersonKey(rawKey, people = {}) {
  const raw = String(rawKey || '').toLowerCase()
  if (!raw || isPhoneKey(raw)) return rawKey
  const aliases = loadAliases()
  if (aliases[raw]) {
    // chase chains (a→b, b→c) to a fixpoint with a cycle guard; a dangling canonical (points at a key
    // that no longer exists anywhere) is treated as invalid and re-resolved (audit #15)
    let cur = aliases[raw]; const seen = new Set([raw])
    while (aliases[cur] && !seen.has(cur)) { seen.add(cur); cur = aliases[cur] }
    if (people[cur] || cur === aliases[raw]) return cur
  }
  const keys = Object.keys(people)
  // 1) prefix: an existing key K where raw starts with K + "_" — but not across a relation-tag conflict.
  const prefixHit = keys
    .filter(k => k !== raw && !isPhoneKey(k) && raw.startsWith(k + '_'))
    .filter(k => !(relTag(raw) && relTag(k) && relTag(raw) !== relTag(k)))
    .sort((a, b) => a.length - b.length)[0]
  if (prefixHit) { aliases[raw] = prefixHit; saveAliases(aliases); return prefixHit }
  // 2) same first name AND an EXACT phone match (reliable; no length-only guessing).
  const rawPhone = phoneOf(people[raw])
  if (rawPhone) {
    const fn = firstName(raw)
    const phoneHit = keys.find(k => k !== raw && firstName(k) === fn && phoneOf(people[k]) === rawPhone)
    if (phoneHit) { aliases[raw] = phoneHit; saveAliases(aliases); return phoneHit }
  }
  return rawKey
}

// Dedup key that works for OBJECT items too — String({}) is '[object Object]', which made every
// memories object after the first "a duplicate" (audit #10: canonical people could never accumulate
// more than their first memories). Objects key by their meaningful parts (date+note) or full JSON.
const itemKey = x => {
  if (x && typeof x === 'object') {
    const parts = [x.date, x.note, x.value, x.text].filter(Boolean).join('|')
    return (parts || JSON.stringify(x)).toLowerCase().trim()
  }
  return String(x).toLowerCase().trim()
}
const mergeArr = (a, b) => {
  const seen = new Set((a || []).map(itemKey))
  const out = [...(a || [])]
  for (const x of (b || [])) { const k = itemKey(x); if (k && !seen.has(k)) { seen.add(k); out.push(x) } }
  return out
}

// Fold a source (summary-keyed) entry's rich fields into the canonical entry. Keeps the canonical's
// relation; unions the arrays; takes the richer deep_summary. Carries expertise, loop birth-stamps
// (openLoopsMeta) and closedLoops — dropping the stamps re-aged every merged loop to "born today",
// which was one of the stale-loop resurrection paths (audit #8/#10).
export function mergePersonInto(canonical = {}, source = {}) {
  const out = { ...canonical }
  out.facts = mergeArr(canonical.facts, source.facts).slice(0, 15)
  out.openLoops = mergeArr(canonical.openLoops, source.openLoops).slice(0, 10)
  out.interests = mergeArr(canonical.interests, source.interests).slice(0, 12)
  out.expertise = mergeArr(canonical.expertise, source.expertise).slice(0, 12)
  out.memories = mergeArr(canonical.memories, source.memories).slice(0, 15)
  out.openLoopsMeta = { ...(source.openLoopsMeta || {}), ...(canonical.openLoopsMeta || {}) }
  for (const l of out.openLoops) if (!out.openLoopsMeta[l]) out.openLoopsMeta[l] = new Date().toISOString()
  out.closedLoops = mergeArr(canonical.closedLoops, source.closedLoops).slice(-20)
  out.relation = canonical.relation || source.relation || null
  out.name = canonical.name || source.name || null
  out.phone = phoneOf(canonical) || phoneOf(source) || null
  const cds = canonical.deep_summary || '', sds = source.deep_summary || ''
  out.deep_summary = sds.length > cds.length ? sds : cds
  if (source.pinned || canonical.pinned) out.pinned = source.pinned || canonical.pinned
  return out
}

// Reconcile the whole store: fold every summary-derived key into its canonical key. Idempotent — safe to
// run nightly. Returns {merged, pairs}.
export function reconcilePeople() {
  let people; try { people = JSON.parse(fs.readFileSync(PEOPLE, 'utf8')) } catch { return { merged: 0, pairs: [] } }
  let merged = 0; const pairs = []
  for (const raw of Object.keys(people)) {
    if (!people[raw]) continue
    const canon = resolvePersonKey(raw, people)
    if (canon !== raw && people[canon]) {
      people[canon] = mergePersonInto(people[canon], people[raw])
      delete people[raw]
      merged++; pairs.push([raw, canon])
    }
  }
  if (merged) {
    try { writeJsonAtomic(PEOPLE, JSON.stringify(people, null, 2)) } catch {}
  }
  return { merged, pairs }
}
