// geo.js — universal reverse geocoding. The phone sends only `locality` (the nearest TOWN, which can be
// many km from the user's actual village), and never the PLACE TYPE. This resolves precise coords → the
// real place name + whether it's a village / town / city, for ANY user — so Junior LEARNS where someone
// lives and what that place is really like (conveniences, safety) instead of anything being hardcoded.
//
// Uses OpenStreetMap Nominatim (free). Results are cached hard (by rounded coords) — a place's name and
// type don't change. Writes ~/.junior/place_context.json which the prompt reads synchronously.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const J = path.join(homedir(), '.junior')
const CACHE = path.join(J, 'geo_cache.json')
const PLACE_CTX = path.join(J, 'place_context.json')

function loadCache() { try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')) } catch { return {} } }
function saveCache(c) { try { fs.writeFileSync(CACHE, JSON.stringify(c)) } catch {} }

// Nominatim's address gives the granular name AND the OSM place class → we can tell village from city.
function classifyPlace(addr = {}, extratags = {}) {
  // Prefer the finest populated-place name available.
  const name = addr.village || addr.hamlet || addr.town || addr.suburb || addr.city_district
    || addr.city || addr.municipality || addr.county || null
  let type = 'area'
  if (addr.village || addr.hamlet) type = 'village'
  else if (addr.town) type = 'town'
  else if (addr.city || addr.city_district) type = 'city'
  else if (addr.suburb || addr.neighbourhood) type = 'city'   // suburbs imply an urban area
  return { name, type, district: addr.county || addr.state_district || null, state: addr.state || null, country: addr.country || null }
}

// Reverse geocode one coordinate → {name, type, district, state, country}. Cached by ~1km grid.
export async function reverseGeocode(lat, lon) {
  if (lat == null || lon == null) return null
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`
  const cache = loadCache()
  if (cache[key]) return cache[key]
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json&zoom=14&addressdetails=1`
    const r = await fetch(url, { headers: { 'User-Agent': 'Junior-Assistant/1.0 (personal use)' }, signal: AbortSignal.timeout(8000) })
    const j = await r.json()
    const out = classifyPlace(j.address || {}, j.extratags || {})
    if (out.name) { cache[key] = out; saveCache(cache) }
    return out
  } catch { return null }
}

// Resolve the user's CURRENT place (accurate name + type) and persist it for the prompt to read sync.
// Falls back to home coords when there's no fresh live location. Returns the resolved context or null.
export async function refreshPlaceContext() {
  let lat, lon, source = 'live'
  try {
    const ws = JSON.parse(fs.readFileSync(path.join(J, 'world_state.json'), 'utf8'))
    if (ws?.location?.lat != null) { lat = ws.location.lat; lon = ws.location.lon }
  } catch {}
  if (lat == null) {
    try { const h = JSON.parse(fs.readFileSync(path.join(J, 'home_coords.json'), 'utf8')); lat = h.lat; lon = h.lon; source = 'home' } catch {}
  }
  if (lat == null) return null
  const geo = await reverseGeocode(lat, lon)
  if (!geo?.name) return null
  const ctx = { ...geo, source, lat, lon, at: new Date().toISOString() }
  try { fs.writeFileSync(PLACE_CTX, JSON.stringify(ctx)) } catch {}
  return ctx
}

// Sync read for the prompt. Returns {name, type, ...} or null.
export function getPlaceContext() {
  try { return JSON.parse(fs.readFileSync(PLACE_CTX, 'utf8')) } catch { return null }
}
