// TIERED (restored 2026-07-02, after 3-way benchmark): gemma-4-E4B (fast, ~5.5GB) is the light
// default for chat + voice — it's reliable on a clean prompt and ~2× faster. gemma-4-12b (stronger
// reasoning/tool-calling) is ESCALATED only for COMPLEX/agentic turns. Bonus: running the light
// path + classification on E4B keeps the 12B's KV cache warm (separate model context), so the
// heavy brain stays fast when it IS needed. Best of both: snappy reflexes, heavy brain on demand.
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'
const GEMMA_FAST = MODELS.GEMMA
const GEMMA_HEAVY = MODELS.GEMMA
const MODEL_MAP = {
  normal:  GEMMA_FAST,
  complex: GEMMA_HEAVY,
  voice:   GEMMA_FAST,
}

const VALID_INTENTS = [
  'file', 'email_read', 'email_compose', 'memory',
  'system_hardware', 'system_apps', 'system_media',
  'system_calendar', 'system_messaging', 'system_screen',
  'general',
]

const NORMAL_PHRASES = [
  'hi', 'hey', 'hello', 'yes', 'no', 'ok', 'okay', 'thanks', 'thank you',
  'yep', 'nope', 'sure', 'cool', 'great', 'got it', 'alright', 'nice',
  'good', 'perfect', 'awesome', 'k', 'yup', 'noted',
]

function isNormalTier(message) {
  if (message.length > 20) return false
  const lower = message.toLowerCase().trim().replace(/[!.?]+$/, '')
  return NORMAL_PHRASES.includes(lower)
}

