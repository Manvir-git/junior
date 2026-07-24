/**
 * Battery watcher — monitors Mac + all connected BT devices (iPhone, Watch, AirPods).
 * Cross-references upcoming calendar events to decide urgency.
 *
 * Flow: collect all batteries → check calendar → decide action → deliver
 */

import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { deliver } from '../utils/deliver.js'

const JUNIOR_DIR         = path.join(homedir(), '.junior')
const STATE_FILE         = path.join(JUNIOR_DIR, 'battery_watcher_state.json')
const MOBILE_EVENTS_FILE = path.join(JUNIOR_DIR, 'mobile_events.jsonl')
const CHECK_INTERVAL_MS  = 15 * 60 * 1000  // 15 min

// Per-device cooldowns (ms) before the same alert fires again
const COOLDOWNS = {
  mac_critical:  30 * 60 * 1000,  // 30 min
  mac_low:       60 * 60 * 1000,  // 1 hr
  device_low:    60 * 60 * 1000,  // 1 hr
  going_out:     60 * 60 * 1000,  // 1 hr (pre-departure warn)
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}

function writeState(s) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)) } catch {}
}

const pick = arr => arr[Math.floor(Math.random() * arr.length)]

function canFire(state, key, cooldownMs) {
  const last = state[key]
  if (!last) return true
  return Date.now() - last > cooldownMs
}

// ── Mac battery ───────────────────────────────────────────────────────────────

function getMacBattery() {
  try {
    const out = execSync('pmset -g batt', { encoding: 'utf8', timeout: 3000 })
    const pct = out.match(/(\d+)%/)
    const charging = out.includes('AC Power') || /\bcharging\b/.test(out)
    const timeLeft = out.match(/(\d+:\d+) remaining/) || out.match(/(\d+:\d+) to/)
    return {
      level: pct ? parseInt(pct[1]) : null,
      charging,
      timeRemaining: timeLeft ? timeLeft[1] : null,
    }
  } catch { return null }
}

// ── iPhone battery (from Scriptable pings via mobile_events.jsonl) ───────────

function getIphoneBattery() {
  try {
    const lines = fs.readFileSync(MOBILE_EVENTS_FILE, 'utf8').trim().split('\n').filter(Boolean)
    // scan from end, find most recent sensor event with battery data from a REAL device
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 80); i--) {
      try {
        const e = JSON.parse(lines[i])
        if (e.battery?.level == null) continue
        // Skip the iOS SIMULATOR: it reports a permanent 0% and used to masquerade as the real phone.
        // Explicit flag (new events) OR the id says sim (attributed events) OR the legacy heuristic for
        // id-less events: a real in-use phone reports >0; a dead-flat 0%-not-charging reading is the sim.
        const isSim = e.simulated === true
          || /sim|simulator|emulator|fake|test/i.test(String(e.deviceId || ''))
          || (e.deviceId == null && e.battery.level === 0 && !e.battery.charging)
        if (isSim) continue
        const ageMins = (Date.now() - new Date(e.ts || 0).getTime()) / 60000
        if (ageMins > 120) return null  // stale (>2h old) — don't use
        return {
          deviceId: e.deviceId || 'iphone',
          name: "iPhone",
          level: Math.round(e.battery.level * 100),
          charging: !!e.battery.charging,
        }
      } catch {}
    }
  } catch {}
  return null
}

// ── Bluetooth device batteries ────────────────────────────────────────────────

