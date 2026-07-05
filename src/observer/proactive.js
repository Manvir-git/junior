// Proactive utility functions only.
// Proactive decisions + execution now live in src/recommendations/proactiveEngine.js.
// Old check loops (hydration, gym, long session…) removed — replaced by event-driven triggers.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import dotenv from 'dotenv'
dotenv.config()

const JUNIOR_DIR = path.join(homedir(), '.junior')
const STATE_FILE = path.join(JUNIOR_DIR, 'state.json')
const BOT_TOKEN  = process.env.TELEGRAM_BOT_TOKEN

// ── Utility: send a Telegram message ─────────────────────────────────────────

export async function sendProactiveMessage(text, priority = 'normal') {
  try {
    if (!BOT_TOKEN) return false
    const state  = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    const chatId = Object.values(state.chatIds || {})[0]
    if (!chatId) return false
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
    })
    return true
  } catch { return false }
}

// ── Morning briefing: triggered by first iPhone log today (6–11am) ────────────

function todayStr() { return new Date().toISOString().split('T')[0] }
const MOBILE_FILE = path.join(JUNIOR_DIR, 'mobile_events.jsonl')
const FIRED_FILE  = path.join(JUNIOR_DIR, 'proactive_fired.json')

function hasFiredToday(key) {
  try {
    const f = JSON.parse(fs.readFileSync(FIRED_FILE, 'utf8'))
    return f[key] === todayStr()
  } catch { return false }
}

function markFiredToday(key) {
  let f = {}
  try { f = JSON.parse(fs.readFileSync(FIRED_FILE, 'utf8')) } catch {}
  f[key] = todayStr()
  // prune entries older than 7 days
  const cutoff = new Date(Date.now() - 7 * 86400000).toISOString().split('T')[0]
  for (const [k, d] of Object.entries(f)) {
    if (d < cutoff) delete f[k]
  }
  fs.writeFileSync(FIRED_FILE, JSON.stringify(f, null, 2))
}

function checkBriefing() {
  const h = new Date().getHours()
  if (h < 6 || h >= 11) return
  if (hasFiredToday('morning_briefing')) return

  // Only fire if iPhone has sent any event today (wake signal)
  try {
    const today = todayStr()
    const lines = fs.readFileSync(MOBILE_FILE, 'utf8').trim().split('\n').filter(Boolean)
    const hasToday = lines.some(l => {
      try { return JSON.parse(l).ts?.startsWith(today) } catch { return false }
    })
    if (!hasToday) return
  } catch { return }

  // CONSOLIDATED: the morning brief now comes from morningBrief.js (wake-detector based — fires when
  // Manvir actually wakes, not on a fixed schedule). This older duplicate is disabled to avoid two
  // briefs. markFiredToday still runs so nothing else re-triggers on this path.
  markFiredToday('morning_briefing')
}

// checkPreMeeting removed — was triggering macOS "access data from other apps" popup
// via osascript→Calendar on every startup. Ask Junior for calendar events on-demand instead.

// Main tick: morning briefing only
async function tick() {
  checkBriefing()
}

tick()
setInterval(tick, 15 * 60 * 1000)

console.log('[proactive] started — morning briefing + meeting alerts only')
