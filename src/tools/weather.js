// ── SINGLE SOURCE OF TRUTH for weather ────────────────────────────────────────
// The card and the spoken/written answer used to each do their OWN open-meteo fetch,
// with a DIFFERENT default location (spoken → profile city, card → GPS) and a DIFFERENT
// day index for rain (spoken → today, card → tomorrow). Result: the card and what Junior
// said disagreed on temp AND rain. Now everything routes through getWeather():
//   • ONE fetch, cached ~6 min per location, so temp/feels/humidity/wind can't drift.
//   • ONE location rule: current GPS by default; a named city ONLY when explicitly asked.
//   • days[0] === TODAY (not sliced away), plus rainTodayPct, so "today's rain" is one number.
import os from 'os'
import path from 'path'
import fss from 'fs'

const HOME = os.homedir()
const STATE = path.join(HOME, '.junior', 'current_state.json')

// weather_code → human label (capitalized) + SF Symbol, shared by card + spoken paths.
export const WMO = {
  0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
  66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
  80: 'Showers', 81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm', 99: 'Thunderstorm',
}
export const wmoIcon = (c, night = false) =>
  c === 0 ? (night ? 'moon.stars.fill' : 'sun.max.fill')
  : c <= 2 ? (night ? 'cloud.moon.fill' : 'cloud.sun.fill') : c === 3 ? 'cloud.fill' : c <= 48 ? 'cloud.fog.fill'
  : c <= 65 ? 'cloud.rain.fill' : c <= 67 ? 'cloud.sleet.fill' : c <= 77 ? 'cloud.snow.fill'
  : c <= 82 ? 'cloud.heavyrain.fill' : c <= 86 ? 'cloud.snow.fill' : 'cloud.bolt.rain.fill'

// Pull an EXPLICIT city out of the message. Returns '' when the user didn't name one —
// in which case we use their real GPS location (matches what the phone / Apple Weather show).
function explicitCity(query) {
  const m = String(query || '').toLowerCase().match(
    /\b(?:weather|temperature|forecast|mausam|how (?:hot|cold)|raining|will it rain)\b(?:\s+(?:in|for|at|of))?\s+([a-z][a-z\s]{2,30}?)\s*(?:right now|today|tonight|tomorrow|now|abhi|outside|here)?\s*\??$/i)
  let city = (m?.[1] || '').trim()
    .replace(/\b(the|city|in|of|for|at|right|now|today|tonight|tomorrow|currently|abhi|kaisa|kaisi|hai|kya|outside|here)\b/g, ' ')
    .replace(/\s+/g, ' ').trim()
  return city
}

async function geocode(city) {
  try {
    const geo = await (await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`,
      { signal: AbortSignal.timeout(6000) })).json()
    const g = geo?.results?.[0]
    if (g) return { lat: g.latitude, lon: g.longitude, place: g.name }
  } catch {}
  return null
}

function gpsLocation() {
  try {
    const st = JSON.parse(fss.readFileSync(STATE, 'utf8'))
    if (st.location?.lat != null) {
      return { lat: st.location.lat, lon: st.location.lon,
        place: st.location.area || st.location.district || st.location.city || 'Your location' }
    }
  } catch {}
  return null
}

// Resolve where "the weather" means. Rule (per Manvir): current location by default;
// a named city ONLY when explicitly in the message. profile city is the last resort.
export async function resolveWeatherLocation(query = '') {
  const city = explicitCity(query)
  if (city) { const g = await geocode(city); if (g) return { ...g, explicit: true } }
  const gps = gpsLocation()
  if (gps) return { ...gps, explicit: false }
  try {
    const { ownerCity } = await import('../profile.js')
    const c = ownerCity()
    if (c) { const g = await geocode(c); if (g) return { ...g, explicit: false } }
  } catch {}
  return null
}

let _cache = { key: '', at: 0, data: null }

// The one fetcher. Returns a normalized object (or null). days[0] === today.
export async function getWeather(query = '') {
  const loc = await resolveWeatherLocation(query)
  if (!loc) return null
  const key = `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)}`
  if (_cache.data && _cache.key === key && Date.now() - _cache.at < 6 * 60 * 1000) {
    // reuse the exact numbers we last fetched — only refresh the human place label
    return { ..._cache.data, place: loc.place || _cache.data.place }
  }
  try {
    const wx = await (await fetch(
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code` +
      `&timezone=auto&forecast_days=7`,
      { signal: AbortSignal.timeout(8000) })).json()
    const c = wx?.current, dly = wx?.daily
    if (!c) return null
    const days = (dly?.time || []).map((t, i) => {
      const dd = new Date(t + 'T00:00')
      return {
        day: dd.toLocaleDateString('en-US', { weekday: 'short' }),
        dayDate: dd.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        min: Math.round(dly.temperature_2m_min[i]), max: Math.round(dly.temperature_2m_max[i]),
        rainPct: dly.precipitation_probability_max?.[i] ?? null,
        condition: WMO[dly.weather_code?.[i]] || '',
        icon: wmoIcon(dly.weather_code?.[i] ?? 0),
      }
    })
    const hour = new Date().getHours(), night = hour < 6 || hour >= 19
    const data = {
      place: loc.place, explicit: loc.explicit, lat: loc.lat, lon: loc.lon,
      tempC: Math.round(c.temperature_2m), feelsC: Math.round(c.apparent_temperature),
      code: c.weather_code, condition: WMO[c.weather_code] || '',
      icon: wmoIcon(c.weather_code, night), night,
      humidity: c.relative_humidity_2m, windKmh: Math.round(c.wind_speed_10m),
      rainTodayPct: dly?.precipitation_probability_max?.[0] ?? null,
      todayMin: days[0]?.min ?? null, todayMax: days[0]?.max ?? null,
      days,                       // index 0 === TODAY
      fetchedAt: Date.now(),
    }
    _cache = { key, at: Date.now(), data }
    return data
  } catch { return null }
}

// Canonical spoken/written sentence — used by the weather gate so the words match the card.
export function spokenWeather(w) {
  if (!w) return ''
  const cond = (w.condition || '').toLowerCase()
  const label = w.place && w.place !== 'Your location' ? w.place + ': ' : ''
  let s = `${label}${w.tempC}°C (feels ${w.feelsC}°C)${cond ? ', ' + cond : ''}, humidity ${w.humidity}%, wind ${w.windKmh} km/h.`
  if (w.todayMin != null && w.todayMax != null) s += ` Today ${w.todayMin}–${w.todayMax}°C`
  if (w.rainTodayPct != null) s += `${w.todayMin != null ? ',' : ' —'} rain chance ${w.rainTodayPct}%`
  return s.trim().replace(/,\s*$/, '') + (s.endsWith('.') ? '' : '.')
}
