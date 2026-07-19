import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import dotenv from 'dotenv'
dotenv.config()

const JUNIOR_DIR = path.join(homedir(), '.junior')
const MODE_FILE  = path.join(JUNIOR_DIR, 'mode.json')
const STATE_FILE = path.join(JUNIOR_DIR, 'state.json')
const BOT_TOKEN  = process.env.TELEGRAM_BOT_TOKEN

async function sendTelegramMessage(text) {
  try {
    const { deliver } = await import('../utils/deliver.js')
    await deliver(text, { title: 'Junior' })
  } catch {}
}

export function getMode() {
  try {
    const m = JSON.parse(fs.readFileSync(MODE_FILE, 'utf8'))
    if (m.autoResume && new Date(m.autoResume) < new Date()) {
      setMode('active', 'auto-resumed')
      return 'active'
    }
    return m.mode ?? 'active'
  } catch { return 'active' }
}

export async function setMode(mode, reason = 'user request', autoResumeMinutes = null) {
  const data = {
    mode,
    since:       new Date().toISOString(),
    reason,
    autoResume:  autoResumeMinutes
      ? new Date(Date.now() + autoResumeMinutes * 60000).toISOString()
      : null,
  }
  if (!fs.existsSync(JUNIOR_DIR)) fs.mkdirSync(JUNIOR_DIR, { recursive: true })
  fs.writeFileSync(MODE_FILE, JSON.stringify(data, null, 2))

  const messages = {
    active:  "I'm watching again.",
    passive: "Going quiet — still logging.",
    private: "Private mode on. Nothing logged.",
  }
  await sendTelegramMessage(messages[mode] ?? `Mode: ${mode}`)
  console.log(`[mode] → ${mode}${reason !== 'user request' ? ` (${reason})` : ''}${autoResumeMinutes ? ` — auto-resume in ${autoResumeMinutes}min` : ''}`)
}

// Auto-quiet during meetings — CACHED, prompt-free. The osascript version below fired a macOS
// TCC popup on every restart, so it was unwired and the feature silently DIED (registry gap).
// This variant only READS ~/.junior/calendar_today.json (written whenever todaySchedule scrapes
// for the Today screen / brief) — zero prompts, ever. Events are assumed ≤60 min for quieting.
export async function checkCalendarModeCached() {
  try {
    const f = path.join(JUNIOR_DIR, 'calendar_today.json')
    if (!fs.existsSync(f)) return
    const cal = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (cal.date !== new Date().toISOString().slice(0, 10)) return   // stale day — no guesses
    const now = new Date()
    const active = (cal.items || []).find(e => {
      const m = String(e.time || '').match(/(\d{1,2}):(\d{2})\s*([AP]M)?/i)
      if (!m) return false
      let h = parseInt(m[1], 10)
      if (m[3] && /pm/i.test(m[3]) && h < 12) h += 12
      if (m[3] && /am/i.test(m[3]) && h === 12) h = 0
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, parseInt(m[2], 10))
      return now >= start && now - start < 60 * 60000
    })
    const raw = fs.existsSync(MODE_FILE) ? JSON.parse(fs.readFileSync(MODE_FILE, 'utf8')) : {}
    if (active && (raw.mode ?? 'active') === 'active') {
      fs.writeFileSync(MODE_FILE, JSON.stringify({
        mode: 'passive', since: new Date().toISOString(),
        reason: `calendar: ${String(active.title).slice(0, 40)}`, autoResume: null,
      }, null, 2))
      console.log(`[mode] auto-passive — in "${active.title}" (cached calendar, no prompt)`)
    } else if (!active && raw.mode === 'passive' && raw.reason?.startsWith('calendar:')) {
      await setMode('active', 'calendar-event-ended')
    }
  } catch {}
}

// Auto-check calendar and set passive during active events
export async function checkCalendarMode() {
  try {
    const { execSync } = await import('child_process')
    const script = `
      set nowTime to current date
      set soonTime to nowTime + (5 * 60)
      set output to ""
      tell application "Calendar"
        repeat with cal in every calendar
          set evts to (every event of cal whose start date <= nowTime and end date >= nowTime)
          repeat with e in evts
            set output to output & summary of e & "\\n"
          end repeat
        end repeat
      end tell
      return output`
    const out = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, {
      encoding: 'utf8', timeout: 5000, stdio: 'pipe'
    }).trim()

    const mode = getMode()

    if (out && out !== 'missing value') {
      // Calendar event active — switch to passive
      if (mode === 'active') {
        const data = {
          mode: 'passive',
          since: new Date().toISOString(),
          reason: `calendar: ${out.split('\n')[0].slice(0, 40)}`,
          autoResume: null,
        }
        fs.writeFileSync(MODE_FILE, JSON.stringify(data, null, 2))
        console.log(`[mode] auto-passive — calendar event active: ${out.split('\n')[0]}`)
      }
    } else {
      // No calendar event — resume if we were auto-passived by calendar
      const raw = fs.existsSync(MODE_FILE) ? JSON.parse(fs.readFileSync(MODE_FILE, 'utf8')) : {}
      if (raw.mode === 'passive' && raw.reason?.startsWith('calendar:')) {
        await setMode('active', 'calendar-event-ended')
      }
    }
  } catch {}
}
