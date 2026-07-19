import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import dotenv from 'dotenv'
dotenv.config()

import { FILES, TIMING, TRIGGERS, MEMORY_FILES } from '../constants.js'
import { synthesizeWorldState } from '../observer/stateSynthesizer.js'
import { getState, recordJuniorSpoke } from '../state/currentState.js'
import { enqueueNotification } from '../utils/notify.js'
import { callLLM } from '../agent/callLLM.js'
import { deliver } from '../utils/deliver.js'
import { runMessageReader, getUnansweredActions } from '../messaging/index.js'
import { shouldFire } from './relevanceGate.js'
import { logInteraction } from '../memory/interactionLedger.js'
import { isFresh, FRESHNESS } from '../state/currentState.js'
import { claimConfidence } from '../memory/visibility.js'
import { dueStatus, since } from '../memory/timeContext.js'
import { phrase } from './proactivePhraser.js'
import { MODELS } from '../constants.js'

const STATE_FILE    = FILES.STATE
const RECS_FILE     = FILES.RECS_FIRED
const LIFE_LOG_FILE = FILES.LIFE_LOG

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
}

function loadPrefs() {
  try {
    const p = JSON.parse(fs.readFileSync(FILES.PREFS, 'utf8'))
    return p.proactive ?? {}
  } catch { return {} }
}

// How long (ms) before a topic/category can be surfaced again
const TOPIC_COOLDOWN_MS = 6 * 3600000  // 6 hours (default; overridden per-call by prefs.cooldownMinutes)

// Read what delivery.js (rule-based checks) recently sent — prevents proactiveEngine
// from repeating the same workout/focus/etc. message the checks system just fired
function getDeliveryRecentCategories() {
  const cats = new Set()
  try {
    const d = JSON.parse(fs.readFileSync(RECS_FILE, 'utf8'))
    for (const [cat, entry] of Object.entries(d)) {
      if (!entry?.lastFired) continue
      const elapsedMins = (Date.now() - new Date(entry.lastFired).getTime()) / 60000
      if (elapsedMins < 360) cats.add(cat)  // blocked for 6h after delivery.js fires
    }
  } catch {}
  return cats
}

function getDeliveryRecentMessages() {
  const msgs = []
  try {
    const d = JSON.parse(fs.readFileSync(RECS_FILE, 'utf8'))
    for (const [cat, entry] of Object.entries(d)) {
      if (!entry?.lastFired || !entry?.lastMessage) continue
      const elapsedMins = (Date.now() - new Date(entry.lastFired).getTime()) / 60000
      if (elapsedMins < 360) {
        const minsAgo = Math.round(elapsedMins)
        msgs.push(`- "${entry.lastMessage}" (${minsAgo}min ago) [${cat}]`)
      }
    }
  } catch {}
  return msgs
}

function loadRecentLifeFacts(hours = 24, excludedCategories = new Set()) {
  try {
    const cutoff = Date.now() - hours * 3600000
    const lines = fs.readFileSync(LIFE_LOG_FILE, 'utf8').trim().split('\n').filter(Boolean)
    const facts = lines
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)
      .filter(e => !excludedCategories.has(e.category))
    // Dedupe by text (same fact logged multiple times)
    const seen = new Set()
    const unique = facts.filter(e => {
      const key = e.text.slice(0, 80)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return unique.slice(-15).map(e => `[${e.category}] ${e.text}`)
  } catch { return [] }
}

// Build the set of categories Junior recently spoke about (within cooldown window)
function getRecentlySpokenCategories(recentlySpoken = [], cooldownMs = TOPIC_COOLDOWN_MS) {
  const cutoff = Date.now() - cooldownMs
  const cats = new Set()
  for (const entry of recentlySpoken) {
    if (new Date(entry.ts).getTime() < cutoff) continue
    if (entry.topic) cats.add(entry.topic)
    // Also infer category from message content
    const msg = (entry.message || '').toLowerCase()
    if (msg.includes('manali') || msg.includes('trip') || msg.includes('travel')) cats.add('trip_plan')
    if (msg.includes('buy') || msg.includes('purchase') || msg.includes('₹') || msg.includes('price')) cats.add('purchase_interest')
    if (msg.includes('kgf') || msg.includes('movie') || msg.includes('watch')) cats.add('entertainment_interest')
    if (msg.includes('oneplus') || msg.includes('samsung') || msg.includes('phone')) cats.add('purchase_interest')
  }
  return cats
}

// Format recent spoken history for the LLM — explicit list of what was said
function formatSpokenHistory(recentlySpoken = [], cooldownMs = TOPIC_COOLDOWN_MS) {
  if (!recentlySpoken.length) return 'Nothing yet today.'
  const cutoff = Date.now() - cooldownMs
  const recent = recentlySpoken
    .filter(e => new Date(e.ts).getTime() > cutoff)
    .map(e => {
      const minsAgo = Math.round((Date.now() - new Date(e.ts).getTime()) / 60000)
      return `- "${e.message}" (${minsAgo}min ago)`
    })
  return recent.length ? recent.join('\n') : 'Nothing in the last 6 hours.'
}

function getChatId() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    return Object.values(state.chatIds || {})[0] ?? null
  } catch { return null }
}


