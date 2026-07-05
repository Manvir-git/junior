import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { updateState, updateWeather } from '../state/currentState.js'
import { onSystemStateUpdate } from './proactiveHooks.js'

const WEATHER_CACHE = path.join(os.homedir(), '.junior', 'weather_cache.json')
let _lastSystemState = null

async function refreshWeather() {
  try {
    const existing = fs.existsSync(WEATHER_CACHE)
      ? JSON.parse(fs.readFileSync(WEATHER_CACHE, 'utf8')) : null
    if (existing && Date.now() - new Date(existing.fetchedAt).getTime() < 20 * 60000) return

    // Read lat/lon from current_state — required, skip if not available
    let lat, lon
    try {
      const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.junior', 'current_state.json'), 'utf8'))
      if (state.location?.lat && state.location?.lon) { lat = state.location.lat; lon = state.location.lon }
    } catch {}
    if (!lat || !lon) return  // no GPS coords yet, skip

    // Open-Meteo: free, no key, accurate lat/lon
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,uv_index&timezone=Asia/Kolkata&forecast_days=1`
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return
    const json = await res.json()
    const cur = json.current
    if (!cur) return

    // WMO weather code → description
    const wmoDesc = (code) => {
      if (code === 0) return 'Clear sky'
      if (code <= 3) return 'Partly cloudy'
      if (code <= 9) return 'Foggy'
      if (code <= 19) return 'Drizzle'
      if (code <= 29) return 'Rain'
      if (code <= 39) return 'Snow'
      if (code <= 49) return 'Fog'
      if (code <= 67) return 'Rain'
      if (code <= 77) return 'Snow'
      if (code <= 82) return 'Rain showers'
      if (code <= 99) return 'Thunderstorm'
      return 'Unknown'
    }

    const weather = {
      temp_C:      Math.round(cur.temperature_2m * 10) / 10,
      feelsLike_C: Math.round(cur.apparent_temperature * 10) / 10,
      weatherDesc: wmoDesc(cur.weather_code),
      humidity:    cur.relative_humidity_2m,
      uvIndex:     cur.uv_index,
      fetchedAt:   new Date().toISOString(),
    }
    fs.writeFileSync(WEATHER_CACHE, JSON.stringify(weather, null, 2))
    updateWeather(weather)
    console.log(`[system] weather refreshed: ${weather.temp_C}°C (lat=${lat.toFixed(2)},lon=${lon.toFixed(2)})`)
  } catch (e) { console.error('[system] weather error:', e.message) }
}

const CALL_APPS = [
  'FaceTime', 'Zoom', 'Google Meet', 'zoom.us',
  'Microsoft Teams', 'Webex', 'Discord', 'Phone',
]

export async function readSystemState() {
  const system = {}

  // Battery
  try {
    const out = execSync('pmset -g batt', { timeout: 2000 }).toString()
    const lvl = out.match(/(\d+)%/)
    system.batteryLevel = lvl ? parseInt(lvl[1]) / 100 : null
    system.charging = out.includes('AC Power') || /\bcharging\b/.test(out)
  } catch {}

  // WiFi + home detection
  try {
    const wifi = execSync('networksetup -getairportnetwork en0', { timeout: 2000 }).toString()
    const m = wifi.match(/Current Wi-Fi Network: (.+)/)
    system.wifiNetwork = m ? m[1].trim() : null

    const configPath = path.join(os.homedir(), '.junior', 'config.json')
    if (fs.existsSync(configPath)) {
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
        system.isHome = !!(system.wifiNetwork && system.wifiNetwork === config.homeWifi)
      } catch {}
    }
  } catch {}

  // Bluetooth + AirPods via blueutil
  try {
    execSync('which blueutil', { timeout: 1000 })
    const bt = execSync('blueutil --connected --format json', { timeout: 3000 }).toString()
    const devices = JSON.parse(bt)
    system.bluetoothDevices = devices.map(d => d.name).filter(Boolean)
    system.airpodsConnected = devices.some(d => d.name?.toLowerCase().includes('airpod'))
  } catch {
    system.bluetoothDevices = []
    system.airpodsConnected = false
  }

  // Volume
  try {
    const vol = execSync(
      'osascript -e "output volume of (get volume settings)"',
      { timeout: 2000 }
    ).toString().trim()
    system.volume = parseInt(vol) || null
  } catch {}

  // Do Not Disturb
  try {
    const dnd = execSync(
      'defaults read com.apple.notificationcenterui doNotDisturb 2>/dev/null || echo 0',
      { timeout: 2000 }
    ).toString().trim()
    system.doNotDisturb = dnd === '1'
  } catch {
    system.doNotDisturb = false
  }

  const prev = _lastSystemState
  _lastSystemState = system
  updateState('system', system)
  onSystemStateUpdate(prev, system).catch(() => {})
  return system
}

export function detectCallFromActivity(app, windowTitle) {
  const haystack = `${app ?? ''} ${windowTitle ?? ''}`.toLowerCase()
  return CALL_APPS.some(a => haystack.includes(a.toLowerCase()))
}

export async function startSystemObserver() {
  await readSystemState().catch(() => {})
  await refreshWeather().catch(() => {})
  setInterval(() => readSystemState().catch(() => {}), 5 * 60 * 1000)
  setInterval(() => refreshWeather().catch(() => {}), 30 * 60 * 1000)

  // First-run: if no config.json yet, create a skeleton and prompt via Telegram
  const configPath = path.join(os.homedir(), '.junior', 'config.json')
  if (!fs.existsSync(configPath)) {
    try {
      fs.writeFileSync(configPath, JSON.stringify({ homeWifi: null, created: new Date().toISOString() }, null, 2))

      // Read current wifi to suggest it
      const wifi = execSync('networksetup -getairportnetwork en0', { timeout: 2000 }).toString()
      const m = wifi.match(/Current Wi-Fi Network: (.+)/)
      const currentWifi = m ? m[1].trim() : null

      if (currentWifi) {
        const { STATE_FILE } = await import('../state/currentState.js').then(() => {
          return { STATE_FILE: path.join(os.homedir(), '.junior', 'state.json') }
        })
        try {
          const { deliver } = await import('../utils/deliver.js')
          await deliver(`Is "${currentWifi}" your home WiFi? Reply "yes home wifi" to save it.`, { title: 'Junior Setup' })
        } catch {}
      }
    } catch {}
  }

  console.log('[system] observer started — reading battery/wifi/bluetooth every 5min')
}
