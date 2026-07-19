import { execSync } from 'child_process'

export async function getWifiNetwork() {
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() || 'en0'
    // Try direct SSID first (works if Location Services granted)
    const out = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
    const ssid = out.replace(/^Current AirPort Network:\s*/i, '').trim()
    if (ssid && !ssid.toLowerCase().includes('not associated')) return ssid
    // Check if interface has an IP (i.e. actually connected)
    let ip = ''
    try { ip = execSync(`/sbin/ifconfig ${iface} | grep 'inet ' | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() } catch {}
    if (!ip || ip === '127.0.0.1') return 'Not connected'
    // macOS 15 hides the SSID from a background process (no Location Services). DON'T guess the
    // first preferred network — that was reporting a name that isn't necessarily the real one.
    // Be honest: connected, but the name is hidden by the OS.
    return `Connected (${ip}) — macOS hides the network name from apps without Location Services, so I can't read which Wi-Fi it is.`
  } catch {
    return 'Not connected'
  }
}

export async function scanWifiNetworks() {
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() || 'en0'

    // get current SSID for marking
    let current = ''
    try {
      const cur = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
      current = cur.replace(/^Current AirPort Network:\s*/i, '').trim()
      if (current.toLowerCase().includes('not associated')) current = ''
    } catch {}

    // live scan via CoreWLAN Swift — works without Location Services, returns real SSID + RSSI + band
    const swiftCode = `
import CoreWLAN
let client = CWWiFiClient.shared()
guard let iface = client.interface() else { print("NO_IFACE"); exit(1) }
do {
  let networks = try iface.scanForNetworks(withSSID: nil)
  let sorted = networks.sorted { $0.rssiValue > $1.rssiValue }
  for n in sorted.prefix(20) {
    guard let ssid = n.ssid, !ssid.isEmpty else { continue }
    let chan = n.wlanChannel?.channelNumber ?? 0
    let bandRaw = n.wlanChannel?.channelBand
    let is5 = (bandRaw == .band5GHz) || (chan > 14)
    let band = is5 ? "5GHz" : "2.4GHz"
    print("\\(ssid)\\t\\(n.rssiValue)\\t\\(band)")
  }
} catch {
  print("SCAN_ERROR: \\(error)")
}
`.trim()

    let liveNetworks = []
    try {
      const out = execSync(`swift -e '${swiftCode.replace(/'/g, "'\\''")}'`, {
        encoding: 'utf8', shell: true, timeout: 15000,
      }).trim()
      liveNetworks = out.split('\n')
        .filter(l => l.includes('\t'))
        .map(l => {
          const [ssid, rssi, band] = l.split('\t')
          return { ssid: ssid.trim(), rssi: parseInt(rssi, 10), band: band.trim() }
        })
        .filter(n => n.ssid && !isNaN(n.rssi))
    } catch (swiftErr) {
      console.log('[wifi] swift scan failed, falling back to preferred list:', swiftErr.message)
    }

    if (liveNetworks.length > 0) {
      const lines = liveNetworks.map(n => {
        const marker = n.ssid === current ? ' ← current' : ''
        const strength = n.rssi >= -60 ? 'strong' : n.rssi >= -75 ? 'good' : 'weak'
        return `${n.ssid}  [${n.band} | RSSI:${n.rssi}dBm | ${strength}]${marker}`
      })
      return `Nearby Wi-Fi networks (sorted by signal strength):\n${lines.join('\n')}\n\n5GHz = faster, shorter range. 2.4GHz = slower, longer range.`
    }

    // fallback: preferred list with name-based band hints
    const preferred = execSync(`/usr/sbin/networksetup -listpreferredwirelessnetworks ${iface}`, { encoding: 'utf8' }).trim()
    const networks = preferred.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('Preferred networks'))
    const annotated = networks.slice(0, 15).map(ssid => {
      const s = ssid.toLowerCase()
      let band = ''
      if (/5\.8g|5\.8\s*ghz/.test(s))     band = '[5.8GHz]'
      else if (/5g|5\s*ghz/.test(s))       band = '[5GHz]'
      else if (/2\.4g|2\.4\s*ghz/.test(s)) band = '[2.4GHz]'
      const marker = ssid === current ? ' ← current' : ''
      return `${ssid}${band ? '  ' + band : ''}${marker}`
    })
    return `Saved Wi-Fi networks (no live scan available):\n${annotated.join('\n')}\n\n5GHz = faster, shorter range. 2.4GHz = slower, longer range.`
  } catch (e) {
    return `Could not scan networks: ${e.message}`
  }
}