// ── Per-topic hard gate — persisted to disk so restarts don't reset cooldowns ────
const TOPIC_GATE_FILE = path.join(homedir(), '.junior', 'topic_gates.json')

function loadTopicGates() {
  try { return new Map(Object.entries(JSON.parse(fs.readFileSync(TOPIC_GATE_FILE, 'utf8')))) }
  catch { return new Map() }
}

function saveTopicGates(map) {
  try { fs.writeFileSync(TOPIC_GATE_FILE, JSON.stringify(Object.fromEntries(map))) } catch {}
}

const _topicFiredAt = loadTopicGates()
const TOPIC_GATE_MS = {
  new_job:      4 * 3600 * 1000,   // 4 hours
  deep_work:    2 * 3600 * 1000,   // 2 hours
  coding_error: 30 * 60 * 1000,    // 30 min (errors can repeat if they change)
  session:      2 * 3600 * 1000,   // 2 hours
  health:       4 * 3600 * 1000,   // 4 hours
  social:       8 * 3600 * 1000,   // 8 hours
}

function topicAllowed(topic) {
  const last = _topicFiredAt.get(topic) ?? 0
  const gate = TOPIC_GATE_MS[topic] ?? 3600 * 1000
  return (Date.now() - last) > gate
}

function markTopicFired(topic) {
  _topicFiredAt.set(topic, Date.now())
  saveTopicGates(_topicFiredAt)
}

function toKey(s) {
  return s.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_:]/g, '').slice(0, 50)
}

function appendToBriefQueue(topicKey, stateFingerprint) {
  try {
    const file = path.join(homedir(), '.junior', 'brief_queue.jsonl')
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), topicKey, stateFingerprint }) + '\n')
  } catch {}
}

// ── Pre-computed insights — JS figures out what's notable, LLM just writes it ─

