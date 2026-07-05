import fs from 'fs'
import { JUNIOR_DIR, FILES } from '../constants.js'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const STATE_DIR  = JUNIOR_DIR
const STATE_FILE = FILES.STATE

const DEFAULT_STATE = {
  conversation: [],
  pendingDraft: null,
  lastEmailCheck: null,
  lastFetchedResults: [],
  quietMode: false,
}

// TTLs in ms for volatile fields
const FIELD_TTLS = {
  pendingEmails:        24 * 3600000,
  pendingEmailList:      1 * 3600000,
  pendingDraft:         24 * 3600000,
  activeSessions:        2 * 3600000,
  pendingAttachments:   24 * 3600000,
  pendingAttachmentList: 24 * 3600000,
}

function loadState() {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true })
  if (!fs.existsSync(STATE_FILE)) return { ...DEFAULT_STATE }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch (e) {
    // Never silently destroy a corrupt state file — stash it so the conversation is recoverable.
    try { fs.copyFileSync(STATE_FILE, `${STATE_FILE}.corrupt`) } catch {}
    console.error('[state] state.json unreadable — starting fresh (corrupt copy saved):', e.message)
    return { ...DEFAULT_STATE }
  }
}

function saveState(state) {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true })
  // Atomic + unique-temp: a crash mid-write must never leave truncated JSON — loadState's catch
  // would silently reset to DEFAULT_STATE and wipe the conversation + all pending state.
  writeJsonAtomic(STATE_FILE, state)
}

function pruneState() {
  const state = loadState()
  const now = Date.now()
  const ts = state._fieldTs ?? {}

  // always clear ephemeral search results
  state.lastFetchedResults = []

  for (const [key, ttl] of Object.entries(FIELD_TTLS)) {
    const val = state[key]
    const isEmpty = val == null || (typeof val === 'object' && Object.keys(val).length === 0)

    if (isEmpty) {
      delete ts[key]
      continue
    }

    if (!ts[key]) {
      // first time seen populated — stamp it, prune next run if still there
      ts[key] = now
    } else if (now - ts[key] > ttl) {
      const ageH = Math.round((now - ts[key]) / 3600000)
      console.log(`[state] pruned ${key} (age: ${ageH}h, ttl: ${ttl / 3600000}h)`)
      state[key] = Array.isArray(val) ? [] : (typeof val === 'object' ? {} : null)
      delete ts[key]
    }
  }

  state._fieldTs = ts
  saveState(state)
}

export { loadState, saveState, pruneState }