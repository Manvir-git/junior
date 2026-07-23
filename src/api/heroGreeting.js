// Junior's home-screen greeting — the one warm, intelligent line the phone "types" on the hero.
//
// Design (Manvir: "junior has all the data, so junior can keep the lines ready and write it"):
// Junior COMPOSES the line ahead of time and keeps it READY on disk; the phone endpoint just serves
// whatever's ready (instant, no LLM wait). We only re-compose when the CONTEXT SIGNATURE changes —
// so the line is stable across refreshes (the phone won't re-type for no reason) and rewrites itself
// exactly when something real changes ("when something changes, it writes"). A scheduler cron calls
// refreshHeroGreeting() every few minutes to keep it fresh; the endpoint also composes once on a cold
// cache. Everything is drawn from fast state (no osascript), and ONLY real facts are ever used.
import fs from 'fs'
import path from 'path'
import os from 'os'
import { callLLM } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'
import { getState } from '../state/currentState.js'
import { userLocationContext } from '../state/deviceProfiles.js'
import { getActivePersona } from '../config/personas.js'

const CACHE_FILE = path.join(os.homedir(), '.junior', 'hero_greeting.json')

function hourBucket(h) {
  if (h < 5)  return 'night'
  if (h < 12) return 'morning'
  if (h < 17) return 'afternoon'
  if (h < 22) return 'evening'
  return 'night'
}

function readCache() { try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) } catch { return null } }
function writeCache(o) { try { fs.writeFileSync(CACHE_FILE, JSON.stringify(o)) } catch {} }

// Compact, HONEST context from fast sources only. Returns human-readable `facts` for the LLM plus a
// bucketed `sig` (signature) — small changes (a few steps, a degree) must NOT change the sig, or the
// line would churn; genuine changes (woke up, went out, song started, battery low) must.
function gatherContext(deviceId) {
  const s = getState()
  const now = new Date()
  const bucket = hourBucket(now.getHours())
  const facts = []
  const sig = { bucket }

  // Sleep — last night's, if measured and recent. asleepMinutes + session count (the unhealthy-habit signal).
  const sleep = s.health?.sleep
  if (sleep?.asleepMinutes > 30) {
    const recent = sleep.wakeDay && (Date.now() - new Date(sleep.wakeDay).getTime()) < 36 * 3600 * 1000
    if (recent && bucket === 'morning') {
      const h = sleep.asleepMinutes / 60
      const hStr = h.toFixed(1)
      const sess = sleep.sessionCount > 1 ? ` across ${sleep.sessionCount} sessions` : ''
      const est = sleep.measured ? '' : ' (estimated)'
      facts.push(`Slept ${hStr}h last night${sess}${est}.`)
      sig.sleep = `${Math.round(h * 2)}|${sleep.sessionCount || 1}`   // half-hour buckets
    }
  }
  // Recovery / energy — the derived signal is more meaningful than raw HRV.
  if (s.health?.energySignal && s.health.energySignal !== 'medium') {
    facts.push(`Energy signal is ${s.health.energySignal}.`)
    sig.energy = s.health.energySignal
  }
  // Steps — bucketed to 1k so it doesn't churn every few paces.
  const stepsK = Math.floor((s.health?.steps || 0) / 1000)
  if (stepsK >= 1 && bucket !== 'night') { facts.push(`${stepsK}k steps so far today.`); sig.steps = stepsK }
  // Weather.
  if (s.weather?.temp_C != null) {
    const uv = s.weather.uvIndex > 7 ? `, UV ${s.weather.uvIndex} (high)` : ''
    facts.push(`Weather ${Math.round(s.weather.temp_C)}°C, ${s.weather.weatherDesc || ''}${uv}.`.replace(' ,', ','))
    // Signature bucketed to 3°C so a 1° wobble doesn't recompose (and re-type) the line for no reason.
    sig.wx = `${Math.round(s.weather.temp_C / 3) * 3}|${s.weather.weatherDesc || ''}`
  }
  // Music actually playing.
  if (s.music?.playing && s.music?.title) {
    facts.push(`Now playing ${s.music.title}${s.music.artist ? ` by ${s.music.artist}` : ''}.`)
    sig.music = s.music.title
  }
  // Home vs out — reasoned from where the USER actually is: the location of their PRIMARY portable phone
  // (deviceProfiles.userLocationContext), NOT the global aggregate and NOT whatever device happens to be
  // asking. That's why a simulator idling in Canada or a stationary home hub no longer makes the greeting
  // say "away". ALWAYS state it (both ways) so the model never invents a commute ("hope your ride home was
  // good") to fill the gap. 'unknown' → say nothing about location.
  const locCtx = userLocationContext()   // 'home' | 'away' | 'unknown'
  if (locCtx === 'away') { facts.push(`You are currently out, away from home.`); sig.loc = 'away' }
  else if (locCtx === 'home') { facts.push(`You are at home right now (you have not travelled).`); sig.loc = 'home' }
  // Battery genuinely low (batteryLevel is a 0–1 fraction).
  if (s.system?.batteryLevel != null && s.system.batteryLevel > 0 && s.system.batteryLevel < 0.15 && !s.system.charging) {
    facts.push(`Device battery is low (${Math.round(s.system.batteryLevel * 100)}%).`); sig.batt = 'low'
  }
  // Today's events (fast cache only — never the slow Calendar osascript).
  try {
    const ws = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.junior', 'world_state.json'), 'utf8'))
    const ev = (ws.todayEvents || []).map(e => e.title || e.summary || e).filter(Boolean).slice(0, 2)
    if (ev.length) { facts.push(`Today: ${ev.join(', ')}.`); sig.events = ev.join('|') }
  } catch {}

  const persona = getActivePersona(deviceId)
  sig.persona = persona?.id || 'jarvis'
  return { bucket, facts, sig, persona }
}

