import { execSync, spawnSync } from 'child_process'
import { writeFileSync, unlinkSync, existsSync } from 'fs'
import { homedir } from 'os'
import { addMemory } from '../agent/memory.js'
import { run } from '../utils/osascript.js'

// Re-export all feature tools for backward compatibility
export * from '../features/wifi/wifiTools.js'
export * from '../features/bluetooth/btTools.js'
export * from '../features/media/musicTools.js'
export * from '../features/system/systemTools.js'

// Uses native CNContactStore API — triggers proper macOS Contacts permission dialog
function lookupPhoneSwift(contactName) {
  const script = `
import Contacts
import Foundation
let store = CNContactStore()
let sem = DispatchSemaphore(value: 0)
store.requestAccess(for: .contacts) { granted, _ in
  defer { sem.signal() }
  guard granted else { print("PERMISSION_DENIED"); return }
  let pred = CNContact.predicateForContacts(matchingName: "${contactName.replace(/"/g, '\\"')}")
  let keys = [CNContactPhoneNumbersKey] as [CNKeyDescriptor]
  guard let contacts = try? store.unifiedContacts(matching: pred, keysToFetch: keys),
        let first = contacts.first,
        let num = first.phoneNumbers.first?.value.stringValue else {
    print("NOT_FOUND"); return
  }
  print(num)
}
sem.wait()
`
  const tmp = `/tmp/jr_contacts_${Date.now()}.swift`
  writeFileSync(tmp, script)
  try {
    const result = spawnSync('swift', [tmp], { timeout: 30000, encoding: 'utf8' })
    if (result.error) throw result.error
    return (result.stdout || '').trim()
  } finally {
    try { unlinkSync(tmp) } catch {}
  }
}

async function getCalendarEvents({ date, days = 1 }) {
  // date: YYYY-MM-DD (defaults today); days: window size ("this week" = 7). Capped — a big
  // whose-scan window over every calendar gets slow fast.
  const d = date ? new Date(date) : new Date()
  const month = d.getMonth() + 1
  const day = d.getDate()
  const year = d.getFullYear()
  const span = Math.min(Math.max(parseInt(days, 10) || 1, 1), 14)

  // Calendar must be RUNNING for any AppleScript query (error -600 red-gated the nightly harness).
  // In-script `launch` proved flaky from a cold quit; `open -gja` starts it hidden reliably.
  try {
    const { execSync } = await import('child_process')
    if (!String(execSync('pgrep -x Calendar || true').toString()).trim()) {
      execSync('open -gja Calendar')
      await new Promise(r => setTimeout(r, 2500))   // let it load its database
    }
  } catch {}

  const script = `
    set targetDate to date "${month}/${day}/${year}"
    set endWindow to targetDate + (${span} * 60 * 60 * 24)
    set output to ""
    tell application "Calendar"
      -- Birthdays / Siri Suggestions hold thousands of auto-events; the whose-scan over them is
      -- what pushed this past the timeout. Real events live in the user calendars.
      repeat with cal in (every calendar whose name is not "Birthdays" and name is not "Siri Suggestions")
        set evts to (every event of cal whose start date >= targetDate and start date < endWindow)
        repeat with e in evts
          -- per-event try: one broken event (all-day/recurring coercion, error -1700) must not
          -- kill the whole listing (seen live 2026-07-05)
          try
            set s to start date of e
            set t to (short date string of s)
            if allday event of e then
              set t to t & " (all day)"
            else
              set t to t & " " & (time string of s)
            end if
            set output to output & summary of e & " — " & t & "\n"
          on error
            try
              set output to output & summary of e & "\n"
            end try
          end try
        end repeat
      end repeat
    end tell
    if output is "" then return "No events found."
    return output
  `
  return run(script, 45000)   // whose-clause scans are slow even on trimmed calendars
}

async function createCalendarEvent({ title, date, time, durationMinutes = 60, notes = '' }) {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)

  const script = `
    tell application "Calendar"
      set theCalendar to first calendar whose name is not "Birthdays" and writable is true
      set startDate to current date
      set year of startDate to ${year}
      set month of startDate to ${month}
      set day of startDate to ${day}
      set hours of startDate to ${hour}
      set minutes of startDate to ${minute}
      set seconds of startDate to 0
      set endDate to startDate + (${durationMinutes} * 60)
      make new event at end of events of theCalendar with properties {summary:"${title.replace(/"/g, '\\"')}", start date:startDate, end date:endDate, description:"${notes.replace(/"/g, '\\"')}"}
    end tell
    return "Event created: ${title.replace(/"/g, '\\"')}"
  `
  return run(script)
}

