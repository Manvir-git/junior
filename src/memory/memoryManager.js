import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const JUNIOR_DIR   = path.join(homedir(), '.junior')
const MEMORY_DIR   = path.join(JUNIOR_DIR, 'memory')
const CORE_FILE    = path.join(MEMORY_DIR, 'core.json')
const PATTERNS_FILE = path.join(MEMORY_DIR, 'patterns.json')
const PEOPLE_FILE  = path.join(MEMORY_DIR, 'people.json')

function now() {
  return new Date().toISOString()
}

function atomicWrite(filePath, data) {
  writeJsonAtomic(filePath, JSON.stringify(data, null, 2))
}

function getByDotPath(obj, dotPath) {
  return dotPath.split('.').reduce((cur, key) => (cur != null ? cur[key] : undefined), obj)
}

function setByDotPath(obj, dotPath, value) {
  const keys = dotPath.split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {}
    cur = cur[keys[i]]
  }
  cur[keys[keys.length - 1]] = value
}

// ── Core ──────────────────────────────────────────────────────────────────────

export function readCore() {
  try { return JSON.parse(fs.readFileSync(CORE_FILE, 'utf8')) }
  catch { return null }
}

export function updateCore(dotPath, value, options = {}) {
  const core = readCore()
  if (!core) return null

  if (options.increment) {
    const existing = getByDotPath(core, dotPath) ?? 0
    setByDotPath(core, dotPath, existing + value)
  } else {
    setByDotPath(core, dotPath, value)
  }

  if (options.confirmFact) {
    const parentPath = dotPath.split('.').slice(0, -1).join('.')
    const countPath  = parentPath + '.observed_count'
    const confirmedPath = parentPath + '.last_confirmed'
    const existing = getByDotPath(core, countPath) ?? 0
    setByDotPath(core, countPath, existing + 1)
    setByDotPath(core, confirmedPath, now())
  }

  core._meta.update_count = (core._meta.update_count ?? 0) + 1
  core._meta.last_updated = now()

  atomicWrite(CORE_FILE, core)
  return core
}

// ── Patterns ──────────────────────────────────────────────────────────────────

export function readPatterns() {
  try { return JSON.parse(fs.readFileSync(PATTERNS_FILE, 'utf8')) }
  catch { return null }
}

export function addPattern(type, patternObj) {
  const patterns = readPatterns()
  if (!patterns) return null

  const arr = patterns[type] ?? []

  // Semantic dedup: if patternObj carries a pattern_type, merge with an existing entry
  // of the same type rather than appending a near-duplicate with a different description.
  // observed_count = max(existing, incoming) — both count the same unique-day source,
  // so summing would double-count. Description updates to the latest (freshest hour list etc).
  if (patternObj.pattern_type) {
    const existingIdx = arr.findIndex(p => p.pattern_type === patternObj.pattern_type)
    if (existingIdx >= 0) {
      const existing    = arr[existingIdx]
      const mergedCount = Math.max(existing.observed_count ?? 0, patternObj.observed_count ?? 0)
      const mergedConf  = +(Math.min(0.95, 0.30 + mergedCount * 0.03).toFixed(3))
      arr[existingIdx] = {
        ...existing,
        description:    patternObj.description,  // latest description (freshest hour list)
        observed_count: mergedCount,
        confidence:     mergedConf,
        last_updated:   now(),
      }
      patterns[type] = arr
      patterns._meta.last_updated = now()
      atomicWrite(PATTERNS_FILE, patterns)
      if (type === 'forming' && arr[existingIdx].confidence >= 0.75) {
        return updatePattern(type, arr[existingIdx].id, {})  // trigger promotion check
      }
      return patterns
    }
  }

  let id
  if (type === 'confirmed')     id = `p${arr.length + 1}`
  else if (type === 'forming')  id = `f${arr.length + 1}`
  else                          id = `c${arr.length + 1}`

  const entry = {
    id,
    observed_count: patternObj.observed_count ?? 0,
    first_seen: patternObj.first_seen ?? now(),
    ...patternObj,
  }
  arr.push(entry)
  patterns[type] = arr
  patterns._meta.total_observations = (patterns._meta.total_observations ?? 0) + 1
  patterns._meta.last_updated = now()

  atomicWrite(PATTERNS_FILE, patterns)
  return patterns
}

export function updatePattern(type, id, updates) {
  const patterns = readPatterns()
  if (!patterns) return null

  const arr = patterns[type] ?? []
  const idx = arr.findIndex(p => p.id === id)
  if (idx === -1) return null

  Object.assign(arr[idx], updates)

  if (type === 'forming' && arr[idx].confidence >= 0.75) {
    const promoted = { ...arr[idx] }
    patterns.forming = patterns.forming.filter(p => p.id !== id)
    const confirmedArr = patterns.confirmed ?? []
    promoted.id = `p${Date.now().toString(36)}`   // monotonic — length-based ids collided after array shrink (audit)
    promoted.promoted_from = id
    promoted.promoted_at = now()
    confirmedArr.push(promoted)
    patterns.confirmed = confirmedArr
    console.log(`[memoryManager] pattern ${id} promoted to confirmed as ${promoted.id}`)
  }

  patterns._meta.last_updated = now()
  atomicWrite(PATTERNS_FILE, patterns)
  return patterns
}

