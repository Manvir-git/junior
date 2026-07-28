import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { writeJsonAtomic, readJsonSafe, withLockSync } from '../utils/atomicWrite.js'

const FACTS_DIR  = path.join(homedir(), '.junior', 'memory', 'facts')
const INDEX_FILE = path.join(FACTS_DIR, 'index.json')
const CORE_FILE  = path.join(homedir(), '.junior', 'memory', 'core.json')

// How many days a fact lives before expiring
export const DEFAULT_TTL = {
  schedule:    7,
  behaviour:  60,
  goals:      90,
  preferences: 180,
  personal:   365,
  people:     365,
}

const ACTION_KEYS = new Set([
  'action', 'reminder', 'reminder_at', 'reminder_time',
  'check_emails', 'time_and_date', 'send_message',
])

// Anchored to the START (imperative-first) — mid-sentence mentions ('his shop opens at 9am') are fine facts (audit #5)
const ACTION_VALUE_RX = /^(?:please\s+)?(remind me|open |play |send |search )|\b(tomorrow at \d|tonight at \d)/i

// Episodic LOG vs durable FACT. Memory should hold stable facts ("prefers window seats", "sister is
// Simran", "works at LPU") — NOT one-off events ("went to the gym today", "watched Asur last night",
// "had a meeting at 3"). The realtime extractor leaks these constantly (Manvir: "some entries aren't
// even memory, just logs"). This gate keeps them out of the durable store. Deliberately CONSERVATIVE:
// it only fires on a clear time-anchor or a past-tense activity verb, so habitual/attribute facts
// ("watches cricket", "loves biryani") are never caught (those are present-tense / stative).
const EPISODIC_TIME_RX = /\b(today|yesterday|this\s+(morning|afternoon|evening)|tonight|last\s+(night|week|weekend|month)|just\s+now|(?:a|\d+)\s+(?:few\s+)?(?:minute|hour|day)s?\s+ago|earlier\s+(?:today|this)|on\s+(?:mon|tue|wed|thu|fri|sat|sun))/i
const EPISODIC_VERB_RX = /^\s*(?:i\s+|he\s+|she\s+|they\s+|we\s+)?(went|watched|saw|attended|visited|finished|bought|called|texted|ate|met\s+with|had\s+(?:a\s+)?(?:call|meeting|lunch|dinner|chat|appointment)|talked\s+to|listened\s+to|started\s+watching)\b/i
export function isEpisodicLog(value) {
  const v = typeof value === 'string' ? value.trim()
    : (value && typeof value === 'object' && typeof value.value === 'string') ? value.value.trim() : ''
  if (!v) return false
  return EPISODIC_TIME_RX.test(v) || EPISODIC_VERB_RX.test(v)
}

function addDays(date, days) {
  const d = new Date(date)
  d.setDate(d.getDate() + days)
  return d
}

// One canonical spelling for keys everywhere — the live store collected "favourite_test_fruit",
// "manvir.favourite_test_fruit" AND a "favorite_test_fruit" miss for the SAME fact (2026-07-05).
// Rules: lowercase, separators→underscore, strip self-prefixes (manvir./my_), British spelling.
export function canonKey(key) {
  return String(key || '').toLowerCase().trim()
    .replace(/[\s.\-]+/g, '_')
    .replace(/^(manvir|me|my|self|user)_+/, '')
    .replace(/favorite/g, 'favourite')
    .replace(/color/g, 'colour')
    .replace(/_+/g, '_').replace(/^_|_$/g, '')
}

// Curated same-fact key groups — the WRITE-TIME dedup knowledge (first entry = canonical name).
// Manvir: "why do we need a cleanup at all? it should be perfectly written beforehand" — right:
// everything knowable at write time IS enforced at write time (these groups, canon keys, closed
// categories, null/episodic gates, trust guard). The nightly sweep only handles what a single
// write can't know: aggregate similarity, conflicts created by LATER writes, and calls that need
// the user's decision. The sweep finding a lot = a write gate is leaking (behaviorMonitor flags it).
export const KEY_SYNONYM_GROUPS = [
  ['dob', 'birthday_date', 'birthday', 'date_of_birth', 'birth_date'],
  ['sleep_schedule', 'sleep_pattern', 'sleep_time', 'sleep_routine', 'sleeping_schedule', 'sleep_habit', 'sleep_habits'],
  ['favourite_food', 'loves_eating', 'go_to_meal', 'favourite_dish', 'favourite_meal'],
  ['favourite_music', 'music_taste', 'favourite_songs', 'favourite_genre'],
  ['hometown', 'home_village', 'home_town', 'native_place', 'native_village'],
  ['personal_email', 'email', 'email_address', 'mail_id'],
  ['phone_number', 'phone', 'mobile', 'mobile_number', 'contact_number'],
  ['employer', 'workplace', 'company', 'works_at'],
  ['education', 'college', 'university', 'studies_at'],
]
export function synGroupOf(key) {
  const k = String(key).toLowerCase()
  return KEY_SYNONYM_GROUPS.find(g => g.includes(k)) || null
}