// Returns array of { text, topicKey, triggerType, stateFingerprint, confidenceLevel }
// Each insight annotated: confidence 'observed' = directly seen on device,
// 'inferred' = derived from patterns. relevanceGate filters before LLM sees them.
function computeInsights({ screen, activity, state, lifeFacts, calendarEvent }) {
  const insights = []

  // confidence: observed — error text literally visible on screen right now
  if (screen?.hasError && screen?.errorText) {
    const stuckMin  = activity?.now?.sessionMinutes ?? 0
    const errorHash = screen.errorText.slice(0, 40)
    insights.push({
      text:             `ERROR: "${screen.errorText.slice(0, 120)}" visible in ${screen.app}${stuckMin > 10 ? ` — ${stuckMin}min session` : ''}`,
      topicKey:         toKey(`coding_error:${errorHash}`),
      triggerType:      'coding_error',
      confidenceLevel:  'confident',
      stateFingerprint: { errorHash, app: screen.app },
      sourceSections:   ['activity'],
    })
  }

  // confidence: observed — mac activity tracking reports session time directly
  const sessMin = activity?.now?.sessionMinutes ?? 0
  if (sessMin >= 75) {
    const proj    = activity?.now?.project || activity?.now?.what || screen?.app || 'current task'
    const quality = activity?.now?.focusQuality
    insights.push({
      text:             `SESSION: ${sessMin} min on "${proj}" per Mac activity tracker${quality ? ` (${quality} focus)` : ''}`,
      topicKey:         toKey(`session:${proj}`),
      triggerType:      'session',
      confidenceLevel:  'confident',
      stateFingerprint: { sessionMin: sessMin, project: proj },
      sourceSections:   ['activity'],
    })
  }

  // confidence: observed — mac activity tracker cumulative sum for today
  const deepMin = activity?.today?.deepWorkMinutes ?? 0
  if (deepMin > 150) {
    const score = activity?.today?.productivityScore
    insights.push({
      text:             `DEEP_WORK: ${deepMin}min tracked in deep work apps today${score ? ` (score ${score}/10)` : ''} — above typical 110min`,
      topicKey:         'deep_work:today',
      triggerType:      'deep_work',
      confidenceLevel:  'confident',
      stateFingerprint: { deepMin },
      sourceSections:   ['activity'],
    })
  }

  // confidence: observed — AX observer captured current frontmost app
  const currentApp        = screen?.app || ''
  const entertainmentApps = ['YouTube', 'Netflix', 'Spotify', 'Prime Video', 'Instagram', 'Twitter', 'Reddit']
  if (sessMin > 30 && entertainmentApps.some(a => currentApp.includes(a))) {
    insights.push({
      text:             `TRANSITION: ${currentApp} is now frontmost after ${sessMin}min of work`,
      topicKey:         toKey(`transition:${currentApp}`),
      triggerType:      'activity',
      confidenceLevel:  'confident',
      stateFingerprint: { app: currentApp, sessionMin: sessMin },
      sourceSections:   ['activity'],
    })
  }

  // confidence: observed — synced from Apple Watch via HealthKit snapshot
  const health = state?.health
  if (health?.hrv && health.hrv < 35) {
    insights.push({
      text:             `HRV: ${Math.round(health.hrv)}ms logged by watch — well below your 49ms avg. Recovery day?`,
      topicKey:         'health:hrv',
      triggerType:      'health',
      confidenceLevel:  'confident',
      stateFingerprint: { metric: 'hrv', value: Math.round(health.hrv) },
      sourceSections:   ['health', 'system'],
    })
  }

  // confidence: observed — MRMediaRemote reports currently playing track
  const hour  = parseInt(new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }), 10)
  const music = state?.music
  if (music?.playing && music?.title && (hour >= 23 || hour <= 3)) {
    insights.push({
      text:             `MUSIC_NIGHT: Mac is playing "${music.title}" at ${hour >= 23 ? hour : hour + 24}:00`,
      topicKey:         'music:night',
      triggerType:      'music',
      confidenceLevel:  'confident',
      stateFingerprint: { title: music.title, hour },
      sourceSections:   ['music'],
    })
  }

  // confidence: inferred — gap computed from WhatsApp messages only (may talk on other channels)
  // claimConfidence() uses channel coverage to decide whether to fire/hedge/suppress
  try {
    const people = JSON.parse(fs.readFileSync(MEMORY_FILES.PEOPLE, 'utf8'))
    let recentMessages = ''
    try {
      const xFile = path.join(homedir(), '.junior', 'x_messages.jsonl')
      const lines = fs.readFileSync(xFile, 'utf8').split('\n').filter(l => l.trim())
      recentMessages = lines.slice(-500).join('\n').toLowerCase()
    } catch {}

    for (const [key, person] of Object.entries(people)) {
      if (key.startsWith('_') || !person.relationship_strength) continue
      if (!['close_friend', 'family'].includes(person.relationship_strength)) continue
      if (!person.last_updated) continue

      const conf = claimConfidence(key)
      if (conf === 'suppress') {
        console.log(`[proactive] skip contact_gap — visibility suppressed: ${key}`)
        continue
      }

      const daysSince = (Date.now() - new Date(person.last_updated).getTime()) / 86400000
      if (daysSince <= 5) continue
      const name = person.display_name || key.replace(/_/g, ' ')
      const nameFragments = name.toLowerCase().split(/\s+/).filter(w => w.length > 3)
      const recentlyActive = nameFragments.some(frag => recentMessages.includes(frag))
      if (recentlyActive) continue

      const gapDays = Math.round(daysSince)
      const text = conf === 'hedge'
        ? `SOCIAL: ${name} — no WhatsApp message in ${gapDays} days (might be talking elsewhere)`
        : `SOCIAL: ${name} (${person.relationship_strength.replace('_', ' ')}) — no WhatsApp message in ${gapDays} days`

      insights.push({
        text,
        topicKey:         toKey(`contact_gap:${key}`),
        triggerType:      'contact_gap',
        confidenceLevel:  conf,
        stateFingerprint: { person: key, gapDays: Math.floor(daysSince), lastContactTs: person.last_updated },
        sourceSections:   [],  // reads x_messages.jsonl + people.json directly — not current_state
      })
    }
  } catch {}

  // confidence: inferred — derived from life_log.jsonl text patterns, not direct observation
  for (const fact of lifeFacts) {
    if (/trip|manali|travel|flight|hotel/i.test(fact) && /\d+ day/i.test(fact)) {
      insights.push({
        text:             `TRIP: ${fact.replace(/^\[[^\]]+\]\s*/, '')}`,
        topicKey:         'life:trip',
        triggerType:      'life',
        confidenceLevel:  'hedge',
        stateFingerprint: { fact: fact.slice(0, 80) },
        sourceSections:   [],
      })
      break
    }
  }

  // confidence: observed — fetched from weather API directly
  const temp = state?.weather?.temp_C
  if (temp && temp > 40) {
    insights.push({
      text:             `WEATHER: ${temp}°C per weather API — extreme heat`,
      topicKey:         'health:weather',
      triggerType:      'health',
      confidenceLevel:  'confident',
      stateFingerprint: { metric: 'weather', value: Math.round(temp) },
      sourceSections:   ['weather'],
    })
  }

  // confidence: observed — calendar data from macOS calendar; time-natured, skips relevanceGate
  if (calendarEvent) {
    const minsAway = Math.round((calendarEvent.start.getTime() - Date.now()) / 60000)
    if (minsAway > 0 && minsAway <= 60) {
      insights.push({
        text:             `CALENDAR: "${calendarEvent.title}" is in ${minsAway} min — are you joining?`,
        topicKey:         toKey(`calendar:${calendarEvent.title}`),
        triggerType:      'calendar',
        confidenceLevel:  'confident',
        stateFingerprint: { title: calendarEvent.title, minsAway },
        sourceSections:   [],
        skipGate:         true,
      })
    }
  }

  // confidence: confident — extracted from Manvir's own words (what he said he'd do)
  try {
    // Inline sync read — avoids async import inside a sync function
    const commitmentFile = path.join(homedir(), '.junior', 'commitments.jsonl')
    const cutoff14 = Date.now() - 14 * 86400000
    const byId = new Map()
    if (fs.existsSync(commitmentFile)) {
      fs.readFileSync(commitmentFile, 'utf8').trim().split('\n').filter(Boolean).forEach(l => {
        try { const c = JSON.parse(l); if (c.id) byId.set(c.id, c) } catch {}
      })
    }
    // INTELLIGENCE (Manvir: stop poking petty/misparsed tasks): only PROACTIVELY surface commitments
    // that are (a) Manvir's own to-do (direction 'me' — not "waiting on <person>" nags), (b) concrete
    // (not "hang out / catch up" pleasantries). Dismissed ones drop out automatically (status≠open).
    // Everything is still QUERYABLE ("what do I owe / who owes me") — this only gates the auto-pokes.
    const VAGUE = /\b(hang(?:ing)?\s*out|catch(?:ing)?\s*up|meet\s*up|link\s*up|keep\s+in\s+touch|stay\s+in\s+touch|talk\s+(?:soon|sometime|later)|chat\s+(?:soon|sometime|later)|see\s+(?:you|each\s*other)|hang)\b/i
    const commitments = Array.from(byId.values()).filter(c =>
      c.status === 'open' && new Date(c.ts).getTime() > cutoff14 &&
      c.direction === 'me' &&                                   // his to-do only (drop waiting-on pokes)
      c.what && c.what.trim().length >= 6 && !VAGUE.test(c.what) // concrete, not a pleasantry
    )
    for (const c of commitments) {
      const name       = c.person.replace(/_/g, ' ')
      const isMyAction = c.direction === 'me'

      // Compute time status fresh — never use stored relative strings
      const status = dueStatus(c.dueDate ?? null, c.dueTime ?? null)
      const ago    = since(c.ts)

      const factPacket = {
        kind:             isMyAction ? 'commitment' : 'waiting_on',
        person:           name,
        what:             c.what,
        committedAgoPhrase: ago.phrase,
        statusPhrase:     status.phrase,
        daysOverdue:      status.state === 'overdue' ? Math.abs(status.daysDelta ?? 0) : 0,
        dueTimePhrase:    c.dueTime ?? null,
      }

      // Fallback text for the LLM prompt if phrase() hasn't run yet
      const text = isMyAction
        ? `COMMITMENT: ${name} — ${c.what} — ${status.phrase} (committed ${ago.phrase})`
        : `WAITING_ON: ${name} for ${c.what} — ${status.phrase}`

      insights.push({
        text,
        factPacket,
        topicKey:         `commitment:${c.id}`,
        triggerType:      'commitment',
        confidenceLevel:  isMyAction ? 'confident' : 'hedge',
        stateFingerprint: { dueDate: c.dueDate, daysOverdue: factPacket.daysOverdue, person: c.person },
        sourceSections:   [],
      })
    }
  } catch {}

  return insights
}

