import { execSync } from 'child_process'

export async function toggleBluetooth({ enabled }) {
  try {
    execSync(`blueutil --power ${enabled ? '1' : '0'}`, { encoding: 'utf8', timeout: 5000 })
    return `Bluetooth ${enabled ? 'on' : 'off'}`
  } catch {
    return `❌ Install blueutil first: brew install blueutil`
  }
}

function _btAddressByName(name) {
  // resolve a device name to its blueutil address (case-insensitive fuzzy match)
  const paired = execSync('blueutil --paired 2>/dev/null', { encoding: 'utf8', shell: true })
  for (const line of paired.split('\n')) {
    const addrMatch = line.match(/address:\s*([\w-]+)/)
    const nameMatch = line.match(/name:\s*"([^"]+)"/)
    if (addrMatch && nameMatch && nameMatch[1].toLowerCase().includes(name.toLowerCase())) {
      return addrMatch[1]
    }
  }
  return null
}

export async function connectBluetoothDevice({ name, steal = true }) {
  const addr = _btAddressByName(name)
  if (!addr) return `No paired device found matching "${name}". Run scanBluetoothDevices to see what's paired.`

  const isConnected = () => {
    try {
      const out = execSync('blueutil --connected 2>/dev/null', { encoding: 'utf8', shell: true })
      return new RegExp(`address:\\s*${addr}`, 'i').test(out)
    } catch { return false }
  }

  // Fast path: try direct connect first (works if device is free or already prefers us)
  try {
    execSync(`blueutil --connect ${addr}`, { encoding: 'utf8', timeout: 8000 })
    await new Promise(r => setTimeout(r, 1200))
    if (isConnected()) return `Connected to ${name}`
  } catch {}

  if (!steal) return `❌ Could not connect to ${name} — it may be connected to another device`

  // Steal path: BT off/on cycle makes Mac's stack re-announce itself immediately on restart.
  // Many speakers/headphones will accept the fresh connection request over the existing keepalive.
  try {
    execSync('blueutil --power 0', { encoding: 'utf8', timeout: 3000 })
    await new Promise(r => setTimeout(r, 800))
    execSync('blueutil --power 1', { encoding: 'utf8', timeout: 3000 })
    await new Promise(r => setTimeout(r, 1500))  // wait for BT stack to come up

    // Aggressively connect: try up to 4 times with short gaps
    for (let i = 0; i < 4; i++) {
      try { execSync(`blueutil --connect ${addr}`, { encoding: 'utf8', timeout: 5000 }) } catch {}
      await new Promise(r => setTimeout(r, 800))
      if (isConnected()) return `Connected to ${name} (stole from other device)`
    }
    return `❌ Could not steal ${name} — the other device is holding the connection. Try turning off BT on the other device manually.`
  } catch (e) {
    return `❌ Steal failed: ${e.message.split('\n')[0]}`
  }
}

export async function disconnectBluetoothDevice({ name }) {
  try {
    const addr = _btAddressByName(name)
    if (!addr) return `No paired device found matching "${name}"`
    execSync(`blueutil --disconnect ${addr}`, { encoding: 'utf8', timeout: 5000 })
    return `Disconnected from ${name}`
  } catch (e) {
    return `❌ Disconnect failed: ${e.message.split('\n')[0]}`
  }
}

export async function scanBluetoothDevices() {
  try {
    const raw = execSync('system_profiler SPBluetoothDataType', { encoding: 'utf8', timeout: 8000 })
    const lines = raw.split('\n')
    const devices = []
    let section = null
    let current = null

    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === 'Connected:') { section = 'connected'; continue }
      if (trimmed === 'Not Connected:') { section = 'notconnected'; continue }
      if (trimmed === 'Bluetooth Controller:') { section = null; continue }

      // Device name line (indented with 3 levels = 10 spaces, ends with colon)
      if (section && /^\s{10}[^\s].*:$/.test(line) && !trimmed.startsWith('Address') && !trimmed.startsWith('RSSI') && !trimmed.startsWith('Vendor') && !trimmed.startsWith('Product') && !trimmed.startsWith('Firmware') && !trimmed.startsWith('Minor') && !trimmed.startsWith('Serial') && !trimmed.startsWith('Case')) {
        if (current) devices.push(current)
        current = { name: trimmed.slice(0, -1), connected: section === 'connected', rssi: null }
      } else if (current && trimmed.startsWith('RSSI:')) {
        current.rssi = parseInt(trimmed.replace('RSSI:', '').trim())
      }
    }
    if (current) devices.push(current)

    if (!devices.length) return 'No paired Bluetooth devices found'

    const connected = devices.filter(d => d.connected)
    const nearby = devices.filter(d => !d.connected && d.rssi !== null).sort((a, b) => b.rssi - a.rssi)
    const away = devices.filter(d => !d.connected && d.rssi === null)

    const parts = []
    if (connected.length) parts.push(`Connected: ${connected.map(d => d.name).join(', ')}`)
    if (nearby.length) parts.push(`Nearby (not connected): ${nearby.map(d => `${d.name} (${d.rssi}dBm)`).join(', ')}`)
    if (away.length) parts.push(`Paired but out of range: ${away.map(d => d.name).join(', ')}`)
    return parts.join('\n')
  } catch (e) {
    return `❌ Bluetooth scan failed: ${e.message.split('\n')[0]}`
  }
}
