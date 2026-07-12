/**
 * Event-driven proactive decisions.
 * No timers. Every function here is called by an existing event that already fires:
 *
 *   onSystemStateUpdate()  ← called by systemObserver.readSystemState() after every state read
 *   onIphonePing()         ← called by webhook POST /health when iPhone sends a ping
 *   onLocationEvent()      ← called by webhook POST /context when location changes
 *   onBrowserActive()      ← called by activitySynthesizer when browser becomes focused
 */

import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { deliver } from '../utils/deliver.js'
import { handleBadNetwork, getIface, measureLatency } from '../features/wifi/wifiProactive.js'

const JUNIOR_DIR  = path.join(homedir(), '.junior')
const STATE_FILE  = path.join(JUNIOR_DIR, 'proactive_hooks_state.json')
const CONFIG_FILE = path.join(JUNIOR_DIR, 'config.json')

// cooldowns in ms — per alert key
const COOLDOWNS = {
  mac_critical:     20 * 60 * 1000,   // 20 min — critical, allow more frequently
  mac_low:          90 * 60 * 1000,   // 90 min
  iphone_low:       60 * 60 * 1000,   // 1 hr
  device_low:       60 * 60 * 1000,   // 1 hr (watch, airpods)
  going_out_charge: 60 * 60 * 1000,   // 1 hr
  going_out_pending: 2 * 60 * 60 * 1000, // 2 hr — pending commitments/missed calls on the way out
  coding_music:     3 * 60 * 60 * 1000,  // 3 hr — focus-mix offer at coding session start
  network_switched: 20 * 60 * 1000,   // 20 min between switches
  network_no_alt:   30 * 60 * 1000,   // 30 min — no alternatives found
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}
function writeState(s) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)) } catch {}
}
function canFire(state, key) {
  const last = state[key]
  return !last || Date.now() - last > (COOLDOWNS[key] ?? 60 * 60 * 1000)
}
function markFired(state, key) {
  state[key] = Date.now()
}

function getConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) } catch { return {} }
}

// ── Network helpers — delegated to features/wifi/wifiProactive.js ─────────────

// ── Calendar helpers ──────────────────────────────────────────────────────────

function getUpcomingEvents(withinHours = 2) {
  try {
    const script = `tell application "Calendar"
  set cutoff to (current date) + ${withinHours * 3600}
  set result to {}
  repeat with c in calendars
    set evs to events of c whose start date >= (current date) and start date <= cutoff
    repeat with e in evs
      set result to result & {(summary of e) & "|" & ((start date of e) as string)}
    end repeat
  end repeat
  return result
end tell`
    const out = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`,
      { encoding: 'utf8', timeout: 8000, stdio: 'pipe' }).trim()
    if (!out) return []
    return out.split(', ').map(e => {
      const [title, date] = e.split('|')
      return { title: title?.trim(), minsAway: Math.round((new Date(date) - Date.now()) / 60000) }
    }).filter(e => e.title && e.minsAway >= 0)
  } catch { return [] }
}

// ── Public hooks ──────────────────────────────────────────────────────────────

// Called by systemObserver.readSystemState() after it reads battery/wifi.
// `prev` = last known state, `curr` = freshly read state.
export async function onSystemStateUpdate(prev, curr) {
  if (!curr) return
  const state = readState()

  // ── Mac battery threshold crossings ──────────────────────────────────────
  const pct      = curr.batteryLevel != null ? Math.round(curr.batteryLevel * 100) : null
  const charging = curr.charging

  if (pct != null && !charging) {
    // Cooldown is persisted BEFORE delivering: deliver() used to kill this whole process
    // (server.js import → security-gate exit(1)) before markFired ever ran, so every pm2
    // restart re-fired the same alert — 82 "battery at 18%" messages. Marking first means a
    // crash mid-delivery costs one missed alert, never a spam loop.
    // Crossed below 10% → critical
    if (pct <= 10 && (prev?.batteryLevel == null || Math.round(prev.batteryLevel * 100) > 10) && canFire(state, 'mac_critical')) {
      markFired(state, 'mac_critical')
      writeState(state)
      const raw = execSync('pmset -g batt', { encoding: 'utf8', timeout: 2000 })
      const timeLeft = raw.match(/(\d+:\d+) remaining/)
      const note = timeLeft ? ` (${timeLeft[1]} left)` : ''
      await deliver(`Mac battery critical: ${pct}%${note}. Plug in now.`, { topic: 'battery', title: 'Battery' })
    }
    // Crossed below 25% → low (check calendar context)
    else if (pct <= 25 && (prev?.batteryLevel == null || Math.round(prev.batteryLevel * 100) > 25) && canFire(state, 'mac_low')) {
      markFired(state, 'mac_low')
      writeState(state)
      const events = getUpcomingEvents(2)
      if (events.length) {
        const ev = events[0]
        await deliver(
          `Mac at ${pct}% and you have "${ev.title}" in ${ev.minsAway} min. Charge or grab your power bank.`,
          { topic: 'battery', title: 'Battery' }
        )
      } else {
        await deliver(`Mac battery at ${pct}%. Consider plugging in.`, { topic: 'battery', title: 'Battery' })
      }
    }
  }

  // ── WiFi dropped → try to reconnect automatically ────────────────────────
  const hadWifi  = prev?.wifiNetwork
  const hasWifi  = curr?.wifiNetwork
  if (hadWifi && !hasWifi && canFire(state, 'network_switched')) {
    console.log('[proactiveHooks] WiFi dropped — scanning for alternatives')
    await handleBadNetwork('WiFi disconnected', null, state)
  }
}

// Called by webhook /health when iPhone sends a sensor ping.
// `ping` = { battery: { level: 0.89, charging: false }, location: {...}, health: {...}, ts: ... }
export async function onIphonePing(ping) {
  if (!ping?.battery) return
  const pct      = Math.round(ping.battery.level * 100)
  const charging = !!ping.battery.charging
  if (charging) return  // already charging — no alert

  const state = readState()
  const place = ping.location?.area || ping.location?.place || null

  if (pct <= 20 && canFire(state, 'iphone_low')) {
    const config    = getConfig()
    const isAtHome  = place && config.homeLocation
      ? place.toLowerCase().includes(config.homeLocation.toLowerCase())
      : true  // assume home if no config

    const events = getUpcomingEvents(2)
    let msg = `iPhone at ${pct}%.`
    if (!isAtHome && events.length) {
      msg += ` You're out and have "${events[0].title}" in ${events[0].minsAway} min — charge when you can.`
    } else if (!isAtHome) {
      msg += ` You're away from home — find a charger.`
    } else {
      msg += ` Plug in your iPhone.`
    }

    await deliver(msg, { topic: 'battery', title: 'Battery' })
    markFired(state, 'iphone_low')
    writeState(state)
    console.log(`[proactiveHooks] iPhone battery alert: ${pct}% (${place ?? 'unknown place'})`)
  }
}

