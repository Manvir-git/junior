const BT_TOOLS = ['scanBluetoothDevices', 'connectBluetoothDevice', 'disconnectBluetoothDevice', 'toggleBluetooth']

export function resolveBluetooth(userMessage, lastTool = null, ctx = {}) {
  const msg = userMessage.trim().toLowerCase().replace(/[.!?,;/\\]+$/, '')

  // Context-aware fast-path: last action was a bluetooth tool
  if (lastTool && BT_TOOLS.includes(lastTool)) {
    const connectM = msg.match(/^(?:connect|connect\s+to|connect\s+with|pair|pair\s+with|jod|connect\s+karo?)\s+(.+)$/)
    if (connectM) return { tool: 'connectBluetoothDevice', args: { name: connectM[1].trim() } }
    const disconnM = msg.match(/^(?:disconnect|unpair|disconnect\s+from|tod|disconnect\s+karo?)\s+(.+)$/)
    if (disconnM) return { tool: 'disconnectBluetoothDevice', args: { name: disconnM[1].trim() } }
    if (/^(scan|list|devices|nearby|show devices|kya hai)$/.test(msg))
      return { tool: 'scanBluetoothDevices', args: {} }
  }

  const origMsg = userMessage.trim().replace(/[.!?,;]+$/, '')

  // BT toggle on/off (en + hindi/punjabi) — was missing entirely.
  if (/^(bluetooth on|turn on bluetooth|enable bluetooth|bt on|turn on bt|bluetooth (chalu|on|start|laga) ?kar ?(o|do|de)?|bluetooth (chalu|laga) ?(o|do|de)?)$/.test(msg))
    return { tool: 'toggleBluetooth', args: { enabled: true } }
  if (/^(bluetooth off|turn off bluetooth|disable bluetooth|bt off|turn off bt|bluetooth (band|off|stop) ?kar ?(o|do|de)?|bluetooth (band|hatao) ?(o|do|de)?)$/.test(msg))
    return { tool: 'toggleBluetooth', args: { enabled: false } }

  // Connect/disconnect by DEVICE NAME — airpods/headphones/earbuds/speaker/watch are unambiguously
  // bluetooth (this is what made "connect my airpods" mis-route to music). en prefix + hi/pa suffix.
  const _btDev = 'airpods?|air ?pods|headphones?|head ?phones|earphones?|earbuds?|ear ?buds|buds|speakers?|headset|boat|jbl|marshall|sony|watch|band'
  const btDevPre = origMsg.match(new RegExp(`^(?:connect|pair)(?:\\s+(?:to|with|my))?\\s+(.*\\b(?:${_btDev})\\b.*)$`, 'i'))
  if (btDevPre) return { tool: 'connectBluetoothDevice', args: { name: btDevPre[1].trim() } }
  const btDevSuf = origMsg.match(new RegExp(`^(.*\\b(?:${_btDev})\\b.*?)\\s+(?:nu |naal |se )?connect\\s+kar`, 'i'))
  if (btDevSuf) return { tool: 'connectBluetoothDevice', args: { name: btDevSuf[1].trim() } }
  const btDevDis = origMsg.match(new RegExp(`^(?:disconnect|unpair)(?:\\s+(?:from|my))?\\s+(.*\\b(?:${_btDev})\\b.*)$`, 'i'))
  if (btDevDis) return { tool: 'disconnectBluetoothDevice', args: { name: btDevDis[1].trim() } }

  // BT scan — unambiguous, always BT
  if (/^(bt devices|bluetooth devices|scan bluetooth|scan bt|bt scan|list bluetooth|show bluetooth|nearby bluetooth|bt nearby|bluetooth nearby|bluetooth list)$/.test(msg))
    return { tool: 'scanBluetoothDevices', args: {} }

  // Explicit "bt connect/disconnect" — user said "bt" so it's unambiguous
  const btExplicitConnect = msg.match(/^bt\s+(?:connect|pair)\s+(.+)$/)
  if (btExplicitConnect) return { tool: 'connectBluetoothDevice', args: { name: btExplicitConnect[1].trim() } }
  const btExplicitDisconnect = msg.match(/^bt\s+(?:disconnect|unpair)\s+(.+)$/)
  if (btExplicitDisconnect) return { tool: 'disconnectBluetoothDevice', args: { name: btExplicitDisconnect[1].trim() } }

  return null
}