// Same fact, differently worded key → find it. Exact canon match first, then WORD-SUBSET:
// {favourite,fruit} ⊆ {favourite,test,fruit} merges, but favourite_punjabi_song vs
// favourite_english_song does NOT (differing distinctive words must never merge).
export function fuzzyMatchKey(existingKeys, newKey) {
  const n = canonKey(newKey)
  const nWords = new Set(n.split('_').filter(w => w.length > 2))
  let best = null
  for (const k of existingKeys) {
    const e = canonKey(k)
    if (e === n) return k
    const eWords = new Set(e.split('_').filter(w => w.length > 2))
    if (!nWords.size || !eWords.size) continue
    const subset = [...nWords].every(w => eWords.has(w)) || [...eWords].every(w => nWords.has(w))
    if (subset && (!best || Math.abs(e.length - n.length) < Math.abs(canonKey(best).length - n.length))) best = k
  }
  return best
}

// Safe read: a corrupt index is quarantined + restored from .bak — never silently treated as empty
// (the auto-create path used to amplify one bad read into a wiped index).
function readIndex() { return readJsonSafe(INDEX_FILE, {}) }

// TRUST HIERARCHY — rank by ACTUAL provenance, prefix-matched. The 2026-07-28 audit confirmed the old
// exact-string 'user' check was INVERTED in practice: LLM-extracted guesses were labeled 'user' (top
// trust) while genuinely user-stated facts carried 'user_stated_2026-07-17' / 'dashboard' / 'manual'
// and got no protection at all. Rule: an explicit human act (said it, typed it, approved it) outranks
// anything a model extracted, which outranks anything passively observed/seeded.
const TRUST_TIERS = [
  { rank: 4, rx: /^(user($|_stated|_approved)|dashboard|manual)/ },            // explicit human
  { rank: 2, rx: /^(extracted|conversation|learner|miner|mined|summary)/ },    // model-extracted
  { rank: 1, rx: /^(observed|inferred|addressbook|seed|screen|activity|mail)/ }, // passive/seeded
]
export function sourceTrust(source) {
  const s = String(source || '').toLowerCase()
  if (!s) return 2                                       // legacy unlabeled: mid trust
  for (const t of TRUST_TIERS) if (t.rx.test(s)) return t.rank
  return 2
}

// CLOSED category vocabulary. gemma names categories freely ("food_prefs", "life", "misc_info")
// and resolveFilePath used to auto-create a file for EVERY invention — that's Manvir's "wrong
// category" complaint compounding forever. Now: known categories (+aliases) resolve; anything
// else lands in 'misc' — one predictable place to review, not an ever-growing sprawl.
const ALLOWED_CATEGORIES = new Set([
  'personal', 'preferences', 'behaviour', 'goals', 'schedule',
  'people', 'relationships', 'communication', 'technology', 'work_environment', 'misc',
])
const CATEGORY_ALIASES = {
  behavior: 'behaviour', habits: 'behaviour', habit: 'behaviour', routine: 'behaviour',
  preference: 'preferences', prefs: 'preferences', likes: 'preferences', favourites: 'preferences', favorites: 'preferences',
  goal: 'goals', plans: 'goals', career: 'goals',
  person: 'people', contacts: 'people', family: 'relationships', relationship: 'relationships',
  work: 'work_environment', job: 'work_environment', office: 'work_environment',
  tech: 'technology', devices: 'technology', device: 'technology',
  identity: 'personal', profile: 'personal', info: 'personal', about: 'personal',
  calendar: 'schedule', events: 'schedule', timetable: 'schedule',
}
export function canonCategory(category) {
  const c = String(category || '').toLowerCase().trim().replace(/[\s-]+/g, '_')
  if (ALLOWED_CATEGORIES.has(c)) return c
  if (CATEGORY_ALIASES[c]) return CATEGORY_ALIASES[c]
  // singular/plural forgiveness before giving up
  if (ALLOWED_CATEGORIES.has(c + 's')) return c + 's'
  if (c.endsWith('s') && ALLOWED_CATEGORIES.has(c.slice(0, -1))) return c.slice(0, -1)
  return 'misc'
}

function resolveFilePath(category) {
  const index = readIndex()
  if (index[category]) {
    // Handle legacy paths (src/memory/*) and new bare filenames equally
    return path.join(FACTS_DIR, path.basename(index[category].file))
  }
  // Auto-create category in index using bare filename
  index[category] = {
    description: `Auto-created category for ${category}`,
    file: `${category}.json`,
  }
  fs.mkdirSync(FACTS_DIR, { recursive: true })
  writeFactFile(INDEX_FILE, index)
  return path.join(FACTS_DIR, `${category}.json`)
}

