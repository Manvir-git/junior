// Detects the first meaningful activity of the day in the morning window (6–12 IST).
// Fires ONCE per day. Signal source is swappable — feedWakeSignal() is the single entry point.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const WAKE_STATE_FILE = path.join(homedir(), '.junior', 'wake_state.json')
const DIGEST_FILE     = path.join(homedir(), '.junior', 'job_digest.json')
const MORNING_WINDOW  = { startHour: 6, endHour: 12 }

function todayISTStr() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function hourIST() {
  return parseInt(
    new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }),
    10
  )
}

function loadWakeState() {
  try { return JSON.parse(fs.readFileSync(WAKE_STATE_FILE, 'utf8')) }
  catch { return {} }
}

function saveWakeState(state) {
  try {
    fs.mkdirSync(path.dirname(WAKE_STATE_FILE), { recursive: true })
    fs.writeFileSync(WAKE_STATE_FILE, JSON.stringify(state))
  } catch {}
}

// Pure check — does NOT trigger the brief. Returns { wake, late, reason }.
export function checkWake(signal) {
  const today = todayISTStr()
  const ws    = loadWakeState()

  if (ws.lastWakeDate === today) return { wake: false, reason: 'already_fired_today' }

  const hour     = hourIST()
  const inWindow = hour >= MORNING_WINDOW.startHour && hour < MORNING_WINDOW.endHour
  // Late riser: past endHour but haven't fired yet today → fire once, tagged late
  const isLate   = hour >= MORNING_WINDOW.endHour

  if (!inWindow && !isLate) return { wake: false, reason: 'outside_window', hour }

  saveWakeState({
    lastWakeDate: today,
    wakeTs:       new Date().toISOString(),
    signal:       signal?.kind ?? 'unknown',
    late:         isLate,
  })

  return { wake: true, late: isLate }
}

// ── Fallback discovery if digest is stale (>18h) ─────────────────────────────
// Called before notifying so the notification always reflects fresh data.

async function runDiscoveryIfStale() {
  try {
    const digest = JSON.parse(fs.readFileSync(DIGEST_FILE, 'utf8'))
    const ageH = (Date.now() - new Date(digest.generatedAt).getTime()) / 3600000
    if (ageH < 18) return  // fresh enough — scheduler already ran last night
  } catch {
    // digest missing — fall through and run
  }
  console.log('[wake] digest stale or missing — running discovery before brief')
  try {
    const { runDiscovery } = await import('../jobDiscovery.js')
    await runDiscovery()
  } catch (e) {
    console.warn('[wake] fallback discovery failed:', e.message)
  }
}

// ── Job digest notification ───────────────────────────────────────────────────
// Fires once per day (same lastWakeDate guard as the brief).
// Delivers via deliver() → dashboard + phone SSE + TTS. No Telegram.

async function notifyJobDigest() {
  let digest
  try { digest = JSON.parse(fs.readFileSync(DIGEST_FILE, 'utf8')) }
  catch { return }

  const ageH = (Date.now() - new Date(digest.generatedAt).getTime()) / 3600000
  if (ageH > 18) return  // too stale to surface

  const count  = digest.counts?.autodraft ?? 0
  const review = digest.counts?.review    ?? 0
  if (count === 0 && review === 0) return  // nothing to tell

  const text = count > 0
    ? `${count} outreach draft${count > 1 ? 's' : ''} ready${review > 0 ? ` · ${review} flagged` : ''}`
    : `${review} job${review > 1 ? 's' : ''} flagged for review`

  try {
    const { deliver } = await import('../utils/deliver.js')
    await deliver(text, { title: 'Junior · Jobs', topic: 'jobs' })
    console.log(`[wake] job digest notified: ${text}`)
  } catch (e) {
    console.warn('[wake] digest deliver failed:', e.message)
  }
}

// ── Public entry point ────────────────────────────────────────────────────────
// Call from any signal source (Mac activity, Telegram, iPhone unlock/wake).
// Adding a new source: just call feedWakeSignal({ kind: 'phone_wake', ts }) — wiring done.

export async function feedWakeSignal(signal) {
  const result = checkWake(signal)
  if (!result.wake) return result

  console.log(`[wake] detected: ${signal?.kind ?? 'unknown'}${result.late ? ' (late brief)' : ''}`)

  // 1. Ensure fresh digest — run discovery if overnight run was missed
  await runDiscoveryIfStale()

  // 2. Job digest notification (deliver() → dashboard/phone/TTS, not Telegram)
  await notifyJobDigest()

  // 3. Morning brief
  try {
    const { deliverBrief } = await import('./morningBrief.js')
    await deliverBrief({ late: result.late })
  } catch (e) {
    console.warn('[wake] brief delivery failed:', e.message)
  }

  return result
}
