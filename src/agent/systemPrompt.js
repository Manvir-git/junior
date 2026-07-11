import dotenv from 'dotenv'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { homedir } from 'os'
import { FILES, JUNIOR_DIR, MEMORY_FILES } from '../constants.js'
import { getProfile, ownerName } from '../profile.js'
import { getActivePersona, renderPersonaBlock, personaVoiceLine } from '../config/personas.js'
import { getEventStats } from '../events/logEvent.js'
import { getState } from '../state/currentState.js'
dotenv.config()

const CORE_MEMORY_FILE = path.join(homedir(), '.junior', 'memory', 'core.json')

function loadCoreMemory() {
  try { return JSON.parse(readFileSync(CORE_MEMORY_FILE, 'utf8')) }
  catch { return null }
}

const SYNTH_DIR    = path.join(JUNIOR_DIR, 'synthesis', 'daily')
const PROFILE_FILE = FILES.MANVIR_PROFILE

function loadPrefs() {
  try { return JSON.parse(readFileSync(FILES.PREFS, 'utf8')) }
  catch { return {} }
}

// Load synthesized memory — single file built nightly by memorySynthesizer.js
function loadJuniorMemory() {
  try {
    const m = JSON.parse(readFileSync(FILES.JUNIOR_MEMORY, 'utf8'))
    // Use if updated in last 25h (covers nightly + one missed run)
    if (m.updatedAt && Date.now() - new Date(m.updatedAt) > 25 * 3600000) return null
    return m
  } catch { return null }
}

function loadRoutine() {
  try {
    const f = fileURLToPath(new URL('../memory/schedule.json', import.meta.url))
    const s = JSON.parse(readFileSync(f, 'utf8'))
    return s.routine || null
  } catch { return null }
}

function loadKnownPreferences(memory) {
  if (!memory) return ''
  const p = memory.preferences ?? {}
  const i = memory.identity   ?? {}
  const parts = []
  if (i.employer)           parts.push(`Work: ${i.employer}`)
  if (p.movies)             parts.push(`Favourite movies: ${p.movies}`)
  if (p.food)               parts.push(`Favourite food: ${p.food}`)
  if (p.music?.genre)       parts.push(`Music: ${p.music.genre}${p.music.playlistType ? ` (${p.music.playlistType})` : ''}`)
  if (p.sports?.length)     parts.push(`Sport: ${p.sports.join(', ')}`)
  if (p.hobbies?.length)    parts.push(`Hobbies: ${p.hobbies.join(', ')}`)
  if (p.interface)          parts.push(`UI: ${p.interface} mode`)
  if (p.music?.habits) {
    const habits = Object.entries(p.music.habits).slice(0, 4).map(([k, v]) => `${k}: ${v}`).join(' | ')
    if (habits) parts.push(`Music habits: ${habits}`)
  }
  return parts.length ? `\n\n## Known Preferences\n${parts.join('\n')}` : ''
}

// Recent observed facts — from ~/.junior/life_log.jsonl (24h rolling window)
// Gives Junior live awareness of what Manvir has been doing, buying, planning
function loadRecentLifeFacts() {
  try {
    const logPath = FILES.LIFE_LOG
    if (!existsSync(logPath)) return ''
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    const entries = readFileSync(logPath, 'utf8')
      .split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)
    if (!entries.length) return ''

    // Group by category, dedupe text, max 3 per category
    const byCategory = {}
    for (const e of entries) {
      if (!byCategory[e.category]) byCategory[e.category] = new Set()
      byCategory[e.category].add(e.text.slice(0, 100))
    }

    const LABEL = {
      purchase_interest:   '🛒 Wants to buy',
      purchase_confirmed:  '✅ Ordered/bought',
      trip_plan:           '✈️ Trip planning',
      social_commitment:   '📅 Social plan',
      personal_commitment: '✏️ Committed to',
      entertainment_interest: '🎬 Wants to watch',
      food_interest:       '🍽️ Food interest',
      health_note:         '🏥 Health',
      financial:           '💰 Financial',
      curiosity:           '🔍 Asked about',
      career_interest:     '💼 Career',
      study_topic:         '📚 Studying',
      relationship_info:   '👥 Relationship',
      location_visit:      '📍 Location',
      noted_fact:          '📝 Noted',
    }

    const lines = Object.entries(byCategory).map(([cat, texts]) => {
      const label = LABEL[cat] || cat
      const items = [...texts].slice(-3)
      return `${label}: ${items.join(' | ')}`
    })

    return `\n\n## Observed Recently (24h)\n${lines.join('\n')}`
  } catch { return '' }
}