// ── Decision ──────────────────────────────────────────────────────────────────

let _decisionInFlight = false  // only one proactive decision at a time

export async function makeProactiveDecision(trigger) {
  if (_decisionInFlight) return null  // skip concurrent decision — don't pile on Ollama
  const prefs = loadPrefs()

  // Hard gate — DND / in-call / private mode only
  const state      = getState()
  const roomSignal = state.roomState?.signal
  const roomReason = state.roomState?.reason ?? ''
  if (roomSignal === 'red' && roomReason !== 'daily budget used') return null

  // Preference opt-outs
  if (trigger === 'morning_briefing' && prefs.morningBriefing === false) return null
  if (trigger === 'pre_meeting'      && prefs.preMeeting      === false) return null
  if ((trigger === 'health_nudge' || trigger === 'low_hrv' || trigger === 'low_energy')
      && prefs.healthNudge === false) return null

  // Run message reader on every proactive cycle
  const readerResult = await runMessageReader().catch(e => {
    console.warn('[messageReader] error:', e.message)
    return { processed: 0, urgent: [] }
  })
  if (readerResult.urgent?.length > 0) {
    for (const item of readerResult.urgent) {
      await deliver(
        `Message from ${item.contact} needs attention — ${item.actionDescription}`,
        { topic: 'messages', title: 'Message', urgency: item.urgency }
      )
    }
  }

  // Synthesize full world state right now — fresh read of all data sources
  const world = await synthesizeWorldState()

  // Enrich world.music with live mood signal from current_state.json
  try {
    const cs = JSON.parse(fs.readFileSync(path.join(homedir(), '.junior', 'current_state.json'), 'utf8'))
    if (cs.music?.currentMood) {
      world.music = { ...world.music, ...cs.music }
    }
  } catch {}

  const recentlySpoken     = world.junior?.recentlySpoken ?? []
  const cooldownMs         = (prefs.cooldownMinutes ?? 30) * 60000
  const deliveryCategories = getDeliveryRecentCategories()
  const deliveryMessages   = getDeliveryRecentMessages()
  const spokenCategories   = new Set([...getRecentlySpokenCategories(recentlySpoken, cooldownMs), ...deliveryCategories])
  const spokenHistory      = formatSpokenHistory(recentlySpoken, cooldownMs)
  const lifeFacts          = loadRecentLifeFacts(24, spokenCategories)

  const minutesSinceLastSpoke = world.junior?.lastSpokenAt
    ? Math.round((Date.now() - new Date(world.junior.lastSpokenAt)) / 60000)
    : 999

  const screen       = world.screen
  const activity     = world.activity
  const calendarEvent = world.calendar?.nextEvent
    ? { title: world.calendar.nextEvent.title, start: new Date(world.calendar.nextEvent.start) }
    : null

  // Pre-compute specific, factual observations from the fresh world state
  const richInsights = computeInsights({ screen, activity, state: world, lifeFacts, calendarEvent })

  // ASSISTED PROACTIVITY (Manvir's rule): things Junior can't decide alone — WHO an unknown number is —
  // get a proactive OFFER; the user supplies the name. Autonomous tasks are just done+informed instead.
  try {
    const { unknownCallers } = await import('../tools/contactBook.js')
    const unk = await unknownCallers({ hours: 24 })
    if (unk.length) {
      richInsights.push({
        text:             `CONTACTS: ${unk.length} unknown number${unk.length > 1 ? 's' : ''} called in the last day (${unk.slice(0, 3).join(', ')}) — offer to save them; the user replies "save <number> as <name>"`,
        topicKey:         toKey(`unknown_callers:${unk.slice(0, 3).join(',')}`),
        triggerType:      'unknown_callers',
        confidenceLevel:  'confident',
        stateFingerprint: { nums: unk.slice(0, 5).join(',') },
        sourceSections:   ['calls'],
      })
    }
  } catch {}

  if (richInsights.length === 0) return null

  // Phrase time-sensitive insights (replaces raw text with model-phrased, code-validated sentence)
  for (const insight of richInsights) {
    if (insight.factPacket) {
      try { insight.text = await phrase(insight.factPacket) } catch {}
    }
  }

  // Build contextNow — fresh getState() read at fire time, not cached world snapshot
  const st = getState()
  const hour = parseInt(new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false,
  }), 10)
  const activityFresh = isFresh('activity', FRESHNESS.activity)
  const contextNow = {
    app:           st.activity?.app ?? screen?.app ?? 'unknown',
    inCall:        st.activity?.inCall ?? false,
    doNotDisturb:  st.system?.doNotDisturb ?? false,
    hour,
    activityFresh,
  }

  // Filter insights through relevanceGate (calendar skipGate=true bypasses model judgment)
  const filteredInsights = []
  let preferChannel = null
  for (const insight of richInsights) {
    if (insight.skipGate) {
      filteredInsights.push(insight)
      continue
    }
    const verdict = await shouldFire({
      topicKey:         insight.topicKey,
      triggerType:      insight.triggerType,
      stateFingerprint: insight.stateFingerprint,
      contextNow,
      sourceSections:   insight.sourceSections ?? [],
      confidenceLevel:  insight.confidenceLevel,
    })
    if (verdict.fire) {
      filteredInsights.push(insight)
      if (verdict.preferChannel) preferChannel = verdict.preferChannel
    } else {
      if (verdict.routeTo === 'morning_brief') appendToBriefQueue(insight.topicKey, insight.stateFingerprint)
      console.log('[proactive] gate:', verdict.reason, insight.topicKey)
    }
  }

  if (filteredInsights.length === 0) return null
  const insights = filteredInsights.map(i => i.text)

  _decisionInFlight = true
  const time = new Date().toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit',
  })

  const deliveryBlock = deliveryMessages.length
    ? `ALSO SENT BY AUTOMATED CHECKS (DO NOT REPEAT THESE TOPICS):\n${deliveryMessages.join('\n')}`
    : ''

  const musicLine = world.music?.playing && world.music?.title
    ? `MUSIC: "${world.music.title}" playing${world.music.currentMood ? ` [mood: ${world.music.currentMood}]` : ''}`
    : ''
  const healthLine = world.health?.hrv
    ? `HEALTH (recovery score, NOT temperature): HRV ${Math.round(world.health.hrv)}ms (baseline ${Math.round(world.health.baseline?.avgHRV ?? 49)}ms), HR ${Math.round(world.health.heartRate ?? 0)}bpm — do NOT mention temperature`
    : ''
  const weatherTemp = world.weather?.temp_C
  const weatherLine = (weatherTemp && weatherTemp > 35)
    ? `WEATHER: ${weatherTemp}°C outside — hot`
    : ''
  const peopleLine = world.peopleActiveToday?.length
    ? `PEOPLE ACTIVE: ${world.peopleActiveToday.slice(0, 3).map(p => `${p.name} (${p.minsAgo}min ago)`).join(', ')}`
    : ''

  const prompt = `You are Junior — Manvir's personal AI. Direct, natural English. Smart friend watching what he's doing, not a bot reading a dashboard.
Manvir: 22, Punjabi, CSE at LPU, SDE intern at Myntra. Night owl. Builds AI tools.

CURRENT OBSERVATIONS (factual, pre-computed):
${insights.map((s, i) => `${i + 1}. ${s}`).join('\n')}

CONTEXT:
TRIGGER: ${trigger}
TIME: ${time}
SCREEN: ${screen?.app ?? '(unknown)'} — ${screen?.windowTitle?.slice(0, 80) ?? ''}
ACTIVITY: ${activity?.now?.what ?? '(unknown)'}${activity?.now?.sessionMinutes ? ` (${activity.now.sessionMinutes}min session)` : ''}
LAST SPOKE: ${minutesSinceLastSpoke < 600 ? minutesSinceLastSpoke + 'min ago' : 'not recently'}
${musicLine}
${healthLine}
${weatherLine}
${peopleLine}
${process.env._PROACTIVE_EMAIL_HINT ? `EMAIL: ${process.env._PROACTIVE_EMAIL_HINT}` : ''}
${process.env._PROACTIVE_JOB_HINT   ? `JOB: ${process.env._PROACTIVE_JOB_HINT}`     : ''}

ALREADY SAID (DO NOT REPEAT):
${spokenHistory}
${deliveryBlock}

RULES:
1. Pick the ONE most actionable observation. Base your message entirely on it.
2. If nothing is genuinely worth interrupting for, return speak=false. High bar.
3. ONE sentence max 15 words. Use specific numbers/names from the observation.
4. Never generic: no "take a break", "stay hydrated", "great session".
5. Sound like you noticed something, not like you ran a check.

GOOD: "JWT error on screen 34 min — want me to trace the stack?"
GOOD: "Manali is 30 days out, hotels still not booked."
GOOD: "HRV at 31ms today — your lowest this week, maybe take it easy."
BAD: "You've been working a while, consider a break." (no data)
BAD: "Great focus session!" (empty praise)

Return ONLY valid JSON:
{"speak":boolean,"message":string|null,"topic":string|null,"priority":"high"|"normal","reason":string}`

  try {
    let raw = await callLLM([{ role: 'user', content: prompt }], null, MODELS.GEMMA, 0.4)
    if (typeof raw !== 'string') raw = raw?.content ?? ''
    const cleaned = raw.replace(/```json|```/g, '').trim()
    const start   = cleaned.indexOf('{')
    const end     = cleaned.lastIndexOf('}')
    if (start === -1 || end === -1) return null
    const decision = JSON.parse(cleaned.slice(start, end + 1))
    if (!decision.speak || !decision.message) return null
    decision._metadata = {
      trigger,
      topicKeys:    filteredInsights.map(i => i.topicKey),
      triggerTypes: filteredInsights.map(i => i.triggerType),
      preferChannel,
    }
    return decision
  } catch (e) {
    console.error('[proactive] decision error:', e.message)
    return null
  } finally {
    _decisionInFlight = false
  }
}