// Safe read: corrupt file → quarantined + auto-restored from the .bak writeJsonAtomic keeps.
// A store that exists but can't be read (and has no backup) must never silently look "empty" —
// the next write-back would erase it (the audit's #1 data-loss class).
function readFactFile(filePath) {
  const marker = { __unreadable: true }
  try { fs.accessSync(filePath) } catch { return {} }              // missing = genuinely empty
  const out = readJsonSafe(filePath, marker)
  return out === marker ? marker : out
}

// Atomic — a crash mid-write must never truncate a fact file: readFactFile's catch
// would silently treat it as empty and the next write would erase the whole category.
function writeFactFile(filePath, data) {
  writeJsonAtomic(filePath, data)
}

// ── writeFact ─────────────────────────────────────────────────────────────────
// Writes or updates a single key in a category file with TTL metadata.
// value is stored as { value, source, confidence, last_updated, ttl_days, expires_at }

export function writeFact(category, key, value, options = {}) {
  if (value == null) return null                       // a null "fact" is noise, never memory
  const cat = canonCategory(category)                  // closed vocab — unknown categories → misc
  const ttl = options.ttl_days ?? DEFAULT_TTL[cat] ?? 365
  const now = new Date()
  const entry = {
    value,
    source:       options.source      ?? 'user',
    confidence:   options.confidence  ?? 1.0,
    last_updated: now.toISOString(),
    ttl_days:     ttl,
    expires_at:   addDays(now, ttl).toISOString(),
  }
  const entryTrust = sourceTrust(entry.source)

  const filePath = resolveFilePath(cat)
  // LOCKED read-modify-write: five pm2 processes write these files; without the lock two concurrent
  // cycles silently drop one side's fact (audit-confirmed). Lock hold time is microseconds.
  return withLockSync(filePath, () => {
  const data = readFactFile(filePath)
  if (data && data.__unreadable) { console.error(`[memory] REFUSING write into unreadable store ${path.basename(filePath)}`); return null }
  // Merge into the existing key for this fact instead of minting a near-duplicate —
  // the extractor wrote favourite_fruit next to favourite_test_fruit ("test" dropped).
  // WRITE-TIME synonym resolution: "sleep_pattern" arriving while "sleep_schedule" exists merges
  // NOW (not at the nightly sweep) — and a fresh group member is born under its canonical name,
  // so "birthday" never mints a sibling of "dob" in the first place.
  let target = fuzzyMatchKey(Object.keys(data), key)
  if (!target) {
    const grp = synGroupOf(canonKey(key))
    if (grp) target = Object.keys(data).find(k => grp.includes(canonKey(k))) || grp[0]
  }
  if (!target) target = canonKey(key)

  // PROTECTED IDENTITY KEYS — auto-extraction must never touch these; only an explicit human act may.
  // (Guard now lives IN writeFact, so no caller can forget it; prefix keys canonicalize first.)
  if (isProtectedKey(canonKey(target)) && entryTrust < 4) {
    console.warn(`[memory] blocked ${entry.source} write to protected key "${target}"`)
    return { deflected: true, reason: 'protected-key', target }
  }

  // ENTITY-BLOB PROTECTION (audit finding #1, critical): people.json keys person BLOBS by bare name
  // ('amrit' → 19 curated fields, no .value), while extractors emit personname_field keys
  // ('amrit_employer'). The subset fuzzy-match maps one onto the other, and the old code REPLACED the
  // whole blob with a single {value} entry — silent destruction of a curated profile. Now: a fact
  // arriving at a blob attaches as a FIELD on the blob (amrit.employer = {…}), never replaces it.
  const existingAtTarget = data[target]
  const isBlob = existingAtTarget && typeof existingAtTarget === 'object' && existingAtTarget.value === undefined && !Array.isArray(existingAtTarget)
  if (isBlob) {
    const targetWords = new Set(canonKey(target).split('_'))
    const field = canonKey(key).split('_').filter(w => !targetWords.has(w)).join('_') || 'note'
    const prevField = existingAtTarget[field]
    // Trust guards the EXISTING field's value — a NEW field on a curated blob is pure addition (there
    // is no user statement to protect yet) and lands normally, with its own source stamped for future
    // trust checks. Only an existing higher-trust field deflects a lower-trust overwrite to history.
    const fieldTrust = (prevField && typeof prevField === 'object') ? sourceTrust(prevField.source || existingAtTarget.source) : (prevField !== undefined ? sourceTrust(existingAtTarget.source) : 0)
    if (prevField !== undefined && fieldTrust > entryTrust) {
      const holder = (prevField && typeof prevField === 'object') ? prevField : (existingAtTarget[field] = { value: prevField, source: existingAtTarget.source })
      holder.history = [...(holder.history || []), { value, source: entry.source, ts: entry.last_updated }].slice(-3)
    } else {
      if (prevField !== undefined && typeof prevField === 'object' && String(prevField.value) !== String(value)) {
        entry.history = [...(prevField.history || []), { value: prevField.value, source: prevField.source, ts: prevField.last_updated }].slice(-3)
      }
      existingAtTarget[field] = entry
    }
    writeFactFile(filePath, data)
    return entry
  }

  // TRUST GUARD (hierarchy, prefix-matched — not the old exact-'user' check): a higher-trust fact is
  // never silently clobbered by a lower-trust source. The newcomer lands in history instead, so
  // nothing is lost but the truth stays on top. Equal/higher trust overwrites normally (with history).
  const existing = data[target]
  if (existing && typeof existing === 'object' && sourceTrust(existing.source) > entryTrust) {
    existing.history = [...(existing.history || []), {
      value, source: entry.source, ts: entry.last_updated,
    }].slice(-3)
    writeFactFile(filePath, data)
    return { ...existing, deflected: true, reason: 'lower-trust' }
  }
  // Overwriting? Keep the old value in history so a bad update is reversible.
  if (existing && typeof existing === 'object' && existing.value !== undefined && String(existing.value) !== String(value)) {
    entry.history = [...(existing.history || []), {
      value: existing.value, source: existing.source, ts: existing.last_updated,
    }].slice(-3)
    if (existing.aliases) entry.aliases = existing.aliases
  }
  data[target] = entry
  writeFactFile(filePath, data)
  return entry
  })
}