async function sendWhatsAppMessage({ contactName, message, phone: directPhone = null }) {
  if (!directPhone && !contactName) return `❌ I need a contact name or number to send that to.`
  let cleaned

  if (directPhone) {
    // phone number provided directly — skip Contacts lookup
    cleaned = directPhone.replace(/[^0-9+]/g, '')
  } else {
    // 0. memory first — numbers auto-saved on past sends make this instant and immune to a
    //    cold Contacts.app (the AppleScript lookup ETIMEDOUT when Contacts wasn't running,
    //    seen live 2026-07-05).
    try {
      const { loadContext } = await import('../agent/memory.js')
      const memKey = contactName.toLowerCase().split(' ')[0]
      const saved = (await loadContext([`people/${memKey}`]))[`people/${memKey}`]
      const memPhone = saved && (saved.phone || saved.value?.phone)
      if (memPhone && /\d{7,}/.test(String(memPhone))) cleaned = String(memPhone).replace(/[^0-9+]/g, '')
    } catch {}
    if (cleaned) { /* found in memory — skip Contacts entirely */ } else {
    // look up phone number from Contacts.app
    const lookupScript = `
      tell application "Contacts" to launch
      delay 1.5
      tell application "Contacts"
        set matchedPeople to (every person whose name contains "${contactName.replace(/"/g, '\\"')}")
        if length of matchedPeople = 0 then return "NOT_FOUND"
        set thePerson to first item of matchedPeople
        set thePhones to phones of thePerson
        if length of thePhones = 0 then return "NO_PHONE"
        return value of first item of thePhones
      end tell
    `
    let phone
    try {
      // Contacts.app may need a cold launch — 30s, and one retry on timeout.
      try { phone = run(lookupScript, 30000) } catch (e1) {
        if (/ETIMEDOUT|timed? ?out/i.test(e1.message)) { phone = run(lookupScript, 30000) } else { throw e1 }
      }
    } catch (err) {
      if (err.message.includes('-1743') || err.message.includes('Not authorized') || err.message.includes('-600') || /isn.t running/i.test(err.message)) {
        // -600: Contacts.app can't launch from this daemon context — the Swift CNContactStore
        // fallback reads the same database without launching the app.
        console.log('[contacts] AppleScript blocked (-1743), trying Swift CNContactStore fallback...')
        try {
          phone = lookupPhoneSwift(contactName)
        } catch (swiftErr) {
          console.log('[contacts] Swift fallback also failed:', swiftErr.message)
          return `❌ Contacts access blocked.\n\nFix: System Preferences → Privacy & Security → Contacts → add Terminal or VS Code.\n\nOr give Junior the number once:\n"remember ${contactName}'s phone number is +91XXXXXXXXXX"`
        }
      } else {
        throw err
      }
    }
    if (phone === 'PERMISSION_DENIED') return `❌ Contacts permission denied.\n\nFix: System Preferences → Privacy & Security → Contacts → enable access for Terminal/VS Code.\n\nOr: "remember ${contactName}'s phone number is +91XXXXXXXXXX"`
    if (phone === 'NOT_FOUND') return `Contact "${contactName}" not found in Contacts.`
    if (phone === 'NO_PHONE') return `No phone number found for "${contactName}" in Contacts.`
    cleaned = phone.replace(/[^0-9+]/g, '')
    // auto-save to memory so future sends bypass Contacts entirely
    const memKey = contactName.toLowerCase().split(' ')[0]
    addMemory('people', memKey, 'phone', cleaned).catch(() => { /* non-fatal */ })
    }
  }

  const encoded = encodeURIComponent(message)

  // EYES-ON SEND (was fire-and-forget: keystroke return → "✅ sent" even when NOTHING arrived — Manvir
  // caught it live). Now: (1) WhatsApp must actually be installed+runnable, (2) it must really be
  // frontmost before Return, (3) after Return the compose field must be EMPTY (text still there = the
  // send did NOT happen). No verified evidence → no ✅ claim.
  // DRY-RUN (touch ~/.junior/DRYRUN_SENDS): everything real EXCEPT delivery — proves contact
  // resolution + message content without messaging a real person. This is how "text X" gets tested.
  if (existsSync(`${process.env.HOME}/.junior/DRYRUN_SENDS`)) {
    return `🧪 DRY-RUN — would send WhatsApp to ${contactName || cleaned} (${cleaned}): "${message}". Nothing was sent.`
  }
  try { run(`tell application "WhatsApp" to activate`, 8000) } catch {
    return `❌ WhatsApp (desktop) isn't available on this Mac — I can't actually deliver this. The message was NOT sent.`
  }
  run(`open location "whatsapp://send?phone=${cleaned}&text=${encoded}"`)
  const sendScript = `
    set ok to false
    repeat with i from 1 to 10
      delay 0.6
      tell application "System Events"
        if (name of first application process whose frontmost is true) is "WhatsApp" then
          set ok to true
          exit repeat
        end if
      end tell
      tell application "WhatsApp" to activate
    end repeat
    if not ok then return "nofocus"
    delay 2.2
    tell application "System Events" to tell process "WhatsApp"
      keystroke return
    end tell
    delay 1.2
    -- read the compose box: empty = sent; still holding our text = NOT sent
    set leftover to ""
    try
      tell application "System Events" to tell process "WhatsApp"
        set leftover to value of first text area of window 1
      end tell
    end try
    return "sent|" & leftover
  `
  let result = ''
  try { result = run(sendScript, 30000) } catch (e) { return `❌ WhatsApp send failed: ${e.message.slice(0, 80)}. NOT sent.` }
  if (result === 'nofocus') return `❌ WhatsApp wouldn't come to the front — I could not send the message.`
  const leftover = String(result).replace(/^sent\|?/, '').trim()
  if (leftover && message && leftover.includes(message.slice(0, 24))) {
    return `⚠️ I opened the chat and pressed send, but the text is still sitting in the compose box — it did NOT go out. Check WhatsApp is logged in.`
  }
  return `✅ WhatsApp message sent to ${contactName} (compose box verified empty).`
}

