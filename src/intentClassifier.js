import { MODELS } from './constants.js'
import { OLLAMA_URL } from './constants.js'
import { readFileSync as _readFileSync } from 'fs'
import { homedir as _homedir } from 'os'
export const INTENTS = {
  CHAT:      'chat',
  EMAIL:     'email',
  REMINDER:  'reminder',
  MEMORY:    'memory',
  MUSIC:     'music',
  SYSTEM:    'system',
  PROACTIVE: 'proactive',
  JOBS:      'jobs',
  UNKNOWN:   'unknown',
}

const INTENT_LIST = Object.values(INTENTS)

// ── T1: regex/keyword — catches everything without hitting LLM ────────────────
// Covers: full English, shorthand, Hinglish, typos, casual phrasing

const T1_PATTERNS = [

  // ── MUSIC ──────────────────────────────────────────────────────────────────
  { intent: 'music', patterns: [
    // playback controls — NOTE: bare "resume" removed (it collided with "resume/CV" → "find my
    // resume" mis-routed to music). Resume-playback is matched with music context just below.
    /\b(play|pause|stop|skip|next|prev|previous|replay|restart)\b/i,
    /^resume$|\bresume\b.*\b(music|song|track|playback|playing|gaana)\b|\b(music|song|track|playback) resume\b/i,
    /\b(play(ing)?|music|song|songs|track|tracks|album|artist|playlist|queue)\b/i,
    /^(next|prev|pause|play|skip|stop|mute|unmute)$/i,
    // what's playing
    /\b(what'?s|whats|what is)\b.*(playing|on|song|track)\b/i,
    /\b(current (song|track|music)|now playing|kya chal raha)\b/i,
    // volume
    /\b(volume|vol|louder|quieter|quiet|mute|unmute|turn (up|down))\b/i,
    /\bvol\s*\d+/i,
    // platforms
    /\b(spotify|apple music|yt music|youtube music|ytm)\b/i,
    // playlist management
    /\b(create|make|build|generate|add to|save to)\b.*(playlist|queue)\b/i,
    /\b(add (this|song|track)|save (this|song))\b/i,
    /\badd to queue\b/i,
    // preferences
    /\b(love|like|heart|save|favourite|favorite|dislike|hate)\b.*(song|track|this)\b/i,
    /\b(love this|like this|hate this)\b/i,
    /\b(rate|rating)\b.*(song|track|this|\d)\b/i,
    /\brate this\b/i,
    // shuffle/repeat
    /\b(shuffle|repeat|loop)\b/i,
    // mood/smart queue
    /\b(play (something|anything|more like|similar|chill|sad|happy|party|romantic|upbeat|devotional|focus))\b/i,
    /\bplay more like\b/i,
    /\bmore like this\b/i,
    /\b(gaana|gaane|gana|music chal|music laga|song laga|kuch laga)\b/i,
    // search catalog
    /\b(search (apple music|spotify|music) for|find.*on (apple music|spotify))\b/i,
    // audio output
    /\b(airpods|headphones|speaker|output|audio output|switch.*to)\b/i,
    // misc music
    /\b(what (genre|mood|vibe))\b/i,
    /\bsong ka naam\b/i,
  ]},

  // ── EMAIL ──────────────────────────────────────────────────────────────────
  { intent: 'email', patterns: [
    // read/check
    /\b(check|show|read|open|get|fetch|load)\b.*(email|mail|inbox|unread|messages)\b/i,
    /\b(inbox|emails?|unread|latest emails?|new emails?|my emails?)\b/i,
    /\b(any (new |important )?emails?|koi email|mail aaya|kuch aaya)\b/i,
    /\b(summarize|summary of|brief me on)\b.*(email|inbox|mail)\b/i,
    // send/compose
    /\b(send|write|compose|draft|reply|forward|respond)\b.*(email|mail)\b/i,
    /\b(email|mail)\b.*(to|about|re:|regarding)\b/i,
    /\b(reply to|respond to)\b.*(email|mail|message)\b/i,
    // attachment
    /\b(attach(ment|ed)?|send.*file|file.*email)\b/i,
    // search email
    /\b(search|find|look for)\b.*(email|mail|inbox)\b/i,
    // outreach
    /\b(outreach|job application|apply.*job|job.*email)\b/i,
  ]},

  // ── PUSH NOTIFICATION (must be before reminder to avoid false match) ────────
  { intent: 'general', patterns: [
    /\b(push notification|send.*push|notify me on (my )?(phone|iphone)|pushover)\b/i,
  ]},

  // ── REMINDER / CALENDAR ────────────────────────────────────────────────────
  { intent: 'reminder', patterns: [
    /\b(remind|reminder|reminders|remind me)\b/i,
    /\b(set|add|create)\b.*(alarm|reminder|alert)\b/i,
    /\b(schedule|book|add)\b.*(meeting|event|appointment|call)\b/i,
    /\b(calendar|events?|what('?s| is) (on )?(today|tomorrow|this week|my calendar))\b/i,
    /\b(today'?s (events?|schedule|plan)|what do i have today)\b/i,
    /\b(at \d|tomorrow|next week|on monday|on tuesday|on wednesday|on thursday|on friday|on saturday|on sunday)\b.*\b(remind|alarm|meeting|call)\b/i,
    /\b(yaad dila|remind kar|meeting hai|kab hai)\b/i,
  ]},

  // ── MEMORY / PROFILE ──────────────────────────────────────────────────────
  { intent: 'memory', patterns: [
    // save
    /\b(remember|save|note|store|log)\b.*(that|this|:|\-)\b/i,
    /^remember\b/i,
    // recall
    /\b(recall|what do (you|i) know about|tell me about|who is|what is my)\b/i,
    /\b(my (name|age|email|phone|city|college|university|company|job|salary|birthday|gf|girlfriend|family|goal|goals))\b/i,
    // update
    /\b(update|change|edit|correct|fix)\b.*(my|profile|memory|preference|info)\b/i,
    /\b(i (am|am a|work at|study at|live in|joined|started|got|have))\b/i,
    /\b(add to memory|delete from memory|forget (that|this|about))\b/i,
    /\b(yaad rakh|yaad hai|bhool mat|save kar)\b/i,
    /\b(load context|load memory|check memory)\b/i,
  ]},

  // ── SYSTEM — Hardware ──────────────────────────────────────────────────────
  { intent: 'system', patterns: [
    // battery
    /\b(battery|charging|charge level|kitni battery|kitna charge)\b/i,
    // wifi/network
    /\b(wifi|wi-fi|network|internet|connected to|kaunsa wifi|which network)\b/i,
    // bluetooth
    /\b(bluetooth|bt (on|off))\b/i,
    // storage/ram/cpu
    /\b(disk|storage|free space|ram|memory usage|cpu|processor|system stats|how much (space|memory|ram))\b/i,
    // brightness/dark mode
    /\b(brightness|dim|bright|dark mode|light mode|night mode|theme)\b/i,
    // DND
    /\b(do not disturb|dnd|focus mode|notifications? (off|on|stop))\b/i,
    // lock/sleep
    /\b(lock (screen|mac|computer)|sleep (mac|computer)|screen off)\b/i,
    // screenshot
    /\b(screenshot|screen shot|capture screen|ss lelo|ss lo)\b/i,
    // clipboard
    /\b(clipboard|copy|paste|what('?s| is) (in )?clipboard)\b/i,
    // open/launch apps
    /\b(open|launch|start|close|quit|kill|force quit|terminate)\b.*(app|application|chrome|safari|code|vscode|terminal|iterm|finder|spotify|whatsapp|telegram|slack|notion|figma|xcode)\b/i,
    /\b(open (chrome|safari|terminal|vscode|code|finder|spotify|notes|mail|calendar|maps|music|photos|settings|system preferences))\b/i,
    // open URL
    /\b(open|go to|navigate to|open link)\b.*https?:\/\//i,
    /\b(go to|open)\b.*(youtube|github|google|twitter|instagram|linkedin|figma|notion)\b/i,
    // processes
    /\b(what'?s (using|eating|hogging|taking up) (ram|cpu|memory))\b/i,
    /\b(running (apps|processes)|what('?s| is) (open|running))\b/i,
    /\b(kill|force quit|close|stop)\b\s+\w/i,
    // shell/command
    /\b(run (command|script|shell)|terminal (command|run)|bash|execute)\b/i,
    // messaging
    /\b(send (whatsapp|imessage|iMessage|text|msg|message) (to|to:))\b/i,
    /\b(whatsapp|imessage|iMessage)\b.*(to|send|message)\b/i,
    /\b(text|msg|message)\b.*(to|send)\b/i,
    /\b(iMessage|imessages?|read messages?|check messages?)\b/i,
    // find files (en + hindi/punjabi find-verbs dhundo/labh; resume/cv count as documents)
    /\b(find|search|locate|where is|dhundo|dhoondo|dhund|labh|labho|labh de|lab de)\b.*(file|folder|document|doc|pdf|image|photo|video|resume|cv|spreadsheet|presentation)\b/i,
    /\b(file|folder|document|resume|cv|pdf)\b.*\b(dhundo|dhoondo|dhund|labh|labho|labh de|lab de|find|search|kahan|kithe)\b/i,
    /\b(find file|search files?|find my (resume|cv|file|document)|mera (resume|cv|file|document))\b/i,
    // mac activity
    /\b(what (have i|did i) (been )?(doing|working on)|mac activity|app usage|screen time)\b/i,
    // time/date
    /\b(what('?s| is) (the )?(time|date|day)|current time|what time (is it)?|today'?s date|aaj kya (date|din) hai)\b/i,
    // junior mode
    /\b(active mode|silent mode|private mode|go (quiet|silent)|stop (observing|reading|watching))\b/i,
    /\b(junior (mode|on|off)|start observing|observe (mode|on))\b/i,
    // VS Code
    /\b(vscode setting|vs code setting|set.*setting)\b/i,
    // volume (system, not music)
    /\b(system volume|mac volume|computer volume)\b/i,
    // audio output
    /\b(switch (to|audio to)|output to|play (on|through|via|from))\b.*(airpods|headphones?|speakers?|macbook)\b/i,
  ]},

  // ── JOB SEARCH ────────────────────────────────────────────────────────────
  { intent: 'jobs', patterns: [
    /\b(run job search|find jobs|job discovery|search jobs now)\b/i,
    /\b(show job config|pause job search|resume job search|job config)\b/i,
    /\b(add .+ to watchlist|remove .+ from watchlist|show watchlist)\b/i,
    /\b(outreach status|show outreach)\b/i,
    /\bset draft limit\b/i,
    /\bfollow up .+/i,
  ]},

  // ── PROACTIVE / SUMMARY / SUGGESTIONS ─────────────────────────────────────
  { intent: 'proactive', patterns: [
    /\b(how am i doing|how'?s my (day|week|health|focus|mood|progress|productivity))\b/i,
    /\b(give me (a )?(suggestion|tip|advice|idea|recommendation))\b/i,
    /\b(any (tips?|advice|suggestions?|ideas?|recommendations?))\b/i,
    /\b(what should i (do|work on|focus on)|help me (focus|decide|prioritize))\b/i,
    /\b(my (stats|summary|report|overview|update) (today|this week|for today)?)\b/i,
    /\b(daily (summary|briefing|report|update)|morning (briefing|update|summary))\b/i,
    /\b(weekly (summary|review|reflection|report))\b/i,
    /\b(kya kar raha hoon|kya karna chahiye|suggest kar|batao kya karein)\b/i,
    /\b(how (focused|productive) (am|was) i|how (was|is) my day)\b/i,
  ]},

  // ── MEMORY — explicit recall patterns that could be mistaken for chat ───────
  { intent: 'memory', patterns: [
    /^(who is|who's|what is my|what's my|tell me about|do you know)\b/i,
    /\b(what do you know about me|what do you remember|what have i told you)\b/i,
  ]},

  // ── CHAT — knowledge/recommendation questions that need no tools ──────────
  // Must be last so more-specific patterns above win on conflicts
  { intent: 'chat', patterns: [
    /\b(recommend|suggest(ion)?s?)\b.*(movie|film|show|series|anime|book|restaurant|place|song|game)\b/i,
    /\b(latest|new|recent|upcoming|top)\b.*(movies?|films?|shows?|series|releases?)\b/i,
    /\b(what (can|should) (i|we) (watch|read|play|try|do tonight))\b/i,
    /\b(what'?s (good|worth watching|worth reading)|anything (good|interesting) to watch)\b/i,
    /\b(explain|describe|how (do|does|did|can|should)|why (do|does|did|is|are))\b(?!.*(battery|wifi|ram|disk|music|playing|time|date))/i,
    /\b(what (is|are|was|were) (a|an|the) (?!time|date|day|battery|wifi|ram))\b/i,
    /\b(what do you think|what'?s your (opinion|view|take|thought))\b/i,
    /\b(tell me (a joke|something|a fun fact|about yourself))\b/i,
    // Bare greeting / acknowledgement (the WHOLE message) — trivial chat, so catch it at T1 (0ms)
    // instead of paying a gemma classify call. Anchored ^…$ so it can't hijack a real request; yes/no
    // deliberately excluded (they answer confirmation flows, handled upstream).
    /^(hi+|hey+|hello+|yo|sup|hiya|heya|hlo+|helo|wassup|what'?s up|namaste|sat ?sri ?akal|ssa)[!. ]*$/i,
    /^(thanks?|thank you|thankyou|thx|ty|tysm|cheers|nice|cool|great|awesome|perfect|got it|understood|sounds good|nvm|never ?mind)[!. ]*$/i,
  ]},

]

function t1(msg) {
  const start = Date.now()
  const hits = []

  for (const { intent, patterns } of T1_PATTERNS) {
    if (patterns.some(p => p.test(msg))) hits.push(intent)
  }

  // Single unambiguous hit
  if (hits.length === 1) {
    return { intent: hits[0], tier: 'T1', latencyMs: Date.now() - start }
  }

  // music + system conflict: music wins (media controls)
  if (hits.length === 2 && hits.includes('music') && hits.includes('system')) {
    return { intent: 'music', tier: 'T1', latencyMs: Date.now() - start }
  }

  // memory + chat conflict: memory wins
  if (hits.length === 2 && hits.includes('memory') && hits.includes('chat')) {
    return { intent: 'memory', tier: 'T1', latencyMs: Date.now() - start }
  }

  // general (push notification) + reminder conflict: general wins
  if (hits.length === 2 && hits.includes('general') && hits.includes('reminder')) {
    return { intent: 'general', tier: 'T1', latencyMs: Date.now() - start }
  }

  // reminder + system conflict: reminder wins
  if (hits.length === 2 && hits.includes('reminder') && hits.includes('system')) {
    return { intent: 'reminder', tier: 'T1', latencyMs: Date.now() - start }
  }

  return null
}

// ── T2: fast LLM generate (single JSON response) ─────────────────────────────

async function t2(msg) {
  const start = Date.now()
  const prompt =
    `Classify this message into one intent. Valid intents: ${INTENT_LIST.join(', ')}.\n` +
    `Reply with ONLY valid JSON like: {"intent":"music","confidence":0.9}\n` +
    `Message: "${msg.slice(0, 200)}"`

  try {
    const res = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, options: { temperature: 0, num_predict: 30 } }),
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return null
    const data = await res.json()
    const raw  = (data.response ?? '').trim()
    const s = raw.indexOf('{'), e = raw.lastIndexOf('}')
    if (s === -1 || e === -1) return null
    const parsed = JSON.parse(raw.slice(s, e + 1))
    if (!INTENT_LIST.includes(parsed.intent)) return null
    if ((parsed.confidence ?? 0) < 0.75) return null
    return { intent: parsed.intent, tier: 'T2', latencyMs: Date.now() - start }
  } catch {
    return null
  }
}

// ── T3: chat LLM with system prompt ──────────────────────────────────────────

async function t3(msg) {
  const start = Date.now()
  try {
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        stream: false,
        options: { temperature: 0 },
        messages: [
          {
            role: 'system',
            content:
              `You are an intent classifier. Classify the user message into exactly one intent.\n` +
              `Intents:\n` +
              `  chat      — general conversation, questions, greetings\n` +
              `  email     — read, send, reply, or search emails\n` +
              `  reminder  — set reminders, alarms, calendar events\n` +
              `  memory    — store, recall, or update personal facts\n` +
              `  music     — play, control, or create playlists\n` +
              `  system    — open apps, control Mac, files, messages, hardware\n` +
              `  proactive — ask for suggestions, summaries, health/focus status\n` +
              `  unknown   — cannot determine\n\n` +
              `Reply with ONLY the intent word, nothing else.`,
          },
          { role: 'user', content: msg.slice(0, 400) },
        ],
      }),
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return { intent: 'chat', tier: 'T3-fallback', latencyMs: Date.now() - start }
    const data    = await res.json()
    const content = (data.message?.content ?? '').trim().toLowerCase()
    const matched = INTENT_LIST.find(i => content.startsWith(i))
    return { intent: matched ?? 'chat', tier: 'T3', latencyMs: Date.now() - start }
  } catch {
    return { intent: 'chat', tier: 'T3-fallback', latencyMs: Date.now() - start }
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

// People Junior knows by name (confirmed family + tracked relationships) — cached 10 min.
let _knownPeople = { at: 0, names: [] }
function knownPeopleNames() {
  if (Date.now() - _knownPeople.at < 10 * 60000) return _knownPeople.names
  const names = []
  try {
    const rels = JSON.parse(_readFileSync(_homedir() + '/.junior/memory/facts/relationships.json', 'utf8'))
    for (const r of Object.values(rels)) {
      const n = (r?.displayName || '').toLowerCase().trim()
      if (n && n.length >= 3 && r?.confirmed_by_user) names.push(n)
      // first word too ("asees", "harmander") — people get asked about by first name
      const first = n.split(/\s+/)[0]
      if (first && first.length >= 4 && r?.confirmed_by_user && !names.includes(first)) names.push(first)
    }
  } catch {}
  _knownPeople = { at: Date.now(), names }
  return names
}

export async function classifyIntent(message) {
  if (!message?.trim()) return { intent: 'chat', tier: 'T1', latencyMs: 0 }

  // SELF-QUESTION OVERRIDE — before any T1 keyword matching. "what's my favourite song these
  // days" contains song/favourite so T1 called it a MUSIC COMMAND and Junior started PLAYING
  // a song instead of answering. A question about HIS OWN taste/habits/stats is memory, not an
  // action — unless it carries an actual action verb (play/add/queue…), which stays a command.
  const _m = message.trim()
  const selfRef   = /\b(my|mera|meri|mere|do i|am i|have i|did i|i (usually|mostly|often|talk|listen|watch|sleep|wake))\b/i.test(_m)
  const questiony = /\?|\b(what|whats|which|who|when|where|how (much|many|often|old|long)|tell me|kya|kaunsa|kaun|kihda|kinna|kithe|kadon|kiddan)\b/i.test(_m)
  const actionVerb = /\b(play|laga|lagao|chala|chalao|baja|bajao|suna|sunao|pause|stop|skip|next|queue|add|save|rate|shuffle|repeat|resume|open|send|call|message|remind|set|volume|mute)\b/i.test(_m)
  // A question naming someone Junior KNOWS (confirmed family / tracked person) is a memory
  // question even without "my" — "how old is Asees?" must hit the facts, not general chat.
  const mentionsKnownPerson = questiony && knownPeopleNames().some(n => _m.toLowerCase().includes(n))
  if ((selfRef || mentionsKnownPerson) && questiony && !actionVerb) {
    return { intent: 'memory', tier: 'T1', latencyMs: 0 }
  }
  // First-person FACT statements ("I was born on 16 January 2004", "my birthday is…") are the
  // user GIVING Junior knowledge — route to memory so it SAVES, not just chats (his birthday
  // was dropped silently; even passed through, chat-tier would have answered without storing).
  if (/\b(i was born|i am \d|my birthday|my name is|call me|i live (in|at)|i work (at|in|for)|i study|remember (that|this)|yaad rakh)\b/i.test(_m) && !actionVerb) {
    return { intent: 'memory', tier: 'T1', latencyMs: 0 }
  }

  const r1 = t1(message)
  if (r1) return r1

  const r2 = await t2(message)
  if (r2) return r2

  return await t3(message)
}