// Called by webhook /context when iPhone sends a location event.
// `event` = { event: 'location', value: 'Banga', metadata: { lat, lon, place } }
export async function onLocationEvent(event) {
  const config   = getConfig()
  const homeWifi = config.homeWifi
  const place    = event.value || event.metadata?.place || event.metadata?.area || ''

  // Detect "leaving home": place is not home AND was previously at home
  const state    = readState()
  const wasHome  = state.lastKnownPlace === 'home'
  const isHome   = homeWifi
    ? false  // can't tell from location alone — we'll use wifi state
    : place.toLowerCase().includes('home')

  // Update known place
  if (place) {
    const newPlace = isHome ? 'home' : place
    if (state.lastKnownPlace !== newPlace) {
      state.lastKnownPlace = newPlace
      writeState(state)
    }
  }

  // Leaving-home battery check
  let goingOutOn = true
  try { const { getControl } = await import('../config/controls.js'); goingOutOn = getControl('proactive.goingOut') && getControl('proactive.all') } catch {}
  if (goingOutOn && wasHome && !isHome && canFire(state, 'going_out_charge')) {
    // Get all batteries
    const macRaw = execSync('pmset -g batt', { encoding: 'utf8', timeout: 2000 })
    const macPct = parseInt(macRaw.match(/(\d+)%/)?.[1] ?? '100')
    const macCharging = macRaw.includes('AC Power') || /\bcharging\b/.test(macRaw)

    // Read last iPhone battery from state
    const iphonePct = state.lastIphonePct

    const low = []
    if (!macCharging && macPct < 60) low.push(`Mac ${macPct}%`)
    if (iphonePct != null && iphonePct < 40) low.push(`iPhone ${iphonePct}%`)

    if (low.length) {
      const events = getUpcomingEvents(4)
      const eventNote = events.length ? ` and you have "${events[0].title}" in ${events[0].minsAway} min` : ''
      await deliver(
        `You're heading out${eventNote} with low battery: ${low.join(', ')}. Charge or take your power bank.`,
        { topic: 'battery', title: 'Battery' }
      )
      markFired(state, 'going_out_charge')
      writeState(state)
    }
  }

  // Leaving home: anything pending he should carry out the door — commitments due in
  // the next 4h + calls he missed and never returned. One line, 2h cooldown.
  if (goingOutOn && wasHome && !isHome && canFire(state, 'going_out_pending')) {
    try {
      const bits = []
      const { getOpenCommitments } = await import('../memory/commitmentTracker.js')
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
      for (const c of getOpenCommitments(3)) {
        if (c.dueDate !== today || !c.dueTime) continue
        const mins = (new Date(`${c.dueDate}T${c.dueTime}:00+05:30`) - Date.now()) / 60000
        if (mins > 0 && mins < 240) bits.push(`${c.what} at ${c.dueTime}`)
      }
      try {
        const lines = fs.readFileSync(path.join(JUNIOR_DIR, 'call_log.jsonl'), 'utf8').trim().split('\n').slice(-40)
        const cutoff = Date.now() - 3 * 3600_000
        const missed = lines.map(l => { try { return JSON.parse(l) } catch { return null } })
          .filter(c => c && !c.answered && c.direction === 'incoming' && new Date(c.ts).getTime() > cutoff)
        if (missed.length) bits.push(`missed call${missed.length > 1 ? 's' : ''} from ${[...new Set(missed.map(c => c.name || c.number))].slice(0, 2).join(', ')}`)
      } catch {}
      if (bits.length) {
        await deliver(`Heading out — before you go: ${bits.join(' · ')}.`, { topic: 'reminder', title: 'Junior' })
        markFired(state, 'going_out_pending')
        writeState(state)
      }
    } catch (e) { console.warn('[proactiveHooks] going-out-pending error:', e.message) }
  }

  // Leaving home: weather heads-up — the data always sat in world_state (temp/desc/UV) but was
  // never connected to the door. Umbrella for rain, water for heat, sun note for high UV.
  // One line, 2h cooldown (canFire), topic 'weather heads-up' rides the validated lane: no
  // value-bar lottery, but dedup/fatigue still stop it repeating.
  if (goingOutOn && wasHome && !isHome && canFire(state, 'going_out_weather')) {
    try {
      const ws = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'world_state.json'), 'utf8'))
      const w = ws.weather || {}
      const ageMin = w.asOf ? (Date.now() - new Date(w.asOf).getTime()) / 60000 : Infinity
      if (ageMin < 120) {   // only speak from fresh weather — never guess
        const tips = []
        const desc = String(w.weatherDesc || '').toLowerCase()
        if (/rain|drizzle|shower|thunder|storm/.test(desc)) tips.push('take an umbrella')
        if (w.temp_C != null && w.temp_C >= 32) tips.push(`it's ${Math.round(w.temp_C)}°C — carry water`)
        if (w.uvIndex != null && w.uvIndex >= 8 && !tips.length) tips.push(`UV is ${Math.round(w.uvIndex)} — harsh sun out there`)
        if (tips.length) {
          await deliver(`Heading out — ${tips.join(', ')}.${w.weatherDesc ? ` (${w.weatherDesc})` : ''}`,
            { topic: 'weather heads-up', title: 'Junior · weather' })
          markFired(state, 'going_out_weather')
          writeState(state)
        }
      }
    } catch (e) { console.warn('[proactiveHooks] going-out-weather error:', e.message) }
  }
}

