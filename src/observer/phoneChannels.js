/**
 * phoneChannels.js — Mac-side backdoors into the iPhone's world.
 *
 * iOS lets no app read other apps' notifications or the call log — but the Mac gets
 * both relayed (Continuity calls today; full notification mirroring once iPhone
 * Mirroring forwarding is enabled) and macOS stores them in databases we can read:
 *
 *   1. Notifications → ~/Library/Group Containers/group.com.apple.usernoted/db2/db
 *      (binary-plist blobs; decoded via plutil) → ~/.junior/notifications.jsonl
 *   2. Calls → ~/Library/Application Support/CallHistoryDB/CallHistory.storedata
 *      (iPhone call log via Continuity, 3.8k records verified) → ~/.junior/call_log.jsonl
 *      + contactRecency ("Harmander called you") + day ledger's calls section.
 *
 * Runs inside junior-events. Watermarks in ~/.junior/phone_channels_state.json.
 */

import { execSync, execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { isSensitiveNotification, mineNotification } from './notificationMiner.js'
import { originOf } from '../utils/phoneOrigin.js'

const HOME        = os.homedir()
const JUNIOR_DIR  = path.join(HOME, '.junior')
const STATE_FILE  = path.join(JUNIOR_DIR, 'phone_channels_state.json')
const NOTIF_FILE  = path.join(JUNIOR_DIR, 'notifications.jsonl')
const CALLS_FILE  = path.join(JUNIOR_DIR, 'call_log.jsonl')
const NOTIF_DB    = path.join(HOME, 'Library/Group Containers/group.com.apple.usernoted/db2/db')
const CALLS_DB    = path.join(HOME, 'Library/Application Support/CallHistoryDB/CallHistory.storedata')
const CONTACTS    = path.join(JUNIOR_DIR, 'contacts_cache.json')

// controls switchboard (cached dynamic import — keeps the pollers synchronous)
let _ctl = null
import('../config/controls.js').then(m => { _ctl = m }).catch(() => {})
function ctlOn(key) { try { return _ctl ? _ctl.getControl(key) : true } catch { return true } }

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return { notifRowId: 0, callDate: 0 } }
}
function saveState(s) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s)) } catch {}
}

function queryDB(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return []
  try {
    const escaped = sql.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const raw = execSync(`sqlite3 -json -readonly "${dbPath}" "${escaped}"`, {
      encoding: 'utf8', timeout: 10000, stdio: 'pipe', maxBuffer: 8 * 1024 * 1024,
    })
    return raw.trim() ? JSON.parse(raw) : []
  } catch (e) {
    if (!/unable to open|locked/i.test(e.message || '')) {
      console.warn('[phone-ch] db error:', (e.message || '').slice(0, 80))
    }
    return []
  }
}

// number → saved name. GROUND TRUTH FIRST: the user's own macOS AddressBook (what THEY named
// the contact). The WhatsApp cache is only a fallback — its entries are push-names other people
// set for THEMSELVES, and one wrong entry labelled 79 of Bebe Ji's calls as "Navjot" (a person
// the user never talked to), poisoning the who-do-I-talk-to ranking.
let _abMap = null
function addressBookMap() {
  if (_abMap) return _abMap
  _abMap = {}
  try {
    const dbs = execFileSync('sh', ['-c',
      `ls "${HOME}/Library/Application Support/AddressBook/Sources/"*/AddressBook-v22.abcddb 2>/dev/null`],
      { encoding: 'utf8', timeout: 5000 }).trim().split('\n').filter(Boolean)
    for (const db of dbs) {
      const out = execFileSync('sqlite3', ['-readonly', '-separator', '\t', db,
        `SELECT COALESCE(r.ZFIRSTNAME,'') || ' ' || COALESCE(r.ZLASTNAME,''), p.ZFULLNUMBER
         FROM ZABCDPHONENUMBER p JOIN ZABCDRECORD r ON p.ZOWNER = r.Z_PK`],
        { encoding: 'utf8', timeout: 10000 })
      for (const line of out.split('\n')) {
        const [name, num] = line.split('\t')
        const tail = String(num || '').replace(/\D/g, '').slice(-10)
        const clean = String(name || '').trim()
        if (tail && clean) _abMap[tail] = clean
      }
    }
  } catch {}
  return _abMap
}

let _contactMap = null
export function nameFor(number) {
  if (!number) return null
  const tail = String(number).replace(/\D/g, '').slice(-10)
  if (!tail) return null
  const ab = addressBookMap()
  if (ab[tail]) return ab[tail]
  if (!_contactMap) {
    try { _contactMap = JSON.parse(fs.readFileSync(CONTACTS, 'utf8')).map || {} } catch { _contactMap = {} }
  }
  for (const [id, name] of Object.entries(_contactMap)) {
    if (id.replace(/\D/g, '').slice(-10) === tail) return name
  }
  return null
}

// ── Notifications ──────────────────────────────────────────────────────────────

