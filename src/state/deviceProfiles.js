// Universal device model — the single source of truth for WHAT each device is, so Junior reasons about
// "the user" correctly no matter how many devices exist (Manvir: "junior should know which devices are
// with the user, the main phone, and which are portable vs stationary — home devices will have different
// functionality than portable ones").
//
//   kind = 'portable'   → travels WITH the user (a phone/tablet/watch). Its location IS the user's.
//        = 'stationary'  → a fixed home device (a HomePod-class hub, the Mac, or an old phone pinned to a
//                          room). It never moves, so it never answers "is the user home" and it gets the
//                          home-hub feature set, not the carry-with-you one.
//   primary            → the user's MAIN phone: the one device that speaks for "where the user is".
//
// Kind is INFERRED from the device id by default and can be OVERRIDDEN by the user (e.g. pin an old phone
// as a kitchen hub) — overrides persist in ~/.junior/device_profiles.json. Everything else (greeting,
// "is the user home", which controls a device shows) derives from this — nothing is hardcoded.
import fs from 'fs'
import { JUNIOR_DIR, FILES } from '../constants.js'
import { deviceLocationContext, latestUserLocationContext } from './currentState.js'

const FILE = `${JUNIOR_DIR}/device_profiles.json`

// Default kind from the id/type. Phones/tablets/watches travel with you; Mac + HomePod-class sit at home.
function inferKind(id) {
  const s = String(id).toLowerCase()
  if (/^(mac|macbook|imac|homepod|display|hub|node|kiosk|ipad_home|home_)/.test(s)) return 'stationary'
  return 'portable'   // iphone/ipad/ipod/watch/anything else → assume it moves with the user
}

function read()  { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return { devices: {}, primary: null } } }
function write(o) { try { fs.writeFileSync(FILE, JSON.stringify(o, null, 2)) } catch {} }

// ── Kind ────────────────────────────────────────────────────────────────────────
export function getDeviceKind(id) { return read().devices?.[id]?.kind || inferKind(id) }
export function isStationary(id)  { return getDeviceKind(id) === 'stationary' }
export function isPortable(id)     { return getDeviceKind(id) === 'portable' }
export function setDeviceKind(id, kind) {
  if (!['portable', 'stationary'].includes(kind)) return null
  const p = read(); p.devices = p.devices || {}
  p.devices[id] = { ...(p.devices[id] || {}), kind }
  write(p); return p.devices[id]
}

// A simulator or a dead stray must NEVER be mistaken for the user's phone. The iphone_sim13 dev build
// reports battery 0 and (when it reports GPS) San Francisco, and it frequently has the FRESHEST lastSeen
// — so the old "most-recently-active portable" sort crowned the SIMULATOR as the main phone, and
// userLocationContext then resolved to its ghost location. Exclude sim-ish ids and dead-battery strays.
// NOTE: do NOT exclude on location==null — the device map here never carries location (that lives in
// mobile_events), so the real phone shows location:null too; battery is the reliable liveness signal.
function isSimOrStray(id, d) {
  if (/sim|simulator|emulator|fake|test/i.test(String(id))) return true
  if (d?.battery && d.battery.level === 0 && !d.battery.charging) return true   // real in-use phone reports >0
  return false
}

// ── Primary (the user's main phone) ──────────────────────────────────────────────
// Explicit choice wins; otherwise the most-recently-active REAL PORTABLE device is the de-facto main phone.
export function getPrimaryDeviceId() {
  const p = read()
  if (p.primary && isPortable(p.primary) && !/sim|simulator|emulator/i.test(String(p.primary))) return p.primary
  try {
    const act = JSON.parse(fs.readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
    const devices = act?.context?.devices || {}
    const portable = Object.entries(devices)
      .filter(([id, d]) => isPortable(id) && !isSimOrStray(id, d))
      .sort((a, b) => new Date(b[1]?.lastSeen || 0) - new Date(a[1]?.lastSeen || 0))
    return portable[0]?.[0] || null
  } catch { return null }
}
export function setPrimaryDeviceId(id) { const p = read(); p.primary = id; write(p); return id }

// ── The USER's location ──────────────────────────────────────────────────────────
// Reasoned from the device that travels WITH the user (the primary portable phone) — NOT a stationary hub
// (always home) and NOT a stray/idle device (e.g. a simulator reporting Canada). This is what the greeting
// and any "is the user home?" logic should call. Returns 'home' | 'away' | 'unknown'.
export function userLocationContext() {
  const primary = getPrimaryDeviceId()
  if (primary) {
    const ctx = deviceLocationContext(primary)
    if (ctx !== 'unknown') return ctx
  }
  // The device map usually carries no location for the real phone (it lives in mobile_events), so the
  // above is 'unknown' in practice — resolve from the latest genuine location ping instead of giving up.
  return latestUserLocationContext()
}

// A device's OWN home/away — a stationary device is definitionally home; a portable one uses its coords.
export function deviceContext(id) {
  if (isStationary(id)) return 'home'
  return deviceLocationContext(id)
}

// Full snapshot for the Controls UI / debugging: every device Junior has seen + its kind, primary flag,
// and current home/away. `known` merges the activity-devices map with any profile overrides.
export function getDeviceProfiles() {
  let activity = {}
  try { activity = JSON.parse(fs.readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))?.context?.devices || {} } catch {}
  const p = read()
  const ids = new Set([...Object.keys(activity), ...Object.keys(p.devices || {})])
  const primary = getPrimaryDeviceId()
  return [...ids].map(id => ({
    id,
    kind: getDeviceKind(id),
    kindInferred: !p.devices?.[id]?.kind,       // true = using the default, false = user-set
    primary: id === primary,
    context: deviceContext(id),                 // 'home' | 'away' | 'unknown'
    lastSeen: activity[id]?.lastSeen || null,
  }))
}
