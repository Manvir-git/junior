import { execSync } from 'child_process'
import fs from 'fs'

function createReminder({ title, dueDate = null, listName = 'Reminders' }) {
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

  const tmpFile = '/tmp/Junior_reminder_' + Date.now() + '.scpt'
  fs.writeFileSync(tmpFile, script)
  const result = execSync('osascript ' + tmpFile, { stdio: 'pipe' }).toString().trim()
  fs.unlinkSync(tmpFile)
  return result
}

export { createReminder }