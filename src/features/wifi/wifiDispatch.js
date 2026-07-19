const WIFI_TOOLS = ['getWifiNetwork', 'scanWifiNetworks', 'switchWifiNetwork', 'toggleWifi']

export function resolveWifi(userMessage, lastTool = null, ctx = {}) {
  const msg = userMessage.trim().toLowerCase().replace(/[.!?,;/\\]+$/, '')

  // Context-aware fast-path: last action was a wifi tool
  if (lastTool && WIFI_TOOLS.includes(lastTool)) {
    // Password follow-up: user replying with the password after "Need the password for X"
    if (ctx.pendingWifiSSID) {
      if (!/^(cancel|no|never mind|forget it|nope|nahi|chod|chodo)$/.test(msg) && msg.length >= 2)
        return { tool: 'switchWifiNetwork', args: { ssid: ctx.pendingWifiSSID, password: userMessage.trim() } }
    }
    // Scan/refresh follow-up
    if (/^(scan|list|refresh|show|again|rescan|networks|show again|kya hai)$/.test(msg))
      return { tool: 'scanWifiNetworks', args: {} }
    // Connect/switch follow-up — run on original to preserve casing; longer patterns first
    const origMsgRaw = userMessage.trim().replace(/[.!?,;]+$/, '')
    const switchM = origMsgRaw.match(/^(?:connect\s+to|switch\s+to|connect\s+with|join)\s+(.+)$/i)
      || origMsgRaw.match(/^(?:connect|switch)\s+(.+)$/i)
    if (switchM) {
      // Strip a leading "wifi/network to " (the greedy "switch (.+)" captured "wifi to SSID" for
      // "switch wifi to SSID") and a trailing "wifi" — leaving just the SSID.
      const ssid = switchM[1].trim()
        .replace(/^(?:wi-?fi|wi\.fi|network|hotspot)\s+to\s+/i, '')
        .replace(/\s+(?:wifi|wi-fi|network|hotspot)$/i, '')
      return { tool: 'switchWifiNetwork', args: { ssid } }
    }
  }

  // WiFi status (en + hindi/punjabi)
  if (/^(wifi|what wifi|wifi status|what.?s my wifi|which wifi|wifi network|my wifi|check wifi|am i connected|internet|internet connected|what network|which network|connected to wifi|wifi connected|internet connection|what wifi am i on|which wifi am i on|wifi pe hun|wifi te (aan|haan)|kaun ?se? wifi( pe| te)?( hun| aan| haan)?|kehd[ae] wifi( te| pe)?( aan| haan| hun)?|konsa wifi)$/.test(msg))
    return { tool: 'getWifiNetwork', args: {} }

  // WiFi scan — unambiguous (user explicitly asked to list networks)
  if (/^(scan wifi|wifi scan|show wifi|list wifi|wifi networks|available wifi|nearby wifi|show networks|what networks|available networks|networks nearby|wifi list|scan networks|show available wifi|show available networks|nearby networks)$/.test(msg))
    return { tool: 'scanWifiNetworks', args: {} }

  // WiFi toggle — unambiguous (en + hindi/punjabi)
  if (/^(wifi on|turn on wifi|enable wifi|wifi enable|wifi chalao|start wifi|wifi start|wifi (laga|chalu|on) ?kar ?(o|do|de)?|wifi laga ?(o|do|de)?)$/.test(msg))
    return { tool: 'toggleWifi', args: { enabled: true } }
  if (/^(wifi off|turn off wifi|disable wifi|wifi disable|wifi band|wifi stop|wifi (band|off|hatao|stop) ?kar ?(o|do|de)?|wifi band ?(o|do|de)?|wifi hatao)$/.test(msg))
    return { tool: 'toggleWifi', args: { enabled: false } }

  // WiFi connect — unambiguous when wifi/network/hotspot keyword present
  // Run on original userMessage to preserve SSID casing
  const origMsg = userMessage.trim().replace(/[.!?,;]+$/, '')
  const wifiConnectM = origMsg.match(/^(?:connect\s+to|switch\s+to|join|use)\s+(.+?)\s+(?:wifi|wi-fi|wi\.fi|network|hotspot)[.!?]*$/i)
    || origMsg.match(/^(?:connect|switch)\s+to\s+(?:wifi|wi-fi|network)\s+(.+)$/i)
    // "switch/change wifi to X" — the natural phrasing Manvir uses (wifi word BEFORE the target).
    || origMsg.match(/^(?:force\s+)?(?:switch|change|connect|set)\s+(?:the\s+|my\s+)?(?:wifi|wi-fi|network)\s+to\s+(.+)$/i)
  if (wifiConnectM) return { tool: 'switchWifiNetwork', args: { ssid: wifiConnectM[1].trim() } }

  // Bare connect — "connect to JioFiber" / "JioFiber se connect karo" / "JioFiber naal connect kar".
  // No wifi keyword, so only fire when the name is short (≤2 words, SSID-like) and clearly NOT a
  // bluetooth device — otherwise leave it to the BT resolver / LLM.
  const BT_WORDS = /\b(airpods?|headphones?|earbuds?|buds|speaker|soundbar|watch|keyboard|mouse|bluetooth|bt|controller)\b/i
  const bareM = origMsg.match(/^connect\s+(?:to\s+)?(.+)$/i)
    || origMsg.match(/^(.+?)\s+(?:se|naal|nal)\s+connect\s+kar(?:o|do|de)?(?:\s+(?:do|de))?$/i)
  if (bareM) {
    const name = bareM[1].trim().replace(/\s+(?:wifi|wi-fi|network|hotspot)$/i, '')
    if (name && name.split(/\s+/).length <= 2 && !BT_WORDS.test(name))
      return { tool: 'switchWifiNetwork', args: { ssid: name } }
  }

  return null
}
