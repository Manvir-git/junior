// Persists already-ingested offline event IDs so re-flush never double-counts.
// Append-only JSONL — each line is a JSON-encoded id string.
// In-memory Set is the hot path; file is the crash-safe backing store.

import { readFileSync, appendFileSync, writeFileSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import { FILES } from '../constants.js'

const FILE    = FILES.MUSIC_EVENT_IDS
const MAX_IDS = 20_000   // beyond this, compact to last 20k

let _ids = null   // null = not yet loaded

function load() {
  if (_ids) return
  _ids = new Set()
  try {
    const lines = readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean)
    for (const line of lines) {
      try { _ids.add(JSON.parse(line)) } catch {}
    }
  } catch {}
}

export function hasIngested(id) {
  load()
  return _ids.has(id)
}

export function markIngested(id) {
  load()
  if (_ids.has(id)) return
  _ids.add(id)
  try {
    mkdirSync(dirname(FILE), { recursive: true })
    appendFileSync(FILE, JSON.stringify(id) + '\n')
  } catch {}
  if (_ids.size > MAX_IDS) compact()
}

function compact() {
  const arr = [..._ids].slice(-MAX_IDS)
  _ids = new Set(arr)
  try { writeFileSync(FILE, arr.map(id => JSON.stringify(id)).join('\n') + '\n') } catch {}
}