function getBluetoothDeviceBatteries() {
  const devices = []

  // ioreg-based: works for AirPods and some devices
  try {
    const out = execSync(
      `ioreg -r -c AppleDeviceManagementHIDEventService -k BatteryPercent 2>/dev/null`,
      { encoding: 'utf8', shell: true, timeout: 5000 }
    )
    const blocks = out.split('+-o ')
    for (const block of blocks) {
      const pctMatch = block.match(/"BatteryPercent"\s*=\s*(\d+)/)
      const nameMatch = block.match(/"Product"\s*=\s*"([^"]+)"/) ||
                        block.match(/"Name"\s*=\s*"([^"]+)"/)
      if (pctMatch && nameMatch) {
        devices.push({ name: nameMatch[1], level: parseInt(pctMatch[1]), source: 'ioreg' })
      }
    }
  } catch {}

  // Apple-private notification battery info (AirPods L/R/Case via BT)
  try {
    const btOut = execSync(
      `ioreg -r -c AppleHSSBTHIDDevice 2>/dev/null`,
      { encoding: 'utf8', shell: true, timeout: 5000 }
    )
    const bBlocks = btOut.split('+-o ')
    for (const block of bBlocks) {
      const pctMatch = block.match(/"BatteryPercent"\s*=\s*(\d+)/)
      const nameMatch = block.match(/"Product"\s*=\s*"([^"]+)"/)
      if (pctMatch && nameMatch) {
        const already = devices.some(d => d.name === nameMatch[1])
        if (!already) devices.push({ name: nameMatch[1], level: parseInt(pctMatch[1]), source: 'ioreg_bt' })
      }
    }
  } catch {}

  // system_profiler JSON — catches iPhone battery when connected via BT
  try {
    const spOut = execSync(
      `system_profiler SPBluetoothDataType -json 2>/dev/null`,
      { encoding: 'utf8', shell: true, timeout: 8000 }
    )
    const sp = JSON.parse(spOut)
    const btData = sp?.SPBluetoothDataType?.[0] || {}
    // connected devices may appear under device_title or device_connected
    const connected = [
      ...(btData.device_connected || []),
      ...(Array.isArray(btData.device_title) ? btData.device_title : []),
    ]
    for (const dev of connected) {
      for (const [name, info] of Object.entries(dev)) {
        const batt = info?.device_batteryLevelMain || info?.device_batteryLevel
        if (batt !== undefined) {
          const level = typeof batt === 'string'
            ? parseInt(batt.replace('%', ''))
            : Math.round(batt * 100)
          if (!isNaN(level)) {
            const already = devices.some(d => d.name.toLowerCase().includes(name.toLowerCase().slice(0, 8)))
            if (!already) devices.push({ name, level, source: 'system_profiler' })
          }
        }
      }
    }
  } catch {}

  return devices
}

// ── Calendar: upcoming events in next N hours ─────────────────────────────────

