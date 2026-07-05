import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const JUNIOR_DIR      = path.join(homedir(), '.junior')
const EVENTS_DIR      = path.join(JUNIOR_DIR, 'events')
const SYNTH_DIR       = path.join(JUNIOR_DIR, 'synthesis', 'daily')
const FOCUS_EVENTS    = path.join(JUNIOR_DIR, 'focus_events.jsonl')

function ensureSynthDir() {
  if (!fs.existsSync(SYNTH_DIR)) fs.mkdirSync(SYNTH_DIR, { recursive: true })
}

function todayUTC() {
  return new Date().toISOString().split('T')[0]
}

function readDayEvents(date) {
  try {
    return fs.readFileSync(path.join(EVENTS_DIR, `${date}.jsonl`), 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

function topN(countMap, n = 3) {
  return Object.entries(countMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k]) => k)
}

async function ollama(prompt) {
  try {
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        messages: [
          { role: 'system', content: 'You are a concise day summarizer. Reply with ONE sentence only. No markdown, no quotes.' },
          { role: 'user', content: prompt },
        ],
        stream: false,
        options: { temperature: 0.4, num_predict: 80 },
      }),
      signal: AbortSignal.timeout(20000),
    })
    const data = await res.json()
    return (data.message?.content || '').trim().replace(/^["']|["']$/g, '') || null
  } catch { return null }
}

// ── Activity classification ───────────────────────────────────────────────────

const MAC_ACTIVITY_FILE = path.join(homedir(), '.junior', 'mac_activity.json')

// Fallback: derive sessions from focus_events.jsonl when mac_activity has no entries for a date.
// junior-ax (focus_events writer) has higher uptime than junior-events (mac_activity writer),
// so this recovers data from crash periods.
function getFocusSessionsFromJSONL(date) {
  try {
    const lines = fs.readFileSync(FOCUS_EVENTS, 'utf8')
      .split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && e.ts && e.ts.startsWith(date) && e.event === 'app_switch' && e.app)
    if (lines.length < 2) return []
    const sessions = []
    for (let i = 0; i < lines.length - 1; i++) {
      const duration_sec = Math.round((new Date(lines[i + 1].ts) - new Date(lines[i].ts)) / 1000)
      if (duration_sec >= 2 && duration_sec < 7200) {
        sessions.push({ start: lines[i].ts, app: lines[i].app, bundleId: lines[i].bundleId || '', title: lines[i].windowTitle || '', duration_sec })
      }
    }
    return sessions
  } catch { return [] }
}

const PRODUCTIVITY_CATEGORIES = {
  DEEP_CODING: {
    apps:   ['Code', 'Cursor', 'Xcode', 'IntelliJ', 'PyCharm', 'WebStorm', 'AndroidStudio', 'vim', 'nvim', 'Sublime Text', 'Atom'],
    titles: [],
    weight: 1.0,
  },
  AI_ASSISTED: {
    apps:   ['Google Chrome', 'Safari', 'Firefox'],
    titles: ['Claude', 'claude.ai', 'ChatGPT', 'chat.openai', 'Gemini', 'gemini.google', 'Perplexity', 'perplexity.ai', 'v0.dev', 'Copilot', 'github.com/copilot', 'anthropic.com'],
    weight: 1.0,
  },
  DEVOPS: {
    apps:   ['Terminal', 'iTerm2', 'Warp', 'Ghostty', 'Alacritty', 'Hyper'],
    titles: [],
    weight: 0.9,
  },
  CODE_REVIEW: {
    apps:   ['Google Chrome', 'Safari'],
    titles: ['github.com', 'gitlab.com', 'bitbucket.org', 'pull request', 'Pull Request', 'diff', 'Review'],
    weight: 0.9,
  },
  LEARNING: {
    apps:   ['Google Chrome', 'Safari', 'Firefox'],
    titles: [
      'tutorial', 'Tutorial', 'course', 'Course', 'learn', 'Learn', 'explained', 'Explained',
      'how to', 'How to', 'full course', 'bootcamp',
      'udemy.com', 'coursera.org', 'pluralsight.com', 'egghead.io', 'frontendmasters.com',
      'freecodecamp.org', 'theodinproject.com',
      'docs.', 'documentation', 'MDN', 'mdn.io', 'developer.mozilla', 'devdocs.io', 'npmjs.com', 'pypi.org',
      'stackoverflow.com', 'Stack Overflow', 'dev.to', 'medium.com', 'hashnode.com',
      'arxiv.org', 'paperswithcode.com', 'hackernews', 'news.ycombinator',
    ],
    weight: 0.8,
  },
  RESEARCH: {
    apps:   ['Google Chrome', 'Safari'],
    titles: ['google.com/search', 'Wikipedia', 'wikipedia.org'],
    weight: 0.6,
  },
  PLANNING: {
    apps:   ['Notion', 'Linear', 'Jira', 'Trello', 'Asana', 'Figma', 'Miro', 'Whimsical', 'Microsoft Word', 'Pages', 'Keynote'],
    titles: ['notion.so', 'linear.app', 'figma.com', 'miro.com'],
    weight: 0.8,
  },
  WRITING: {
    apps:   ['Microsoft Word', 'Pages', 'Typora', 'iA Writer', 'Bear', 'Obsidian', 'Google Chrome', 'Safari'],
    titles: ['docs.google.com', 'Google Docs', 'Overleaf', 'overleaf.com'],
    weight: 0.8,
  },
  COMMUNICATION_WORK: {
    apps:   ['Telegram', 'Slack', 'Discord', 'Microsoft Teams', 'Zoom', 'Google Meet'],
    titles: ['mail.google.com', 'Gmail', 'Karam', 'Slack', 'slack.com'],
    weight: 0.5,
  },
}