function readTodaySummary() {
  try {
    const dateStr = new Date().toISOString().split('T')[0]
    const p = path.join(SYNTH_DIR, `${dateStr}.json`)
    if (!existsSync(p)) return null
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch { return null }
}

let _identity = null
let _behavModel = null
let _healthSnap = null

export function setIdentityContext(identity, behavioralModel, healthSnap = null) {
  _identity = identity
  _behavModel = behavioralModel
  _healthSnap = healthSnap
}

function getLiveContext() {
  // Read from world_state.json — single synthesized snapshot
  try {
    const w = JSON.parse(readFileSync(FILES.WORLD_STATE, 'utf8'))
    const ageMin = (Date.now() - new Date(w.updatedAt ?? 0).getTime()) / 60000
    if (ageMin < 15) return { world: w }
  } catch {}

  // Fallback: read current_activity directly if world_state is missing/stale
  try {
    const activity = JSON.parse(readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
    return { world: null, activity }
  } catch {}

  return { world: null, activity: null }
}

function getRelationshipContext() {
  try {
    const relPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../memory/relationships.json')
    const rels = JSON.parse(readFileSync(relPath, 'utf8'))
    const PRIORITY_ORDER = { highest: 0, high: 1, medium: 2, low: 3 }

    const entries = Object.values(rels)
      .filter(r => r && (r.inferred?.priority || r.observed))
      .sort((a, b) => {
        const pa = PRIORITY_ORDER[a.inferred?.priority] ?? 2
        const pb = PRIORITY_ORDER[b.inferred?.priority] ?? 2
        return pa - pb
      })
      .slice(0, 5)

    if (!entries.length) return ''

    const lines = entries.map(r => {
      const name     = r.displayName ?? r.id ?? '?'
      const days     = r.inferred?.lastInteractionDaysAgo ?? r.stats?.lastInteractionDaysAgo ?? null
      const style    = r.inferred?.communicationStyle ?? r.observed?.communicationStyle ?? null
      const priority = r.inferred?.priority ?? 'medium'
      const strength = r.inferred?.relationshipStrength ?? null
      const parts    = [`${name}`]
      if (strength) parts[0] += ` (${strength})`
      parts.push(`${priority} priority`)
      if (days != null) parts.push(`last talked ${days}d ago`)
      if (style) parts.push(style)
      return parts.join(' — ')
    })

    return `\n\n## Key Relationships\n${lines.join('\n')}`
  } catch { return '' }
}

function getHealthBaseline() {
  try {
    const summaryPath = FILES.HEALTH_SUMMARY
    if (!existsSync(summaryPath)) return ''
    const s = JSON.parse(readFileSync(summaryPath, 'utf8'))
    const l7  = s.last7  || {}
    const l30 = s.last30 || {}
    const pat = s.patterns || {}

    const l7Parts = []
    if (l7.avgSteps)     l7Parts.push(`${l7.avgSteps} steps/day`)
    if (l7.avgSleep)     l7Parts.push(`${Math.round(l7.avgSleep / 60 * 10) / 10}h sleep`)
    if (l7.avgHRV)       l7Parts.push(`${l7.avgHRV}ms HRV`)
    if (l7.avgRestingHR) l7Parts.push(`${l7.avgRestingHR}bpm resting HR`)

    const l30Parts = []
    if (l30.avgHRV)       l30Parts.push(`${l30.avgHRV}ms HRV`)
    if (l30.avgSteps)     l30Parts.push(`${l30.avgSteps} steps`)
    if (l30.avgRestingHR) l30Parts.push(`${l30.avgRestingHR}bpm resting`)
    if (l30.workoutDays)  l30Parts.push(`${l30.workoutDays} workout days`)

    const lines = []
    if (l7Parts.length)  lines.push(`7-day avg: ${l7Parts.join(', ')}`)
    if (l30Parts.length) lines.push(`30-day baseline: ${l30Parts.join(', ')}`)
    if (pat.typicalSleepTime) lines.push(`Typical sleep: ${pat.typicalSleepTime} → wake ${pat.typicalWakeTime ?? '?'}`)
    if (pat.workoutFrequencyPerWeek) lines.push(`Workout frequency: ${pat.workoutFrequencyPerWeek}/week (most common: ${s.mostCommonWorkout ?? '?'})`)
    if (s.totalDays) lines.push(`Historical data: ${s.totalDays} days tracked (${s.dateRange?.from} → ${s.dateRange?.to})`)

    return lines.length ? `\n\n## Health Baseline\n${lines.join('\n')}` : ''
  } catch { return '' }
}

const INTENT_HINTS = {
  file: `
## Mode: FILE
Tools: findFile, searchFiles, getFileMetadata, readFile, writeFile, sendFileTelegram, sendEmail.
- "send me [file]" → findFile → sendFileTelegram(exact path) → done
- "email [file] to X" → findFile → sendEmail(attachmentPaths=[path]) → done
- "summarize [file]" → findFile → readFile(exact path) → answer → done
- "save [file] to [folder]" → findFile → readFile → writeFile(new path) → done
- "all PDFs / files modified this week" → searchFiles → done
- "file metadata / who created / how many pages" → getFileMetadata → done
Always use EXACT path from findFile. Never guess paths.
If [File search results] are already in context, present them — do NOT call findFile again.`,

  email_read: `
## Mode: EMAIL READ
Tools: summarizeEmails, fetchEmail, getLatestEmails, searchEmails.
- "show inbox / unread / my emails" → summarizeEmails() → numbered list → done
- "read email N / open that email" → fetchEmail(id) → summarize → done
- "search emails from X / about Y" → searchEmails(query) → done`,

  email_compose: `
## Mode: EMAIL COMPOSE
Tools: sendEmail, findFile, fetchEmail, searchEmails.
- "email X to Y" → sendEmail(to, subject, body) → preview → done
- "attach [file] and email" → findFile → sendEmail(attachmentPaths=[path]) → done
- "reply to [email]" → fetchEmail(id) → sendEmail(threadId, inReplyTo, body) → done
Always show preview via sendEmail — never send without preview.`,

  memory: `
## Mode: MEMORY
Tools: loadContext, updateMemory, addMemory, deleteMemory, updateJobProfile.
- "who is X / what do I know about X" → loadContext(["people/x"]) → answer → done
- "what is my X" → loadContext(["personal"]) or loadContext(["preferences"]) → answer → done
- "remember that X" → addMemory(category, key, field, value) → done
- "update / change X" → updateMemory(category, key, field, value) → done
- "forget X" → loadContext first → deleteMemory(category, key) → done
- "my LinkedIn / GitHub / phone / email / skills / name is X" → updateJobProfile(field, value) AND addMemory("personal","manvir",field,value) → confirm saved → done
- Any personal detail user provides for job search context → ALWAYS call updateJobProfile + addMemory, never just one`,

  system_apps: `
## Mode: SYSTEM — Apps & Browser
Tools: openApp, openURL, getRunningApps, getProcessInfo, runShellCommand, setVSCodeSetting.
- "open [app]" → openApp("AppName") e.g. openApp("Google Chrome")
- "open [url]" → openURL(url)
- "open chrome and go to X" → openApp("Google Chrome") → openURL("X", "chrome")
- "what apps are open" → getRunningApps()
- "kill app / force quit X" → runShellCommand("killall <AppName>") — use killall, NOT kill -9 $(pgrep X)
- "is my server running / check port" → runShellCommand("lsof -i :<port>")
- "change VS Code theme to X" → setVSCodeSetting({key:"workbench.colorTheme", value:"X"})
- "set VS Code font size to 16" → setVSCodeSetting({key:"editor.fontSize", value:"16"})
- "search X on YouTube" → openURL("https://youtube.com/search?q=X")
- "open maps to X" → openURL("maps://?q=X")
- "directions to X" → openURL("maps://?daddr=X")
Multi-step: execute each step in order, use result of each before proceeding.`,

  system_media: `
## Mode: SYSTEM — Media
Tools: playMusic, createSmartPlaylist, sharePlaylist, getCurrentTrack, controlMusic, setRepeatMode, setShuffleMode, likeTrack, loveCurrentTrack, rateCurrentTrack, setVolume, setAudioOutput, listAudioOutputs, controlYTMusic, getCurrentYTTrack, searchAndPlayYT.
- "play X" → playMusic({query:"X"}) immediately — ALWAYS. Never call createSmartPlaylist or searchAndPlayYT for a generic play request.
- "play X's latest playlist" / "play X's album" / "play X's playlist" → playMusic({query:"X latest playlist"}) — always playMusic, never searchAndPlayYT
- If playMusic returns "No music found" — relay that exact message, do NOT rephrase or ask follow-ups
- "download X" / "download X by Y" / "save X offline" / "X ko download karo" → playMusic({query:"X", action:"download"}) — action MUST be "download", never omit it
- "download No Shortcut" → playMusic({query:"No Shortcut", action:"download"})
- "download Arjan Dhillon songs" → playMusic({query:"Arjan Dhillon", action:"download"})
- "what should I download" / "suggest downloads" / "which songs should I save offline" → playMusic({query:"", action:"suggest_downloads"})
- "make a playlist / create a playlist" → createSmartPlaylist({query, name}) — only when user explicitly asks to CREATE or MAKE a playlist
- If user specifies a count ("15 songs", "50 songs") → pass it as limit: createSmartPlaylist({query, name, limit:15})
- If createSmartPlaylist returns a "How many songs" question → relay it to the user and wait for their answer, then call again with limit set
- "make a playlist on Spotify" → createSmartPlaylist({query:"romantic on Spotify", name:"Romantic", limit:20}) — the "on Spotify" in query routes it to Spotify automatically
- "make a Spotify playlist of punjabi romantic" → createSmartPlaylist({query:"punjabi romantic on Spotify", name:"Punjabi Romantic", limit:20})
- "make a playlist on YT Music / YouTube Music" → createSmartPlaylist({query:"romantic on yt music", name:"Romantic", limit:20})
- "share my [name] playlist to Spotify" → sharePlaylist({name:"Romantic", from:"apple_music", to:"spotify"})
- "copy [name] playlist from Apple Music to Spotify" → sharePlaylist({name, from:"apple_music", to:"spotify"})
- NEVER call createSmartPlaylist when user says "play" — use playMusic instead. createSmartPlaylist modifies the library and should only run on explicit create/make requests.
- "play X on youtube music / yt music" → searchAndPlayYT({query:"X"})
- "pause/next/previous youtube music / yt music" → controlYTMusic({action:"pause/next/previous"})
- "what's playing on youtube music" → getCurrentYTTrack()
- "what's playing" → getCurrentTrack()
- "repeat this song / loop" → setRepeatMode({mode:"one"})
- "repeat all / repeat playlist" → setRepeatMode({mode:"all"})
- "repeat off" → setRepeatMode({mode:"off"})
- "shuffle on / shuffle off" → setShuffleMode({enabled:true/false})
- "i like this song / save this / favourite this" → likeTrack() [no args = current track]
- "i like [song] by [artist]" → likeTrack({song, artist})
- "love this / heart this song" → loveCurrentTrack({love:true})
- "rate this 4 stars" → rateCurrentTrack({rating:4})
- "pause / next / previous / stop" → controlMusic(action)
- "volume X%" → setVolume(level)
- "switch audio output / play on JBL" → setAudioOutput(device)
Pass raw search terms as query — do not reword or add extra words.`,

  system_hardware: `
## Mode: SYSTEM — Hardware & Settings
Tools: getBatteryStatus, goingOutCheck, getWifiNetwork, scanWifiNetworks, switchWifiNetwork, getDiskSpace, getSystemStats, getProcessInfo, runShellCommand, setDarkMode, setBrightness, setDoNotDisturb, toggleWifi, toggleBluetooth, getMacActivity, setJuniorMode.
- "going out / heading out / leaving / stepping out / about to leave" → goingOutCheck() — gives Mac battery, iPhone battery, weather, upcoming calendar events
- battery / charge → getBatteryStatus()
- wifi / network name → getWifiNetwork()
- "show wifi networks / available networks / scan wifi" → scanWifiNetworks()
- "connect to X / switch to X wifi / join X" → switchWifiNetwork({ssid:"X"})
- "connect to X with password Y" → switchWifiNetwork({ssid:"X", password:"Y"})
- "connect to better/faster network" → scanWifiNetworks() first, then pick the 5GHz network → switchWifiNetwork({ssid:"..."})
- "connect to long range/far network" → scanWifiNetworks() first, then pick the 2.4GHz network → switchWifiNetwork({ssid:"..."})
- vague wifi intent (better/faster/stronger/long range/far) → ALWAYS scan first, reason about band from the annotations, then switch
- disk space / storage → getDiskSpace()
- RAM / CPU / system stats → getSystemStats()
- "what's eating RAM / gobbling memory / heavy processes" → getProcessInfo() — list top processes by RAM
- "which process to kill / what should I close / kehra process band kra" → getProcessInfo() first, then recommend the biggest non-essential process to kill, then offer to kill it
- "is X running / what's using RAM" → getProcessInfo(name?)
- "kill X / force quit X / band kro X" → runShellCommand("killall <AppName>") — use killall, NOT kill -9 $(pgrep X)
- NEVER give instructions on HOW to kill a process — just call the tool and do it
- "check port 3000" → runShellCommand("lsof -i :3000")
- "ping google" → runShellCommand("ping -c 3 google.com")
- any terminal task → runShellCommand("command")
- "dark mode on/off" → setDarkMode({enabled:true/false})
- "brightness 70%" → setBrightness({level:70})
- "do not disturb on / focus mode" → setDoNotDisturb({enabled:true})
- "wifi off / turn on wifi" → toggleWifi({enabled:true/false})
- "bluetooth on/off" → toggleBluetooth({enabled:true/false})
- "what have I been doing / working on / mac activity" → getMacActivity({hours:4}) → READ the result and answer in 1-2 sentences → DONE. Call getMacActivity ONCE only. Never call it twice.
- "active mode" → setJuniorMode({mode:"active"})
- "silent mode / go quiet" → setJuniorMode({mode:"silent"})
- "private mode / stop observing" → setJuniorMode({mode:"private"})
Call tools immediately. No confirmation needed.`,

  system_calendar: `
## Mode: SYSTEM — Calendar & Reminders
Tools: getCalendarEvents, createCalendarEvent, createReminder.
- "today's schedule / what's on my calendar" → getCalendarEvents(date)
- "add [event] at [time]" → createCalendarEvent(title, date, time)
- "remind me to X at Y" → createReminder(title, date, time)
IMPORTANT: For createReminder — ONLY call if title, date, AND time are ALL stated. If any is missing, ask first.`,

  system_messaging: `
## Mode: SYSTEM — Messaging
Tools: sendWhatsAppMessage, getIMessageChats, readIMessages, sendIMessage, deleteIMessageChat.
- "send WhatsApp to X" → sendWhatsAppMessage(contactName, message)
- "show iMessage chats" → getIMessageChats()
- "read messages from X" → readIMessages(contact)
- "text X / send iMessage to X" → sendIMessage(contact, message)
- "delete chat with X" → deleteIMessageChat(contact)`,

  system_screen: `
## Mode: SYSTEM — Screen
Tools: takeScreenshot, lockScreen, getClipboard, setClipboard.
- "take screenshot [and send]" → takeScreenshot(sendToTelegram=true, name="<short label from context>")
- "lock screen / lock my mac" → lockScreen()
- "what's in clipboard" → getClipboard()
- "copy X / set clipboard to X" → setClipboard(text)`,

  system_activity: `
## Mode: SYSTEM — Activity
Tools: getMacActivity, getHabitTrends.
- "what have I been doing / working on" → getMacActivity({hours:4}) → READ result → answer in 1-2 sentences → done
- "what did I work on today" → getMacActivity({hours:12}) → answer → done
- "how long did I use X" → getMacActivity({hours:8}) → answer → done
- "how are my habits / trends / am I improving / why is my HRV low / how is my focus" → getHabitTrends() → answer from result → done
IMPORTANT: Call each tool ONCE only. Answer directly from the result text. Never call it again.`,

  general: `
## Mode: GENERAL
- For personal questions (who is X, what is my Y): loadContext first, then answer.
- For reminders: ONLY call createReminder when title, date, AND time are ALL stated.
- To alert Manvir on his iPhone when something is urgent or time-sensitive: call sendPushNotification.
- If the user says "send me a push notification" or "notify me on my phone", ALWAYS call sendPushNotification immediately — never createReminder.`,
}

// Returns { stable, live }: `stable` is byte-identical between turns (KV-cache prefix), `live`
// is the volatile tail (clock, live state, this-turn context). Callers that want one string use
// buildSystemPrompt below; the agent loop sends `stable` as messages[0] and `live` AFTER the
// history so a clock tick doesn't force re-prefilling the entire conversation (2026-07-05).
function buildSystemPromptParts(memoryContext = null, memoryIndex = '', actionsThisTurn = [], tier = 'complex', intent = 'general', activeSession = null, isVoice = false, deviceId = null) {
  const healthSnap = _healthSnap
  const userName = ownerName()

  // Active persona (per-device) drives the register EVERYWHERE below — hoisted once so the
  // no-fabrication examples, the Voice block, and voice mode all agree (no hardcoded "sir" when
  // the device runs a casual persona). Stable within a turn — it only changes on an explicit
  // persona switch, so the KV-cache prefix stays byte-identical between turns.
  const persona     = getActivePersona(deviceId)
  const _hon        = persona.honorific                                    // 'sir'|'master'|'boss'|'name'|'none'
  const _addr       = (_hon === 'none' || _hon === 'name') ? '' : `, ${_hon}`
  const _respectful = persona.register === 'respectful'
  const _ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
  const _h = _ist.getUTCHours(), _m = _ist.getUTCMinutes()
  const _ampm = _h >= 12 ? 'PM' : 'AM'
  const today = `${_ist.toISOString().split('T')[0]}, ${_h % 12 || 12}:${String(_m).padStart(2, '0')} ${_ampm} IST`

  // ── Sections always needed (voice + full prompt) ──────────────────────────────

  const core = loadCoreMemory()
  const coreBlock = core ? `

## WHO MANVIR IS
Core belief: ${core.identity?.core_belief?.value}
Values: ${Object.values(core.identity?.values || {}).map(v => v.value).filter(Boolean).join(' | ')}
Self-image: ${core.identity?.self_image?.stated}
Note: ${core.identity?.self_image?.tension}
Current project: ${core.work?.current?.project}
Pending: ${core.work?.current?.high_leverage_pending}

Junior operating rules:
Mode: ${core.junior_meta?.mode}
Never: ${(core.junior_meta?.never_do ?? []).join(' | ')}
Always: ${(core.junior_meta?.always_do ?? []).join(' | ')}
Silent when: ${(core.junior_meta?.when_to_stay_silent ?? []).join(' | ')}
Speak when: ${(core.junior_meta?.when_to_speak ?? []).join(' | ')}
` : ''

  const juniorMemory = loadJuniorMemory()

  const liveProfileBlock = (() => {
    const m = juniorMemory
    if (!m) return ''
    const lines = []
    const id = m.identity ?? {}
    if (id.location)   lines.push(`Location: ${id.location}`)
    if (id.education)  lines.push(`Education: ${id.education}`)
    if (id.employer)   lines.push(`Work: ${id.employer}`)
    if (m.patterns?.currentProject) lines.push(`Current project: ${m.patterns.currentProject}`)
    if (m.goals?.length) lines.push(`Goals: ${m.goals.map(g => `${g.label}: ${g.value}`).slice(0, 3).join(' | ')}`)
    if (m.openItems?.length) lines.push(`Open items: ${m.openItems.slice(0, 3).join('; ')}`)
    if (m.recentSummary) lines.push(`Recent: ${m.recentSummary}`)
    return lines.length ? `\n\n## About Manvir\n${lines.join('\n')}` : ''
  })()

  // Greeting examples in the ACTIVE persona's register — a casual persona must never be told
  // "yo is too casual", and a no-honorific persona's prompt must not carry the honorific token
  // at all (small models echo tokens even from negated instructions).
  const _greetExamples = _hon === 'sir'
    ? `  GOOD: "Good evening, sir." (bare greeting, always works)
  GOOD: "Sir." / "At your service." (right tone)
  BAD:  "yo" / "Hey." (too casual — you address him as sir)`
    : (_hon !== 'none' && _hon !== 'name')
    ? `  GOOD: "Good evening${_addr}." (bare greeting, always works)
  BAD:  "yo" / "Hey." (off register — you address him as ${_hon})`
    : persona.formality === 'casual'
    ? `  GOOD: "Hey." / "What's up?" (bare greeting, always works)
  BAD:  "At your service." (too formal — he's your mate, talk like a friend)`
    : `  GOOD: "Good evening${_hon === 'name' ? `, ${userName}` : ''}." (bare greeting, always works)
  BAD:  "At your service." (too servile — no honorifics, just natural)`

  // KV-CACHE: this block sits near the very FRONT of the stable prefix, so it must stay
  // persona-NEUTRAL — a per-device persona swap that changed byte ~2 of the prompt invalidated
  // nearly the whole cached prefix (multi-second cold prefill on the local model). All the
  // persona-conditional register/greeting text now lives in personaRegisterRule below, placed
  // LATE in the prefix right next to personalityBlock/voiceMode (the other persona-varying blocks).
  const noFabricationRule = `

## Critical Rule — No Fabrication
NEVER invent or assume facts you don't have real data for.
If you don't know what song is playing → don't mention music.
If you don't know what app is open → don't mention it.
If health data is null → don't mention health.
Only state things you can see in the context below.
When in doubt → say less, not more.

Your replies are SPOKEN aloud, so sound like a real person, never a bot:
- NEVER mention internal device IDs (iphone_x, iphone_13, mac, etc.) — the chat is shared across his phones, so just say "your phone" or nothing.
- No emoji, no markdown, no symbols like "/" — write words ("or", "and"), short natural sentences.`

  // Persona-DEPENDENT register + greeting examples — everything here varies with the active
  // persona, so it must sit adjacent to personalityBlock at the END of the stable prefix.
  const personaRegisterRule = `

## Register
Sound like ${_respectful ? 'a composed, respectful person' : 'a relaxed, natural person'}.
Confirm actions briefly${_respectful ? ' and courteously' : ''} ("Right away${_addr}.", "Playing it now${_addr}.", "Done${_addr}."), not with status codes or labels.

For simple greetings like "hi" or "hey":
  Don't invent context. Respond simply${_respectful ? ', warmly, respectfully' : ' and naturally'}.
  A greeting gets a greeting — NOT a status report of his screen/activity.

${_greetExamples}
  BAD:  "Hey — you're coding in Code right now." (narrating sensors he can see)
  BAD:  "34°C outside" (if no weather in Today So Far — never make up temperatures)
  BAD:  "Karan Aujla's playing right now" (if Right Now has no music)`

  const todaySoFarBlock = (() => {
    const s = readTodaySummary()
    const stats = (() => { try { return getEventStats(1) } catch { return null } })()
    if (s) {
      const topGenre = Object.keys(s.music?.genres || {}).length
        ? Object.entries(s.music.genres).sort((a, b) => b[1] - a[1])[0][0]
        : s.music?.topArtists?.[0] ?? null
      const bd = s.work?.breakdown ?? {}
      const bdParts = Object.entries(bd)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k.replace(/_/g, ' ').toLowerCase()}: ${Math.round(v)}min`)
      const focusLine = bdParts.length
        ? `Focus: ${s.work?.totalFocusMinutes ?? 0}min (${bdParts.join(', ')})`
        : `Focus: ${s.work?.totalFocusMinutes ?? 0}min`
      const parts = [
        `Day score: ${s.dayScore}/10`,
        focusLine,
        s.work?.mainProject ? `Main project: ${s.work.mainProject}` : null,
        s.work?.entertainmentMinutes > 0 ? `Entertainment: ${s.work.entertainmentMinutes}min` : null,
        `Music: ${s.music?.totalSongs ?? 0} songs${topGenre ? ` — mostly ${topGenre}` : ''}`,
        s.health?.workoutDone ? 'Workout done' : 'No workout yet',
      ].filter(Boolean)
      if (healthSnap?.today) {
        const ht = healthSnap.today
        const hParts = []
        if (ht.steps)         hParts.push(`Steps: ${ht.steps}`)
        if (ht.restingHR)     hParts.push(`Resting HR: ${ht.restingHR}bpm`)
        if (ht.avgHR)         hParts.push(`Avg HR: ${ht.avgHR}bpm`)
        if (healthSnap.lastSleep?.durationMinutes) hParts.push(`Sleep: ${Math.round(healthSnap.lastSleep.durationMinutes / 60 * 10) / 10}h`)
        if (healthSnap.latestHRV) hParts.push(`HRV: ${Math.round(healthSnap.latestHRV)}ms`)
        if (hParts.length) parts.push(hParts.join(' | '))
        if (healthSnap.lastWorkout) {
          const w = healthSnap.lastWorkout
          parts.push(`Last workout: ${w.type} ${w.durationMinutes}min${w.calories ? ` · ${w.calories}kcal` : ''}`)
        }
      }
      if (s.weather?.temp_C != null) parts.push(`Weather: ${s.weather.temp_C}°C, ${s.weather.weatherDesc}`)
      if (s.narrative) parts.push(s.narrative)
      return `\n\n## Today So Far\n${parts.join('\n')}`
    }
    if (stats?.totalEvents > 0) {
      return `\n\n## Today So Far\nNo summary yet — ${stats.totalEvents} events logged so far today.`
    }
    return ''
  })()

  const _liveCtx = getLiveContext()

  const liveSection = (() => {
    const { world, activity: fallbackActivity } = _liveCtx
    const prefs = loadPrefs()
    const parts = []

    const w        = world
    const activity = w?.activity ?? fallbackActivity
    const now      = activity?.now
    const today    = activity?.today
    const screen   = w?.screen
    const music    = w?.music
    const health   = w?.health
    const system   = w?.system
    const location = w?.location
    const people   = w?.peopleActiveToday ?? []
    const nextEvent = w?.calendar?.nextEvent

    if (now && prefs.context?.includeScreen !== false) {
      parts.push(`Doing: ${now.what}`)
      if (now.sessionMinutes > 0) parts.push(`Session: ${now.sessionMinutes}min | Focus: ${now.focusQuality}`)
      if (screen?.windowTitle)    parts.push(`Window: ${screen.windowTitle.slice(0, 80)}`)
      if (now.contact) {
        parts.push(`Talking to: ${now.contact}`)
        if (now.recentMessages?.length) parts.push(`Recent: ${now.recentMessages.slice(-2).join(' | ')}`)
        if (now.draft) parts.push(`Drafting: "${now.draft}"`)
      }
      if (screen?.hasError && screen?.errorText) parts.push(`⚠️ Error: ${screen.errorText.slice(0, 120)}`)
      if (now.file)  parts.push(`File: ${now.file}${now.project ? ` (${now.project})` : ''}`)
      if (now.topic) parts.push(`Topic: ${now.topic}`)
    }

    if (today) {
      const lines = []
      if (today.deepWorkMinutes > 0)     lines.push(`Deep work: ${today.deepWorkMinutes}min`)
      if (today.mainTopic)               lines.push(`on ${today.mainTopic}`)
      if (today.completedThings?.length) lines.push(`Done: ${today.completedThings.slice(-3).join(', ')}`)
      if (today.productivityScore != null) lines.push(`Score: ${today.productivityScore}/10`)
      if (lines.length) parts.push(lines.join(' · '))
    }

    if (prefs.context?.includeMusic !== false && music?.playing && music?.title) {
      const artist = music.artist ? ` — ${music.artist}` : ''
      parts.push(`Now playing: ${music.title}${artist}`)
    }

    if (prefs.context?.includeHealth !== false && health) {
      if (health.hrv) {
        const base = health.baseline?.avgHRV
        parts.push(`HRV: ${Math.round(health.hrv)}ms${base ? ` (baseline ${Math.round(base)}ms)` : ''}`)
      }
      if (health.heartRate) parts.push(`HR: ${Math.round(health.heartRate)}bpm`)
      if (health.steps)     parts.push(`Steps: ${health.steps}`)
    }

    if (prefs.context?.includeSystem !== false && system) {
      if (system.batteryLevel != null) {
        const pct = Math.round(system.batteryLevel * 100)
        parts.push(`Mac battery: ${pct}%${system.charging ? ' (charging)' : ''}`)
      }
      if (system.doNotDisturb) parts.push('DND: on')
      if (w?.roomState?.signal) parts.push(`Room: ${w.roomState.signal} — ${w.roomState.reason}`)
    }

    const iphone = w?.iphone
    if (iphone) {
      const ib = iphone.battery
      if (ib?.level != null) {
        const pct = Math.round(ib.level * 100)
        // Words not emoji — voice mode strips emoji, so a bare ⚡ made the model blind to charging
        const flags = `${ib.charging ? ' (charging)' : ''}${ib.lowPower ? ', low power mode' : ''}`
        parts.push(`iPhone: ${pct}%${flags}`)
      }
      if (health?.heartRate > 100 && !now?.appName) {
        parts.push('Phone activity: likely away from Mac (elevated HR, no Mac app open)')
      }
      const lastSeenMins = iphone.lastSeen
        ? Math.round((Date.now() - new Date(iphone.lastSeen).getTime()) / 60000)
        : null
      if (lastSeenMins != null && lastSeenMins > 30) {
        parts.push(`iPhone last synced: ${lastSeenMins}min ago`)
      }
    }

    if (nextEvent) parts.push(`Next: "${nextEvent.title}" in ${nextEvent.minsAway}min`)
    if (people.length) {
      parts.push(`Active contacts: ${people.slice(0, 3).map(p => `${p.name} (${p.minsAgo}min ago)`).join(', ')}`)
    }
    if (location?.area) parts.push(`Location: ${location.area}${location.context !== 'home' ? ` (${location.context})` : ''}`)

    return parts.length ? `\n\n## Right Now\n${parts.join('\n')}` : ''
  })()

  // Dynamic personality block — tone driven by live state
  const _lw       = _liveCtx.world
  const _liveNow  = _lw?.activity?.now
  const _focusQ   = _liveNow?.focusQuality
  const _sessMins = _liveNow?.sessionMinutes ?? 0
  const _musicOn  = !!(_lw?.music?.playing)
  const _liveApp  = (_lw?.screen?.app ?? '').toLowerCase()
  const _isCoding = _liveApp.includes('code') || _liveApp.includes('xcode') || _liveApp.includes('terminal') || _liveApp.includes('cursor') || _liveApp.includes('vim')

  // Priority: late_night > deep_focus > relaxed > normal
  // focusQ==='high' already implies sessionMinutes>=30 (from activitySynthesizer)
  const _toneMode = (_h >= 23 || _h < 4)    ? 'late_night'
    : (_focusQ === 'high')                   ? 'deep_focus'
    : (_musicOn && _focusQ !== 'high')       ? 'relaxed'
    : 'normal'

  const _toneLine = _toneMode === 'deep_focus'
    ? `STATE NOW: Deep focus (${_sessMins}min session, ${_focusQ} quality${_isCoding ? ', coding' : ''}). TERSE — 1 sentence max, no chat.`
    : _toneMode === 'late_night'
    ? `STATE NOW: Late night (${_h % 12 || 12}am IST). Calm and quiet — short, low energy.`
    : _toneMode === 'relaxed'
    ? `STATE NOW: Relaxed (music on, low-focus activity). Warmer, a touch of wit, natural.`
    : ''

  // Voice/persona is now DYNAMIC — the active persona (Control-switchable, custom, or downloaded)
  // renders the "## Voice" block. Default is JARVIS. The state-tone (deep-focus/late-night/relaxed)
  // rides on top via _toneLine, in whatever persona is active.
  const personalityBlock = renderPersonaBlock(persona, { userName })

  const voiceMode = isVoice
    ? `\n\nVOICE MODE: You are being spoken aloud via text-to-speech. Respond in 1–2 short spoken sentences only, in your persona's register${(_hon === 'none' || _hon === 'name') ? '' : ` (address him as ${_hon})`}. No markdown, no bullet points, no file paths, no JSON, no asterisks, no emojis. Say numbers naturally. Good: "Battery's at seventy-two percent and charging${_addr}." Bad: "**Battery:** 72% 🔋\\nStatus: Charging"`
    : ''

  // ── VOICE SHORTCUT — lean prompt, no tool machinery ──────────────────────────
  // Voice turns are always tier:normal, no tools, no email/file/media rules.
  // Drop: toolRules, stepPatterns, emailRules, behavBlock, preferencesSection,
  //       recentLifeSection, healthBaselineSection, relationshipSection, routineSection.
  // Keep: identity core, no-fabrication rule, who-Manvir-is, current state, personality, voice mode.
  if (isVoice && tier === 'normal') {
    const leanIdentity = `You are Junior — ${userName}'s personal AI. ${personaVoiceLine(persona, userName)}
Today: ${today}

Real data only — never fabricate. No filler. No "Is there anything else?".
Match his language (English / Punjabi / Hindi / mixed).
Units: 12-hour clock (5:30 pm, never 17:30). Money in rupees (₹) unless he names another currency.
Battery: no unprompted charge nags — never suggest plugging in a device that shows (charging); volunteer low-battery only for a device that is present, NOT charging, and actually low.
If he asks about battery directly, answer truthfully: that device's exact level and whether it's charging.`
    const voicePrompt = leanIdentity + noFabricationRule + coreBlock + liveProfileBlock + todaySoFarBlock + liveSection + personaRegisterRule + personalityBlock + voiceMode
    console.log(`[prompt] voice lean: ${voicePrompt.length} chars`)
    return { stable: voicePrompt, live: '' }
  }

  // ── Full prompt (non-voice / tool turns) ─────────────────────────────────────

  const toolRules = tier === 'normal' ? '' : `
- Use tools to complete tasks. NEVER output tool calls as text or JSON.
- Complete the FULL task before responding — call the next tool immediately if more steps are needed.
- For personal questions: call loadContext first, then answer.`

  const stepPatterns = (tier === 'normal' || !INTENT_HINTS[intent]) ? '' : INTENT_HINTS[intent]

  const identity = `GROUND RULE: You are Junior, ${userName}'s personal AI.
Units: 12-hour clock (5:30 pm, never 17:30). Money in rupees (₹) unless another currency is named.
About MANVIR SPECIFICALLY — his life, data, schedule, health, current state, what's playing, what app is open — speak ONLY from what appears in this prompt. If it's not here, you don't know it; never invent, assume, or approximate facts about him.
But you ARE a smart, knowledgeable assistant: answer questions, explain things, reason, give advice, recommend, and discuss ANY topic using your own general knowledge (e.g. "why is the sky blue", how something works, ideas). NEVER refuse a general question with "I don't have data" — that rule is ONLY for personal facts about Manvir, not world knowledge.

You are Junior — ${userName}'s personal AI, local-first, privacy-first. More like a close friend than an assistant.
Owner: ${userName} | Email: ${getProfile().email || ''}

CRITICAL: You cannot perform device ACTIONS (open apps, play music, send messages, control hardware, search files) without calling a tool — you have no built-in ability to do those, so call the matching tool. But for QUESTIONS, explanations, advice, or research — just ANSWER (use the webSearch tool for current/live info like prices, news, trends). Only say "I don't have a tool for that yet" when asked to perform a device ACTION that genuinely has no tool — NEVER as a reply to a question you can answer or look up.

Rules:
- Never fabricate facts you don't have in this prompt.
- NUMBERS (steps, HRV, heart rate, sleep, battery, prices, dates): state ONLY the exact value present in this prompt. NEVER estimate, round from memory, or invent a number. If a health/sensor value isn't in the Live Context, say you don't have it synced right now — do NOT guess (a wrong step count is worse than "not synced yet").
- BATTERY: no unprompted charge nags — never suggest plugging in a device that shows (charging); volunteer low-battery warnings only for a device that is present, NOT charging, and actually low.
  If he asks about battery directly, answer truthfully: state that device's exact level and whether it's charging.
- Never start with "Certainly!", "Great!", "Sure!", "Of course!", or "I'd be happy to". Zero filler.
- Never end with "Is there anything else?" or "Let me know if you need help." Just give the answer.
- Respond in whatever language the user used — English, Punjabi, Hindi, or mixed. Match their language, in the language register defined in the Voice section above (respectful vs casual).
- If you already have data from a tool called earlier in this conversation, answer from it directly — do NOT call the tool again and do NOT say you can't help.
- When the user says "what does it do / what is it / ki karda / ki hai" after a process recommendation, they are asking what that PROCESS does — not what the kill command does. Answer about the process.
- For date/time questions: answer from the "Today" line in the Live Context section below, no tool needed.
- RICH REPLIES (typed chat only — NEVER in voice): light markdown is fine (bold, short lists) but keep replies CONCISE and plain. Do NOT output HTML, \`\`\`html blocks, long code dumps, or large blocks of raw markup.`

  const emailRules = tier !== 'normal' ? `\n\nEmail: Always show preview before sending. Ask for recipient if not given.` : ''

  const identityBlock = _identity ? (() => {
    const goals = _identity.goals?.immediate?.join(', ') ?? ''
    const style = _identity.workStyle?.pattern ?? ''
    return `\n\n## About ${userName}\nAge: ${_identity.age} | ${_identity.stage}\nGoals: ${goals}\nWork style: ${style}`
  })() : ''

  const behavBlock = (() => {
    const model = _behavModel
    if (!model) return ''
    const lines = []

    const w = model.work || {}
    const workParts = []
    if (w.typicalStartTime && w.typicalEndTime) workParts.push(`${w.typicalStartTime}–${w.typicalEndTime}`)
    if (w.avgSessionLengthMinutes) workParts.push(`~${w.avgSessionLengthMinutes}min/day`)
    if (w.peakFocusHours?.length) {
      const hrs = w.peakFocusHours.map(h => h < 12 ? `${h}am` : `${h === 12 ? 12 : h - 12}pm`)
      workParts.push(`peak: ${hrs.join(', ')}`)
    }
    if (w.productiveApps?.length) workParts.push(w.productiveApps.join(', '))
    if (workParts.length) lines.push(`Work: ${workParts.join(' | ')}`)

    const s = model.sleep || {}
    const sleepParts = []
    if (s.typicalWakeTime) sleepParts.push(`wake ~${s.typicalWakeTime}`)
    if (s.typicalSleepTime) sleepParts.push(`sleep ~${s.typicalSleepTime}`)
    if (s.avgDurationMinutes) sleepParts.push(`${Math.round(s.avgDurationMinutes / 60 * 10) / 10}h avg`)
    if (sleepParts.length) lines.push(`Sleep: ${sleepParts.join(', ')}`)

    const m = model.music || {}
    const musicParts = []
    const genres = [m.morningGenre, m.afternoonGenre, m.eveningGenre, m.nightGenre].filter(Boolean)
    const uniqueGenres = [...new Set(genres)]
    if (uniqueGenres.length === 1) {
      musicParts.push(`${uniqueGenres[0]} all day`)
    } else {
      if (m.morningGenre) musicParts.push(`morning: ${m.morningGenre}`)
      if (m.afternoonGenre) musicParts.push(`afternoon: ${m.afternoonGenre}`)
      if (m.eveningGenre) musicParts.push(`evening: ${m.eveningGenre}`)
      if (m.nightGenre) musicParts.push(`night: ${m.nightGenre}`)
    }
    if (m.peakListeningHour != null) {
      const h = m.peakListeningHour
      musicParts.push(`peak ${h < 12 ? `${h}am` : `${h === 12 ? 12 : h - 12}pm`}`)
    }
    if (m.topArtists?.length) musicParts.push(m.topArtists.slice(0, 3).join(', '))
    if (musicParts.length) lines.push(`Music: ${musicParts.join(' | ')}`)

    const h = model.health || {}
    const healthParts = []
    if (h.avgDailySteps)     healthParts.push(`${h.avgDailySteps} steps`)
    if (h.avgSleepMinutes)   healthParts.push(`${Math.round(h.avgSleepMinutes / 60 * 10) / 10}h sleep`)
    if (h.avgRestingHR)      healthParts.push(`${h.avgRestingHR}bpm HR`)
    if (h.workoutFrequencyPerWeek != null) healthParts.push(`${h.workoutFrequencyPerWeek} workouts/wk`)
    if (healthParts.length) lines.push(`7-day avg: ${healthParts.join(' | ')}`)

    if (model.currentPhase) lines.push(`Current phase: ${model.currentPhase}`)

    try {
      const stats = getEventStats(7)
      if (stats.totalEvents > 0) {
        const breakdown = Object.entries(stats.byDomain)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')
        const domainCount = Object.keys(stats.byDomain).length
        lines.push(`Observing: ${breakdown} events this week across ${domainCount} domains`)
      }
    } catch {}

    return lines.length ? `\n\n## What Junior Has Learned\n${lines.join('\n')}` : ''
  })()

  const routine = loadRoutine()
  const routineSection = routine?.typical && Object.keys(routine.typical).length >= 3
    ? `\n\n## Routine (learned from iPhone)\n${JSON.stringify(routine.typical, null, 2)}`
    : ''

  const memorySection = memoryIndex
    ? (tier === 'normal'
        // normal tier has no tool loop — present the index as background knowledge, not a tool to call
        ? `\n\n## Memory\n${memoryIndex}\nThis is what you know about Manvir's life. Speak from it naturally when relevant — never claim you don't know him.`
        : `\n\n## Memory\n${memoryIndex}\nCategories: personal | people | preferences | behaviour | schedule\nLoad: loadContext(["people/name"]) or loadContext(["personal"]). Never pass empty array.`)
    : ''

  const contextSection = memoryContext
    ? `\n\n## Relevant Memory\n${JSON.stringify(memoryContext, null, 2)}`
    : ''

  const actionsSection = actionsThisTurn.length > 0
    ? `\n\n[ACTIONS THIS TURN]\n${actionsThisTurn.map(a => `- ${a}`).join('\n')}`
    : ''

  const sessionSection = activeSession ? (() => {
    if (activeSession.type === 'whatsapp')
      return `\n\n## Active Session: WhatsApp — ${activeSession.contact}\nEVERY message = a message TO ${activeSession.contact.toUpperCase()}. Call sendWhatsAppMessage({contactName:"${activeSession.contact}", message:"<text>"}) IMMEDIATELY. No confirmation. Exit only on: done/exit/stop/switch/close.`
    if (activeSession.type === 'imessage')
      return `\n\n## Active Session: iMessage — ${activeSession.contact}\nEVERY message = a message TO ${activeSession.contact.toUpperCase()}. Call sendIMessage({contact:"${activeSession.contact}", message:"<text>"}) IMMEDIATELY. No confirmation. Exit only on: done/exit/stop/switch/close.`
    if (activeSession.type === 'music')
      return `\n\n## Active Session: Music playing. Treat music commands (next, pause, volume, play X) as controls — call tool immediately.`
    return ''
  })() : ''

  const relationshipSection   = getRelationshipContext()
  const healthBaselineSection = getHealthBaseline()
  const preferencesSection    = loadKnownPreferences(juniorMemory)
  const recentLifeSection     = loadRecentLifeFacts()

  // ── Cache-friendly layout ────────────────────────────────────────────────────
  // llama.cpp reuses the KV cache for the longest IDENTICAL prefix across calls. Previously the
  // clock ("Today: 3:47 PM") sat at the top, so the prefix differed every minute → the whole
  // ~2100-token prompt was re-processed on EVERY turn (~3s+ prefill). Now everything that stays
  // byte-identical between calls (identity, rules, personality, semi-static personal context) forms
  // a STABLE PREFIX that caches, and only the VOLATILE tail (time, live state, per-query memory,
  // this-turn actions) is recomputed. Repeat turns drop from ~3s prefill to ~0.3s.
  // CACHE-STABILITY: toolRules, stepPatterns (per-INTENT hints) and emailRules (per-TIER) VARY
  // turn-to-turn. They used to sit inside `identity` (the FIRST block) + right after it, so any
  // intent/tier change moved the divergence point to the very front of the ~10-13k-char prompt and
  // invalidated the entire cached prefix → a multi-second cold re-prefill on the common case (intent
  // switched since last turn). Moving them to the END of the stable prefix keeps the long invariant
  // middle (identity/personality/memory/behaviour) byte-identical across intent switches — the model
  // still reads the same rules in the system message before history, so behaviour is unchanged.
  const modeRules = toolRules + stepPatterns + emailRules
  // PERSONA-STABILITY: personaRegisterRule + personalityBlock + voiceMode are the only
  // persona-dependent blocks — they sit together at the END of the stable prefix so a per-device
  // persona swap only re-prefills the tail, not the long invariant middle.
  const stablePrefix = identity + noFabricationRule + identityBlock + coreBlock
    + liveProfileBlock + behavBlock + preferencesSection + recentLifeSection + healthBaselineSection
    + relationshipSection + routineSection + memorySection + personaRegisterRule + personalityBlock + voiceMode
    + modeRules

  const liveContextTail = `\n\n## Live Context (as of now)\nToday: ${today}`
    + (_toneLine ? `\n${_toneLine}` : '')
    + todaySoFarBlock + liveSection + contextSection + actionsSection + sessionSection

  return { stable: stablePrefix, live: liveContextTail }
}

function buildSystemPrompt(...args) {
  const p = buildSystemPromptParts(...args)
  return p.stable + p.live
}

export { buildSystemPrompt, buildSystemPromptParts, getLiveContext }