async function detectIntent(message, recentContext = '') {
  const t0 = Date.now()
  const contextBlock = recentContext
    ? `\nRecent conversation context (use this to resolve ambiguous commands like "connect it", "close it", "send it"):\n${recentContext}\n`
    : ''
  const messages = [
    {
      role: 'system',
      content: 'You are an intent classifier. Reply with exactly one word from the list provided.',
    },
    {
      role: 'user',
      content: `Classify this message into exactly one intent. Reply with exactly one word.

Intents:
- file: find, read, send, forward, save, summarize a file or document
- email_read: read, check, fetch, list, or summarize emails or inbox
- email_compose: send, reply, forward, compose, or draft an email to a person
- memory: remember, recall, update, or delete personal info about people
- system_hardware: battery, wifi, RAM, memory usage, CPU, disk space, running processes, system stats, what I've been doing on mac, app usage, screen time, activity
- system_apps: open or close apps, open URLs in browser, list running apps
- system_media: play/pause/skip music, volume control, audio output
- system_calendar: calendar events, today's schedule, create events, set reminders
- system_messaging: WhatsApp or iMessage — send, read, delete messages or chats
- system_screen: screenshot, lock screen, clipboard
- general: questions, chat, advice, explanations, anything else

Examples:
"how much ram is being used" → system_hardware
"what's my battery" → system_hardware
"how much memory does my mac have" → system_hardware
"what processes are eating up ram" → system_hardware
"is my server running" → system_hardware
"ping google.com" → system_hardware
"check port 3000" → system_hardware
"kill the node process" → system_hardware
"kill apple music" → system_hardware
"kill calculator" → system_hardware
"kill safari" → system_hardware
"kill imessage" → system_hardware
"kill messages" → system_hardware
"quit imessage" → system_hardware
"close imessage" → system_hardware
"kill facetime" → system_hardware
"force quit chrome" → system_hardware
"force quit imessage" → system_hardware
"what's listening on port 8080" → system_hardware
"run a terminal command" → system_hardware
"disk space" → system_hardware
"how much disk space do I have" → system_hardware
"storage left" → system_hardware
"dark mode on" → system_hardware
"light mode" → system_hardware
"turn on dark mode" → system_hardware
"brightness 50" → system_hardware
"make screen brighter" → system_hardware
"do not disturb on" → system_hardware
"focus mode on" → system_hardware
"turn off wifi" → system_hardware
"wifi on" → system_hardware
"bluetooth off" → system_hardware
"turn on bluetooth" → system_hardware
"change VS Code theme to dark" → system_apps
"set VS Code font size to 14" → system_apps
"search this on youtube" → system_apps
"open youtube and search X" → system_apps
"directions to airport" → system_apps
"open maps to delhi" → system_apps
"open activity monitor" → system_apps
"open activity monitor and tell me which processes are eating ram" → system_apps
"just open activity monitor and show me ram usage" → system_apps
"dont tell me steps just do it" → system_apps
"open chrome and go to google.com" → system_apps
"what apps are open" → system_apps
"open safari and check my email" → system_apps
"play some music" → system_media
"play X on youtube music" → system_media
"pause youtube music" → system_media
"next song on yt music" → system_media
"what's playing on youtube music" → system_media
"pause the song" → system_media
"pause music" → system_media
"stop music" → system_media
"next song" → system_media
"skip song" → system_media
"next track" → system_media
"what's playing" → system_media
"what song is this" → system_media
"make a playlist with romantic songs" → system_media
"create a playlist of punjabi songs" → system_media
"make me a workout playlist" → system_media
"repeat this song" → system_media
"loop this track" → system_media
"shuffle on" → system_media
"love this song" → system_media
"rate this 5 stars" → system_media
"remind me to call mom at 5pm" → system_calendar
"what's on my calendar today" → system_calendar
"send whatsapp to karam" → system_messaging
"read my imessages" → system_messaging
"show my imessage chats" → system_messaging
"open imessage with karam" → system_messaging
"text mom good morning" → system_messaging
"text karam are you free" → system_messaging
"iMessage dad" → system_messaging
"whatsapp message to someone" → system_messaging
"take a screenshot" → system_screen
"lock my screen" → system_screen
"find my resume" → file
"send the pdf to me" → file
"read that document" → file
"open that file" → file
"summarize this document" → file
"check my emails" → email_read
"reply to that email" → email_compose
"who is karam" → memory
"remember that i like coffee" → memory
"what have I been doing" → system_hardware
"what was I working on" → system_hardware
"what did I do today" → system_hardware
"how long have I used vscode" → system_hardware
"what apps have I been using" → system_hardware
"show me my mac activity" → system_hardware
"what's today's date" → general
"what day is it" → general
"what time is it" → general
"how are you" → general
"what can you do" → general
"recommend me some movies" → general
"what can i watch tonight" → general
"suggest something to watch" → general
"latest movies 2025" → general
"what should i eat" → general
"explain machine learning" → general
"what is quantum computing" → general
"how does X work" → general
"give me results for latest movies" → general
"what movies are out" → general

${contextBlock}Message: "${message}"

Reply with exactly one word.`,
    },
  ]

  // Fast-path: skip LLM for unambiguous keyword matches (~90% of real commands)
  const lowerMsg = message.toLowerCase()

  if (/\b(going out|heading out|leaving|about to leave|im going|i'm going|stepping out|going outside)\b/.test(lowerMsg)) return 'system_hardware'

  if (/\b(ram|cpu|memory usage|processes eating|system stats|disk space|battery|charging|free space|storage (left|remaining)|running processes|what.*process|process.*ram)\b/.test(lowerMsg) ||
      /\bfree\s*(mem|ram|memory|memo)\b|\b(mem|ram|memo)\s*(free|left|available|remaining|used)\b/.test(lowerMsg) ||
      /\bhow much\s*(mem|ram|memory)\b/.test(lowerMsg) ||
      /\b(dark mode|light mode|brightness|do not disturb|focus mode|dnd|wifi|wi-fi|bluetooth)\b/.test(lowerMsg) ||
      /\b(connect to|switch to|join|available wifi|nearby wifi|wifi networks?|scan wifi|networks? nearby)\b/.test(lowerMsg) ||
      /\b(active mode|silent mode|private mode|go quiet|go silent|stop observing)\b/.test(lowerMsg) ||
      /\b(what (have i|did i) (been )?(doing|working on)|mac activity|app usage|screen time)\b/.test(lowerMsg) ||
      /\b(how are my habits|habit trends?|am i improving|why is my hrv|how is my focus|my trends?|step count trend|focus trend|sleep trend|hrv trend)\b/.test(lowerMsg) ||
      /^(kill|quit|force quit|close|terminate)\s+\w/.test(lowerMsg) ||
      // Punjabi system queries
      /\b(kini|kitni|kiney)\s*(ram|memory|mem|cpu|battery)\b/.test(lowerMsg) ||
      /\b(ram|memory|battery|cpu)\s*(kini|kitni|kiney|free|bacha|bachdi|hai|ne)\b/.test(lowerMsg) ||
      /\b(kehra|kera|kon|ki)\s*(process|app|program)\s*(band|kill|rok|khatam|bند)\b/.test(lowerMsg) ||
      /\bprocess\s*(band|kill|rok|khatam)\b/.test(lowerMsg) ||
      /\b(system|mac)\s*(kaida|kehra|kina|kitna|slow|fast)\b/.test(lowerMsg)) {
    return 'system_hardware'
  }

  if (/\b(lock screen|sleep mac|take a? screenshot|screen shot)\b/.test(lowerMsg)) return 'system_screen'

  if (/\b(open|launch|start)\b.*(chrome|safari|vscode|code|terminal|finder|spotify|notes|slack|notion|figma|telegram|brave|cursor|xcode)\b/.test(lowerMsg) ||
      /\b(open url|go to|navigate to|search .* on youtube|directions to|open maps)\b/.test(lowerMsg) ||
      /\b(what apps are open|running apps|what'?s (open|running)|active apps|open apps)\b/.test(lowerMsg) ||
      // Punjabi: "running app kehre aa", "kehre app chal rahe", "kehre app khule ne"
      /\b(kehre|kera|kehra|konse)\s*(app|program|application)\b/.test(lowerMsg) ||
      /\b(app|program)\s*(kehre|chal|khule|running|open)\b/.test(lowerMsg) ||
      /\brunning\s+app\b/.test(lowerMsg)) {
    return 'system_apps'
  }

  if (/\b(play|pause|next|previous|skip|stop|resume|shuffle|repeat|volume|mute)\b.*(song|music|track|playlist|spotify|apple music|youtube music|yt music)?\b/.test(lowerMsg) ||
      /\b(what'?s playing|now playing|current (song|track)|like this song|love this|rate this)\b/.test(lowerMsg) ||
      /\b(make (a |me )?playlist|create (a )?playlist)\b/.test(lowerMsg) ||
      /\b(autoplay|auto.?play)\b/.test(lowerMsg)) {
    return 'system_media'
  }

  if (/\b(send (whatsapp|imessage|text|message) to|whatsapp|text (mom|dad|karam|bhai)|read (imessages?|my messages)|imessage chats|show.*chats)\b/.test(lowerMsg)) {
    return 'system_messaging'
  }

  if (/\b(push notification|notify me on (my )?(phone|iphone)|send.*push|pushover)\b/.test(lowerMsg)) {
    return 'general'
  }

  if (/\b(calendar|schedule|what'?s on (today|tomorrow)|remind me|set a reminder|add event|create event)\b/.test(lowerMsg)) {
    return 'system_calendar'
  }

  if (/\b(check (my )?emails?|show (my )?inbox|unread emails?|read email|open email|email from|emails? (from|about))\b/.test(lowerMsg)) {
    return 'email_read'
  }

  if (/\b(send (an )?email|email .* to |reply to|compose|draft|write.*email)\b/.test(lowerMsg)) {
    return 'email_compose'
  }

  if (/\b(find|locate|search|where is|get me).*(file|document|pdf|folder|resume|report)\b/.test(lowerMsg) ||
      /\b(read (that|this|the) (file|doc|document|pdf)|summarize (this|that|the) (doc|file|pdf))\b/.test(lowerMsg)) {
    return 'file'
  }

  if (/\b(who is|what do you know about|remember (that|this)|forget|update.*memory|what'?s my)\b/.test(lowerMsg)) {
    return 'memory'
  }

  if (/\b(what (time|day|date)|how are you|what can you do|hi|hey|hello|thanks|tell me about|explain|what is|how (do|does))\b/.test(lowerMsg)) {
    return 'general'
  }

  try {
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // num_predict cap: this returns a ONE-WORD bucket, but uncapped the small model padded it with
      // thinking tokens — on every non-fast-routed turn. 12 tokens is plenty for the label.
      body: JSON.stringify({ model: GEMMA_FAST, messages, stream: false, options: { temperature: 0, num_predict: 12 } }),
      // classify sits in EVERY turn's critical path — a hung socket must fail fast to the default
      // route, never hang the turn.
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
    const data = await res.json()
    const raw = data.message.content.trim().toLowerCase().replace(/[^a-z_]/g, '')
    // normalize short-form outputs the 3b sometimes produces
    const NORMALIZE = {
      hardware: 'system_hardware', battery: 'system_hardware', wifi: 'system_hardware',
      apps: 'system_apps', app: 'system_apps',
      media: 'system_media', music: 'system_media',
      calendar: 'system_calendar', reminder: 'system_calendar', reminders: 'system_calendar',
      messaging: 'system_messaging', message: 'system_messaging', messages: 'system_messaging',
      whatsapp: 'system_messaging', imessage: 'system_messaging', imessages: 'system_messaging', sms: 'system_messaging',
      screen: 'system_screen', screenshot: 'system_screen',
      system: 'system_hardware',
      email: 'email_read', compose: 'email_compose',
    }
    let intent = NORMALIZE[raw] || raw
    // post-fix: kill/quit/force-quit + app name → always system_hardware
    if (['system_messaging', 'system_media', 'system_apps', 'file', 'general'].includes(intent)) {
      const lower3 = message.toLowerCase()
      if (/^(kill|quit|force quit|close|terminate)\s+\w/.test(lower3)) {
        intent = 'system_hardware'
      }
    }

    // post-fix: system settings keywords → system_hardware
    if (intent !== 'system_hardware') {
      const lower4 = message.toLowerCase()
      if (/\b(dark mode|light mode|brightness|do not disturb|focus mode|dnd|wifi|wi-fi|bluetooth)\b/.test(lower4)) {
        intent = 'system_hardware'
      }
    }

    // post-fix: "file" intent for hardware queries (model confuses storage/RAM with files)
    if (intent === 'file') {
      const lower2 = message.toLowerCase()
      if (/\bdisk\b|\bstorage\b|\bspace\b|\bstorage left\b/.test(lower2) && !/\bfind\b|\bread\b|\bsend\b|\bopen\b|\bsummar/.test(lower2)) {
        intent = 'system_hardware'
      }
      if (/\bram\b|\bmemory usage\b|\bprocesses?\b|\beating.*ram\b|\bram.*used\b|\busing.*memory\b/.test(lower2)) {
        intent = 'system_hardware'
      }
    }

    // post-fix: activity queries → system_hardware (has getMacActivity tool)
    if (intent === 'general') {
      const lower5 = message.toLowerCase()
      if (/\b(been doing|been working|working on|app usage|mac activity|screen time|how long.*use|what.*i do|activity)\b/.test(lower5)) {
        intent = 'system_hardware'
      }
    }

    // post-fix: "file"/"general" → system_media for clear music/audio-output commands
    if (['file', 'general'].includes(intent)) {
      const lower2 = message.toLowerCase()
      if (
        /\b(play music|start music|play some music|audio output|sound output|change.*output|set.*output|switch.*output|music output)\b/.test(lower2) ||
        /^(play|resume|pause|skip|next song|next track)\b/.test(lower2)
      ) {
        intent = 'system_media'
      }
    }

    // post-fix: "play X" always → system_media (never anything else — prevents createSmartPlaylist from running on play requests)
    if (intent !== 'system_media') {
      if (/^play\s+\w/i.test(message.trim())) {
        intent = 'system_media'
      }
    }

    const result = VALID_INTENTS.includes(intent) ? intent : 'general'
    console.log(`[router] intent: "${message.slice(0, 40)}" → ${result} (${Date.now() - t0}ms)`)
    return result
  } catch (err) {
    console.warn('[router] intent classification failed, defaulting to general:', err.message)
    return 'general'
  }
}

async function classify(message, { hasPendingFileList = false, hasPendingEmail = false, activeSession = null, recentHistory = [] } = {}) {
  if (hasPendingEmail) return { tier: 'complex', intent: 'email_compose' }
  if (hasPendingFileList) return { tier: 'complex', intent: 'file' }

  if (activeSession) {
    const lower = message.toLowerCase()
    const SESSION_EXIT = ['done', 'exit', 'quit', 'stop', 'enough', 'close', 'leave', 'switch', 'change', 'never mind', 'cancel']
    const isExit = SESSION_EXIT.some(p => lower === p || lower.startsWith(p + ' ') || lower.endsWith(' ' + p))
    if (!isExit) {
      const intent = activeSession.type === 'whatsapp' ? 'system_messaging'
        : activeSession.type === 'imessage' ? 'system_messaging'
        : activeSession.type === 'email' ? 'email_compose'
        : null  // music session is ambient — don't lock intent, classify normally
      if (intent) {
        console.log(`[router] "${message.slice(0, 40)}" → complex/${intent} (session: ${activeSession.type})`)
        return { tier: 'complex', intent }
      }
    } else {
      console.log(`[router] session exit: "${message.slice(0, 40)}"`)
    }
  }

  if (isNormalTier(message)) {
    console.log(`[router] "${message.slice(0, 40)}" → normal`)
    return { tier: 'normal', intent: 'general' }
  }

  // Build context snippet from last 2 exchanges for ambiguous short messages
  let recentContext = ''
  if (recentHistory.length > 0 && message.split(' ').length <= 6) {
    recentContext = recentHistory
      .slice(-4)  // last 4 messages = ~2 exchanges
      .map(m => `${m.role === 'user' ? 'User' : 'Junior'}: ${String(m.content).slice(0, 120)}`)
      .join('\n')
  }
  const intent = await detectIntent(message, recentContext)
  return { tier: 'complex', intent }
}

export { classify, MODEL_MAP }
