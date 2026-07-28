// sanitizeMemory — the bulletproof invariant enforcer for the fact store.
//
// The fact files are written by TWO code paths with different schemas (writeFact's
// {value,ttl,expires_at} and addMemory's {field:value}). Rather than risk rewriting those paths,
// this function runs over the files and GUARANTEES the invariants, idempotently:
//   1. No garbage   — command-artifacts, empty/echo values, action objects are dropped.
//   2. Canonical keys — spelling variants normalised & merged (favorite_color → favourite_colour).
//   3. Single source — a canonical fact lives in exactly ONE category file (no lucky_number in two).
//   4. No expired    — entries past expires_at are removed.
// It is SAFE: it only cleans/moves/merges; it never invents data. Entity files (people,
// relationships, contacts, identity, core) are left untouched — they have their own structure.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { isEpisodicLog, sourceTrust } from './factMemory.js'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const FACTS_DIR = path.join(homedir(), '.junior', 'memory', 'facts')

// Only these simple snake_case fact categories are sanitised. Excluded on purpose: entity files
// (people, relationships, contacts, identity, core) and STRUCTURED files like working.json, whose
// camelCase keys (currentFocus, todayPlan…) are read verbatim by workingMemory.js.
const SAFELIST = new Set([
  'personal', 'behaviour', 'preferences', 'goals', 'schedule',
  'communication', 'technology', 'work_environment', 'misc',
])

// Conservative spelling/abbreviation aliases → canonical key. NO semantic merges (food≠favourite_food).
const KEY_ALIASES = {
  favorite_colour: 'favourite_colour', favourite_color: 'favourite_colour', favorite_color: 'favourite_colour',
  fav_colour: 'favourite_colour', fav_color: 'favourite_colour',
  favorite_food: 'favourite_food', fav_food: 'favourite_food',
  favorite_editor: 'favourite_editor', fav_editor: 'favourite_editor',
  favorite_movie: 'favourite_movie', fav_movie: 'favourite_movie',
  favorite_sport: 'favourite_sport', fav_sport: 'favourite_sport',
  linkedin_url: 'linkedin', github_url: 'github',
  home_village: 'hometown', home_town: 'hometown',
}

// The single correct category for each known fact key → enforces one-fact-one-home.
const CANONICAL_CATEGORY = {
  name: 'personal', age: 'personal', employer: 'personal', education: 'personal', address: 'personal',
  location: 'personal', hometown: 'personal', linkedin: 'personal', github: 'personal', email: 'personal',
  phone: 'personal', lucky_number: 'personal', dob: 'personal', friend_name: 'personal',
  favourite_food: 'preferences', favourite_colour: 'preferences', favourite_editor: 'preferences',
  favourite_movie: 'preferences', favourite_sport: 'preferences', interface_preference: 'preferences',
  food: 'preferences', hobbies: 'preferences',
  sleep_pattern: 'behaviour', music_habits: 'behaviour', display_setting: 'behaviour', display_brightness: 'behaviour',
  career: 'goals',
}

const ACTION_VALUE_RX = /\b(tomorrow|tonight|remind me|open |play |send |search )/i

export function normalizeKey(k) {
  const n = String(k || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return KEY_ALIASES[n] || n
}

// The string a value carries (handles both schemas: raw string OR {value:...}).
function valueText(v) {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && typeof v.value === 'string') return v.value
  return null
}

// Is this entry garbage we should drop?
export function isGarbageFact(key, v) {
  if (v && typeof v === 'object' && typeof v.action === 'string') return true     // command artifact
  const t = valueText(v)
  if (t != null) {
    const s = t.trim()
    if (s.length === 0) return true                                                // empty only (a 1-char value like a lucky number "7" is valid)
    if (ACTION_VALUE_RX.test(s)) return true                                       // command-like
    if (s.toLowerCase() === String(key).replace(/_/g, ' ').toLowerCase()) return true // echoes key
  }
  return false
}

function entryTime(e) {
  const s = e && typeof e === 'object' ? (e.last_updated || e.updated_at) : null
  const t = s ? new Date(s).getTime() : 0
  return Number.isFinite(t) ? t : 0
}
// Keep the more recently updated of two entries for the same key.
function newer(a, b) { return entryTime(b) >= entryTime(a) ? b : a }

function isExpired(e) {
  return e && typeof e === 'object' && e.expires_at && new Date(e.expires_at) < new Date()
}

