// Global setup mode — the single source of truth for the X-ears / 13-music split, synced to both
// phones. "isolated" (default): each device independent (its mic yields to its own music). "linked":
// one device is the EARS (mic), another is the MUSIC output — "play music" from the ears routes to
// the music device so it plays full-quality there while the ears keep listening.
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const DIR  = join(homedir(), '.junior')
const FILE = join(DIR, 'setup_mode.json')
const DEFAULTS = { linkedMode: false, musicDevice: 'iphone_13', micDevice: 'iphone_x' }

let _cache = null, _cacheAt = 0

export function getSetupMode() {
  if (_cache && Date.now() - _cacheAt < 3000) return _cache   // tiny cache — this is read on the hot path
  try { _cache = { ...DEFAULTS, ...JSON.parse(readFileSync(FILE, 'utf8')) } }
  catch { _cache = { ...DEFAULTS } }
  _cacheAt = Date.now()
  return _cache
}

export function setSetupMode(patch = {}) {
  const next = { ...getSetupMode(), ...patch }
  try { mkdirSync(DIR, { recursive: true }); writeFileSync(FILE, JSON.stringify(next, null, 2)) } catch {}
  _cache = next; _cacheAt = Date.now()
  return next
}