// Decode a usernoted binary-plist record. `plutil -convert json` fails on EVERY one of these
// (they contain NSDate/NSData, which JSON can't represent) — that single wrong flag meant zero
// notifications were ever captured. python3's plistlib decodes them natively.
function decodeNotifBlob(hexData) {
  try {
    const py = `
import sys, plistlib, json
p = plistlib.loads(bytes.fromhex(sys.stdin.read().strip()))
req = p.get('req') or {}
date = p.get('date')
print(json.dumps({
  'app': p.get('app'),
  'title': req.get('titl'),
  'sub': req.get('subt'),
  'body': req.get('body'),
  'date': (date.timestamp() if hasattr(date, 'timestamp') else (float(date) + 978307200) if date else None),
}, default=str))`
    const out = execFileSync('python3', ['-c', py], { input: hexData, encoding: 'utf8', timeout: 5000 })
    const p = JSON.parse(out)
    return {
      app:   p.app || null,
      title: p.title || null,
      sub:   p.sub || null,
      body:  p.body || null,
      date:  p.date ? new Date(p.date * 1000).toISOString() : new Date().toISOString(),
    }
  } catch { return null }
}

function pollNotifications() {
  if (!ctlOn('capture.notifications')) return
  const state = loadState()
  const rows = queryDB(NOTIF_DB, `
    SELECT r.rowid AS rid, hex(r.data) AS blob, a.identifier AS app
    FROM record r LEFT JOIN app a ON r.app_id = a.app_id
    WHERE r.rowid > ${Number(state.notifRowId) || 0}
    ORDER BY r.rowid ASC LIMIT 50`)
  if (!rows.length) return
  let count = 0
  let failed = 0
  for (const row of rows) {
    state.notifRowId = row.rid
    const n = decodeNotifBlob(row.blob)
    if (!n) { failed++; continue }        // decode failure must be VISIBLE, never silent
    if (!n.title && !n.body) continue
    const entry = { ts: n.date, app: row.app || n.app, title: n.title, subtitle: n.sub, body: (n.body || '').slice(0, 300) }
    // OTPs/verification codes: never stored, never mined — dropped before anything sees them.
    if (isSensitiveNotification(entry)) continue
    try { fs.appendFileSync(NOTIF_FILE, JSON.stringify(entry) + '\n'); count++ } catch {}
    mineNotification(entry).catch(() => {})
  }
  state.notifDecodeFails = (state.notifDecodeFails || 0) + failed
  saveState(state)
  if (failed) console.warn(`[phone-ch] ${failed} notification blob(s) FAILED to decode (total ${state.notifDecodeFails}) — silent capture loss if this grows`)
  if (count) console.log(`[phone-ch] ${count} new notification(s) captured`)
}

// ── Calls ──────────────────────────────────────────────────────────────────────

function pollCalls() {
  if (!ctlOn('capture.calls')) return
  const state = loadState()
  const rows = queryDB(CALLS_DB, `
    SELECT ZADDRESS AS addr, ZDURATION AS dur, ZORIGINATED AS out, ZANSWERED AS answered, ZDATE AS d
    FROM ZCALLRECORD WHERE ZDATE > ${Number(state.callDate) || 0}
    ORDER BY ZDATE ASC LIMIT 100`)
  if (!rows.length) return
  for (const r of rows) {
    state.callDate = r.d
    const number = String(r.addr || '')
    const name = nameFor(number)
    const entry = {
      ts:       new Date((r.d + 978307200) * 1000).toISOString(),
      number,
      name:     name || null,
      // Unknown caller? The ORIGIN (country / Indian telecom circle) is the user's best clue.
      origin:   originOf(number),
      direction: r.out ? 'outgoing' : 'incoming',
      answered: !!r.answered,
      seconds:  Math.round(r.dur || 0),
    }
    try { fs.appendFileSync(CALLS_FILE, JSON.stringify(entry) + '\n') } catch {}
    // Watermark persisted PER ROW — junior-events restarts mid-batch used to replay the tail
    // of the batch on next boot (duplicate call rows → phantom "X called you again").
    saveState(state)
    // presence signal — calls count as contact, same as messages.
    // `at:` = the REAL call time from the DB, not ingestion time — a delayed poll must not
    // present an old call as "just now".
    if (name) {
      import('./contactRecency.js').then(m =>
        m.recordContact(name, {
          fromMe: !!r.out,
          preview: `${r.out ? 'outgoing' : 'incoming'} call${r.answered ? ` (${Math.round(r.dur || 0)}s)` : r.out ? '' : ' — missed'}`,
          source: 'call',
          at: entry.ts,
        })
      ).catch(() => {})
    }
    console.log(`[phone-ch] call: ${entry.direction} ${name || `${number}${entry.origin ? ` (${entry.origin})` : ''}`} ${entry.answered ? entry.seconds + 's' : '(missed)'}`)
  }
}

// ── Start ──────────────────────────────────────────────────────────────────────

export function startPhoneChannels() {
  // First run: watermark to "now" so we don't replay 3.8k historical calls / old notifs
  const state = loadState()
  if (!state.callDate) {
    const nowCoreData = Date.now() / 1000 - 978307200
    state.callDate = nowCoreData - 24 * 3600     // seed with the last 24h only
    const last = queryDB(NOTIF_DB, 'SELECT MAX(rowid) AS m FROM record')
    state.notifRowId = last[0]?.m || 0
    saveState(state)
  }
  setInterval(pollNotifications, 60 * 1000)
  setInterval(pollCalls, 5 * 60 * 1000)
  pollNotifications()
  pollCalls()
  console.log('[phone-ch] watching notifications (60s) + call log (5min)')
}
