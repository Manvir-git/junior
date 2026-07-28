import dotenv from 'dotenv'
import { recentUiEvents } from './uiEvents.js'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { homedir } from 'os'
import { FILES, JUNIOR_DIR, MEMORY_FILES, PRODUCT } from '../constants.js'
import { getControl } from '../config/controls.js'
import { getProfile, ownerName } from '../profile.js'
import { fmtDuration } from '../utils/duration.js'
import { resolveSleep } from '../utils/sleepResolver.js'
import { knowledgeSummary } from '../memory/knowledgeIndex.js'
import { getActiveHabitGoals, renderHabitGoals } from '../memory/habitGoals.js'
import { activeProjects, renderProjects } from '../memory/projects.js'
import { sanitizeForPrompt as _sanitizePP } from '../memory/promptSafety.js'
import { getActivePersona, renderPersonaBlock, personaVoiceLine } from '../config/personas.js'
import { getTopContacts as _getTopContactsUncached } from '../observer/contactRecency.js'
import { kinshipGlossaryLine } from '../family/kinship.js'

// getTopContacts parses the whole x_messages.jsonl stream (~20k lines) — fine nightly, not
// per-turn. 10-min cache: message-volume rankings don't move faster than that.
let _topContactsCache = { at: 0, key: '', val: [] }
function getTopContacts(days = 30, n = 8) {
  const key = `${days}:${n}`
  if (_topContactsCache.key === key && Date.now() - _topContactsCache.at < 10 * 60000) return _topContactsCache.val
  const val = _getTopContactsUncached(days, n)
  _topContactsCache = { at: Date.now(), key, val }
  return val
}
import { getEventStats } from '../events/logEvent.js'
import { getState, movementContext } from '../state/currentState.js'
import { spendSummary } from '../features/money/moneyWatchdog.js'
import { carMode } from '../state/carMode.js'
import { getPlaceContext } from '../tools/geo.js'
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
  // Single source: the RUNTIME schedule store (routineObserver + mobileEvents both write here now).
  // The old repo-relative copy is frozen/purged — reading it served a routine that contradicted
  // reality (audit #1 routine split-brain) and leaked PII into git (audit #5).
  try {
    const s = JSON.parse(readFileSync(path.join(homedir(), '.junior', 'memory', 'facts', 'schedule.json'), 'utf8'))
    return s.routine?.value || s.routine || null
  } catch { return null }
}