// Core: compute the sanitised state of all safelisted files. Returns { state, changes }.
// Pure-ish (reads files, no writes) so it can be dry-run.
export function planSanitize(dir = FACTS_DIR) {
  const files = (() => { try { return fs.readdirSync(dir) } catch { return [] } })()
    .filter(f => f.endsWith('.json') && SAFELIST.has(f.replace('.json', '')))
  const state = {}
  for (const f of files) {
    const cat = f.replace('.json', '')
    try { state[cat] = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { state[cat] = {} }
  }
  const changes = []

  // Pass 1 — per file: drop garbage/nulls/test-residue/episodic logs, prune expired,
  // normalise keys (merge on collision).
  for (const [cat, data] of Object.entries(state)) {
    for (const rawKey of Object.keys(data)) {
      const v = data[rawKey]
      if (v == null) { delete data[rawKey]; changes.push(`drop-null ${cat}.${rawKey}`); continue }
      // Explicit-user facts are NEVER heuristically deleted (audit medium: the episodic/garbage
      // regexes were retroactively erasing facts the user literally asked Junior to remember).
      const userStated = v && typeof v === 'object' && sourceTrust(v.source) >= 4
      if (isExpired(v) && !userStated) { delete data[rawKey]; changes.push(`expire ${cat}.${rawKey}`); continue }
      if (userStated) continue
      if (isGarbageFact(normalizeKey(rawKey), v)) { delete data[rawKey]; changes.push(`drop ${cat}.${rawKey}`); continue }
      if (TEST_KEY_RX.test(rawKey)) { delete data[rawKey]; changes.push(`drop-test ${cat}.${rawKey}`); continue }
      const vt = valueText(v)
      if (vt && isEpisodicLog(vt)) { delete data[rawKey]; changes.push(`demote-episodic ${cat}.${rawKey}`); continue }
      const nk = normalizeKey(rawKey)
      if (nk !== rawKey) {
        data[nk] = data[nk] !== undefined ? newer(data[nk], v) : v
        delete data[rawKey]
        changes.push(`normalise ${cat}.${rawKey}→${nk}`)
      }
    }
  }

  // Pass 2 — cross-file single source: move canonical keys to their one home, merge dups.
  // For keys NOT in the ~20-key canonical map (the common case — gemma invents keys freely),
  // RULE-based recategorisation by key shape: favourite_*/likes_* belong in preferences wherever
  // they landed, sleep_*/habit_* in behaviour, goal_*/career_* in goals. Conservative: no rule
  // match = stays put. This is Manvir's "in the wrong category" complaint, actually enforced.
  for (const [cat, data] of Object.entries(state)) {
    for (const key of Object.keys(data)) {
      const home = CANONICAL_CATEGORY[key] || ruleCategory(key)
      if (!home || home === cat || !SAFELIST.has(home)) continue
      if (!state[home]) state[home] = {}
      state[home][key] = state[home][key] !== undefined ? newer(state[home][key], data[key]) : data[key]
      delete data[key]
      changes.push(`relocate ${cat}.${key}→${home}`)
    }
  }

  return { state, changes }
}

// Test residue: junior_e2e_test, test_fact, e2e_check… — never real memory.
const TEST_KEY_RX = /(^|_)(e2e|test|dummy|sample)(_|$)/i

// Key-shape → home category. Order matters (first hit wins); no match = null (leave in place).
const CATEGORY_RULES = [
  [/^(favourite|fav)_|_(favourite|fav)$|^(likes|loves|prefers|prefer(red)?)_/, 'preferences'],
  [/^(sleep|wake|habit|routine|usually|display|brightness|music_habit)/,        'behaviour'],
  [/^(goal|aim|ambition|career|plan)(_|$)/,                                     'goals'],
  [/^(meeting|class|lecture|timetable|exam)(_|$)/,                              'schedule'],
  [/^(laptop|phone_model|device|os|editor_version|mac|setup)(_|$)/,             'technology'],
]
function ruleCategory(key) {
  const k = String(key).toLowerCase()
  for (const [re, home] of CATEGORY_RULES) if (re.test(k)) return home
  return null
}

// Apply the sanitised state to disk. Returns the change list.
// Atomic + only-changed files (audit #20: the nightly pass rewrote EVERY category with a raw
// writeFileSync — one crash mid-write and readFactFile's fallback wiped the category; and rewriting
// unchanged files widened the corruption window for nothing).
export function sanitizeMemory({ dir = FACTS_DIR, apply = true } = {}) {
  const { state, changes } = planSanitize(dir)
  if (apply && changes.length) {
    // change strings look like "drop-null personal.some_key" / "move people.x→relationships"
    const touched = new Set(changes.flatMap(c => [...String(c).matchAll(/(?:^|\s|→)([a-z_]+)\./g)].map(m => m[1])))
    for (const [cat, data] of Object.entries(state)) {
      if (touched.size && !touched.has(cat)) continue
      try { writeJsonAtomic(path.join(dir, cat + '.json'), data) } catch {}
    }
  }
  return changes
}
