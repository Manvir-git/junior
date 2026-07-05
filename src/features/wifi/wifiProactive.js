import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { deliver } from '../../utils/deliver.js'

const JUNIOR_DIR  = path.join(homedir(), '.junior')
const STATE_FILE  = path.join(JUNIOR_DIR, 'proactive_hooks_state.json')

const COOLDOWNS = {
  network_switched: 20 * 60 * 1000,
  network_no_alt:   30 * 60 * 1000,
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

export function getIface() {
  try {
    return execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`,
      { encoding: 'utf8', shell: true, timeout: 3000 }).trim() || 'en0'
  } catch { return 'en0' }
}

export function measureLatency() {
  for (const host of ['8.8.8.8', '1.1.1.1']) {
    try {
      const out = execSync(`ping -c 3 -t 5 ${host}`, { encoding: 'utf8', timeout: 8000 })
      const m = out.match(/min\/avg\/max[^=]+=\s*[\d.]+\/([\d.]+)\/[\d.]+/)
      if (m) return parseFloat(m[1])
    } catch {}
  }
  return Infinity
}

export function scanNearbyNetworks(iface) {
  const swiftCode = `import CoreWLAN
let client = CWWiFiClient.shared()
guard let iface = client.interface() else { exit(1) }
do {
  let networks = try iface.scanForNetworks(withSSID: nil)
  let sorted = networks.sorted { $0.rssiValue > $1.rssiValue }
  for n in sorted.prefix(20) {
    guard let ssid = n.ssid, !ssid.isEmpty else { continue }
    let chan = n.wlanChannel?.channelNumber ?? 0
    let is5 = (n.wlanChannel?.channelBand == .band5GHz) || (chan > 14)
    print("\\(ssid)\\t\\(n.rssiValue)\\t\\(is5 ? \\"5GHz\\" : \\"2.4GHz\\")")
  }
} catch {}`
  try {
    const out = execSync(`swift -e '${swiftCode.replace(/'/g, "'\\''")}'`,
      { encoding: 'utf8', shell: true, timeout: 15000 })
    return out.trim().split('\n').filter(l => l.includes('\t')).map(l => {
      const [ssid, rssi, band] = l.split('\t')
      return { ssid: ssid.trim(), rssi: parseInt(rssi), band: band.trim() }
    }).filter(n => n.ssid && !isNaN(n.rssi))
  } catch { return [] }
}

export function getSavedNetworks(iface) {
  try {
    const out = execSync(`/usr/sbin/networksetup -listpreferredwirelessnetworks ${iface}`, { encoding: 'utf8', timeout: 3000 })
    return out.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('Preferred networks'))
  } catch { return [] }
}

export function joinNetwork(iface, ssid) {
  try {
    const out = execSync(
      `/usr/sbin/networksetup -setairportnetwork ${iface} "${ssid.replace(/"/g, '\\"')}"`,
      { encoding: 'utf8', timeout: 20000 }
    ).trim()
    if (out.includes('-3900') || out.toLowerCase().includes('failed')) return false
    execSync('sleep 3', { shell: true })
    const ip = execSync(`/sbin/ifconfig ${iface} | grep 'inet ' | awk '{print $2}'`,
      { encoding: 'utf8', shell: true }).trim()
    return !!(ip && ip !== '127.0.0.1')
  } catch { return false }
}

export async function handleBadNetwork(reason, currentSSID, state) {
  if (!canFire(state, 'network_switched')) return
  const iface    = getIface()
  const nearby   = scanNearbyNetworks(iface)
  const saved    = new Set(getSavedNetworks(iface).map(s => s.toLowerCase()))
  const candidates = nearby.filter(n =>
    saved.has(n.ssid.toLowerCase()) &&
    n.ssid.toLowerCase() !== (currentSSID || '').toLowerCase() &&
    n.rssi > -80
  )
  if (!candidates.length) {
    if (canFire(state, 'network_no_alt')) {
      await deliver(`${reason} — no better saved network nearby to switch to.`, { topic: 'network', title: 'Network' })
      markFired(state, 'network_no_alt')
      writeState(state)
    }
    return
  }
  const best = candidates.find(n => n.band === '5GHz' && n.rssi >= -70) || candidates[0]
  await deliver(`${reason}. Switching to "${best.ssid}" (${best.band}, ${best.rssi}dBm)...`, { topic: 'network', title: 'Network' })
  const ok = joinNetwork(iface, best.ssid)
  markFired(state, 'network_switched')
  if (ok) {
    await deliver(`Switched to "${best.ssid}" — connected.`, { topic: 'network', title: 'Network' })
  } else {
    await deliver(`"${best.ssid}" needs a password. Connect manually or share the password with me.`, { topic: 'network', title: 'Network' })
  }
  writeState(state)
}

// Stubs for future implementation
export async function handleNetworkLost() {}
export async function withInternet(fn) { return fn() }
