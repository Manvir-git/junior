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
    // macOS hides SSID without Location Services — use first preferred network as best guess
    try {
      const preferred = execSync(`/usr/sbin/networksetup -listpreferredwirelessnetworks ${iface}`, { encoding: 'utf8' })
      const lines = preferred.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('Preferred networks'))
      if (lines.length) return lines[0]
    } catch {}
    return `Connected (${ip})`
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

export async function switchWifiNetwork({ ssid, password }) {
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim() || 'en0'
    const cmd = password
      ? `/usr/sbin/networksetup -setairportnetwork ${iface} "${ssid.replace(/"/g, '\\"')}" "${password.replace(/"/g, '\\"')}"`
      : `/usr/sbin/networksetup -setairportnetwork ${iface} "${ssid.replace(/"/g, '\\"')}"`
    const out = execSync(cmd, { encoding: 'utf8', timeout: 15000 }).trim()
    if (out.includes('-3900') || out.toLowerCase().includes('failed to join')) return `Need the password for "${ssid}" to connect. What's the password?`
    if (out && out.toLowerCase().includes('error')) return `Could not connect to "${ssid}": ${out}`
    // verify connection (1s is enough for saved networks)
    await new Promise(r => setTimeout(r, 1000))
    try {
      const ip = execSync(`/sbin/ifconfig ${iface} | grep 'inet ' | awk '{print $2}'`, { encoding: 'utf8', shell: true }).trim()
      if (ip && ip !== '127.0.0.1') return `Connected to ${ssid} (${ip})`
    } catch {}
    return `Switched to ${ssid}`
  } catch (e) {
    const msg = e.message || ''
    if (msg.includes('-3900') || msg.includes('Failed to join')) return `Need the password for "${ssid}" to connect. What's the password?`
    if (msg.includes('Could not find network') || msg.includes('not find')) return `Network "${ssid}" not found — is it in range?`
    if (msg.includes('password') || msg.includes('auth') || msg.includes('Authentication')) return `Wrong password for "${ssid}"`
    return `Could not connect to "${ssid}": ${msg.split('\n')[0]}`
  }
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