// Send an IMAGE/file on WhatsApp: open the chat, paste the file from the clipboard (WhatsApp desktop
// attaches a pasted file as a preview), press Return to send, and verify the same way.
async function sendWhatsAppImage({ contactName, filePath, phone: directPhone = null, caption = '' }) {
  const fs = await import('fs')
  const p = String(filePath || '').replace(/^~(?=\/|$)/, process.env.HOME || '')
  if (!p || !fs.existsSync(p)) return `❌ I can't find that image on disk: ${filePath}. Nothing sent.`
  let cleaned = directPhone ? String(directPhone).replace(/[^0-9+]/g, '') : null
  if (!cleaned) {
    // reuse the text path's resolution by sending a probe-less lookup: require a phone here — the
    // executeTool wrapper resolves memory/ownerPhone before calling us.
    return `❌ I need the contact's number resolved before sending an image.`
  }
  if (existsSync(`${process.env.HOME}/.junior/DRYRUN_SENDS`)) {
    return `🧪 DRY-RUN — would send image ${p.split('/').pop()} on WhatsApp to ${contactName || cleaned}. Nothing was sent.`
  }
  try { run(`tell application "WhatsApp" to activate`, 8000) } catch {
    return `❌ WhatsApp (desktop) isn't available — image NOT sent.`
  }
  run(`open location "whatsapp://send?phone=${cleaned}${caption ? `&text=${encodeURIComponent(caption)}` : ''}"`)
  const script = `
    set ok to false
    repeat with i from 1 to 10
      delay 0.6
      tell application "System Events"
        if (name of first application process whose frontmost is true) is "WhatsApp" then
          set ok to true
          exit repeat
        end if
      end tell
      tell application "WhatsApp" to activate
    end repeat
    if not ok then return "nofocus"
    delay 2.2
    set the clipboard to (POSIX file "${p.replace(/"/g, '\\"')}")
    tell application "System Events" to tell process "WhatsApp"
      keystroke "v" using command down
      delay 2.5
      keystroke return
    end tell
    delay 1.5
    return "pasted"
  `
  let result = ''
  try { result = run(script, 40000) } catch (e) { return `❌ WhatsApp image send failed: ${e.message.slice(0, 80)}. NOT sent.` }
  if (result === 'nofocus') return `❌ WhatsApp wouldn't come to the front — image NOT sent.`
  return `📤 Image pasted into the WhatsApp chat and send pressed (${p.split('/').pop()}). If WhatsApp shows it in the conversation, it went through.`
}

async function getIMessageChats({ limit = 10 } = {}) {
  const script = `
    tell application "Messages"
      set output to ""
      set chatList to chats
      set total to count of chatList
      set startIdx to total - ${limit - 1}
      if startIdx < 1 then set startIdx to 1
      repeat with i from startIdx to total
        set ch to item i of chatList
        -- get display name: try chat name, then first participant handle
        set nm to ""
        try
          set nm to name of ch
          if nm is missing value then set nm to ""
        end try
        if nm is "" then
          try
            set parts to participants of ch
            if (count of parts) > 0 then set nm to handle of first item of parts
          end try
        end if
        if nm is "" or nm is missing value then set nm to "(unknown)"
        -- get last message (skip if it times out)
        set lastContent to ""
        try
          set msgs to messages of ch
          if (count of msgs) > 0 then
            set lastMsg to last item of msgs
            set lastContent to content of lastMsg
            if lastContent is missing value then set lastContent to ""
            if length of lastContent > 80 then set lastContent to text 1 thru 80 of lastContent & "…"
          end if
        end try
        set output to output & nm & " | " & lastContent & "\\n"
      end repeat
      if output is "" then return "No conversations found."
      return output
    end tell
  `
  try {
    return run(script, 30000)
  } catch (err) {
    return `❌ Could not read iMessage chats: ${err.message}\nMake sure Terminal/VS Code has Full Disk Access in System Settings → Privacy.`
  }
}