export function addRevealedPriority(obs) {
  const patterns = readPatterns()
  if (!patterns) return null

  patterns.revealed_priorities.observations.push({
    ...obs,
    date: obs.date ?? now(),
  })
  patterns.revealed_priorities.last_updated = now()
  patterns._meta.last_updated = now()

  atomicWrite(PATTERNS_FILE, patterns)
  return patterns
}

// ── People ────────────────────────────────────────────────────────────────────

function readPeopleFile() {
  try { return JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8')) }
  catch { return {} }
}

export function readPerson(key) {
  return readPeopleFile()[key] ?? null
}

export function writePerson(key, data) {
  if (!data._meta) data._meta = {}
  data._meta.last_updated = now()
  const all = readPeopleFile()
  all[key] = data
  atomicWrite(PEOPLE_FILE, all)
}

export function updatePersonTrust(key, delta, reason) {
  const person = readPerson(key)
  if (!person) return null

  const current = person.dynamic?.trust_level ?? 0
  const newValue = Math.min(1, Math.max(0, current + delta))

  if (!person.dynamic) person.dynamic = {}
  person.dynamic.trust_level = newValue
  if (!Array.isArray(person.dynamic.trust_history)) person.dynamic.trust_history = []
  person.dynamic.trust_history.push({ date: now(), delta, reason, new_value: newValue })

  writePerson(key, person)
  return newValue
}

export function addRecommendation(personKey, rec) {
  const person = readPerson(personKey)
  if (!person) return null

  if (!person.recommendations) person.recommendations = { given: [], follow_rate: null, pattern: null }
  person.recommendations.given.push({
    followed: null,
    ignored_count: 0,
    ...rec,
  })

  writePerson(personKey, person)
  return person
}

export function markRecommendation(personKey, recIndex, followed) {
  const person = readPerson(personKey)
  if (!person) return null

  const rec = person.recommendations?.given?.[recIndex]
  if (!rec) return null

  rec.followed = followed
  if (!followed) rec.ignored_count = (rec.ignored_count ?? 0) + 1

  const given = person.recommendations.given
  const totalFollowed = given.filter(r => r.followed === true).length
  const totalDecided  = given.filter(r => r.followed !== null).length
  person.recommendations.follow_rate = totalDecided > 0 ? totalFollowed / totalDecided : null

  const totalIgnored = given.reduce((n, r) => n + (r.ignored_count ?? 0), 0)
  if (totalIgnored >= 2) {
    addPattern('forming', {
      pattern: `recommendations from ${personKey} consistently not followed`,
      confidence: 0.60,
      source: 'observed',
      person: personKey,
    })
  }

  writePerson(personKey, person)
  return person
}

export function getAllPeople() {
  return Object.values(readPeopleFile())
}

// ── observationToMemory ───────────────────────────────────────────────────────

export function observationToMemory(observation) {
  const { type, data, timestamp, confidence } = observation
  const updates = []

  try {
    if (type === 'music_playing') {
      const artist = (data.artist ?? '').toLowerCase().trim()
      if (!artist) return updates

      const core = readCore()
      if (!core) return updates
      if (!core.emotional.music_mood_map) core.emotional.music_mood_map = {}

      if (!core.emotional.music_mood_map[artist]) {
        core.emotional.music_mood_map[artist] = {
          state: null, confidence: 0, observed_count: 1, last_seen: timestamp ?? now(),
        }
      } else {
        core.emotional.music_mood_map[artist].observed_count += 1
        core.emotional.music_mood_map[artist].last_seen = timestamp ?? now()
      }

      core._meta.update_count = (core._meta.update_count ?? 0) + 1
      core._meta.last_updated = now()
      atomicWrite(CORE_FILE, core)
      updates.push(`music_mood_map updated: ${artist}`)
    }

    else if (type === 'work_session_ended') {
      const duration_min = data.duration_minutes ?? 0
      const app  = data.app ?? ''
      const hour = data.hour ?? null

      const core = readCore()
      if (!core) return updates
      const rhythm = core.work.rhythm

      rhythm.avg_session_minutes.observed_count = (rhythm.avg_session_minutes.observed_count ?? 0) + 1
      const n = rhythm.avg_session_minutes.observed_count
      const prev = rhythm.avg_session_minutes.value ?? duration_min
      rhythm.avg_session_minutes.value = Math.round((prev * (n - 1) + duration_min) / n)
      rhythm.avg_session_minutes.confidence = Math.min(0.95, 0.30 + n * 0.02)

      if (hour != null) {
        if (!Array.isArray(rhythm.peak_hours.value)) rhythm.peak_hours.value = []
        rhythm.peak_hours.value.push(hour)
        if (rhythm.peak_hours.value.length > 50) rhythm.peak_hours.value.shift()
        rhythm.peak_hours.observed_count = (rhythm.peak_hours.observed_count ?? 0) + 1
      }

      if (!Array.isArray(core.work.productive_apps.value)) core.work.productive_apps.value = []
      if (app && !core.work.productive_apps.value.includes(app)) {
        core.work.productive_apps.value.push(app)
        core.work.productive_apps.observed_count = (core.work.productive_apps.observed_count ?? 0) + 1
      }

      core._meta.update_count = (core._meta.update_count ?? 0) + 1
      core._meta.last_updated = now()
      atomicWrite(CORE_FILE, core)
      updates.push(`work_session recorded: ${app} ${duration_min}min`)
    }

    else if (type === 'app_switched') {
      const app          = data.app ?? ''
      const duration_min = data.duration_min ?? 0

      if (duration_min >= 20) {
        const core = readCore()
        if (!core) return updates
        const ds = core.mind.focus.deep_state
        if (!ds.signals.includes(app)) {
          ds.signals.push(app)
          ds.observed_count = (ds.observed_count ?? 0) + 1
          ds.confidence = Math.min(0.95, 0.30 + ds.observed_count * 0.03)
          core._meta.update_count = (core._meta.update_count ?? 0) + 1
          core._meta.last_updated = now()
          atomicWrite(CORE_FILE, core)
          updates.push(`deep_state signal added: ${app}`)
        }
      }
    }

    else if (type === 'stress_signal') {
      const signal = data.signal ?? ''
      if (!signal) return updates

      const core = readCore()
      if (!core) return updates
      const ss = core.emotional.stress_signals
      if (!ss.observed.includes(signal)) ss.observed.push(signal)
      ss.observed_count = (ss.observed_count ?? 0) + 1
      if (ss.observed_count >= 3) ss.confidence = Math.min(0.95, (ss.confidence ?? 0) + 0.05)

      core._meta.update_count = (core._meta.update_count ?? 0) + 1
      core._meta.last_updated = now()
      atomicWrite(CORE_FILE, core)
      updates.push(`stress_signal recorded: ${signal}`)
    }

    else if (type === 'instinct_validated') {
      const core = readCore()
      if (!core) return updates
      const ia = core.mind.instinct_accuracy
      ia.observed_count = (ia.observed_count ?? 0) + 1
      ia.last_confirmed = now()
      const n = ia.observed_count
      if (n === 5 || n === 10 || n === 20) ia.confidence = Math.min(0.95, (ia.confidence ?? 0) + 0.02)

      core._meta.update_count = (core._meta.update_count ?? 0) + 1
      core._meta.last_updated = now()
      atomicWrite(CORE_FILE, core)
      updates.push(`instinct_accuracy confirmed (n=${n})`)
    }

    else if (type === 'recommendation_given') {
      addRecommendation(data.personKey, data.rec)
      updates.push(`recommendation recorded for ${data.personKey}`)
    }

    else if (type === 'recommendation_outcome') {
      markRecommendation(data.personKey, data.recIndex, data.followed)
      updates.push(`recommendation outcome recorded for ${data.personKey}[${data.recIndex}]`)
    }

  } catch (err) {
    console.warn('[memoryManager] observationToMemory error:', err.message)
  }

  return updates
}

// ── decayStaleFacts ───────────────────────────────────────────────────────────

export function decayStaleFacts() {
  const core = readCore()
  if (!core) return []
  const decayed = []
  const nowTs = Date.now()

  function walk(obj, pathParts) {
    if (!obj || typeof obj !== 'object') return
    if ('last_confirmed' in obj && obj.last_confirmed && 'confidence' in obj) {
      const days = (nowTs - new Date(obj.last_confirmed).getTime()) / 86400000
      const fullPath = pathParts.join('.')
      if (days > 90) {
        obj.confidence = Math.max(0, (obj.confidence ?? 0) - 0.05)
        if (obj.confidence < 0.40) obj.stale = true
        decayed.push(fullPath)
      } else if (days > 30) {
        obj.confidence = Math.max(0, (obj.confidence ?? 0) - 0.02)
        if (obj.confidence < 0.40) obj.stale = true
        decayed.push(fullPath)
      }
      return
    }
    for (const [key, val] of Object.entries(obj)) {
      if (key === '_meta') continue
      if (val && typeof val === 'object') walk(val, [...pathParts, key])
    }
  }

  walk(core, [])

  if (decayed.length > 0) {
    core._meta.update_count = (core._meta.update_count ?? 0) + 1
    core._meta.last_updated = now()
    atomicWrite(CORE_FILE, core)
  }

  return decayed
}
