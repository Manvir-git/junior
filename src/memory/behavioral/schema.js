import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'

const JUNIOR_DIR   = path.join(homedir(), '.junior')
const IDENTITY_DIR = path.join(JUNIOR_DIR, 'memory', 'identity')
const CORE_FILE    = path.join(JUNIOR_DIR, 'memory', 'core.json')  // canonical rich core
const PEOPLE_FILE  = path.join(IDENTITY_DIR, 'people.json')
const MODEL_FILE   = path.join(JUNIOR_DIR, 'memory', 'behavioral_model.json')

export function loadIdentity() {
  const core   = JSON.parse(fs.readFileSync(CORE_FILE, 'utf8'))
  const people = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'))
  return { ...core, people: people.people }
}

export function loadBehavioralModel() {
  try { return JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8')) } catch { return null }
}

export function saveBehavioralModel(model) {
  model.lastUpdated = new Date().toISOString()
  fs.writeFileSync(MODEL_FILE, JSON.stringify(model, null, 2))
}

export function getPersonById(id) {
  try {
    const { people } = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'))
    return people.find(p => p.id === id) ?? null
  } catch { return null }
}

export function updateField(model, dotPath, value) {
  const keys = dotPath.split('.')
  let cur = model
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null) cur[keys[i]] = {}
    cur = cur[keys[i]]
  }
  cur[keys[keys.length - 1]] = value
  return model
}

export function appendDailyLog(model, entry) {
  if (!Array.isArray(model.dailyLog)) model.dailyLog = []
  model.dailyLog.push({ ...entry, date: entry.date ?? new Date().toISOString().split('T')[0] })
  if (model.dailyLog.length > 30) model.dailyLog = model.dailyLog.slice(-30)
  return model
}

// Identity fields in core.json that learned memory can never overwrite.
// Maps: learned category → Set of top-level keys protected by identity.
const IDENTITY_PROTECTED = {
  personal: new Set(['age', 'name', 'location', 'stage', 'goals', 'values', 'workStyle', 'health']),
}

// Returns the flat set of protected keys for a given category.
export function getProtectedKeys(category) {
  return IDENTITY_PROTECTED[category] ?? new Set()
}

// Strips or annotates any learned context entries that conflict with identity fields.
// Rule: identity always wins — if learned memory has a key that identity owns, remove it
// from the learned context so it doesn't confuse the LLM. Additive keys (not in identity) pass through.
export function mergeContextWithIdentity(identity, learnedContext) {
  if (!identity || !learnedContext) return learnedContext ?? {}
  const merged = {}
  for (const [category, data] of Object.entries(learnedContext)) {
    const protected_ = IDENTITY_PROTECTED[category]
    if (!protected_ || !data || typeof data !== 'object') {
      merged[category] = data
      continue
    }
    const filtered = {}
    for (const [key, value] of Object.entries(data)) {
      if (protected_.has(key)) {
        // Replace the learned entry with the authoritative identity value
        filtered[key] = { _identity: identity[key], _note: 'authoritative — from identity' }
      } else {
        filtered[key] = value
      }
    }
    merged[category] = filtered
  }
  return merged
}