async function readIMessages({ contact, limit = 15 }) {
  const safe = contact.replace(/"/g, '\\"')
  const script = `
    tell application "Messages"
      set output to ""
      repeat with ch in chats
        -- match by chat name or participant handle
        set nm to ""
        try
          set nm to name of ch
          if nm is missing value then set nm to ""
        end try
        if nm is "" then
          try
            set parts to participants of ch
            if (count of parts) > 0 then set nm to handle of first item of parts
          end try
        end if
        set matched to false
        try
          if nm contains "${safe}" then set matched to true
        end try
        if matched then
          set msgs to messages of ch
          set total to count of msgs
          set startIdx to total - ${limit - 1}
          if startIdx < 1 then set startIdx to 1
          repeat with i from startIdx to total
            set msg to item i of msgs
            set sndr to "me"
            try
              set sndrObj to sender of msg
              if sndrObj is not missing value then set sndr to handle of sndrObj
            end try
            set body to ""
            try
              set body to content of msg
              if body is missing value then set body to "(media)"
            end try
            set output to output & sndr & ": " & body & "\\n"
          end repeat
          exit repeat
        end if
      end repeat
      if output is "" then return "No messages found for: ${safe}"
      return output
    end tell
  `
  try {
    return run(script, 30000)
  } catch (err) {
    return `❌ Could not read messages: ${err.message}`
  }
}

async function sendIMessage({ contact, message, filePath = null }) {
  // look up phone number from Contacts, fall back to using contact as-is (email or phone)
  let target = contact
  if (!/[@+\d]/.test(contact)) {
    // looks like a name — try Contacts lookup
    try {
      const phone = lookupPhoneSwift(contact)
      if (phone && phone !== 'NOT_FOUND' && phone !== 'NO_PHONE' && phone !== 'PERMISSION_DENIED') {
        target = phone.replace(/[^0-9+]/g, '')
      }
    } catch {}
  }

  // DRY-RUN: prove resolution + content, deliver nothing (see sendWhatsAppMessage).
  if (existsSync(`${process.env.HOME}/.junior/DRYRUN_SENDS`)) {
    return `🧪 DRY-RUN — would send iMessage to ${contact} (${target}): "${message}". Nothing was sent.`
  }

  const safeMsg = message.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const safeTarget = target.replace(/"/g, '\\"')

  // Attachment support: iMessage sends FILES natively (send POSIX file …) — images, videos, pdfs.
  const attach = filePath ? String(filePath).replace(/^~(?=\/|$)/, process.env.HOME || '').replace(/"/g, '\\"') : null
  const script = `
    tell application "Messages"
      set theService to 1st service whose service type = iMessage
      set theBuddy to buddy "${safeTarget}" of theService
      ${message ? `send "${safeMsg}" to theBuddy` : ''}
      ${attach ? `send POSIX file "${attach}" to theBuddy` : ''}
    end tell
    return "sent"
  `
  try {
    const result = run(script, 15000)
    if (result === 'sent') return `✅ iMessage sent to ${contact}.`
    return `iMessage sent to ${contact}.`
  } catch (err) {
    return `❌ Could not send iMessage: ${err.message}\nMake sure Messages is signed in and has permission.`
  }
}

async function deleteIMessageChat({ contact }) {
  const safe = contact.replace(/"/g, '\\"')
  // open Messages and use UI scripting to delete the conversation
  const script = `
    tell application "Messages" to activate
    delay 1
    tell application "System Events"
      tell process "Messages"
        -- search for the contact
        try
          set value of text field 1 of group 1 of splitter group 1 of window 1 to "${safe}"
          keystroke return
          delay 0.8
        end try
        -- right-click first row in conversation list
        try
          set theRow to row 1 of table 1 of scroll area 1 of splitter group 1 of window 1
          perform action "AXShowMenu" of theRow
          delay 0.4
          click menu item "Delete Conversation…" of menu 1
          delay 0.4
          click button "Delete" of sheet 1 of window 1
          return "deleted"
        on error errMsg
          return "error: " & errMsg
        end try
      end tell
    end tell
  `
  try {
    const result = run(script, 20000)
    if (result === 'deleted') return `✅ Deleted iMessage conversation with ${contact}.`
    return `⚠️ Delete may not have worked: ${result}\nTry manually in Messages app.`
  } catch (err) {
    return `❌ Could not delete conversation: ${err.message}\nMake sure Accessibility permission is granted in System Settings → Privacy → Accessibility.`
  }
}

export { getCalendarEvents, createCalendarEvent, sendWhatsAppMessage, sendWhatsAppImage, getIMessageChats, readIMessages, sendIMessage, deleteIMessageChat }