// ── Execution ─────────────────────────────────────────────────────────────────

export async function executeDecision(decision) {
  if (!decision?.message) return

  // (feed write now happens inside deliver() — the single chokepoint — so reasoner AND engine
  // messages both land in the feed + conversation, with cross-system dedup.)

  // Route: phone → Mac TTS → Pushover push
  const deliverOpts = { topic: decision.topic }
  if (decision._metadata?.preferChannel) deliverOpts.channel = decision._metadata.preferChannel
  const via = await deliver(decision.message, deliverOpts)
  console.log(`[proactive] delivered via ${via}: ${decision.message.slice(0, 80)}`)

  // Mac app notification queue
  const firstLine = decision.message.split('\n')[0].replace(/^[*_~`]+|[*_~`]+$/g, '').slice(0, 80)
  const rest      = decision.message.slice(firstLine.length).trim().slice(0, 200)
  enqueueNotification({ title: 'Junior', body: rest || firstLine, category: decision.topic ?? 'general' })

  recordJuniorSpoke(decision.message, decision.topic, { voiced: via.includes('mac') || via.includes('phone') })

  // Log to interaction ledger (powers relevanceGate feedback learning)
  // Prefer the insight-specific topicKey (e.g. 'contact_gap:amrit') over the LLM-generated
  // category ('proactive:Social') — the specific key is what closureMatcher and ignoreRate use
  const meta = decision._metadata || {}
  logInteraction({
    type:        'proactive',
    triggerType:  meta.triggerTypes?.[0] ?? meta.trigger ?? decision.topic ?? 'unknown',
    topicKey:     meta.topicKeys?.[0] ?? (decision.topic ? `proactive:${decision.topic}` : 'proactive:unknown'),
    message:      decision.message.slice(0, 120),
    deliveredVia: via,
  })

  // Update hard topic gate so the same topic can't fire again within its window
  if (decision.topic) markTopicFired(decision.topic)
  // Infer topic from message text for topics the LLM might not label explicitly
  const msg = decision.message.toLowerCase()
  if (msg.includes('job') || msg.includes('inbox')) markTopicFired('new_job')
  if (msg.includes('deep work') || msg.includes('min focus') || msg.includes('min deep')) markTopicFired('deep_work')
  if (msg.includes('session') || msg.includes('unbroken')) markTopicFired('session')
}

