import { readFileSync, writeFileSync, renameSync } from 'fs'
import { FILES } from '../../constants.js'

// Seed rows — services are the source of truth for routing decisions.
// Mac:     library via AppleMusic (AppleScript); catalog via Spotify (Premium confirmed).
//          YT Music exists in code but is UNTESTED on Mac — omitted until verified.
// iPhones: library + catalog both via MusicKit / SystemMusicPlayer (verified working).
const SEED = {
  mac: {
    id: 'mac',
    reachMethod: 'local',
    lastSeen: null,
    reachable: true,
    services: { library: 'applemusic', catalog: ['spotify'] },
  },
  iphone_x: {
    id: 'iphone_x',
    reachMethod: 'push',
    lastSeen: null,
    reachable: false,
    services: { library: 'applemusic', catalog: ['musickit'] },
  },
  iphone_6s: {
    id: 'iphone_6s',
    reachMethod: 'push',
    lastSeen: null,
    reachable: false,
    services: { library: 'applemusic', catalog: ['musickit'] },
  },
}

function read() {
  try {
    const raw = readFileSync(FILES.DEVICES, 'utf8')
    // Merge seed entries for any device not yet in the file (forward-compat for new seeds).
    const stored = JSON.parse(raw)
    for (const [id, row] of Object.entries(SEED)) {
      if (!stored[id]) stored[id] = { ...row }
    }
    return stored
  } catch {
    return structuredClone(SEED)
  }
}

function write(registry) {
  const tmp = FILES.DEVICES + '.tmp'
  writeFileSync(tmp, JSON.stringify(registry, null, 2))
  renameSync(tmp, FILES.DEVICES)
}

/**
 * Update a device's runtime fields (reachable, lastSeen, etc.) without
 * clobbering its service map.  Services are only set on first creation
 * (from SEED) or via an explicit services patch.
 */
export function upsertDevice(id, patch = {}) {
  const reg = read()
  const existing = reg[id] ?? structuredClone(SEED[id] ?? {
    id,
    reachMethod: 'push',
    lastSeen: null,
    reachable: false,
    // Push devices: library=null because MusicKit handles library+catalog internally.
    services: { library: null, catalog: ['musickit'] },
  })
  reg[id] = {
    ...existing,
    ...patch,
    id,
    // services only overwritten when caller explicitly provides them
    services: patch.services ?? existing.services,
  }
  write(reg)
  const { reachable, lastSeen, services } = reg[id]
  console.log(`[deviceRegistry] upsert ${id}: reachable=${reachable} lastSeen=${lastSeen} catalog=${JSON.stringify(services.catalog)}`)
  return reg[id]
}

export function getDevice(id) {
  return read()[id] ?? null
}

export function getAllDevices() {
  return read()
}

/** Seed the file if it doesn't exist yet (call once at startup). */
export function ensureRegistryExists() {
  try { readFileSync(FILES.DEVICES, 'utf8') } catch { write(structuredClone(SEED)) }
}