export function getUpcomingEvents(withinHours = 3) {
  try {
    const script = `
tell application "Calendar"
  set cutoff to (current date) + ${withinHours * 3600}
  set result to {}
  repeat with c in calendars
    set evs to events of c whose start date >= (current date) and start date <= cutoff
    repeat with e in evs
      set result to result & {(summary of e) & "|" & ((start date of e) as string)}
    end repeat
  end repeat
  return result
end tell`.trim()
    const out = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`,
      { encoding: 'utf8', timeout: 8000, stdio: 'pipe' }).trim()
    if (!out) return []
    return out.split(', ').map(e => {
      const [title, date] = e.split('|')
      return { title: title?.trim(), date: date?.trim() }
    }).filter(e => e.title)
  } catch { return [] }
}

// ── Decision engine ───────────────────────────────────────────────────────────

function minutesUntilEvent(events) {
  if (!events.length) return null
  const next = events[0]
  try {
    const ms = new Date(next.date).getTime() - Date.now()
    return Math.max(0, Math.round(ms / 60000))
  } catch { return null }
}

async function check() {
  const state = readState()
  const now   = Date.now()
  const alerts = []

  const mac      = getMacBattery()
  const iphone   = getIphoneBattery()
  const btDevices = [
    ...(iphone ? [iphone] : []),
    ...getBluetoothDeviceBatteries().filter(d => !/iphone/i.test(d.name)),  // dedupe
  ]
  const events   = getUpcomingEvents(3)
  const minsToEvent = minutesUntilEvent(events)
  const goingOutSoon = minsToEvent !== null && minsToEvent <= 90

  // ── Mac battery alerts ────────────────────────────────────────────────────

  // ONCE PER DISCHARGE CYCLE, not per hour — the time-based cooldown re-nagged every hour of a
  // long unplugged session (Manvir received ~100 "consider plugging in" messages). Seeing the
  // Mac charging re-arms the alerts; until then, one "low" and one "critical" per discharge.
  const _armedBefore = `${state.mac_low_armed}|${state.mac_critical_armed}`
  // Re-arm ONLY when the battery has actually RECOVERED above the tier — NOT the instant it's plugged
  // in. Otherwise a quick plug in/out at low battery re-fires the alert every cycle (Manvir: "I plug
  // in and out quickly, it speaks again n times"). Charging up past the tier = a genuine reset.
  if (mac) {
    if (mac.level > 30) state.mac_low_armed = true        // recovered above the 25% tier
    if (mac.level > 15) state.mac_critical_armed = true   // recovered above the 10% tier
  }
  if (mac && !mac.charging) {
    if (mac.level <= 10 && state.mac_critical_armed !== false && canFire(state, 'mac_critical', COOLDOWNS.mac_critical)) {
      state.mac_critical_armed = false
      const timeNote = mac.timeRemaining ? ` (${mac.timeRemaining} left)` : ''
      alerts.push({ key: 'mac_critical', msg: pick([`Mac's down to ${mac.level}%${timeNote} — plug it in now or it'll drop.`, `Careful — Mac's at ${mac.level}%${timeNote}, get it on a charger.`]) })
    } else if (mac.level <= 25 && state.mac_low_armed !== false && canFire(state, 'mac_low', COOLDOWNS.mac_low)) {
      state.mac_low_armed = false
      if (goingOutSoon) {
        const eventName = events[0]?.title || 'upcoming event'
        alerts.push({
          key: 'going_out',
          msg: `Mac's at ${mac.level}% and you've got "${eventName}" in ${minsToEvent} min — top it up before you head out, or grab the power bank.`,
        })
      } else {
        const timeNote = mac.timeRemaining ? ` (~${mac.timeRemaining} left)` : ''
        alerts.push({ key: 'mac_low', msg: pick([`Heads up — Mac's down to ${mac.level}%${timeNote}, might want to plug in.`, `Mac's getting low, ${mac.level}%${timeNote} — worth charging soon.`]) })
      }
    }
  }

  // ── Connected BT device alerts ────────────────────────────────────────────

  for (const dev of btDevices) {
    if (dev.charging) continue  // already charging — no alert needed
    // Key per DEVICE (its id when known, else its name) so two phones don't collapse into one 'iPhone'
    // key, and so once-per-discharge arming is tracked per real device.
    const keyBase = `dev_${String(dev.deviceId || dev.name).replace(/\W+/g, '_').toLowerCase()}`
    const keyLow  = `${keyBase}_low`
    const keyArmed = `${keyBase}_armed`

    // ONCE-PER-DISCHARGE ARMING (mirrors the Mac path): disarm on fire; only re-arm when THIS device
    // recovers above 25% or starts charging. So an unchanging low/0% reading never re-nags no matter how
    // much time passes (the 60-min cooldown alone re-fired an identical "iPhone at 0%" every hour).
    if (dev.level > 25 || dev.charging) state[keyArmed] = true
    const armed = state[keyArmed] !== false

    if (dev.level <= 20 && armed && canFire(state, keyLow, COOLDOWNS.device_low)) {
      const isPhone = /iphone|phone/i.test(dev.name)
      const isWatch = /watch/i.test(dev.name)
      const isAirPods = /airpod/i.test(dev.name)

      let advice = ''
      if (isPhone) {
        advice = goingOutSoon
          ? `You're heading out in ${minsToEvent} min — charge your phone first.`
          : 'Plug in your iPhone.'
      } else if (isWatch) {
        advice = 'Put your Watch on the charger.'
      } else if (isAirPods) {
        advice = 'Put AirPods in the case to charge.'
      } else {
        advice = 'Charge it soon.'
      }

      alerts.push({ key: keyLow, disarm: keyArmed, msg: `${dev.name} at ${dev.level}%. ${advice}` })
    }
  }

  // ── Going-out battery summary (all devices below 50%) ────────────────────

  if (goingOutSoon && canFire(state, 'going_out_summary', COOLDOWNS.going_out)) {
    const lowDevices = [
      mac && !mac.charging && mac.level < 50 ? `Mac ${mac.level}%` : null,
      ...btDevices.filter(d => d.level < 50).map(d => `${d.name.split("'s").pop().trim()} ${d.level}%`),
    ].filter(Boolean)

    if (lowDevices.length >= 2) {
      const eventName = events[0]?.title || 'something'
      alerts.push({
        key: 'going_out_summary',
        msg: `You have "${eventName}" in ${minsToEvent} min. Low on: ${lowDevices.join(', ')}. Charge what you can or take the power bank.`,
      })
    }
  }

  // ── Fire alerts ───────────────────────────────────────────────────────────

  for (const alert of alerts) {
    await deliver(alert.msg, { topic: 'battery', title: 'Battery' })
    state[alert.key] = now
    if (alert.disarm) state[alert.disarm] = false   // once-per-discharge: won't re-nag until recovery
    console.log(`[batteryWatcher] alert: ${alert.msg}`)
  }

  if (alerts.length || `${state.mac_low_armed}|${state.mac_critical_armed}` !== _armedBefore) writeState(state)

  // log current state for debugging
  const deviceSummary = btDevices.map(d => `${d.name}:${d.level}%`).join(', ')
  const macSummary = mac ? `Mac:${mac.level}%${mac.charging ? '(charging)' : ''}` : 'Mac:unknown'
  console.log(`[batteryWatcher] ${macSummary}${deviceSummary ? ' | ' + deviceSummary : ''} | events in ${minsToEvent ?? 'n/a'}min`)
}

async function tick() {
  try { await check() } catch (e) {
    console.error('[batteryWatcher] error:', e.message)
  }
}

tick()
setInterval(tick, CHECK_INTERVAL_MS)

console.log('[batteryWatcher] started — checking every 15 min')
