// keptStore.js — persistent, revertible "kept" (explicit like) state for songs.
// Keep = strong like (Manvir's rule) and it must be a TOGGLE: tap → kept, tap again → fully
// un-kept. So kept-ness lives HERE as live state — never as synthetic play events in
// song_registry (those are irreversible history and un-keep couldn't revert them).
// Consumers: /music/keep (flip), musicStats (button state), profileBuilder (live boost).
import fs from 'fs'
import path from 'path'
import os from 'os'

const FILE = path.join(os.homedir(), '.junior', 'music_kept.json')

const norm  = s => String(s || '').trim().toLowerCase()
const keyOf = (song, artist) => `${norm(song)}::${norm(artist)}`

function readStore() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch { return {} }
}

// Atomic write (tmp + rename) so a crash mid-write never corrupts the store.
function writeStore(store) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  const tmp = `${FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2))
  fs.renameSync(tmp, FILE)
}

export function isKept(song, artist) {
  return !!readStore()[keyOf(song, artist)]
}

// Set kept state explicitly; returns the new state. Un-keep deletes the entry outright.
export function setKept(song, artist, kept, context = {}) {
  const store = readStore()
  const key = keyOf(song, artist)
  if (kept) {
    store[key] = {
      song:    String(song   || '').trim(),
      artist:  String(artist || '').trim(),
      keptAt:  new Date().toISOString(),
      context: context || {},
    }
  } else {
    delete store[key]
  }
  writeStore(store)
  return !!kept
}

export function listKept() {
  return Object.values(readStore())
}
