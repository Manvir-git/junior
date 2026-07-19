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

// userId-keyed pending maps ({ [userId]: value }). A concurrent turn from a DIFFERENT source
// (observer/relay/app all share this one file) must not wipe another source's pending draft —
// that's the "created a draft, then 'yes send it' fails" bug. Merge by userId: other sources'
// entries come from disk, the saver's own userId is authoritative (so it can also DELETE its own).
const USERID_KEYED = ['pendingEmails', 'pendingEmailList', 'activeSessions', 'pendingAttachments', 'pendingAttachmentList', 'pendingOutbound']

// opts.clearingConversation: the caller is DELIBERATELY emptying state.conversation (park / switch /
// undo in threads.js). Without this hint, a concurrent turn's disk tail could be unioned back in and
// resurrect the topic we just parked — so on an intentional clear we honour the empty write.
function saveState(state, ownerId = null, opts = {}) {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true })
  // RACE-SAFE (mirrors workingContext.saveWC): re-read disk and merge before the atomic write, so
  // two overlapping turns don't clobber each other's conversation tail or pending state.
  try {
    let disk = null
    try { disk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch {}
    if (disk && typeof disk === 'object' && Object.keys(disk).length) {
      for (const f of USERID_KEYED) {
        if (!disk[f] && !state[f]) continue
        const merged = { ...(disk[f] || {}), ...(state[f] || {}) }   // other userIds from disk, mine win
        // respect the saver DELETING its own userId's entry (don't resurrect it from disk)
        if (ownerId && state[f] && !(ownerId in state[f])) delete merged[ownerId]
        state[f] = merged
      }
      // conversation has no ids: a concurrent turn may have appended entries I don't have (and I
      // have some it doesn't). Union by role+content signature so NEITHER turn's messages are lost —
      // shared base, then the concurrent turn's additions, then mine. Bounded to the last 60.
      const dc = Array.isArray(disk.conversation) ? disk.conversation : []
      const sc = Array.isArray(state.conversation) ? state.conversation : []
      if (dc.length && sc.length) {
        const sig = m => `${m?.role}:${String(m?.content ?? '').slice(0, 80)}`
        const mineSigs = new Set(sc.map(sig))
        const diskSigs = new Set(dc.map(sig))
        const shared   = sc.filter(m => diskSigs.has(sig(m)))
        const diskOnly = dc.filter(m => !mineSigs.has(sig(m)))
        const myOnly   = sc.filter(m => !diskSigs.has(sig(m)))
        state.conversation = [...shared, ...diskOnly, ...myOnly].slice(-60)
      }
    }
  } catch (e) { console.error('[state] merge-before-save failed (writing as-is):', e.message) }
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