const ENTERTAINMENT = {
  apps:   ['Netflix', 'Spotify', 'Music', 'TV', 'VLC', 'IINA'],
  titles: [
    'Netflix', 'Instagram', 'instagram.com', 'Twitter', 'twitter.com', 'x.com',
    'Reddit', 'reddit.com', 'Hotstar', 'Disney+', 'Amazon Prime', 'primevideo',
    'Snapchat', 'TikTok', 'Facebook', 'facebook.com', '- YouTube',
  ],
}

const SHOPPING = {
  titles: ['amazon.in', 'amazon.com', 'flipkart.com', 'myntra.com', 'ajio.com', 'meesho.com', 'snapdeal.com', 'nykaa.com'],
}

const IDLE_APPS = ['loginwindow', 'Finder', 'Activity Monitor', 'System Preferences', 'System Settings', 'App Store', 'Notification Center']

const DEV_COMMANDS = ['npm', 'node', 'git', 'python', 'pip', 'pm2', 'docker', 'swift', 'swiftc', 'brew', 'curl', 'ssh']
const BROWSERS     = ['Google Chrome', 'Safari', 'Firefox', 'Brave Browser', 'Brave', 'Arc', 'Opera', 'Edge', 'Chromium']

function classifySession(app, title, durationMin, lastShellCmd = '') {
  if (IDLE_APPS.some(a => app.includes(a)))  return null
  if (durationMin < 0.5)                     return null

  const appL   = app.toLowerCase()
  const titleL = title.toLowerCase()

  // Entertainment (checked before productivity to catch YouTube homepage)
  const isEntApp   = ENTERTAINMENT.apps.some(a => appL.includes(a.toLowerCase()))
  const isEntTitle = ENTERTAINMENT.titles.some(t => titleL.includes(t.toLowerCase()))
  if (isEntApp || isEntTitle) {
    // YouTube could be learning — re-check titles
    if (titleL.includes('youtube')) {
      const isLearning = PRODUCTIVITY_CATEGORIES.LEARNING.titles.some(t => titleL.includes(t.toLowerCase()))
      if (isLearning) return { category: 'LEARNING', weight: PRODUCTIVITY_CATEGORIES.LEARNING.weight }
    }
    return { category: 'ENTERTAINMENT', weight: 0 }
  }

  // Shopping
  if (SHOPPING.titles.some(t => titleL.includes(t.toLowerCase())))
    return { category: 'SHOPPING', weight: 0 }

  const isBrowser = BROWSERS.some(b => appL.includes(b.toLowerCase()))

  for (const [catName, cat] of Object.entries(PRODUCTIVITY_CATEGORIES)) {
    const appMatch   = cat.apps.some(a => appL.includes(a.toLowerCase()))
    const titleMatch = cat.titles.length > 0 && cat.titles.some(t => titleL.includes(t.toLowerCase()))

    if (isBrowser) {
      if (titleMatch) return { category: catName, weight: cat.weight }
      continue
    }

    if (appMatch) {
      // Terminal: only productive if last shell command was dev-related, or session is long
      if (app.includes('Terminal') || app.includes('iTerm') || app.includes('Warp') || app.includes('Ghostty')) {
        const isDevCmd = DEV_COMMANDS.some(c => lastShellCmd.includes(c))
        if (!isDevCmd && durationMin < 2) return { category: 'IDLE', weight: 0 }
      }
      return { category: catName, weight: cat.weight }
    }
  }

  return { category: 'UNKNOWN', weight: 0 }
}