// Called by events.js when a coding session STARTS after a real break (>45 min without
// a coding app in front). If nothing is playing, offer the focus mix — his pattern is
// music-under-code (111 of 138 plays on Jul 3 were while coding). Acts, doesn't nag:
// it's an offer with a concrete action, 3h cooldown.
export async function onCodingStart() {
  try { const { getControl } = await import('../config/controls.js'); if (!getControl('proactive.codingMusic') || !getControl('proactive.all')) return } catch {}
  const state = readState()
  const now = Date.now()
  const gapOk = !state.lastCodingSeen || now - state.lastCodingSeen > 45 * 60 * 1000
  state.lastCodingSeen = now
  writeState(state)
  if (!gapOk || !canFire(state, 'coding_music')) return
  try {
    const cs = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'current_state.json'), 'utf8'))
    if (cs?.music?.playing) return   // already has sound on — nothing to offer
    const hour = parseInt(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', timeZone: 'Asia/Kolkata' }))
    if (hour < 8) return             // no music offers at dawn
    await deliver(`Coding session starting — want the focus mix on the 13? Just say "play focus songs".`,
      { topic: 'music', title: 'Junior' })
    markFired(state, 'coding_music')
    writeState(state)
  } catch {}
}

// Called by activitySynthesizer when browser becomes the active window.
// Only checks network if there's actual activity worth caring about.
export async function onBrowserActive(url) {
  const state = readState()
  if (!canFire(state, 'network_switched')) return  // switched recently, don't check again

  // Quick non-blocking latency check
  const latency = measureLatency()
  const noInternet = latency === Infinity
  const slow = latency > 500

  if (!noInternet && !slow) return

  const iface = getIface()
  let currentSSID = null
  try {
    const out = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
    currentSSID = out.replace(/^Current AirPort Network:\s*/i, '').trim()
    if (currentSSID.toLowerCase().includes('not associated')) currentSSID = null
  } catch {}

  const reason = noInternet ? 'No internet while browsing' : `Slow network while browsing (${Math.round(latency)}ms)`
  console.log(`[proactiveHooks] ${reason}${url ? ` on ${url.slice(0, 60)}` : ''}`)
  await handleBadNetwork(reason, currentSSID, state)
}

// Utility: let webhook store last iPhone battery so onLocationEvent can use it
export function updateIphoneBatteryCache(level) {
  const state = readState()
  state.lastIphonePct = Math.round(level * 100)
  writeState(state)
}