// CoreWLAN associate — the RIGHT way to switch on modern macOS. Unlike `networksetup
// -setairportnetwork` (which disconnects then fails and leaves the Mac stranded when it can't read
// the keychain), CoreWLAN's associate runs in-process, is NON-destructive on failure, and joins
// cleanly when given the password. Returns OK | NOT_IN_RANGE | NEED_PASSWORD | ERR:<msg>.
function coreWlanAssociate(ssid, password) {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const pwLine = password ? `try iface.associate(to: net, password: "${esc(password)}")` : `try iface.associate(to: net, password: nil)`
  // A single broad scan is FLAKY — it often misses a network the previous scan found (that's why the
  // card showed it in-range but the switch said "not in range"). Do a TARGETED scan for this exact
  // SSID (actively probes for it), retry a few times, and only THEN give up.
  const swift = `
import CoreWLAN
import Foundation
let c = CWWiFiClient.shared()
guard let iface = c.interface() else { print("NO_IFACE"); exit(1) }
let want = "${esc(ssid)}"
let ssidData = want.data(using: .utf8)
var net: CWNetwork? = nil
for _ in 0..<4 {
  if let targeted = try? iface.scanForNetworks(withSSID: ssidData), let m = targeted.first(where: { $0.ssid == want }) { net = m; break }
  if let broad = try? iface.scanForNetworks(withSSID: nil), let m = broad.first(where: { $0.ssid == want }) { net = m; break }
  Thread.sleep(forTimeInterval: 1.0)
}
guard let net = net else { print("NOT_IN_RANGE"); exit(0) }
do { ${pwLine}; print("OK") } catch { print("ERR:", error.localizedDescription) }
`.trim()
  try {
    return execSync(`swift -e '${swift.replace(/'/g, "'\\''")}'`, { encoding: 'utf8', shell: true, timeout: 30000 }).trim()
  } catch (e) { return 'ERR: ' + String(e.message).split('\n')[0] }
}

// REVERTED (Manvir's call): actually switching Wi-Fi from a background app on macOS is not
// reliably possible — every method (networksetup / CoreWLAN) needs the network's password or admin
// each time and DISCONNECTS the Mac when it can't get it. Rather than keep disconnecting him and
// pretending, Junior no longer attempts the switch. It stays honest, keeps the connection intact,
// and points at the one place that works (the menu bar). Wi-Fi STATUS, the network LIST, and
// on/off toggling all still work — only the (impossible-from-here) network switch is informational.
export async function switchWifiNetwork({ ssid }) {
  return `I can't switch Wi-Fi networks from here — macOS only lets you change to a secured network from the menu bar (it needs the password/admin every time, and doing it in the background just disconnects you). Click the Wi-Fi icon in your menu bar and pick "${ssid}". I can still show you what's connected and nearby, and turn Wi-Fi on/off.`
}

export async function toggleWifi({ enabled }) {
  try {
    const iface = execSync(
      "networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'",
      { encoding: 'utf8' }
    ).trim() || 'en0'
    execSync(`networksetup -setairportpower ${iface} ${enabled ? 'on' : 'off'}`, { encoding: 'utf8' })
    return `Wi-Fi ${enabled ? 'on' : 'off'}`
  } catch (err) {
    return `❌ Could not toggle Wi-Fi: ${err.message}`
  }
}
