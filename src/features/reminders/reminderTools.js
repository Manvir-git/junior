import { execSync } from 'child_process'
import fs from 'fs'

function createReminder({ title, date, time, listName = 'Reminders' }) {
  // Junk guard: a garbled voice transcript once created reminders literally named "." and
  // "I have class". If the title carries no real content, ask again instead of polluting Reminders.
  const meat = String(title || '').replace(/[^\p{L}\p{N}]/gu, '')
  if (meat.length < 3) {
    return `That reminder title didn't come through clearly — tell me again what to remind you about.`
  }

  let dueDate = null

  if (date && time) {
    dueDate = new Date(`${date} ${time}`)
    if (isNaN(dueDate.getTime())) dueDate = null
  }

  let script
  if (dueDate) {
    const y = dueDate.getFullYear()
    const mo = dueDate.getMonth() + 1
    const d = dueDate.getDate()
    const h = dueDate.getHours()
    const mi = dueDate.getMinutes()

    script = `tell application "Reminders"
  set myList to list "${listName}"
  set dueTime to current date
  set year of dueTime to ${y}
  set month of dueTime to ${mo}
  set day of dueTime to ${d}
  set hours of dueTime to ${h}
  set minutes of dueTime to ${mi}
  set seconds of dueTime to 0
  make new reminder at end of myList with properties {name:"${title}", due date:dueTime}
end tell`
  } else {
    script = `tell application "Reminders"
  set myList to list "${listName}"
  make new reminder at end of myList with properties {name:"${title}"}
end tell`
  }

  const tmpFile = '/tmp/junior_reminder_' + Date.now() + '.scpt'
  fs.writeFileSync(tmpFile, script)
  try {
    const result = execSync('osascript ' + tmpFile, { stdio: 'pipe' }).toString().trim()
    return `Reminder created: "${title}"${dueDate ? ` at ${dueDate.toLocaleString()}` : ''}`
  } finally {
    fs.unlinkSync(tmpFile)
  }
}

// Run an AppleScript via a temp file (same pattern as createReminder).
function runOsa(script) {
  const tmpFile = '/tmp/junior_reminder_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.scpt'
  fs.writeFileSync(tmpFile, script)
  try { return execSync('osascript ' + tmpFile, { stdio: 'pipe' }).toString().trim() }
  finally { try { fs.unlinkSync(tmpFile) } catch {} }
}

const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')

// List active (not completed) reminders. Optional list name.
function listReminders({ listName = 'Reminders' } = {}) {
  const script = `tell application "Reminders"
  set myList to list "${esc(listName)}"
  set out to ""
  repeat with r in (every reminder of myList whose completed is false)
    set out to out & (name of r) & "\n"
  end repeat
  return out
end tell`
  const raw = runOsa(script)
  const items = raw.split('\n').map(s => s.trim()).filter(Boolean)
  if (!items.length) return 'No active reminders.'
  return `Active reminders (${items.length}):\n` + items.map(t => `• ${t}`).join('\n')
}

// Dismiss/complete reminders. Modes: match a title substring, or clear ALL, or only OVERDUE ones.
// Returns how many were completed. Safe: only marks completed, never deletes data.
function completeReminders({ title = null, all = false, overdue = false, listName = 'Reminders' } = {}) {
  let whereClause
  if (title)        whereClause = `whose completed is false and name contains "${esc(title)}"`
  else if (overdue) whereClause = `whose completed is false and due date is less than (current date)`
  else if (all)     whereClause = `whose completed is false`
  else return 'Tell me which reminder to dismiss (a name), or say "all" / "overdue".'

  const script = `tell application "Reminders"
  set myList to list "${esc(listName)}"
  set toDo to (every reminder of myList ${whereClause})
  set n to count of toDo
  repeat with r in toDo
    set completed of r to true
  end repeat
  return n as string
end tell`
  const n = parseInt(runOsa(script), 10) || 0
  if (!n) return title ? `No active reminder matching "${title}".` : 'Nothing to dismiss.'
  const what = title ? `matching "${title}"` : (overdue ? 'overdue' : 'active')
  return `Dismissed ${n} ${what} reminder${n === 1 ? '' : 's'}. ✅`
}

export { createReminder, listReminders, completeReminders }
