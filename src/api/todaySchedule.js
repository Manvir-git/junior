// todaySchedule.js — today's calendar events for the app's Today screen. macOS Calendar is
// only reachable via AppleScript (osascript), which is slow (~seconds) and prompts for
// permission, so we cache the result for a few minutes and always degrade to [] on any error.
// The Today screen's other sections (routine, listened, did, Junior-did, upcoming, mail) come
// from already-wired endpoints — this fills the one gap that needs Calendar access.
import { execSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

let _cache = { at: 0, items: [] }
const TTL_MS = 5 * 60 * 1000

function scrapeCalendar() {
  const d = new Date()
  const month = d.getMonth() + 1, day = d.getDate(), year = d.getFullYear()
  const script = `
    set targetDate to date "${month}/${day}/${year}"
    set nextDay to targetDate + (60 * 60 * 24)
    set output to ""
    tell application "Calendar"
      repeat with cal in every calendar
        set evts to (every event of cal whose start date >= targetDate and start date < nextDay)
        repeat with e in evts
          set t to time string of (start date of e)
          set output to output & summary of e & " @@ " & t & "\\n"
        end repeat
      end tell
    end tell
    if output is "" then return "none"
    return output`
  const raw = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, {
    encoding: 'utf8', timeout: 8000, stdio: 'pipe',
  }).trim()
  if (!raw || raw === 'none') return []
  // Each line: "Summary @@ 3:00:00 PM" → { title, time }. Trim seconds to "3:00 PM".
  return raw.split('\n').filter(Boolean).slice(0, 12).map(line => {
    const [title, time] = line.split(' @@ ')
    const t = (time || '').replace(/:\d{2}(\s?[AP]M)/i, '$1').trim()
    return { title: (title || '').trim(), time: t }
  }).filter(e => e.title)
}

export function todaySchedule() {
  if (Date.now() - _cache.at < TTL_MS) return _cache.items
  let items = []
  try { items = scrapeCalendar() } catch { items = [] }
  _cache = { at: Date.now(), items }
  // Persist every successful read so OTHER features (meeting auto-quiet) can use today's calendar
  // WITHOUT their own osascript call — the TCC popup storm came from every consumer scraping
  // independently. One prompt-bearing reader (this, user/app-triggered), many file-readers.
  if (items.length) {
    try {
      fs.writeFileSync(path.join(os.homedir(), '.junior', 'calendar_today.json'),
        JSON.stringify({ date: new Date().toISOString().slice(0, 10), at: Date.now(), items }))
    } catch {}
  }
  return items
}
