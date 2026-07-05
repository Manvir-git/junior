export function resolveSystem(userMessage, lastTool = null, ctx = {}) {
  const msg = userMessage.trim().toLowerCase().replace(/[.!?,;/\\]+$/, '')

  // push notifications — bypass LLM entirely
  const pushMatch = msg.match(/\b(send|give|push)\b.*(push notification|pushover|notify me on (my )?(phone|iphone))\b/i)
    || /\bsend (me )?(a )?push notification\b/i.test(msg)
  if (pushMatch) {
    const bodyMatch = userMessage.match(/saying\s+(.+)/i) || userMessage.match(/with\s+(?:message\s+)?[""']?(.+?)[""']?$/i)
    return { tool: 'sendPushNotification', args: { title: 'Junior', body: bodyMatch ? bodyMatch[1].trim() : userMessage } }
  }

  // brightness — comprehensive patterns with typo tolerance (incl hindi/punjabi roshni)
  const _bWord = 'bright(?:ness|es|nes|tness|hess|hnes|ghtnes)?|brigtness|brighess|brighness|brightnes|bri(?:ght)?|roshni|raushni|roshan'
  const _kar = '(?:\\s+(?:kar|kr)\\s*(?:o|do|de|dyo|deo)?|\\s+(?:do|de|dyo))?'   // trailing "karo/kar do/kar de/do"
  const brightNumMatch = msg.match(new RegExp(`^(?:set\\s+)?(?:screen\\s+)?(?:${_bWord})(?:\\s+(?:to|at))?\\s+(\\d+)%?$`))
  if (brightNumMatch)
    return { tool: 'setBrightness', args: { level: parseInt(brightNumMatch[1], 10) } }
  if (new RegExp(`^(?:full|max(?:imum)?|100%?)\\s+(?:${_bWord})$`).test(msg) ||
      new RegExp(`^(?:${_bWord})\\s+(?:full|max(?:imum)?|100%?)$`).test(msg) ||
      /^screen\s+(?:full|max)\s+bright/.test(msg))
    return { tool: 'setBrightness', args: { level: 100 } }
  if (new RegExp(`^(?:min(?:imum)?|low|dim|dark|0%?)\\s+(?:${_bWord})$`).test(msg) ||
      new RegExp(`^(?:${_bWord})\\s+(?:min(?:imum)?|low|dim|dark|0%?)$`).test(msg))
    return { tool: 'setBrightness', args: { level: 5 } }
  if (new RegExp(`^(?:half|medium|mid(?:dle)?|50%?)\\s+(?:${_bWord})$`).test(msg) ||
      new RegExp(`^(?:${_bWord})\\s+(?:half|medium|mid(?:dle)?|50%?)$`).test(msg))
    return { tool: 'setBrightness', args: { level: 50 } }
  if (new RegExp(`^(?:(?:${_bWord})\\s+(?:up|increase|vadha|vadhao|wadha|zyada|barha|badha|tej)|(?:increase|raise|vadha|badha|barha)\\s+(?:${_bWord})|(?:make\\s+(?:it\\s+)?|screen\\s+)?(?:brighter|more bright))${_kar}$`).test(msg))
    return { tool: 'setBrightness', args: { level: 80 } }
  if (new RegExp(`^(?:(?:${_bWord})\\s+(?:down|decrease|ghat|ghata|ghatao|kam|halki|low)|(?:decrease|lower|reduce|dim|ghat|ghata|kam)\\s+(?:${_bWord})|(?:make\\s+(?:it\\s+)?|screen\\s+)?(?:dimmer|darker|less bright))${_kar}$`).test(msg))
    return { tool: 'setBrightness', args: { level: 20 } }

  // dark/light mode (en + hindi/punjabi)
  if (/^(dark( mode)?|enable dark|turn on dark( mode)?|switch to dark|go dark|dark mode (on|enable)|dark theme|night mode|dark kar(o|de|do)?|dark mode (laga|chalu kar|on kar)(o|de|do)?)$/.test(msg))
    return { tool: 'setDarkMode', args: { enabled: true } }
  if (/^(light( mode)?|enable light|turn on light( mode)?|switch to light|go light|light mode (on|enable)|light theme|day mode|white mode|light kar(o|de|do)?|light mode (laga|chalu kar|on kar)(o|de|do)?)$/.test(msg))
    return { tool: 'setDarkMode', args: { enabled: false } }

  // do not disturb / focus mode (en + hindi/punjabi)
  if (/^(dnd( mode| on)?|do not disturb( on)?|turn on (dnd|do not disturb|focus)( mode)?|enable (dnd|focus)|focus( mode| on)?|focus kar(o|de|do)?|dnd laga(o|de|do)?|disturb (mat|na) kar(o|de|na)?|pareshan (mat|na) kar(o|de|na)?|chup kara? *de|silence kar(o|de)?)$/.test(msg))
    return { tool: 'setDoNotDisturb', args: { enabled: true } }
  if (/^(dnd off|do not disturb off|disable dnd|turn off dnd|focus off|disable focus|turn off focus|focus hatao|dnd hatao|disturb kar sakte|notifications on kar)$/.test(msg))
    return { tool: 'setDoNotDisturb', args: { enabled: false } }

  // clipboard (read) — en + hindi/punjabi. "copy X to clipboard" (setClipboard) needs the text arg,
  // so that stays on the LLM path; this is the read side only.
  if (/\bclipboard\b/.test(msg) && /\b(what|whats|what's|read|show|copied|kya|ki|dass|das|dikha|vikha|padh|paste)\b/.test(msg) ||
      /^(clipboard|read clipboard|show clipboard|my clipboard|clipboard (mein|ch|vich|vic) (kya|ki))/.test(msg))
    return { tool: 'getClipboard', args: {} }

  if (/\bbattery\b/.test(msg) && !/charge|level|percent/.test(msg.replace(/battery/,'').trim()) || /^(battery|battery status|how.s my battery|what.s my battery|check battery|battery level)$/.test(msg))
    return { tool: 'getBatteryStatus', args: {} }

  if (/^(lock( the| my)?( screen| mac| computer| laptop| phone)?|lock it|screen lock( kar ?(o|de|do)?)?|(screen|mac) (ko )?lock( kar ?(o|de|do)?)?|lock kar ?(o|de|do)?|screen band kar ?(o|de|do)?)$/.test(msg))
    return { tool: 'lockScreen', args: {} }
  if (/^(screenshot|take( a)? screenshot|grab( a)? screenshot|capture( the)? screen|screen ?shot)( le( lo| le)?| lai( le| lo)?| lelo| lalo)?$/.test(msg) ||
      /\bscreenshot\b.*\b(le|lai|lelo|lalo|le lo|lai le)\b/.test(msg))
    return { tool: 'takeScreenshot', args: { name: 'screenshot' } }

  if (/^(time|what time|what time is it|current time|what.s the time|check time|check clock|clock|time check|time now|time of the day|time of day|time f the day|kya time|kya waqt|kitna baj|kitne baje|time bata|time dass|ki time aa|ki time aa hun|ki time hogea|kina time hogea|time ki aa|time ki aa hun)$/.test(msg) ||
      /\b(check|current|what.?s|what is|bata|dass)\s*(the\s*)?(time|clock|waqt|ghanta)\b/.test(msg) ||
      /\bki\s+time\b|\btime\s+(ki|aa|hun|hogea)\b|\bkina\s+time\b/.test(msg))
    return { tool: 'getCurrentDateTime', args: {} }
  if (/^(date|what.s today|what day is it|today.s date|today|what.s the date|check date|aaj ka date|aaj kya|kya date)$/.test(msg))
    return { tool: 'getCurrentDateTime', args: {} }

  if (/^(disk|disk space|storage|free space|available space|disk usage)$/.test(msg) ||
      /\bhow much (disk|storage|free space|space (is|left|free))\b/.test(msg) ||
      /\b(disk space|free space|available space|disk usage)\b/.test(msg) && !/\b(ram|memory|mem)\b/.test(msg) ||
      /\b(kitni|kinni|kini|kitna|kinna)\b.*\b(storage|disk|jagah|space)\b/.test(msg) ||
      /\b(storage|disk|jagah)\b.*\b(bachi|bach|bachi hai|khali|free|left|baki|remaining)\b/.test(msg))
    return { tool: 'getDiskSpace', args: {} }

  // Process-level queries
  if (/\b(eating|gobbling|consuming|hogging|hog|chewing)\b.*\b(ram|memory|mem)\b/.test(msg) ||
      /\b(ram|memory)\b.*\b(eating|gobbling|consuming|hogging)\b/.test(msg) ||
      /\b(what|which|who).*(using|using up|taking|hogging|consuming|eating).*\b(ram|memory|mem)\b/.test(msg) ||
      /\b(heavy|biggest|top|most)\s*(process|app|program)/.test(msg) ||
      /\bwhat.*kill\b|\bkill.*process\b|\bwhich.*kill\b|\bprocess.*kill\b/.test(msg) ||
      /\b(kera|kehra|kehda|ki|kon|kaun|kihr)\b.*\bprocess\b|\bprocess\b.*\b(kill|band|khatam|rok)\b/.test(msg) ||
      // hindi/punjabi: "sabse zyada ram kaun le raha hai", "sabto vadh ram kaun lai reha"
      /\b(sabse zyada|sab se zyada|sabto vadh|sab ton vadh|sabton vadh|sabto vaddh)\b.*\b(ram|memory|mem)\b/.test(msg) ||
      /\b(ram|memory|mem)\b.*\b(kaun|kon|kehra|kehda|kihra)\b.*\b(le|lai|kha|use)/.test(msg))
    return { tool: 'getProcessInfo', args: {} }

  if (/^(system stats?|cpu|ram usage|memory usage|system status|how.s my mac)$/.test(msg) ||
      /\b(cpu usage|system stats?)\b/.test(msg) ||
      /\bfree\s*(mem|ram|memory|memo)\b|\b(mem|ram|memory|memo)\s*(free|left|available|remaining|used)\b/.test(msg) ||
      /\bhow much\s*(mem|ram|memory|space in ram)\b/.test(msg) ||
      /\bfree\b.*\b(left|available|remaining)\b.*\b(ram|me[mo])\b/.test(msg) ||
      /\bfree\s+\w{4,7}\s+(left|available|remaining)\b/.test(msg) && /\bram\b|me/.test(msg) ||
      /\bkini\b.*\bram\b|\bram\b.*\bkini\b|\bkitni\b.*\b(ram|memory)\b|\b(ram|memory)\b.*\bkitni\b/.test(msg) ||
      /\b(ram\s+free|free\s+ram)\b/.test(msg) ||
      /\bstat[s]?\s*(chek|check|dass|das|boli|dassi|kar|dekh|ik\s*vri|ek\s*baar|again|once)\b/.test(msg) ||
      /^stat[s]?\s*(chek|check|dass|das|boli|kar|dekh)?$/.test(msg))
    return { tool: 'getSystemStats', args: {} }

  if (/^(running apps|what.s running|active apps|open apps)$/.test(msg) ||
      /\b(what|which|kehre|kera)\b.*\bapps?\b.*(running|open|active|chal|khule|rn)\b/.test(msg) ||
      /\bwhat.?s\s*(open|running)\b/.test(msg) ||
      /\b(running|open|active|launched)\s*(apps?|applications?|programs?)\b/.test(msg) ||
      /\b(apps?|applications?)\s*(running|open|active|chal|khule)\b/.test(msg) ||
      /\brunning\s+apa?p?\b/.test(msg) ||
      /\b(kehre|kera|kehra|kehde|kehda|kon|kaun|konse|kihre)\s*(app|apps|program|application)\b/.test(msg) ||
      /\b(app|apps|program)\s*(kehre|kera|kehra|kehde|chal|khule|khulle|khulhe|khulhe ne|running|open|ne)\b/.test(msg))
    return { tool: 'getRunningApps', args: {} }

  // apps — only match simple "open <appName>" (1-3 words, no conjunctions)
  const openMatch = msg.match(/^open ([\w.\-+]+(?:\s[\w.\-+]+){0,2})$/)
  if (openMatch && !/\b(and|then|or|also|my|the)\b/.test(openMatch[1]))
    return { tool: 'openApp', args: { appName: openMatch[1] } }

  // weekly reflection
  if (/weekly reflection|how was my week|week summary|week review/i.test(msg))
    return { tool: 'weeklyReflection', args: {} }

  // junior mode switching
  if (/\b(active mode|go active|full mode|start observing|observe on)\b/i.test(msg))
    return { tool: 'setJuniorMode', args: { mode: 'active' } }
  if (/\b(silent mode|go (quiet|silent)|quiet mode|just observe|observe (only|mode))\b/i.test(msg))
    return { tool: 'setJuniorMode', args: { mode: 'silent' } }
  if (/\b(private mode|stop observing|stop (reading|watching)|go private|privacy mode)\b/i.test(msg))
    return { tool: 'setJuniorMode', args: { mode: 'private' } }

  return null
}
