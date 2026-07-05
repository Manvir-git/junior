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

// number → saved name, via the WhatsApp contacts cache (keys are number-ish ids)
let _contactMap = null
function nameFor(number) {
  if (!number) return null
  if (!_contactMap) {
    try { _contactMap = JSON.parse(fs.readFileSync(CONTACTS, 'utf8')).map || {} } catch { _contactMap = {} }
  }
  const tail = String(number).replace(/\D/g, '').slice(-10)
  if (!tail) return null
  for (const [id, name] of Object.entries(_contactMap)) {
    if (id.replace(/\D/g, '').slice(-10) === tail) return name
  }
  return null
}

// ── Notifications ──────────────────────────────────────────────────────────────

// Decode a usernoted binary-plist record via plutil (no native sqlite/plist deps).
function decodeNotifBlob(hexData) {
  try {
    const tmp = path.join(os.tmpdir(), `junior_notif_${process.pid}.plist`)
    fs.writeFileSync(tmp, Buffer.from(hexData, 'hex'))
    const json = execFileSync('plutil', ['-convert', 'json', '-o', '-', tmp], {
      encoding: 'utf8', timeout: 5000,
    })
    fs.unlinkSync(tmp)
    const p = JSON.parse(json)
    return {
      app:   p.app || null,
      title: p.req?.titl || null,
      sub:   p.req?.subt || null,
      body:  p.req?.body || null,
      date:  p.date ? new Date((p.date + 978307200) * 1000).toISOString() : new Date().toISOString(),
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
  for (const row of rows) {
    state.notifRowId = row.rid
    const n = decodeNotifBlob(row.blob)
    if (!n || (!n.title && !n.body)) continue
    const entry = { ts: n.date, app: row.app || n.app, title: n.title, subtitle: n.sub, body: (n.body || '').slice(0, 300) }
    // OTPs/verification codes: never stored, never mined — dropped before anything sees them.
    if (isSensitiveNotification(entry)) continue
    try { fs.appendFileSync(NOTIF_FILE, JSON.stringify(entry) + '\n'); count++ } catch {}
    mineNotification(entry).catch(() => {})
  }
  saveState(state)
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
      direction: r.out ? 'outgoing' : 'incoming',
      answered: !!r.answered,
      seconds:  Math.round(r.dur || 0),
    }
    try { fs.appendFileSync(CALLS_FILE, JSON.stringify(entry) + '\n') } catch {}
    // presence signal — calls count as contact, same as messages
    if (name) {
      import('./contactRecency.js').then(m =>
        m.recordContact(name, {
          fromMe: !!r.out,
          preview: `${r.out ? 'outgoing' : 'incoming'} call${r.answered ? ` (${Math.round(r.dur || 0)}s)` : r.out ? '' : ' — missed'}`,
          source: 'call',
        })
      ).catch(() => {})
    }
    console.log(`[phone-ch] call: ${entry.direction} ${name || number} ${entry.answered ? entry.seconds + 's' : '(missed)'}`)
  }
  saveState(state)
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
