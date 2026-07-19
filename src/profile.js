// profile.js — the ONE source of truth for "who owns this Junior".
//
// Sellability need: nothing personal should be hardcoded or buried in .env (which needs a file
// edit + restart to change). This reads ~/.junior/profile.json first (what the setup wizard
// writes), falls back to the legacy USER_* env vars (so Manvir's current install keeps working
// untouched), then to safe neutral defaults. Every place that said `|| 'Manvir'` or hardcoded a
// city now reads from here — so a fresh install is genuinely the new user's, not Manvir's.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const FILE = join(homedir(), '.junior', 'profile.json')

const DEFAULTS = {
  name: '',            // display name ("" → Junior just says "you"/"hey")
  email: '',           // primary email
  phone: '',           // for OTP-first logins
  city: '',            // default location for weather/local ("" → ask, don't guess)
  timezone: 'Asia/Kolkata',
  country: '',         // ISO-2 (IN/US/GB…) — drives platform intelligence; '' → derived from timezone
  regNumber: '',       // college/reg id (India-specific, optional)
  pronouns: '',        // "he/him" | "she/her" | "they/them" — "" → NEVER guess from the name; use "you"
}

let _cache = null, _cacheAt = 0
function readFile_() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} }
}

// file → env (legacy) → default. Cached 5s so hot paths don't stat the disk every call.
export function getProfile() {
  if (_cache && Date.now() - _cacheAt < 5000) return _cache
  const f = readFile_()
  const p = {
    name:     f.name     ?? process.env.USER_FULL_NAME     ?? DEFAULTS.name,
    email:    f.email    ?? process.env.USER_EMAIL_PERSONAL ?? DEFAULTS.email,
    phone:    f.phone    ?? process.env.USER_PHONE          ?? DEFAULTS.phone,
    city:     f.city     ?? process.env.USER_CITY           ?? DEFAULTS.city,
    timezone: f.timezone ?? process.env.USER_TIMEZONE       ?? DEFAULTS.timezone,
    country:  f.country  ?? DEFAULTS.country,
    regNumber:f.regNumber?? process.env.USER_REG_NUMBER     ?? DEFAULTS.regNumber,
    pronouns: f.pronouns ?? DEFAULTS.pronouns,
  }
  _cache = p; _cacheAt = Date.now()
  return p
}
export const ownerPronouns = () => getProfile().pronouns

// Convenience getters. NO hardcoded person anywhere — Junior is a product; identity comes from
// ~/.junior/profile.json (setup wizard) or env. Pre-setup, address generically.
export const ownerName  = () => getProfile().name || process.env.USER_FULL_NAME || 'the user'
export const ownerEmail = () => getProfile().email
export const ownerCity  = () => getProfile().city

export function setProfile(patch = {}) {
  const cur = readFile_()
  const allowed = ['name', 'email', 'phone', 'city', 'timezone', 'country', 'regNumber', 'pronouns']
  const next = { ...cur }
  for (const k of allowed) if (patch[k] !== undefined) next[k] = String(patch[k]).trim()
  try {
    if (!fs.existsSync(join(homedir(), '.junior'))) fs.mkdirSync(join(homedir(), '.junior'), { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(next, null, 2))
  } catch (e) { return { ok: false, error: e.message } }
  _cache = null
  return { ok: true, profile: getProfile() }
}

export function isProfileSet() {
  const p = getProfile()
  return !!(p.name && p.email)
}