// ── Open loop surfacing ───────────────────────────────────────────────────────

export async function checkOpenLoops() {
  // CONSOLIDATED (single-voice): open loops are now surfaced by the reasoner (it reads getOpenLoops
  // in its context and decides intelligently whether/when to raise one). No independent push here.
  return
  /* eslint-disable no-unreachable */
  try {
    const { getOpenLoops, resolveLoop } = await import('../messaging/summaryRetrieval.js')
    const { sendPush } = await import('../tools/apns.js')

    const loops = getOpenLoops()
    const stale = loops.filter(l => l.days_pending > 3 && !l.reminder_sent)

    for (const loop of stale.slice(0, 2)) {
      const topicKey = `open_loop_${loop.id}`
      if (!topicAllowed(topicKey)) continue

      const message = loop.type === 'commitment_by_them'
        ? `${loop.contact_name} said they'd ${loop.description} — ${loop.days_pending} days ago. Worth following up?`
        : loop.type === 'commitment_by_manvir'
        ? `You said you'd ${loop.description} — ${loop.days_pending} days ago. Still pending.`
        : `Follow up needed with ${loop.contact_name}: ${loop.description}`

      await sendPush({ title: loop.contact_name, body: message }).catch(() => {})
      markTopicFired(topicKey)
      resolveLoop(loop.id, 'reminded')
      console.log(`[proactive] open loop reminder: ${loop.contact_name} — ${loop.description}`)
    }
  } catch (e) {
    console.warn('[checkOpenLoops] error:', e.message)
  }
}

// ── Convenience: decide + execute in one call ─────────────────────────────────

export async function triggerProactive(trigger) {
  // CONSOLIDATED (single-voice): proactiveReasoner is now Junior's ONE proactive brain. This
  // event-driven engine is silenced so three systems don't collide and double-speak. Its awareness
  // (activity, focus, open items, people, world) flows into the reasoner's context instead — Junior
  // still knows everything, it just decides once, intelligently. Return null = no independent speech.
  return null
}
