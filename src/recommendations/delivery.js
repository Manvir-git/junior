import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import dotenv from 'dotenv'
dotenv.config()

import { deliver } from '../utils/deliver.js'

// ── Pushover push helper ──────────────────────────────────────────────────────
async function sendApnsPush(message, category = 'general') {
  try {
    const { sendPush } = await import('../tools/apns.js')
    const result = await sendPush({ title: 'Junior', body: message })
    if (result.ok) console.log(`[push] sent: ${message.slice(0, 60)}`)
    else console.warn(`[push] failed: ${result.error}`)
  } catch (e) {
    console.error('[push] error:', e.message)
  }
}

import { FILES, COOLDOWNS as COOLDOWN_DEFAULTS } from '../constants.js'
import { logEvent, getTodayEvents } from '../events/logEvent.js'
import { loadBehavioralModel, saveBehavioralModel } from '../memory/behavioral/schema.js'
import {
  checkHydration,
  checkFocusSession,
  checkWorkoutSuggestion,
  checkSleepSignal,
  checkMusicMood,
  checkEnergyLevel,
  checkRecovery,
  checkSessionAwareness,
  checkDailyProgress,
  checkLearningPass,
} from './checks.js'

const STATE_FILE       = FILES.STATE
const DEDUP_FILE       = FILES.RECS_FIRED
const PERMISSIONS_FILE = FILES.PERMISSIONS
const BOT_TOKEN        = process.env.TELEGRAM_BOT_TOKEN

const DEFAULT_PERMISSIONS = {
  proactiveRecs:   true,
  morningBriefing: true,
  musicQueue:      true,
  healthChecks:    true,
  focusChecks:     true,
  workoutChecks:   true,
  sleepChecks:     true,
  hydrationChecks: true,
}

function loadPermissions() {
  try {
    const p = JSON.parse(fs.readFileSync(PERMISSIONS_FILE, 'utf8'))
    return { ...DEFAULT_PERMISSIONS, ...p }
  } catch {
    return { ...DEFAULT_PERMISSIONS }
  }
}

const COOLDOWNS = {
  hydration:   COOLDOWN_DEFAULTS.HYDRATION,
  focus:       COOLDOWN_DEFAULTS.FOCUS,
  workout:     COOLDOWN_DEFAULTS.WORKOUT,
  sleep:       COOLDOWN_DEFAULTS.SLEEP,
  music:       COOLDOWN_DEFAULTS.MUSIC,
  music_queue: COOLDOWN_DEFAULTS.MUSIC_QUEUE,
  energy:      COOLDOWN_DEFAULTS.ENERGY,
  health:      COOLDOWN_DEFAULTS.HEALTH,
  life:        COOLDOWN_DEFAULTS.LIFE,
  social:      COOLDOWN_DEFAULTS.SOCIAL,
  recovery:    COOLDOWN_DEFAULTS.RECOVERY,
  awareness:   COOLDOWN_DEFAULTS.AWARENESS,
  progress:    COOLDOWN_DEFAULTS.PROGRESS,
  learning:    COOLDOWN_DEFAULTS.LEARNING,
}

// ── Dedup helpers ─────────────────────────────────────────────────────────────

function loadDedup() {
  try { return JSON.parse(fs.readFileSync(DEDUP_FILE, 'utf8')) } catch { return {} }
}

function saveDedup(d) {
  fs.writeFileSync(DEDUP_FILE, JSON.stringify(d, null, 2))
}

function isOnCooldown(category) {
  const d = loadDedup()
  const entry = d[category]
  if (!entry?.lastFired) return false
  const cooldownMins = COOLDOWNS[category] ?? 120
  const elapsedMins = (Date.now() - new Date(entry.lastFired).getTime()) / 60000
  const blocked = elapsedMins < cooldownMins
  console.log(`[delivery] cooldown check: ${category} last fired: ${entry.lastFired} cooldown mins: ${cooldownMins} elapsed mins: ${Math.round(elapsedMins)} blocked: ${blocked}`)
  return blocked
}

function markFired(category, ts, message) {
  const d = loadDedup()
  if (!d[category]) d[category] = { count: 0, irrelevantCount: 0 }
  d[category].lastFired = ts
  d[category].count = (d[category].count ?? 0) + 1
  if (message) d[category].lastMessage = message.slice(0, 120)
  saveDedup(d)
}

// ── Telegram send ─────────────────────────────────────────────────────────────

function getChatId() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    return Object.values(state.chatIds || {})[0] ?? null
  } catch { return null }
}

async function sendWithButtons(chatId, text, rec) {
  const tsUnix = Math.floor(new Date(rec.ts).getTime() / 1000)
  const buttons = [
    [
      { text: '✓ Done',          callback_data: `rf|done|${rec.category}|${tsUnix}` },
      { text: '→ Later',         callback_data: `rf|later|${rec.category}|${tsUnix}` },
      { text: '✗ Not relevant',  callback_data: `rf|irrelevant|${rec.category}|${tsUnix}` },
    ]
  ]
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buttons },
    }),
  })
}

// ── Feedback tracking ─────────────────────────────────────────────────────────

