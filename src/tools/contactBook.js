// contactBook.js — Junior saves contacts from THREE sources, deterministically:
//   1. told directly    — "save Rohan's number, it's +91…"
//   2. the call log     — "save the guy who just called as Rohan" (CallHistoryDB, real macOS call history)
//   3. whatsapp         — "save Rohan's number from whatsapp" (live chat list holds <number>@c.us)
//
// Storage: Junior's own memory (people/<name> phone) — the send path checks memory FIRST, so a saved
// contact works for "text Rohan …" immediately, no Contacts.app dependency. We ALSO best-effort write
// to macOS Contacts (CNContactStore) so the rest of the Mac knows them; failure there is non-fatal.

import { execFileSync, spawnSync } from 'child_process'
import { writeFileSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { addMemory } from '../agent/memory.js'

const CALLDB = `${homedir()}/Library/Application Support/CallHistoryDB/CallHistory.storedata`

function cleanNum(n) {
  let x = String(n || '').replace(/[^\d+]/g, '')
  if (x && !x.startsWith('+')) x = (x.length === 10 ? '+91' : '+') + x
  return x
}

/** Save a contact to memory (+ best-effort macOS Contacts). The reliable half is memory. */
export async function saveContact({ name, phone }) {
  const num = cleanNum(phone)
  if (!name || !/\d{10,}/.test(num.replace('+', ''))) return `❌ I need a name and a full number (got "${name}" / "${phone}").`
  const key = String(name).trim().toLowerCase().split(/\s+/)[0]
  await addMemory('people', key, 'phone', num)
  await addMemory('people', key, 'name', String(name).trim()).catch(() => {})
  try { const { invalidateIndex } = await import('../memory/entityIndex.js'); invalidateIndex() } catch {}   // detectable immediately
  // best-effort real Contacts write — nice to have, never required
  let sys = ''
  try {
    const swift = `
import Contacts
let store = CNContactStore()
let sem = DispatchSemaphore(value: 0)
store.requestAccess(for: .contacts) { ok, _ in
  defer { sem.signal() }
  guard ok else { print("NOPERM"); return }
  let c = CNMutableContact()
  c.givenName = "${String(name).replace(/"/g, '')}"
  c.phoneNumbers = [CNLabeledValue(label: CNLabelPhoneNumberMobile, value: CNPhoneNumber(stringValue: "${num}"))]
  let req = CNSaveRequest()
  req.add(c, toContainerWithIdentifier: nil)
  do { try store.execute(req); print("OK") } catch { print("ERR") }
}
sem.wait()
`
    const tmp = `/tmp/jr_addcontact_${Date.now()}.swift`
    writeFileSync(tmp, swift)
    try {
      const r = spawnSync('swift', [tmp], { timeout: 30000, encoding: 'utf8' })
      if ((r.stdout || '').includes('OK')) sys = ' and added to your Mac Contacts'
    } finally { try { unlinkSync(tmp) } catch {} }
  } catch {}
  return `✅ Saved ${name} — ${num} (in my memory${sys}). "text ${name} …" works now.`
}

/** Recent calls from the real macOS call log. */
export async function getRecentCalls({ limit = 8 } = {}) {
  const n = Math.min(Math.max(+limit || 8, 1), 25)
  let rows
  try {
    const out = execFileSync('sqlite3', [CALLDB,
      `SELECT ZADDRESS, datetime(ZDATE+978307200,'unixepoch','localtime'), ZANSWERED, ZORIGINATED FROM ZCALLRECORD ORDER BY ZDATE DESC LIMIT ${n}`],
      { encoding: 'utf8', timeout: 8000 })
    rows = out.trim().split('\n').filter(Boolean)
  } catch (e) {
    return `❌ I can't read the call log — macOS needs Full Disk Access for that (System Settings → Privacy → Full Disk Access). (${e.message.slice(0, 60)})`
  }
  if (!rows.length) return 'No recent calls in the log.'
  // reverse-resolve known numbers → names from memory
  let people = {}
  try {
    const { loadContext } = await import('../agent/memory.js')
    const all = await loadContext(['people'])
    people = all?.people || {}
  } catch {}
  // macOS Contacts DB knows far more numbers than the people-memory — consult it first
  let cnLookup = null
  try { const { contactsNameFor } = await import('../api/cards.js'); cnLookup = contactsNameFor } catch {}
  const nameFor = (num) => {
    const cn = cnLookup?.(num)
    if (cn) return cn
    const tail = String(num).replace(/\D/g, '').slice(-10)
    for (const [k, v] of Object.entries(people)) {
      const p = String(v?.phone || '').replace(/\D/g, '').slice(-10)
      if (p && p === tail) return v?.name || k
    }
    return null
  }
  const unknowns = new Set()
  const lines = rows.map(r => {
    const [num, dt, answered, originated] = r.split('|')
    const who = nameFor(num)
    if (!who) unknowns.add(num)
    const dir = originated === '1' ? '↗ outgoing' : (answered === '1' ? '↙ answered' : '↙ MISSED')
    return `${who ? `${who} (${num})` : `❓ ${num}`} — ${dt} ${dir}`
  })
  // ASSISTED PROACTIVITY (Manvir's rule): things Junior can't decide alone — a contact's NAME — get an
  // OFFER, not silence and not a guess. Unknown numbers are surfaced with the exact phrase to fix them.
  const offer = unknowns.size
    ? `\n\n${unknowns.size} number${unknowns.size > 1 ? 's' : ''} I don't know (❓). Tell me who they are and I'll save them — e.g. "save ${[...unknowns][0]} as <name>".`
    : ''
  return `Recent calls:\n${lines.join('\n')}${offer}`
}

/** Unknown numbers from recent calls — for the proactive engine to offer help on. */
export async function unknownCallers({ hours = 24 } = {}) {
  try {
    const out = execFileSync('sqlite3', [CALLDB,
      `SELECT DISTINCT ZADDRESS FROM ZCALLRECORD WHERE ZDATE > (strftime('%s','now') - 978307200 - ${Math.round(hours * 3600)}) ORDER BY ZDATE DESC LIMIT 20`],
      { encoding: 'utf8', timeout: 8000 })
    const nums = out.trim().split('\n').filter(Boolean)
    const { loadContext } = await import('../agent/memory.js')
    const people = (await loadContext(['people']))?.people || {}
    const known = new Set(Object.values(people).map(v => String(v?.phone || '').replace(/\D/g, '').slice(-10)).filter(Boolean))
    let cnLookup = null
    try { const { contactsNameFor } = await import('../api/cards.js'); cnLookup = contactsNameFor } catch {}
    return nums.filter(n => !known.has(String(n).replace(/\D/g, '').slice(-10)) && !cnLookup?.(n))
  } catch { return [] }
}

/** The most recent caller (for "save the person who just called as X"). */
export async function lastCallerNumber({ incomingOnly = true } = {}) {
  try {
    const where = incomingOnly ? 'WHERE ZORIGINATED=0' : ''
    const out = execFileSync('sqlite3', [CALLDB,
      `SELECT ZADDRESS FROM ZCALLRECORD ${where} ORDER BY ZDATE DESC LIMIT 1`],
      { encoding: 'utf8', timeout: 8000 })
    return cleanNum(out.trim())
  } catch { return null }
}

/** Number for a name from the LIVE WhatsApp chat list (chat ids are <number>@c.us). */
export async function whatsappNumberFor(name) {
  try {
    const res = await fetch(`http://127.0.0.1:3850/contact/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(10000) })
    const j = await res.json().catch(() => ({}))
    if (j?.number) return { number: cleanNum(j.number), chatName: j.chatName }
  } catch {}
  return null
}