async function compose({ bucket, facts, persona }) {
  const honorific = persona?.honorific && !['none', 'name'].includes(persona.honorific) ? persona.honorific : ''
  const lookAt = bucket === 'morning'   ? 'Look ahead to the day.'
              : bucket === 'evening'    ? 'Gently recap or wind down.'
              : bucket === 'night'      ? 'Reassure; keep it calm — it is late.'
              : 'Note momentum or what needs them.'
  const system = `You are Junior, a personal assistant like JARVIS, greeting your user on their phone's home screen.
Write EXACTLY ONE short line, max 16 words. It will be "typed out" live, so make it feel personal and present.
Voice: ${persona?.formality || 'neutral'} formality, ${persona?.register || 'respectful'} register${honorific ? `, address them as "${honorific}"` : ', no honorific'}.
It is ${bucket}. Lead with the SINGLE most relevant thing right now, reasoned — don't just list facts. ${lookAt}
Use ONLY the facts provided; if there are none worth mentioning, give a calm, ${bucket}-appropriate line.
HARD RULES — the last line broke these, so obey them exactly:
- NEVER invent context. Do NOT reference a commute, ride, drive, trip, arrival, leaving/returning, a meeting, a meal, a workout, or any other person — unless a fact explicitly says so. If a fact says the user is at home and hasn't travelled, do NOT imply they went anywhere.
- Weather is BACKGROUND, not the headline. Mention it ONLY if it's genuinely notable (rain, heat/cold, high UV) AND nothing more personal is available. Do not open with the temperature by default — vary the line.
- No invented facts, numbers, names, or events. Plain text only — no markdown, no quotes, no emoji.`
  const user = facts.length
    ? `Real facts you may draw on:\n${facts.join('\n')}`
    : `No notable facts right now — greet calmly for the ${bucket}.`
  const resp = await callLLM(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    null, MODELS.GEMMA, 0.25, null, { think: false, maxTokens: 60 }   // lower temp → stable line for stable context (fewer spurious re-types)
  )
  let line = (resp?.content || '').trim().split('\n')[0].trim().replace(/^["'“”]+|["'“”]+$/g, '').trim()
  if (line.length > 140) line = ''                 // model rambled → let the phone use its own line
  return line
}

// Keep the line READY. Recomposes only when the context signature changed (or forced) — otherwise it
// keeps the existing line so the phone doesn't re-type for nothing. Safe to call from cron or endpoint.
let _inflight = null
export async function refreshHeroGreeting(deviceId = null, { force = false } = {}) {
  const ctx = gatherContext(deviceId)
  const sigStr = JSON.stringify(ctx.sig)
  const cached = readCache()
  if (!force && cached?.line && cached.sig === sigStr) {
    writeCache({ ...cached, at: Date.now() })      // unchanged context → keep the line, just touch it
    return cached.line
  }
  if (_inflight) return _inflight
  _inflight = (async () => {
    let line = ''
    try { line = await compose(ctx) } catch (e) { line = cached?.line || '' }
    if (line) {
      const changed = line !== cached?.line
      writeCache({ line, sig: sigStr, bucket: ctx.bucket, at: Date.now() })
      if (changed) pushGreetingToPhone(line)     // context moved → let a live Home re-type it now
    }
    return line
  })()
  try { return await _inflight } finally { _inflight = null }
}

// Broadcast a freshly-changed line to any connected phone over SSE. Goes through the API's localhost
// bridge so it works from the scheduler process too (which holds no SSE handles). Fire-and-forget.
function pushGreetingToPhone(line) {
  const port = process.env.JUNIOR_PORT || 4521
  fetch(`http://127.0.0.1:${port}/internal/greeting-push`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ line }),
  }).catch(() => {})
}

// Serve the READY line instantly. Cold cache → compose once (blocks ~1–2s, only ever the first time).
// Warm cache → return immediately, and if the context signature drifted, refresh in the background so
// the next fetch is fresh.
export async function getReadyGreeting(deviceId = null) {
  const cached = readCache()
  if (cached?.line) {
    const ctx = gatherContext(deviceId)
    if (JSON.stringify(ctx.sig) !== cached.sig) refreshHeroGreeting(deviceId).catch(() => {})
    return { line: cached.line, ready: true }
  }
  const line = await refreshHeroGreeting(deviceId, { force: true }).catch(() => '')
  return { line: line || '', ready: !!line }
}