export async function updateRecommendationFeedback(category, response) {
  const d = loadDedup()
  if (!d[category]) d[category] = { count: 0, irrelevantCount: 0 }

  if (response === 'irrelevant') {
    d[category].irrelevantCount = (d[category].irrelevantCount ?? 0) + 1
    saveDedup(d)

    if (d[category].irrelevantCount >= 3) {
      try {
        const model = loadBehavioralModel()
        if (!model.suggestions) model.suggestions = { ignoredCategories: [], acceptedCategories: [] }
        if (!model.suggestions.ignoredCategories.includes(category)) {
          model.suggestions.ignoredCategories.push(category)
          saveBehavioralModel(model)
          console.log(`[recs] category "${category}" added to ignoredCategories after 3 irrelevant signals`)
        }
      } catch (err) {
        console.error('[recs] feedback model update error:', err.message)
      }
    }
  } else if (response === 'done') {
    d[category].irrelevantCount = Math.max(0, (d[category].irrelevantCount ?? 0) - 1)
    saveDedup(d)

    try {
      const model = loadBehavioralModel()
      if (!model.suggestions) model.suggestions = { ignoredCategories: [], acceptedCategories: [] }
      if (!model.suggestions.acceptedCategories.includes(category)) {
        model.suggestions.acceptedCategories.push(category)
        saveBehavioralModel(model)
      }
    } catch {}
  }
}

// ── Main delivery ─────────────────────────────────────────────────────────────

export async function runRecommendationChecks() {
  // CONSOLIDATED (single-voice): these hardcoded rule-nudges (hydration/focus/workout/"take a break")
  // are exactly the naggy, repetitive rule-based messages we're replacing. The reasoner now decides
  // all of this intelligently from the same signals. Urgent HEALTH ALERTS still fire via
  // runHighPriorityCheck() (separate, untouched). This periodic rule-check no longer speaks.
  return null
  /* eslint-disable no-unreachable */
  const model = loadBehavioralModel()
  const ignoredCategories = new Set(model?.suggestions?.ignoredCategories ?? [])
  const perms = loadPermissions()

  if (!perms.proactiveRecs) return null

  const skip = (flag, fn, label) =>
    perms[flag] ? fn().catch(err => { console.error(`[recs] ${label} error:`, err.message); return null }) : Promise.resolve(null)

  const results = await Promise.all([
    skip('hydrationChecks', checkHydration,       'hydration'),
    skip('focusChecks',     checkFocusSession,     'focus'),
    skip('workoutChecks',   checkWorkoutSuggestion,'workout'),
    skip('sleepChecks',     checkSleepSignal,      'sleep'),
    skip('musicQueue',      checkMusicMood,         'music'),
    checkEnergyLevel().catch(err => { console.error('[recs] energy check error:', err.message); return null }),
    skip('healthChecks',    checkRecovery,          'recovery'),
    skip('focusChecks',     checkSessionAwareness,  'awareness'),
    skip('focusChecks',     checkDailyProgress,     'progress'),
    checkLearningPass().catch(err => { console.error('[recs] learning check error:', err.message); return null }),
  ])

  const candidates = results
    .filter(Boolean)
    .filter(r => !ignoredCategories.has(r.category))
    .filter(r => !isOnCooldown(r.category))
    .sort((a, b) => {
      const order = { high: 0, normal: 1, low: 2 }
      return (order[a.priority] ?? 1) - (order[b.priority] ?? 1)
    })

  if (!candidates.length) return null

  const rec = candidates[0]
  const chatId = getChatId()

  const via = await deliver(rec.message, { topic: rec.category })
  console.log(`[recs] fired ${rec.category} (${rec.priority}) → ${via}: ${rec.message.slice(0, 80)}`)

  // Also push to mobile PWA chat
  try {
    const { appendMessage } = await import('../dashboard/chatStore.js')
    appendMessage('proactive', rec.message, {
      category: rec.category,
      priority: rec.priority,
      buttons: [
        { label: 'Done',         action: 'done' },
        { label: 'Later',        action: 'later' },
        { label: 'Not relevant', action: 'irrelevant' },
      ],
    })
  } catch {}

  // Push to iPhone via APNs
  sendApnsPush(rec.message, rec.category).catch(() => {})

  markFired(rec.category, rec.ts, rec.message)

  // Cross-dedup: tell proactiveEngine what we just said so it doesn't repeat it
  try {
    const { recordJuniorSpoke } = await import('../state/currentState.js')
    recordJuniorSpoke(rec.message, rec.category)
  } catch {}

  await logEvent('mood', 'recommendation_sent', {
    category: rec.category,
    priority: rec.priority,
    trigger: rec.trigger,
    message: rec.message,
  }, 'junior').catch(() => {})

  return rec
}

// ── High priority check (1-min tick) ─────────────────────────────────────────

export async function runHighPriorityCheck() {
  const chatId = getChatId()
  if (!chatId) return null

  // Abnormally high HR at rest (not during workout)
  try {
    const { getTodayEvents: getEvents } = await import('../events/logEvent.js')
    const healthEvents = getEvents('health')
    const recentWorkout = getEvents('workout').some(e =>
      (Date.now() - new Date(e.ts).getTime()) / 60000 < 60
    )
    if (!recentWorkout) {
      const recentHR = healthEvents
        .filter(e => (Date.now() - new Date(e.ts).getTime()) / 60000 < 10)
        .filter(e => (e.data?.avgHR ?? e.data?.bpm ?? 0) > 140)
      if (recentHR.length) {
        const hr = recentHR[0].data?.avgHR ?? recentHR[0].data?.bpm
        const msg = `⚠️ High resting HR detected: ${hr} bpm. Are you okay?`
        await deliver(msg, { topic: 'health', title: '⚠️ Health Alert' })
        console.log('[recs] high HR alert sent')
        return { message: msg, priority: 'high', category: 'health' }
      }
    }

    // Fall detected
    const fallEvent = healthEvents.find(e =>
      e.event === 'fall_detected' &&
      (Date.now() - new Date(e.ts).getTime()) / 60000 < 10
    )
    if (fallEvent) {
      const msg = `🚨 Fall detected just now. Are you alright?`
      await deliver(msg, { topic: 'health', title: '🚨 Fall Detected' })
      console.log('[recs] fall alert sent')
      return { message: msg, priority: 'high', category: 'health' }
    }
  } catch {}

  return null
}
