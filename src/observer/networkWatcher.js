/**
 * Network watcher — monitors internet quality, auto-switches to best available
 * network when latency is high or connection drops.
 *
 * Flow: ping → bad? → scanWifiNetworks → pick best saved → notify → switch → verify
 */

import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { deliver } from '../utils/deliver.js'

const JUNIOR_DIR   = path.join(homedir(), '.junior')
const COOLDOWN_FILE = path.join(JUNIOR_DIR, 'network_watcher_state.json')

// How long to wait before switching again (ms)
const SWITCH_COOLDOWN_MS = 30 * 60 * 1000  // 30 min
const CHECK_INTERVAL_MS  = 3 * 60 * 1000   // 3 min
const LATENCY_BAD_MS     = 500             // >500ms avg = bad
const PING_HOSTS         = ['8.8.8.8', '1.1.1.1']
const PING_COUNT         = 3

function readState() {
  try { return JSON.parse(fs.readFileSync(COOLDOWN_FILE, 'utf8')) } catch { return {} }
}

function writeState(s) {
  try { fs.writeFileSync(COOLDOWN_FILE, JSON.stringify(s, null, 2)) } catch {}
}

function getIface() {
  try {
    return execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`,
      { encoding: 'utf8', shell: true }).trim() || 'en0'
  } catch { return 'en0' }
}

function getCurrentSSID(iface) {
  try {
    const out = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
    const ssid = out.replace(/^Current AirPort Network:\s*/i, '').trim()
    return ssid.toLowerCase().includes('not associated') ? null : ssid
  } catch { return null }
}

// Returns avg latency in ms, or Infinity if no response
function measureLatency() {
  for (const host of PING_HOSTS) {
    try {
      const out = execSync(`ping -c ${PING_COUNT} -t 5 ${host}`, { encoding: 'utf8', timeout: 8000 })
      const m = out.match(/min\/avg\/max[^=]+=\s*[\d.]+\/([\d.]+)\/[\d.]+/)
      if (m) return parseFloat(m[1])
    } catch {}
  }
  return Infinity
}

// Returns {ssid, rssi, band}[] sorted by signal strength, or []
function scanNetworks(iface) {
  const swiftCode = `
import CoreWLAN
let client = CWWiFiClient.shared()
guard let iface = client.interface() else { exit(1) }
do {
  let networks = try iface.scanForNetworks(withSSID: nil)
  let sorted = networks.sorted { $0.rssiValue > $1.rssiValue }
  for n in sorted.prefix(20) {
    guard let ssid = n.ssid, !ssid.isEmpty else { continue }
    let chan = n.wlanChannel?.channelNumber ?? 0
    let is5 = (n.wlanChannel?.channelBand == .band5GHz) || (chan > 14)
    print("\\(ssid)\\t\\(n.rssiValue)\\t\\(is5 ? "5GHz" : "2.4GHz")")
  }
} catch {}
`.trim()
  try {
    const out = execSync(`swift -e '${swiftCode.replace(/'/g, "'\\''")}'`,
      { encoding: 'utf8', shell: true, timeout: 15000 })
    return out.trim().split('\n')
      .filter(l => l.includes('\t'))
      .map(l => { const [ssid, rssi, band] = l.split('\t'); return { ssid: ssid.trim(), rssi: parseInt(rssi), band: band.trim() } })
      .filter(n => n.ssid && !isNaN(n.rssi))
  } catch { return [] }
}

// Get saved (known-password) networks
function getSavedNetworks(iface) {
  try {
    const out = execSync(`/usr/sbin/networksetup -listpreferredwirelessnetworks ${iface}`, { encoding: 'utf8' })
    return out.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('Preferred networks'))
  } catch { return [] }
}

// Try to join a network, returns true on success
function joinNetwork(iface, ssid) {
  try {
    const cmd = `/usr/sbin/networksetup -setairportnetwork ${iface} "${ssid.replace(/"/g, '\\"')}"`
    const out = execSync(cmd, { encoding: 'utf8', timeout: 20000 }).trim()
    if (out.toLowerCase().includes('failed') || out.includes('-3900')) return false
    // verify connection
    execSync('sleep 3', { shell: true })
    const ip = execSync(`/sbin/ifconfig ${iface} | grep 'inet ' | awk '{print $2}'`,
      { encoding: 'utf8', shell: true }).trim()
    return !!(ip && ip !== '127.0.0.1')
  } catch { return false }
}

async function check() {
  const state  = readState()
  const now    = Date.now()

  // respect cooldown
  if (state.lastSwitch && now - state.lastSwitch < SWITCH_COOLDOWN_MS) return

  const latency = measureLatency()
  const noInternet = latency === Infinity
  const slowNetwork = latency > LATENCY_BAD_MS

  if (!noInternet && !slowNetwork) return  // all good

  const iface      = getIface()
  const currentSSID = getCurrentSSID(iface)

  const reason = noInternet
    ? 'No internet connection detected'
    : `Network slow (${Math.round(latency)}ms latency)`

  console.log(`[networkWatcher] ${reason}${currentSSID ? ` on "${currentSSID}"` : ''}`)

  // scan nearby + intersect with saved (have passwords)
  const nearby   = scanNetworks(iface)
  const saved    = new Set(getSavedNetworks(iface).map(s => s.toLowerCase()))

  const candidates = nearby.filter(n =>
    saved.has(n.ssid.toLowerCase()) &&
    n.ssid.toLowerCase() !== (currentSSID || '').toLowerCase() &&
    n.rssi > -80  // don't switch to very weak signals
  )

  if (!candidates.length) {
    if (noInternet) {
      await deliver(`No internet. Scanned nearby networks — no saved networks in range to switch to.`, { topic: 'network' })
    }
    // slow but no alternative — stay quiet
    return
  }

  // pick best: prefer 5GHz if signal >= -70, otherwise best by RSSI
  const best = candidates.find(n => n.band === '5GHz' && n.rssi >= -70) || candidates[0]

  await deliver(
    `${reason}. Switching to "${best.ssid}" (${best.band}, signal ${best.rssi}dBm)...`,
    { topic: 'network', title: 'Network' }
  )

  const success = joinNetwork(iface, best.ssid)

  if (success) {
    writeState({ lastSwitch: now, switchedTo: best.ssid, reason })
    await deliver(`Switched to "${best.ssid}" — connected.`, { topic: 'network', title: 'Network' })
    console.log(`[networkWatcher] switched to "${best.ssid}" successfully`)
  } else {
    await deliver(`Tried switching to "${best.ssid}" but it needs a password. Connect manually or share the password.`, { topic: 'network', title: 'Network' })
    writeState({ lastSwitch: now - SWITCH_COOLDOWN_MS + 5 * 60 * 1000, switchedTo: null, reason })
  }
}

async function tick() {
  try { await check() } catch (e) {
    console.error('[networkWatcher] error:', e.message)
  }
}

tick()
setInterval(tick, CHECK_INTERVAL_MS)

console.log('[networkWatcher] started — checking every 3 min')