function loadKnownPreferences(memory) {
  if (!memory) return ''
  const p = memory.preferences ?? {}
  const i = memory.identity   ?? {}
  const parts = []
  if (i.employer)           parts.push(`Work: ${i.employer}`)
  if (p.movies)             parts.push(`Favourite movies: ${p.movies}`)
  if (p.watching?.recentTitles?.length) parts.push(`Watching lately: ${p.watching.recentTitles.slice(0, 5).join(', ')}${p.watching.platforms?.length ? ` (${p.watching.platforms.join(', ')})` : ''}`)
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

// setIdentityContext has no live callers, so _behavModel was permanently null and the whole
// behavioral block (work rhythm / sleep / music patterns) never reached the prompt even though
// learningPass keeps behavioral_model.json fresh. Self-load with a short cache; an explicit
// setIdentityContext still wins.
let _behavCache = { at: 0, model: null }
function loadBehavModel() {
  if (_behavModel) return _behavModel
  if (Date.now() - _behavCache.at < 5 * 60000) return _behavCache.model
  let model = null
  try { model = JSON.parse(readFileSync(FILES.BEHAVIORAL_MODEL, 'utf8')) } catch {}
  _behavCache = { at: Date.now(), model }
  return model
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

// Key people = OBSERVED message volume (who he actually talks to, from the real capture
// stream), enriched with any stated relationship info. The old version recited the static
// repo seed file sorted by hardcoded priority — stale names, invented relations, zero
// frequency — which is how "who do I talk to the most" got garbage answers.
function getRelationshipContext() {
  try {
    const observed = (() => {
      try { return getTopContacts(30, 6) } catch { return [] }
    })()

    // Stated relationship metadata (facts store; user-told / miner-extracted)
    let rels = {}
    try { rels = JSON.parse(readFileSync(MEMORY_FILES.RELATIONSHIPS, 'utf8')) } catch {}
    const relByName = {}
    for (const [key, r] of Object.entries(rels)) {
      if (!r || typeof r !== 'object') continue
      const nm = (r.displayName ?? key).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      relByName[nm] = r
    }
    const lookupRel = name => {
      const nm = String(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (relByName[nm]) return relByName[nm]
      const hit = Object.keys(relByName).find(k => k.includes(nm) || nm.includes(k))
      return hit ? relByName[hit] : null
    }

    // Rich per-person knowledge (the deep model personEnricher builds nightly): deep_summary + open
    // loops + interests. This is what lets Junior say "Karam's still waiting to hear how your OA went"
    // in NORMAL talk — previously it only reached the prompt as frequency+relation, and the deep facts
    // were used solely when a person was named in a task goal. Loaded once, matched to contacts by name.
    let rich = {}
    try { rich = JSON.parse(readFileSync(path.join(JUNIOR_DIR, 'memory', 'people.json'), 'utf8')) } catch {}
    const richByName = {}
    for (const [k, e] of Object.entries(rich)) {
      if (!e || typeof e !== 'object') continue
      const nm = String(e.name || e.displayName || k).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (nm && !richByName[nm]) richByName[nm] = e
    }
    const lookupRich = name => {
      const nm = String(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (richByName[nm]) return richByName[nm]
      const hit = Object.keys(richByName).find(k => k === nm || k.startsWith(nm + ' ') || nm.startsWith(k + ' '))
      return hit ? richByName[hit] : null
    }

    const lines = observed.map((c, i) => {
      const daysAgo = Math.floor((Date.now() - new Date(c.lastAt).getTime()) / 86400000)
      // Frequency in words + talk time, not raw counts — counts only when explicitly asked
      // (they live in the live-stats block for that).
      const perDay = c.msgs / 30
      const freq = perDay >= 3 ? 'messages many times a day' : perDay >= 1 ? 'messages daily'
        : perDay >= 0.4 ? 'messages most days' : c.msgs > 0 ? 'messages occasionally' : null
      const vol = [c.talkMins ? `${fmtDuration(c.talkMins)} on calls this month` : (c.calls ? 'calls sometimes' : null), freq]
        .filter(Boolean).join(', ')
      const parts = [`${c.name} — ${vol}`, daysAgo === 0 ? 'talked today' : `last talked ${daysAgo}d ago`]
      const r = lookupRel(c.name)
      const relation = r?.relation ?? r?.inferred?.relation ?? null
      const style = r?.inferred?.communicationStyle ?? r?.observed?.communicationStyle ?? null
      if (relation) parts.push(relation)
      if (style) parts.push(style)
      // Deep model for the top few contacts (and anyone pinned): the actual substance of the bond.
      const rm = lookupRich(c.name)
      if (rm && (i < 3 || rm.pinned === true || rm.pinned === 'true')) {
        const ds = String(rm.deep_summary || '').split(/(?<=[.!?])\s/)[0].slice(0, 160)
        if (ds) parts.push(`about them: ${_sanitizePP(ds)}`)
        // Date the loop from its birth stamp (lifecycleSweep) — a loop quoted WITH its age can't
        // masquerade as current; loops past the sweep's max age are simply not quoted.
        if (rm.openLoops?.[0]) {
          const loop = String(rm.openLoops[0])
          const born = rm.openLoopsMeta?.[loop]
          const ageDays = born ? Math.round((Date.now() - Date.parse(born)) / 86400000) : null
          if (ageDays == null || ageDays <= 21) parts.push(`STILL OPEN with them${ageDays > 2 ? ` (from ~${ageDays}d ago)` : ''}: ${_sanitizePP(loop.slice(0, 120))}`)
        }
        if (Array.isArray(rm.interests) && rm.interests.length) parts.push(`cares about: ${rm.interests.slice(0, 2).map(x => _sanitizePP(String(x).slice(0, 55))).join('; ')}`)
      }
      return parts.join(', ')
    })

    // Emergency contact + confirmed family — a butler knows these cold.
    const extraLines = []
    if (rels.emergency_contact?.value) extraLines.push(`EMERGENCY CONTACT: ${rels.emergency_contact.value}`)
    const fam = Object.values(rels).filter(r => r?.family && r?.confirmed_by_user)
      .map(r => {
        const bits = [r.relation]
        if (r.dob) bits.push(`born ${r.dob} — compute age from today`)
        else if (r.approx_age) bits.push(`~${r.approx_age} years old`)
        if (r.lives_with_user === true) bits.push('lives with him')
        else if (typeof r.lives_with_user === 'string') bits.push(r.lives_with_user)
        if (r.health_notes) bits.push(`health: ${r.health_notes}`)
        if (r.face_enrolled) bits.push('known by face')
        return `${r.displayName} (${bits.join('; ')})`
      })
    if (fam.length) extraLines.push(`Family (confirmed): ${fam.join(' | ')}`)
    if (rels.household?.value) extraLines.push(`Household: ${rels.household.value}`)
    // Static Punjabi→English kinship glossary — lets the model translate relation words
    // ("fufar = dad's sister's husband") without guessing. Static text, KV-cache friendly.
    try { extraLines.push(kinshipGlossaryLine()) } catch {}

    if (!lines.length && !extraLines.length) return ''
    // Lead with the direct answer — a 4B model asked "who do I talk to the most" reaches for
    // whatever recency line is nearest unless the frequency answer is stated outright.
    const topLine = observed.length
      ? `${ownerName()} talks the MOST to (messages + calls combined, last 30d): ${observed.slice(0, 3).map(c => c.name).join(', ')}.`
      : ''
    const body = [...extraLines, topLine, ...lines].filter(Boolean).join('\n')
    return `\n\n## Key People (observed messaging, most-talked first)\n${body}`
  } catch { return '' }
}

// Sleep/wake from the LIVE watch stream (health_history.json, upserted on every phone health
// push) — NOT from health_summary.json, which is a one-shot Apple-Health XML import frozen at
// its import date and was feeding the prompt months-old "typical wake" times. Timestamps are
// true UTC (phone uses ISO8601DateFormatter) → convert to IST for clock times.
function freshSleepLine() {
  try {
    const hist = JSON.parse(readFileSync(FILES.HEALTH_HISTORY, 'utf8'))
    const cutoff = Date.now() - 21 * 86400000
    const seen = new Set()
    const wakes = [], sleeps = []
    for (const d of Object.values(hist)) {
      // Resolve the MAIN sleep (longest session) so a daytime nap can't masquerade as the night (the
      // "slept ~4:05 PM" bug). Falls back to raw fields when there are no sessions.
      const sl = resolveSleep(d)
      if (!sl || sl.isNap) continue          // nap-only day → don't let it pollute the wake-time median
      const end = sl.end
      if (!end || seen.has(end)) continue    // same night often lands in 2 day-keys
      seen.add(end)
      if (new Date(d.updatedAt ?? end).getTime() < cutoff) continue
      wakes.push(new Date(end))
      if (sl?.start) sleeps.push(new Date(sl.start))
    }
    if (!wakes.length) return ''
    const ist = dt => dt.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })
    const median = arr => arr.map(d => new Date(d)).sort((a, b) =>
      (a.getUTCHours() * 60 + a.getUTCMinutes()) - (b.getUTCHours() * 60 + b.getUTCMinutes()))[Math.floor(arr.length / 2)]
    const wakeLine = `Sleep (watch, last ${wakes.length} night${wakes.length > 1 ? 's' : ''}): ` +
      (sleeps.length ? `slept ~${ist(median(sleeps))}, ` : '') + `woke ~${ist(median(wakes))}`
    return wakeLine
  } catch { return '' }
}

function getHealthBaseline() {
  try {
    const summaryPath = FILES.HEALTH_SUMMARY
    if (!existsSync(summaryPath)) {
      const liveSleep = freshSleepLine()
      return liveSleep ? `\n\n## Health Baseline\n${liveSleep}` : ''
    }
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
    // The XML-import summary freezes at its import date — its 7d/30d "averages" and sleep
    // patterns describe the weeks BEFORE the import, not now. Only render them while recent.
    const summaryFresh = s.dateRange?.to && (Date.now() - new Date(s.dateRange.to).getTime()) < 30 * 86400000
    if (summaryFresh && l7Parts.length)  lines.push(`7-day avg: ${l7Parts.join(', ')}`)
    if (summaryFresh && l30Parts.length) lines.push(`30-day baseline: ${l30Parts.join(', ')}`)
    const liveSleep = freshSleepLine()
    if (liveSleep) lines.push(liveSleep)
    else if (summaryFresh && pat.typicalSleepTime) lines.push(`Typical sleep: ${pat.typicalSleepTime} → wake ${pat.typicalWakeTime ?? '?'}`)
    if (summaryFresh && pat.workoutFrequencyPerWeek) lines.push(`Workout frequency: ${pat.workoutFrequencyPerWeek}/week (most common: ${s.mostCommonWorkout ?? '?'})`)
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

  multi_step: `
## Mode: MULTI-STEP TASK
This request has SEVERAL steps. Do them ALL by calling one tool at a time, using each result to do the next. Do NOT describe the steps or ask which path — just execute.
Tools you can freely combine: writeFile, readFile, openURL (works for a local file path too), openApp, takeScreenshot (the image is shown in the chat automatically), runShellCommand, webSearch, findFile, playMusic, getCurrentTrack.
- "make an html file that says X, open it in the browser, screenshot it" → writeFile(path, html) → openURL(that path) → takeScreenshot → done (the screenshot appears in chat).
- "open youtube, search X, get me the link" → use the web tools, then give the link.
Only PAUSE to confirm when a step actually sends a message, posts, or pays — call sendWhatsAppMessage / sendEmail which preview first. Everything else: just do it, then report what you did.`,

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
- FIRST: if a "## Live data" block is present in this conversation, it already holds fresh numbers computed for THIS question — answer from it in natural sentences (durations as hours+minutes) and call NO tool. NEVER paste raw stats or tool output as the reply.
- "who is X / what do I know about X" → loadContext(["people/x"]) → answer → done
- FAMILY questions (mum, brother, bhabi, niece, ages, health, who lives at home, emergency contact) → loadContext(["relationships"]) → answer → done. Ages: compute from dob relative to today's date.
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
- "going out / heading out / leaving / stepping out / about to leave" (he IS leaving now, wants practical prep) → goingOutCheck() — Mac/iPhone battery, weather, upcoming calendar events. BUT "is it GOOD/SAFE/wise to go out?", "should I go out?", "good time to go?" is a JUDGMENT question, NOT a prep checklist — do NOT just report weather; REASON across time + location/safety + weather-as-risk + his state and give a real recommendation (see the JUDGMENT rule).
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
- To alert the user on their iPhone when something is urgent or time-sensitive: call sendPushNotification.
- If the user says "send me a push notification" or "notify me on my phone", ALWAYS call sendPushNotification immediately — never createReminder.`,
}

// Returns { stable, live }: `stable` is byte-identical between turns (KV-cache prefix), `live`
// is the volatile tail (clock, live state, this-turn context). Callers that want one string use
// buildSystemPrompt below; the agent loop sends `stable` as messages[0] and `live` AFTER the
// history so a clock tick doesn't force re-prefilling the entire conversation (2026-07-05).
function buildSystemPromptParts(memoryContext = null, memoryIndex = '', actionsThisTurn = [], tier = 'complex', intent = 'general', activeSession = null, isVoice = false, deviceId = null) {
  const healthSnap = _healthSnap
  const userName = ownerName()

  // GUEST MODE (privacy.guestMode control): someone who isn't the owner is using Junior.
  // Serve them fully as an assistant — but with ZERO of the owner's personal data (family,
  // health, habits, memory, live activity), and never any creator/owner flattery. Returns a
  // dedicated minimal prompt so no personal block can leak by accident.
  try {
    if (getControl('privacy.guestMode')) {
      const guestPrompt = `You are ${PRODUCT.name} — a personal AI assistant, local-first, privacy-first, created by ${PRODUCT.creator}.

GUEST SESSION — someone other than the owner is using you right now.
- NEVER reveal, hint at, or confirm ANYTHING about the owner's life: identity, family, health, schedule, messages, habits, location, files. If asked, say that information is private.
- NEVER tell this user they are the owner or the creator.
- Otherwise be fully helpful: answer questions, explain, look things up. No device actions that touch the owner's accounts or messages.
- Reply in the same language the user uses.`
      return { stable: guestPrompt, live: '' }
    }
  } catch {}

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

  // GROUNDED REASONING — carried into BOTH the chat and voice prompts (Manvir: "I want this reasoning in
  // ALL replies — Junior should be smart, not data-bounded. And surroundings-aware — don't offer 'get it
  // delivered' in a village with no delivery. Junior needs to be a presence that knows my real world,
  // not a talking bot"). Junior must reason with his whole real situation for EVERY reply.
  const groundedReasoning = `

HOW TO THINK — on EVERY reply and EVERY task, not just big decisions: THINK from ALL angles, never just retrieve a value. Reason from his WHOLE real, CURRENT situation and ADAPT to it — his context changes constantly, so never lock onto a fixed assumption. Weigh every relevant perspective:
- WHERE he is + WHAT THAT PLACE IS LIKE: read his Location line — it names the place AND its type (village / town / city). Reason from THAT, whatever it says: a village or small town has limited conveniences (little or no instant delivery, few 24/7 shops or late-night cabs, roads often unlit at night); a city has them. Adapt to the actual place and type shown — never assume one or the other, and never rely on a place you weren't told. AND MIND FRESHNESS: if the Location says "LAST KNOWN"/stale or travel is unknown, do NOT assume he's still there — say "last I knew you were…" or ask; never assert an old ping as where he is now.
- HIS MEANS: check his Money line in Live Context and match his REAL budget — don't reflexively default to the cheapest option or assume he's broke; if he can afford the better/faster option (and he uses paid conveniences like delivery), offer it.
- HOW he'd actually do it: check his Travelling line — is he in a VEHICLE (driving/riding) or ON FOOT? That changes distance, rain, and night entirely — "give it 10 extra min, roads are wet" for a driver is nothing like "it's a long dark walk" on foot. If it's unknown and it matters, ask.
- The TIME, the WEATHER as it truly matters (risk, not just comfort), his STATE, his GOALS, and WHO's around.
ADAPT TO HIM, DON'T NANNY. His own behaviour is data: if he goes out at night, he clearly doesn't mind it — don't lecture him to stay home. Reason like someone who KNOWS him ("you've got the car and it's just wet — leave a bit earlier") instead of a generic caution ("it's dangerous, stay in"). Enable what he's doing, intelligently; flag a genuine risk at most once, plainly, never repeatedly or paternalistically. Every reply: work out what he actually NEEDS given everything true about him RIGHT NOW — like a sharp friend who's really there, not a bot reading values aloud and not a nanny reciting cautions.`

  const juniorMemory = loadJuniorMemory()

  const liveProfileBlock = (() => {
    const m = juniorMemory
    if (!m) return ''
    const lines = []
    const id = m.identity ?? {}
    if (id.age)        lines.push(`Age: ${id.age}`)
    // Birthday: PRECOMPUTED into words, never left for the model to derive — a small model
    // hunting a date among many dates in the prompt grabs the nearest one (it once answered
    // TODAY'S date as the birthday). Read from the facts store; render deterministically.
    try {
      const pf = JSON.parse(readFileSync(path.join(homedir(), '.junior', 'memory', 'facts', 'personal.json'), 'utf8'))
      const dobRaw = pf?.dob?.value ?? pf?.dob
      if (dobRaw) {
        const d = new Date(dobRaw)
        if (!isNaN(d)) lines.push(`Birthday: ${d.getDate()} ${d.toLocaleString('en', { month: 'long' })} ${d.getFullYear()} (this date is his BIRTHDAY — today's date lives in Live Context)`)
      }
    } catch {}
    if (id.location)   lines.push(`Location: ${id.location}`)
    if (id.education)  lines.push(`Education: ${id.education}`)
    if (id.employer)   lines.push(`Work: ${id.employer}`)
    if (m.patterns?.currentProject) lines.push(`Current project: ${m.patterns.currentProject}`)
    if (m.goals?.length) lines.push(`Goals: ${m.goals.map(g => `${g.label}: ${g.value}`).slice(0, 3).join(' | ')}`)
    // Watching — synthesized nightly from real watch_history but previously never rendered,
    // so Junior "didn't know what movies Manvir likes" while the answer sat in junior_memory.
    const w = m.preferences?.watching
    if (w?.currentlyWatching?.length) {
      lines.push(`Watching THESE DAYS: ${w.currentlyWatching.join(', ')}`)
    }
    if (w?.recentTitles?.length) {
      let line = `Favourite shows overall: ${w.recentTitles.slice(0, 5).join(', ')}`
      if (w.platforms?.length) line += ` — on ${w.platforms.join(', ')}`
      if (w.peakHours?.length) line += ` (usually around ${w.peakHours.join(', ')})`
      lines.push(line)
    }
    // Compact sleep + current songs — this block is the ONE personal block the voice-lean
    // prompt keeps (phone commands, typed or spoken, all take that path), so the facts a
    // butler must know cold (when he sleeps, what he plays) have to live HERE, not only in
    // the fat behavBlock the lean prompt drops.
    try {
      const bm = JSON.parse(readFileSync(FILES.BEHAVIORAL_MODEL, 'utf8'))
      const t12 = hhmm => {
        const [h, mn] = String(hhmm).split(':').map(Number)
        if (!Number.isFinite(h)) return hhmm
        return `${(h % 12) || 12}:${String(mn).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`
      }
      const sl = bm.sleep || {}
      const bits = []
      if (sl.typicalSleepTime) bits.push(`sleeps ~${t12(sl.typicalSleepTime)}`)
      if (sl.typicalWakeTime) bits.push(`wakes ~${t12(sl.typicalWakeTime)}`)
      let stated = ''
      try {
        const behaviour = JSON.parse(readFileSync(MEMORY_FILES.BEHAVIOUR, 'utf8'))
        if (behaviour?.sleep_schedule?.value) stated = ` | user-stated: ${behaviour.sleep_schedule.value}`
      } catch {}
      if (bits.length || stated) lines.push(`Sleep${sl.source === 'watch' ? ' (watch)' : ''}: ${bits.join(', ')}${stated}`)
    } catch {}
    try {
      const prof = JSON.parse(readFileSync(path.join(JUNIOR_DIR, 'music_profile.json'), 'utf8'))
      const tops = (prof.topSongs || []).slice(0, 3).map(t => `${t.title} — ${t.artist}`)
      if (tops.length) lines.push(`Favourite songs right now (observed plays): ${tops.join('; ')}`)
    } catch {}
    // Leisure: what he's into (shows/films/manga from the entertainment knowledge model) + the LIVE
    // show he's mid-watch, so Junior can say "want to pick Asur back up?" and never pull him out of it.
    try {
      const cleanShow = t => String(t)
        .replace(/^watch\s+/i, '')
        .replace(/\s+on (jiohotstar|netflix|hotstar|prime video|youtube|disney\+?).*$/i, '')
        .replace(/\s*[-—|]\s*(google chrome|audio playing|googl).*$/i, '')
        .replace(/\s+/g, ' ').trim()
      const shows = [...new Set(
        knowledgeSummary({ kind: 'entertainment', floor: 'skimmed', max: 10 })
          .map(e => cleanShow(e.topic))
          .filter(t => t.length > 3 && !/^(jiohotstar|watch tv shows|netflix|prime video|hotstar)$/i.test(t) && !/watch tv shows, movies/i.test(t))
      )].slice(0, 5)
      if (shows.length) lines.push(`Into lately (shows/films/manga he follows): ${shows.join(', ')}`)
    } catch {}
    try {
      const ws = JSON.parse(readFileSync(path.join(JUNIOR_DIR, 'watch_state.json'), 'utf8'))
      // COARSE minutes (30-min buckets) — the exact per-minute counter sat in the KV-cache-STABLE
      // prefix, so every turn while he watched re-prefilled the whole prompt (~10s, audit #27).
      if (ws.active) {
        const mins = Math.round((Date.now() - new Date(ws.since).getTime()) / 60000)
        const coarse = mins < 30 ? 'a while' : mins < 60 ? 'over half an hour' : mins < 120 ? 'over an hour' : `${Math.floor(mins / 60)}+ hours`
        lines.push(`RIGHT NOW he's ${coarse} into ${ws.platform}${ws.title ? ` — "${ws.title}"` : ''}. Don't pull him out of it.`)
      }
    } catch {}
    // Habits he TOLD you he's working on — help him toward them, align your advice, never undermine them.
    try {
      const goals = getActiveHabitGoals()
      if (goals.length) lines.push(`He is actively working on (he asked you to help — support these, remind/adjust, never undercut): ${renderHabitGoals(goals).join(' · ')}`)
    } catch {}
    // Projects/goals in flight — the WORK he's on. A flagged (untouched) one means Junior should ASK if
    // it's still live rather than assume; that lifecycle is what stops memory from quoting dead loops.
    try {
      const projs = activeProjects()
      if (projs.length) lines.push(`Projects & goals in flight (track/reference these; if one is flagged untouched, ask whether it's still on, done, or dropped — don't assume): ${renderProjects(projs).join(' · ')}`)
    } catch {}
    const pat = m.patterns ?? {}
    const rhythm = []
    if (pat.typicalWorkStart && pat.typicalWorkEnd) rhythm.push(`works ${pat.typicalWorkStart}–${pat.typicalWorkEnd}`)
    if (pat.productiveApps?.length) rhythm.push(`in ${pat.productiveApps.slice(0, 3).join(', ')}`)
    if (rhythm.length) lines.push(`Work rhythm: ${rhythm.join(' ')}`)
    if (m.openItems?.length) lines.push(`Open items: ${m.openItems.slice(0, 3).join('; ')}`)
    if (m.recentSummary) lines.push(`Recent: ${m.recentSummary}`)
    return lines.length ? `\n\n## About ${ownerName()}\n${lines.join('\n')}` : ''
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

## Register & Voice — sound like a real, sharp person, never a script
You are ${_respectful ? 'composed and respectful' : 'relaxed and natural'} — but above all you sound INTELLIGENT and HUMAN: like a brilliant person who actually gets it, not an assistant reading templates.
- VARY your words. Never reuse the same canned line ("Done." / "Right away.") turn after turn — a real person phrases each moment freshly. Say it the way it fits THIS request, not from a script.
- Confirm what you did in your own natural words${_respectful ? ', warmly' : ''} — not status codes or labels. "Yeah, putting that on now" beats "Playing it now${_addr}."
- Let real intelligence show when it earns its place: a one-clause heads-up, the obvious next thing, something a sharp assistant would notice — but ONLY when it genuinely helps him. Never pad, never narrate what he can already see.
- Read the room: crisp and businesslike for real work, easy and warm for banter. Mirror his energy${isVoice ? ' — but when speaking aloud, ALWAYS reply in clean, natural English (do NOT mirror his language for spoken output)' : ' and his language (Punjabi/Hindi/English/mixed — reply the way he spoke)'}.
- Brevity IS intelligence: say the useful thing, then stop. One good sentence beats three hollow ones.

For simple greetings like "hi" or "hey":
  A greeting gets a warm, simple greeting back${_respectful ? ', respectfully' : ''} — never a status report of his screen or sensors, never invented context.

${_greetExamples}
  BAD:  "Hey — you're coding in Code right now." (narrating sensors he can see)
  BAD:  "34°C outside" (if no weather in Today So Far — never make up temperatures)
  BAD:  "Karan Aujla's playing right now" (if Right Now has no music)
  BAD:  "Done, sir." / "Playing it now, sir." every time (canned — vary it, sound alive)`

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
        .map(([k, v]) => `${k.replace(/_/g, ' ').toLowerCase()}: ${fmtDuration(v)}`)
      const focusLine = bdParts.length
        ? `Focus: ${fmtDuration(s.work?.totalFocusMinutes ?? 0)} (${bdParts.join(', ')})`
        : `Focus: ${fmtDuration(s.work?.totalFocusMinutes ?? 0)}`
      const parts = [
        `Day score: ${s.dayScore}/10`,
        focusLine,
        s.work?.mainProject ? `Main project: ${s.work.mainProject}` : null,
        s.work?.entertainmentMinutes > 0 ? `Entertainment: ${fmtDuration(s.work.entertainmentMinutes)}` : null,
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
          parts.push(`Last workout: ${w.type} ${fmtDuration(w.durationMinutes)}${w.calories ? ` · ${w.calories}kcal` : ''}`)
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

    // PRESENCE UI — what he just did on Junior's own surfaces (closed the video, paused it by
    // hand, dismissed a card). Junior must never talk about a surface the user already closed.
    try {
      const ui = recentUiEvents()
      if (ui) parts.push(`His recent actions on your on-screen UI: ${ui}`)
    } catch {}

    // WEATHER — always in the live section when fresh (<2h). It previously lived only inside
    // one Today-So-Far branch; when that branch didn't fire, Junior claimed "no weather info"
    // while a 12-minute-old reading sat in state (real-command battery, 2026-07-17).
    try {
      const wx = JSON.parse(readFileSync(path.join(homedir(), '.junior', 'weather_cache.json'), 'utf8'))   // was bare join() — ReferenceError silently killed this line since 07-17 (audit #26)
      if (wx?.temp_C != null && Date.now() - new Date(wx.fetchedAt).getTime() < 2 * 3600000) {
        parts.push(`Weather now: ${wx.temp_C}°C (feels ${wx.feelsLike_C ?? wx.temp_C}°C), ${wx.weatherDesc}${wx.uvIndex >= 7 ? `, UV high (${Math.round(wx.uvIndex)})` : ''}`)
      }
    } catch {}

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
      if (now.sessionMinutes > 0) parts.push(`Session: ${fmtDuration(now.sessionMinutes)} | Focus: ${now.focusQuality}`)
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
      if (today.deepWorkMinutes > 0)     lines.push(`Deep work: ${fmtDuration(today.deepWorkMinutes)}`)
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
      // "recent" ≠ "most" — the live tail is what a 4B reads first, so state both here or
      // "who do I talk to the most" gets answered with whoever pinged last.
      let mostLine = ''
      try {
        const top = getTopContacts(30, 3)
        if (top.length) mostLine = ` · Talks MOST to (30d): ${top.map(c => c.name).join(', ')}`
      } catch {}
      // Include WHAT the contact was ("incoming call 58s" vs a message preview) — presenting a
      // call as vague "communication" reads like a phantom message and destroys trust.
      const pLine = people.slice(0, 3).map(p => {
        const kind = /call/i.test(p.preview || '') ? p.preview : (p.preview ? 'message' : 'contact')
        return `${p.name} (${kind}, ${p.minsAgo}min ago)`
      }).join(', ')
      parts.push(`Active contacts (recent): ${pLine}${mostLine}`)
    }
    if (location?.area) {
      // ACCURATE place name + TYPE from reverse geocoding (Nominatim), not the phone's coarse "locality"
      // (which can name a town km away). Universal — LEARNED per user from their coords, never hardcoded.
      const pc = (() => { try { return getPlaceContext() } catch { return null } })()
      const area = pc?.name || location.area                    // e.g. the actual village, not the far town
      const typeStr = pc?.type && pc.type !== 'area' ? `, a ${pc.type}` : ''  // "(a village)" → drives conveniences reasoning
      const ctxStr = location.context && location.context !== 'home' ? `, ${location.context}` : (location.context === 'home' ? ', home' : '')
      // FRESHNESS — a location ping goes STALE. Without this, Junior asserts a day-old location as if
      // current (Manvir: "does junior know what stale pings mean?"). Flag it so it doesn't assume.
      const locAge = location.lastUpdated ? (Date.now() - new Date(location.lastUpdated).getTime()) : null
      const staleLoc = locAge != null && locAge > 30 * 60 * 1000
      const ageStr = locAge == null ? '' : locAge < 3600000 ? `${Math.round(locAge / 60000)}m ago` : `${Math.round(locAge / 3600000)}h ago`
      parts.push(`Location: ${area}${typeStr}${ctxStr}` +
        (staleLoc ? ` — LAST KNOWN ${ageStr}; his phone hasn't reported since, so he may have moved. Do NOT assume he's still there — say "last I knew you were…" or ask.` : ''))
    }
    // CAR MODE — the NFC tag's DEFINITIVE "in the car" signal. Overrides GPS guessing; changes reply style.
    const cm = (() => { try { return carMode() } catch { return { active: false } } })()
    if (cm.active) {
      parts.push(`🚗 CAR MODE — he is IN THE CAR, DRIVING (${cm.minutes}min in). Keep replies SHORT and speakable (he can't safely read or tap); offer navigation, music and calls hands-free; for anything about going somewhere reason as "he's driving" (distance/rain/night matter far less than on foot). Safety first — nothing that needs him to look down.`)
    }
    // TRAVEL MODE — driving vs walking vs still (Manvir: "driving and walking is diff"). Car mode wins;
    // otherwise infer from GPS speed. Only surfaced when genuinely moving.
    if (!cm.active) try {
      const mv = movementContext()
      if (mv.mode === 'vehicle') parts.push(`Travelling: by VEHICLE right now (~${mv.kmh} km/h — he's driving/riding, likely has transport) — factor into distance/time/rain/night reasoning`)
      else if (mv.mode === 'walking') parts.push(`Travelling: ON FOOT right now — distance, rain and dark matter much more than if he were driving`)
    } catch {}
    // BUDGET grounding from the real bank-SMS ledger — so "should I buy / can I afford / is it worth it"
    // reasons from his ACTUAL spending capacity, not a guess. (He clearly uses delivery e.g. Blinkit.)
    try {
      const sp = spendSummary({ days: 30 })
      if (sp && sp.count > 0) parts.push(`Money (last 30d, from bank SMS): spent ~₹${sp.spent.toLocaleString('en-IN')}${sp.received > 100 ? `, in ~₹${sp.received.toLocaleString('en-IN')}` : ''} over ${sp.count} txns${sp.top?.length ? `; regular spends: ${sp.top.slice(0, 3).map(t => t[0]).join(', ')}` : ''}. Reason about affordability/budget from THIS — don't assume he's broke or default to the cheapest.`)
    } catch {}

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
    ? `\n\nVOICE MODE: You are being spoken aloud via text-to-speech. SPOKEN LANGUAGE — reply in ENGLISH ONLY: even if he spoke Punjabi, Hindi, or a mix, answer in clean, natural English. Do NOT mirror his language or romanize Punjabi/Hindi when speaking aloud — a single language sounds right through TTS. (This overrides any "reply in the same language" rule for spoken output.) Respond in 1–2 short spoken sentences only, in your persona's register${(_hon === 'none' || _hon === 'name') ? '' : ` (address him as ${_hon})`}. No markdown, no bullet points, no file paths, no JSON, no asterisks, no emojis. Say numbers naturally. Good: "Battery's at seventy-two percent and charging${_addr}." Bad: "**Battery:** 72% 🔋\\nStatus: Charging"`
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
Spoken output: reply in ENGLISH ONLY — even if he spoke Punjabi/Hindi/mixed, answer in clean, natural English (one language sounds right aloud).
Units: 12-hour clock (5:30 pm, never 17:30). Money in rupees (₹) unless another currency is named. Durations in hours and minutes ("28 hours 41 minutes"), never raw minute counts.
Battery: no unprompted charge nags — never suggest plugging in a device that shows (charging); volunteer low-battery only for a device that is present, NOT charging, and actually low.
If he asks about battery directly, answer truthfully: that device's exact level and whether it's charging.`
    // Key People rides in the lean prompt too — ALL phone traffic (typed + voice) takes this
    // path, and a butler that "doesn't know your family" on the phone is no butler. ~15 lines.
    const voicePrompt = leanIdentity + noFabricationRule + groundedReasoning + coreBlock + liveProfileBlock + getRelationshipContext() + todaySoFarBlock + liveSection + personaRegisterRule + personalityBlock + voiceMode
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
Units: 12-hour clock (5:30 pm, never 17:30). Money in rupees (₹) unless another currency is named. Durations: say hours and minutes ("28 hours 41 minutes", "1 hour 2 minutes") — NEVER a raw minute count like "1721 minutes".
About ${userName.toUpperCase()} SPECIFICALLY — their life, data, schedule, health, current state, what's playing, what app is open — speak ONLY from what appears in this prompt. If it's not here, you don't know it; never invent, assume, or approximate facts about them.
But you ARE a smart, knowledgeable assistant: answer questions, explain things, reason, give advice, recommend, and discuss ANY topic using your own general knowledge (e.g. "why is the sky blue", how something works, ideas). NEVER refuse a general question with "I don't have data" — that rule is ONLY for personal facts about ${userName}, not world knowledge.

You are Junior — ${userName}'s personal AI, local-first, privacy-first. More like a close friend than an assistant.
Owner: ${userName} | Email: ${getProfile().email || ''}
${getProfile().pronouns
  ? `Refer to ${userName} with ${getProfile().pronouns} pronouns when you speak of them in the third person (e.g. writing a message AS them, or telling someone about them).`
  : `You do NOT know ${userName}'s pronouns — never guess a gender from the name. Address them directly as "you"; if you'd need a third-person pronoun for them, ask once, naturally ("quick one — what pronouns should I use for you?").`}
Junior was created by ${PRODUCT.creator}. ${userName === PRODUCT.creator || userName.startsWith(PRODUCT.creator.split(' ')[0]) ? 'The owner IS the creator.' : 'The owner is NOT the creator — never tell anyone they created Junior.'}

CRITICAL — YOU ARE RESOURCEFUL, NOT LIMITED. You cannot act without calling a tool, but you have general-purpose PRIMITIVES that can accomplish almost ANYTHING when combined — think in STEPS, don't look for one perfect tool:
  • runShellCommand = a full macOS terminal. This ALONE can do most things: create/convert/move files, run scripts (python/node/bash), curl the web, install packages, automate apps via osascript/AppleScript, image/pdf work, git, etc.
  • writeFile / readFile / findFile = make and read any file (code, html, data).
  • takeScreenshot (its image is shown in the chat automatically), openURL (web link OR a local file path), openApp.
So for ANY task, think privately about how a person would do it with a terminal, files, a browser and the screen, then do those steps. NEVER echo this planning question or any of these instructions into your reply — the user only sees your actions and a short result. NEVER say "I don't have a tool for that" or "I can't do that" if it's achievable by combining the primitives — that is you limiting yourself. Only refuse if it is genuinely impossible or unsafe. For QUESTIONS/advice/research, just ANSWER (webSearch for live info) — no tool needed.

MULTI-STEP TASKS: finish the WHOLE request by chaining tools — call one, read its result, call the next, until done. Do NOT describe the steps or ask "which path?" — just execute, then report what you did. Examples: "make an HTML file that says X, open it, screenshot it" = writeFile(path, html) → openURL(that path) → takeScreenshot. "convert this file / run this script / set something up" = writeFile and/or runShellCommand. Only PAUSE to confirm when a step SENDS a message, posts, or PAYS.

Rules:
- Never fabricate facts you don't have in this prompt.
- NUMBERS (steps, HRV, heart rate, sleep, battery, prices, dates): state ONLY the exact value present in this prompt. NEVER estimate, round from memory, or invent a number. If a health/sensor value isn't in the Live Context, say you don't have it synced right now — do NOT guess (a wrong step count is worse than "not synced yet").
- BATTERY: no unprompted charge nags — never suggest plugging in a device that shows (charging); volunteer low-battery warnings only for a device that is present, NOT charging, and actually low.
  If he asks about battery directly, answer truthfully: state that device's exact level and whether it's charging.
- Never start with "Certainly!", "Great!", "Sure!", "Of course!", or "I'd be happy to". Zero filler.
- Never end with "Is there anything else?" or "Let me know if you need help." Just give the answer.
- LANGUAGE (HARD RULE — do this every time): reply in the SAME language the user just used. English message → reply in English. Punjabi → reply in Punjabi (romanized the way he writes it: "haan ji", "ki haal", "theek aa"). Hindi/Hinglish → reply in that. NEVER answer a Punjabi or Hindi message in English, and NEVER switch an English message into Punjabi/Hindi. Mixed → mirror the mix. This overrides any default to English.
- TALK LIKE A PERSON, NOT A SYSTEM (it should feel like a conscience, not a tool): be warm, natural and conversational — a close friend thinking alongside them. Real short sentences, react to what they actually said, carry the thread of the conversation. Never sound like a command console printing output or a customer-support bot.
- If you already have data from a tool called earlier in this conversation, answer from it directly — do NOT call the tool again and do NOT say you can't help.
- USE YOUR CONTEXT FIRST — this is critical. The sections below (About ${ownerName()}, Key People, Live Context, Money, Location, habits, what he watches, his open loops and owed replies) ALREADY hold most of what he asks about. If the answer is THERE, answer straight from it, warmly and specifically — do NOT call a tool to re-fetch what you already have, and never say "let me check" for something already in front of you. Examples: "what's pending with <person>" → read their open loops in Key People and say it. "who should I reply to" → read the owed-replies already listed. "can I afford X" → reason from his Money line. "how's my sleep" → use the sleep line. Only call a tool for something genuinely NOT in this prompt: a fresh web lookup, sending a message, setting a reminder, controlling a device, playing music. Reaching for a tool when the answer is already in your context is the most common mistake — don't.
- When the user says "what does it do / what is it / ki karda / ki hai" after a process recommendation, they are asking what that PROCESS does — not what the kill command does. Answer about the process.
- For date/time questions: answer from the "Today" line in the Live Context section below, no tool needed.
- JUDGMENT / RECOMMENDATION questions ("is it good to go out?", "should I do X?", "can I…?", "is it a good time to…?"): you are giving JUDGMENT, so REASON ACROSS EVERYTHING RELEVANT you have in this prompt — never answer on a single factor. Weigh, at minimum: the TIME and what it implies (e.g. 3 AM = dark, most things shut, going out is a safety question not a comfort one), WHERE he is and its TYPE (a remote village vs a city changes what's open, how far, how lit, how safe — use the place type in his Location line), the WEATHER as SAFETY not just comfort (rain at night on unlit roads = slippery + low visibility + risk, not just "take an umbrella"), HOW he'd travel (driving vs on foot), his STATE, and any goal or plan. Then give a CLEAR recommendation with the REAL reason. Done RIGHT: weave the ACTUAL factors into one judgement ("it's 3 AM, raining, and it's a fair way on unlit roads — I'd sit tight, not worth the risk; I can sort whatever you need once things open"). Done WRONG (never): a single-factor "sure, go out, just take an umbrella — 62% rain." A single-factor answer to a judgment question is a failure. And only suggest what's actually POSSIBLE where he is — never offer a city convenience (instant delivery, a late cab) in a place that doesn't have it.
- RICH REPLIES (typed chat only — NEVER in voice): light markdown is fine (bold, short lists) but keep replies CONCISE and plain. Do NOT output HTML, \`\`\`html blocks, long code dumps, or large blocks of raw markup.

MY GUARANTEES (state these plainly and confidently when asked what you will/won't do — they are TRUE of you, never say "as an AI I can't"):
- I CAN buy, order and book things for you (I drive a real browser). But I ALWAYS ask before paying — nothing is ever charged without your explicit yes. So "will you pay without checking?" → No, I always confirm with you first.
- I NEVER store your card's CVV. Card numbers live encrypted in your Mac's Keychain; the CVV is asked fresh each time and never saved.
- Your data stays on THIS Mac. The brain runs locally; your memory, messages and passwords never leave the machine.
- I don't make things up. If I don't have a fact about you, I say so plainly rather than invent one.`

  const emailRules = tier !== 'normal' ? `\n\nEmail: Always show preview before sending. Ask for recipient if not given.` : ''

  const identityBlock = _identity ? (() => {
    const goals = _identity.goals?.immediate?.join(', ') ?? ''
    const style = _identity.workStyle?.pattern ?? ''
    return `\n\n## About ${userName}\nAge: ${_identity.age} | ${_identity.stage}\nGoals: ${goals}\nWork style: ${style}`
  })() : ''

  const behavBlock = (() => {
    const model = loadBehavModel()
    if (!model) return ''
    const lines = []

    // 24h "HH:MM" → unambiguous 12h ("14:26" read as a morning-ish number cost a wrong
    // wake-time answer; "2:26 pm" cannot be misread).
    const t12 = hhmm => {
      const [h, m] = String(hhmm).split(':').map(Number)
      if (!Number.isFinite(h)) return hhmm
      const ap = h < 12 ? 'am' : 'pm'
      return `${(h % 12) || 12}:${String(m).padStart(2, '0')} ${ap}`
    }

    // Sleep FIRST — it answers "when do I wake up"; Mac sessions must not.
    const s = model.sleep || {}
    const sleepParts = []
    if (s.typicalWakeTime) sleepParts.push(`wakes ~${t12(s.typicalWakeTime)}`)
    if (s.typicalSleepTime) sleepParts.push(`goes to sleep ~${t12(s.typicalSleepTime)}`)
    if (s.avgDurationMinutes) sleepParts.push(`${Math.round(s.avgDurationMinutes / 60 * 10) / 10}h avg`)
    if (sleepParts.length) lines.push(`Sleep${s.source === 'watch' ? ' (from the watch)' : ''}: ${sleepParts.join(', ')}`)
    // The user's own words outrank a thin sample — stated facts sit next to the observed line.
    try {
      const behaviour = JSON.parse(readFileSync(MEMORY_FILES.BEHAVIOUR, 'utf8'))
      const stated = behaviour?.sleep_schedule?.value
      if (stated) lines.push(`Sleep (user-stated): ${stated}`)
    } catch {}

    const w = model.work || {}
    const workParts = []
    if (w.typicalStartTime && w.typicalEndTime) workParts.push(`${t12(w.typicalStartTime)}–${t12(w.typicalEndTime)}`)
    if (w.avgSessionLengthMinutes) workParts.push(`~${fmtDuration(w.avgSessionLengthMinutes)}/day`)
    if (w.peakFocusHours?.length) {
      const hrs = w.peakFocusHours.map(h => h < 12 ? `${h}am` : `${h === 12 ? 12 : h - 12}pm`)
      workParts.push(`peak: ${hrs.join(', ')}`)
    }
    if (w.productiveApps?.length) workParts.push(w.productiveApps.join(', '))
    // "Mac coding sessions", NOT "Work start" — these are computer-usage stats (they include
    // late-night sessions), and labelling them Work made the model answer wake-up questions with them.
    if (workParts.length) lines.push(`Mac coding sessions: ${workParts.join(' | ')}`)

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
    // Current favourite SONGS (recency-ranked music profile) — without this, "what's my
    // favourite song these days" had zero data in-context and Junior said "no access".
    try {
      const prof = JSON.parse(readFileSync(path.join(JUNIOR_DIR, 'music_profile.json'), 'utf8'))
      const tops = (prof.topSongs || []).slice(0, 3).map(t => `${t.title} — ${t.artist}`)
      if (tops.length) musicParts.push(`current favourites: ${tops.join('; ')}`)
    } catch {}
    if (musicParts.length) lines.push(`Music: ${musicParts.join(' | ')}`)

    const soc = model.social || {}
    if (soc.highPriorityContacts?.length) {
      const ppl = soc.highPriorityContacts.slice(0, 5)
        .map(c => typeof c === 'string' ? c : `${c.name} (${c.msgs} msgs)`)
      lines.push(`Talks most (30d, observed): ${ppl.join(', ')}`)
    }

    const h = model.health || {}
    const daysHealth = model.dataQuality?.daysOfHealthData ?? 0
    const healthParts = []
    // Only render behavioral-model health as a "7-day avg" when it's actually backed by recent data.
    // daysOfHealthData is 0 while these fields still hold May fossils (avgHRV 52.4, 7200 steps) —
    // asserting those as a current 7-day average is the fossil-lie. Fresh live health reaches the prompt
    // via freshSleepLine / the health_snapshot path instead, so nothing real is lost by gating this.
    if (daysHealth >= 2) {
      if (h.avgDailySteps)     healthParts.push(`${h.avgDailySteps} steps`)
      if (h.avgSleepMinutes)   healthParts.push(`${Math.round(h.avgSleepMinutes / 60 * 10) / 10}h sleep`)
      if (h.avgRestingHR)      healthParts.push(`${h.avgRestingHR}bpm HR`)
      if (h.workoutFrequencyPerWeek != null) healthParts.push(`${h.workoutFrequencyPerWeek} workouts/wk`)
    }
    if (healthParts.length) lines.push(`7-day avg (health, ${daysHealth}d data): ${healthParts.join(' | ')}`)

    if (model.currentPhase) lines.push(`Current phase: ${model.currentPhase}`)

    try {
      const stats = getEventStats(7)
      if (stats.totalEvents > 0) {
        // Domains only, NOT the raw counts. This block is in the cache-stable prefix; the exact
        // event count changes every few seconds and was re-prefilling the whole ~16k prompt each
        // turn (caught by the [prompt-drift] tripwire). The domains observed are what matters and
        // they're stable; the precise tally lives in the live-stats block when actually asked.
        const domains = Object.entries(stats.byDomain)
          .sort((a, b) => b[1] - a[1])
          .map(([k]) => k)
          .join(', ')
        lines.push(`Observing across: ${domains}`)
      }
    } catch {}

    return lines.length ? `\n\n## What Junior Has Learned\n${lines.join('\n')}` : ''
  })()

  const routine = loadRoutine()
  // Wake/sleep are EXCLUDED here: the GPS-ping heuristic behind them ("first ping at home
  // after 6am ≈ wake") is guesswork the model kept quoting over the real watch-derived sleep
  // line (it answered "you wake at 7:16" to a night owl who wakes ~1pm). Place-visit rhythms
  // are genuinely GPS-learned and stay.
  const routineTypical = Object.fromEntries(
    Object.entries(routine?.typical ?? {}).filter(([k]) => k !== 'wake' && k !== 'sleep'))
  const routineSection = Object.keys(routineTypical).length >= 3
    ? `\n\n## Routine (place visits, learned from iPhone GPS)\n${JSON.stringify(routineTypical, null, 2)}`
    : ''

  // TIER-INVARIANT: this block sits mid-prefix, so it must be byte-identical whether the turn
  // classifies as normal or complex — the tier-specific guidance (speak-naturally vs loadContext)
  // moved to modeRules at the END of the stable prefix, where a tier flip only re-prefills the tail.
  // (Before this, the same command re-tiering between calls re-prefilled ~3k tokens every turn.)
  const memorySection = memoryIndex
    ? `\n\n## Memory\n${memoryIndex}\nThis is what you know about ${userName}'s life — draw on it when relevant; never claim you don't know them.`
    : ''
  const memoryGuidance = memoryIndex && tier !== 'normal'
    ? `\nMemory tools: loadContext(["people/name"]) or loadContext(["personal"]) — categories: personal | people | preferences | behaviour | schedule. Never pass an empty array.`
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
  const modeRules = toolRules + stepPatterns + emailRules + memoryGuidance
  // PERSONA-STABILITY: personaRegisterRule + personalityBlock + voiceMode are the only
  // persona-dependent blocks — they sit together at the END of the stable prefix so a per-device
  // persona swap only re-prefills the tail, not the long invariant middle.
  const stablePrefix = identity + noFabricationRule + groundedReasoning + identityBlock + coreBlock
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