// ── pruneExpiredFacts ─────────────────────────────────────────────────────────
// Removes entries that have expires_at < now from every category file.
// Entries without expires_at (old schema) are left untouched.

export function pruneExpiredFacts() {
  const index = readIndex()
  const now = new Date()
  let totalPruned = 0

  for (const [category, meta] of Object.entries(index)) {
    if (!meta.file) continue
    const filePath = path.join(FACTS_DIR, path.basename(meta.file))
    const data = readFactFile(filePath)
    let pruned = 0, refreshed = 0

    for (const key of Object.keys(data)) {
      const entry = data[key]
      if (entry?.expires_at && new Date(entry.expires_at) < now) {
        // A fact the user EXPLICITLY stated never silently evaporates on a TTL — people don't expect
        // "remember my blood group" to be forgotten in a year. Refresh it one TTL instead.
        if (sourceTrust(entry.source) >= 4) { entry.expires_at = addDays(now, entry.ttl_days || 365).toISOString(); refreshed++; continue }
        delete data[key]
        pruned++
      }
    }

    if (refreshed > 0 && pruned === 0) { try { writeFactFile(filePath, data) } catch {} }   // persist refreshes even with nothing pruned
    if (pruned > 0) {
      try {
        writeFactFile(filePath, data)
        console.log(`[memory] pruned ${pruned} expired facts from ${category}`)
        totalPruned += pruned
      } catch {}
    }
  }

  if (totalPruned === 0) console.log('[memory] pruneExpiredFacts — nothing to prune')
  return totalPruned
}

// ── validateFact ──────────────────────────────────────────────────────────────
// Returns false if the key/value looks like a command artifact, not a real fact.

export function validateFact(key, value) {
  if (value == null) return false                      // null/undefined is not a fact

  // reject action verb objects (command artifacts like {action:"open"})
  if (value && typeof value === 'object' && typeof value.action === 'string') return false

  // reject if key is a known action key
  if (ACTION_KEYS.has(String(key).toLowerCase())) return false

  // recurse into the {value:...} wrapper shape so wrapped values are validated too
  if (value && typeof value === 'object' && value.value !== undefined) return validateFact(key, value.value)

  if (typeof value === 'string') {
    const v = value.trim()
    if (v.length === 0) return false                                            // empty (NOT <2 — "7" is valid)
    if (ACTION_VALUE_RX.test(v)) return false                                   // command/transient text
    if (isEpisodicLog(v)) return false                                          // one-off event/log, not a durable fact
    if (v.toLowerCase() === String(key).replace(/_/g, ' ').toLowerCase()) return false  // value just echoes the key
  }

  return true
}

// ── isProtectedKey ────────────────────────────────────────────────────────────
// Returns true if the key is an identity field that auto-extraction must never overwrite.
// Uses the static IDENTITY_PROTECTED set from schema.js — avoids dynamic file reading
// and works correctly with the rich core.json structure.

const PROTECTED_KEYS = new Set([
  'name', 'age', 'location', 'stage', 'goals', 'values',
  'workstyle', 'health', 'personality', 'keypeoples', 'core_belief',
])

export function isProtectedKey(key) {
  return PROTECTED_KEYS.has(String(key).toLowerCase())
}