export async function buildDailySummary(date = todayUTC()) {
  const events = readDayEvents(date)
  if (!events.length) return null

  const byDomain = {}
  for (const e of events) {
    if (!byDomain[e.domain]) byDomain[e.domain] = []
    byDomain[e.domain].push(e)
  }

  // ── SLEEP ───────────────────────────────────────────────────────────────────
  const sleepEvts  = byDomain.sleep || []
  const wakeEvt    = sleepEvts.find(e => e.event === 'wake')
  const sleepEvt   = sleepEvts.find(e => e.event === 'sleep')
  const wakeTime   = wakeEvt?.data?.value ?? null
  const sleepTime  = sleepEvt?.data?.value ?? null

  let durationMinutes = null
  if (wakeTime && sleepTime) {
    const [wh, wm] = wakeTime.split(':').map(Number)
    const [sh, sm] = sleepTime.split(':').map(Number)
    let diff = (wh * 60 + wm) - (sh * 60 + sm)
    if (diff < 0) diff += 1440
    durationMinutes = diff
  }
  const sleep = { wakeTime, sleepTime, durationMinutes, sleepQuality: null }

  // ── WORK ────────────────────────────────────────────────────────────────────
  const workEvts = byDomain.work || []

  const lastShellCmd = workEvts
    .filter(e => e.event === 'shell_command' && e.data?.command)
    .slice(-1)[0]?.data?.command || ''

  let totalProductiveMin = 0, longestSessionMins = 0, entertainmentMin = 0, shoppingMin = 0
  const breakdown = {}, hourMins = {}, projectMentions = {}
  let firstFocusTime = null, lastFocusTime = null

  try {
    let _sessions = JSON.parse(fs.readFileSync(MAC_ACTIVITY_FILE, 'utf8'))
      .filter(s => new Date(s.start).toISOString().split('T')[0] === date)
    // Fallback: if mac_activity has no entries for this date, derive from focus_events.jsonl
    // (written by junior-ax which has higher uptime than junior-events)
    if (_sessions.length === 0) {
      _sessions = getFocusSessionsFromJSONL(date)
      if (_sessions.length > 0) console.log(`[summary] mac_activity empty for ${date}, fell back to focus_events.jsonl (${_sessions.length} sessions)`)
    }
    for (const s of _sessions) {
      const app        = s.app   || ''
      const title      = s.title || ''
      const durationMin = (s.duration_sec || 0) / 60

      const cls = classifySession(app, title, durationMin, lastShellCmd)
      if (!cls) continue

      const { category, weight } = cls

      if (weight > 0) {
        const wMins = durationMin * weight
        breakdown[category] = (breakdown[category] || 0) + wMins
        totalProductiveMin += wMins
        if (durationMin > longestSessionMins) longestSessionMins = durationMin
        if (!firstFocusTime || s.start < firstFocusTime) firstFocusTime = s.start
        if (!lastFocusTime  || s.start > lastFocusTime)  lastFocusTime  = s.start
        const h = new Date(s.start).getUTCHours()
        hourMins[h] = (hourMins[h] || 0) + wMins

        // Extract project name from VSCode-style title "file — project"
        const projMatch = title.match(/—\s*([^—|]{1,29})\s*(?:—|$)/)
        if (projMatch) {
          const proj = projMatch[1].trim()
          projectMentions[proj] = (projectMentions[proj] || 0) + durationMin
        }
      } else if (category === 'ENTERTAINMENT') {
        entertainmentMin += durationMin
      } else if (category === 'SHOPPING') {
        shoppingMin += durationMin
      }
    }
  } catch (e) {
    console.log('[summary] mac_activity read error:', e.message)
  }

  const totalFocusMinutes     = Math.round(totalProductiveMin)
  const longestSessionMinutes = Math.round(longestSessionMins)
  const peakFocusHour = Object.keys(hourMins).length ? Number(topN(hourMins, 1)[0]) : null
  const mainProject   = Object.keys(projectMentions).length
    ? Object.entries(projectMentions).sort((a, b) => b[1] - a[1])[0][0]
    : null
  const topCategories = topN(breakdown, 3)

  // Shell commands give project context for narrative
  const recentCommands = workEvts
    .filter(e => e.event === 'shell_command' && e.data?.command)
    .slice(-5)
    .map(e => e.data.command)

  const work = {
    totalFocusMinutes,
    longestSessionMinutes,
    breakdown,
    topCategories,
    mainProject,
    topApps:             topCategories,
    distractionCount:    Math.round(entertainmentMin / 15),
    entertainmentMinutes: Math.round(entertainmentMin),
    shoppingMinutes:     Math.round(shoppingMin),
    firstFocusTime,
    lastFocusTime,
    peakFocusHour,
    recentCommands,
  }

  // ── MUSIC ───────────────────────────────────────────────────────────────────
  const musicEvts  = (byDomain.music || []).filter(e => e.event === 'song_played')
  const totalSongs = musicEvts.length

  const genreMap = {}, langMap = {}, moodMap = {}, artistMap = {}
  const moodByBlock = { morning: {}, afternoon: {}, evening: {}, night: {} }

  for (const e of musicEvts) {
    const { genre, language, mood, artist } = e.data || {}
    if (genre)    genreMap[genre]    = (genreMap[genre]    || 0) + 1
    if (language) langMap[language]  = (langMap[language]  || 0) + 1
    if (mood)     moodMap[mood]      = (moodMap[mood]      || 0) + 1
    if (artist)   artistMap[artist]  = (artistMap[artist]  || 0) + 1
    const block = e.context?.timeOfDay
    if (block && moodByBlock[block] && mood) {
      moodByBlock[block][mood] = (moodByBlock[block][mood] || 0) + 1
    }
  }

  const moodArc = ['morning', 'afternoon', 'evening', 'night'].map(block => {
    const entries = Object.entries(moodByBlock[block])
    return entries.length ? entries.sort((a, b) => b[1] - a[1])[0][0] : null
  })

  const music = {
    totalSongs,
    genres:          genreMap,
    languages:       langMap,
    moods:           moodMap,
    topArtists:      topN(artistMap, 3),
    moodArc,
    listeningMinutes: Math.round(totalSongs * 3.5),
  }

  // ── BROWSER ─────────────────────────────────────────────────────────────────
  const browserEvts  = byDomain.browser || []
  const catBreakdown = {}, domainCounts = {}
  const searchQueries = []

  for (const e of browserEvts) {
    const { category, domain, searchQuery } = e.data || {}
    if (category) catBreakdown[category] = (catBreakdown[category] || 0) + 1
    if (domain)   domainCounts[domain]   = (domainCounts[domain]   || 0) + 1
    if (searchQuery) searchQueries.push(searchQuery)
  }
  const totalBrowser = browserEvts.length
  const learningRatio = totalBrowser > 0
    ? Math.round(((catBreakdown.learning || 0) / totalBrowser) * 100) / 100
    : null

  const browser = { categoryBreakdown: catBreakdown, topDomains: topN(domainCounts, 5), searchQueries, learningRatio }

  // ── HEALTH ──────────────────────────────────────────────────────────────────
  const healthEvts  = [...(byDomain.health || []), ...(byDomain.workout || [])]
  const hrValues    = healthEvts.map(e => e.data?.heartRate ?? e.data?.restingHR ?? e.data?.hr).filter(Number.isFinite)
  const stepsValues = healthEvts.map(e => e.data?.steps).filter(Number.isFinite)
  const workoutDone = (byDomain.workout || []).some(e => e.event === 'workout_ended')
  const workoutEvt  = (byDomain.workout || []).find(e => e.event === 'workout_ended')

  const health = {
    avgHR:           hrValues.length    ? Math.round(hrValues.reduce((s, v) => s + v, 0) / hrValues.length) : null,
    steps:           stepsValues.length ? Math.max(...stepsValues) : null,
    workoutDone,
    workoutDuration: workoutEvt?.data?.durationMinutes ?? null,
  }

  // ── VOICE ───────────────────────────────────────────────────────────────────
  const voiceEvts   = byDomain.voice || []
  const voiceHours  = {}
  for (const e of voiceEvts) {
    const h = e.context?.hour
    if (h != null) voiceHours[h] = (voiceHours[h] || 0) + 1
  }
  const voice = {
    totalInputs: voiceEvts.length,
    totalWords:  voiceEvts.reduce((s, e) => s + (e.data?.wordCount || 0), 0),
    peakHour:    Object.keys(voiceHours).length ? Number(topN(voiceHours, 1)[0]) : null,
  }

  // ── MOBILE ──────────────────────────────────────────────────────────────────
  const mobileEvts         = byDomain.mobile || []
  const focusModeChanges   = mobileEvts.filter(e => e.event === 'focus_mode').length
  const distractionApps    = [...new Set(mobileEvts.filter(e => e.event === 'app_opened').map(e => e.data?.app).filter(Boolean))]
  const mobile = { wakeTime, sleepTime, focusModeChanges, distractionAppsOpened: distractionApps }

  // ── WEATHER ─────────────────────────────────────────────────────────────────
  const weather = events.find(e => e.context?.weather?.temp_C != null)?.context?.weather ?? null

  // ── DAY SCORE ───────────────────────────────────────────────────────────────
  let dayScore = 0
  if (work.totalFocusMinutes > 120)                                       dayScore += 2
  if (health.workoutDone)                                                  dayScore += 2
  if (work.distractionCount < 3)                                           dayScore += 1
  if (sleep.durationMinutes != null && sleep.durationMinutes > 360)       dayScore += 2
  if (browser.learningRatio != null && browser.learningRatio > 0.5)       dayScore += 1
  if (music.totalSongs > 5)                                                dayScore += 1
  if (wakeTime && parseInt(wakeTime.split(':')[0]) < 9)                   dayScore += 1

  // ── NARRATIVE ───────────────────────────────────────────────────────────────
  const compactStats = {
    date,
    focus:       `${work.totalFocusMinutes}min (${Object.entries(work.breakdown).map(([k, v]) => `${k}: ${Math.round(v)}min`).join(', ') || 'various'})`,
    mainProject: work.mainProject,
    distractions: work.distractionCount,
    entertainment: work.entertainmentMinutes > 0 ? `${work.entertainmentMinutes}min entertainment` : null,
    music:       `${music.totalSongs} songs (${music.topArtists.slice(0, 2).join(', ') || 'various'})`,
    sleep:       wakeTime ? `wake ${wakeTime}` : null,
    workout:     health.workoutDone,
    score:       `${dayScore}/10`,
    weather:     weather ? `${weather.temp_C}°C ${weather.weatherDesc}` : null,
  }

  const narrative = await ollama(
    `Given this day summary for Manvir: ${JSON.stringify(compactStats)}\n` +
    `Write ONE sentence describing what kind of day this was. Be specific, reference actual numbers. ` +
    `Example: "Deep build day — 3.5h focus, mostly VS Code, Punjabi music all evening, no workout, slept at 2am."`
  )

  const summary = {
    date,
    generatedAt: new Date().toISOString(),
    dayScore,
    narrative,
    sleep,
    work,
    music,
    browser,
    health,
    voice,
    mobile,
    weather,
    eventCount: events.length,
  }

  ensureSynthDir()
  fs.writeFileSync(path.join(SYNTH_DIR, `${date}.json`), JSON.stringify(summary, null, 2))

  // Push productivity snapshot into current_state.json (today only)
  if (date === todayUTC()) {
    import('../state/currentState.js').then(({ updateState }) => {
      updateState('productivity', {
        focusMinutesToday:   summary.work.totalFocusMinutes ?? 0,
        breakdown:           summary.work.breakdown ?? {},
        mainProject:         summary.work.mainProject ?? null,
        entertainmentMinutes: summary.work.entertainmentMinutes ?? 0,
        dayScore:            summary.dayScore ?? 0,
      })
    }).catch(() => {})
  }

  return summary
}

export function readDailySummary(date) {
  try {
    return JSON.parse(fs.readFileSync(path.join(SYNTH_DIR, `${date}.json`), 'utf8'))
  } catch { return null }
}

export function readRecentSummaries(days = 14) {
  const summaries = []
  for (let i = 0; i < days; i++) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    const dateStr = d.toISOString().split('T')[0]
    const s = readDailySummary(dateStr)
    if (s) summaries.push(s)
  }
  return summaries.reverse()  // oldest first
}
