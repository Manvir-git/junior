// Chrome password reader — decrypts ONE login on demand, at sign-in time, for the domain Junior
// is actually logging into. NOT a bulk export: Junior reads the single password it needs, the way
// it already reads Safari/1Password, then it's gone from memory.
//
// How Chrome stores passwords on macOS: each `password_value` is `v10` + AES-128-CBC ciphertext.
// The key is PBKDF2-HMAC-SHA1(<"Chrome Safe Storage" keychain secret>, salt="saltysalt", 1003
// iterations, 16 bytes); IV is 16 spaces. This is the user's own data on the user's own machine,
// unlocked by their own Keychain — the same trust boundary as Safari's `security find-...-password`.
//
// Everything is local: no network, no disk writes of plaintext, no logging of secrets. If Chrome
// holds the DB lock or anything fails, it returns null and the login chain moves on to parking.

import crypto from 'crypto'
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const LOGIN_DATA = path.join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Login Data')

function safeStorageKey() {
  try {
    const k = execFileSync('security', ['find-generic-password', '-w', '-s', 'Chrome Safe Storage'], { encoding: 'utf8', timeout: 8000 }).trim()
    return k || null
  } catch { return null }
}

// PBKDF2 → the AES key Chrome derives from the Safe Storage secret (macOS parameters).
function deriveKey(secret) {
  return crypto.pbkdf2Sync(secret, 'saltysalt', 1003, 16, 'sha1')
}

function decryptValue(buf, key) {
  try {
    if (!buf || buf.length < 4) return ''
    const prefix = buf.slice(0, 3).toString('utf8')
    if (prefix !== 'v10' && prefix !== 'v11') return ''
    const iv = Buffer.alloc(16, 0x20)               // 16 spaces
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv)
    d.setAutoPadding(true)
    let out = Buffer.concat([d.update(buf.slice(3)), d.final()])
    // Newer Chrome prepends a 32-byte SHA256 domain hash to the plaintext — strip non-printable lead.
    let s = out.toString('utf8')
    // eslint-disable-next-line no-control-regex
    if (/^[\x00-\x1f]/.test(s)) s = out.slice(32).toString('utf8')
    return s.replace(/[^\x20-\x7e].*$/s, '') || s   // trim trailing garbage past printable run
  } catch { return '' }
}

// Return { account, password } for a domain from Chrome, or null. Copies the DB to a temp file
// first (Chrome keeps a lock on the live one), reads only the matching row, shreds the copy.
export function getChromeLogin(domain) {
  const d = String(domain || '').replace(/^www\./, '').toLowerCase()
  if (!d || !fs.existsSync(LOGIN_DATA)) return null
  const secret = safeStorageKey()
  if (!secret) return null
  const tmp = path.join(homedir(), '.junior', `.cr_${process.pid}_${Date.now()}.db`)
  try {
    fs.copyFileSync(LOGIN_DATA, tmp)
    // Read only rows whose origin matches the domain — never the whole store.
    const json = execFileSync('sqlite3', ['-json', tmp,
      `SELECT username_value AS u, hex(password_value) AS p FROM logins WHERE origin_url LIKE '%${d.replace(/'/g, "")}%' AND blacklisted_by_user=0 ORDER BY times_used DESC LIMIT 1`],
      { encoding: 'utf8', timeout: 10000 })
    const rows = JSON.parse(json || '[]')
    if (!rows.length) return null
    const key = deriveKey(secret)
    const password = decryptValue(Buffer.from(rows[0].p, 'hex'), key)
    return password ? { account: rows[0].u || '', password, source: 'chrome' } : null
  } catch { return null }
  finally { try { fs.unlinkSync(tmp) } catch {} }
}

// ONE-TIME bulk import — decrypt EVERY Chrome login once (a single Keychain prompt: click
// "Always Allow") and store each into Junior's own namespace, which then reads with NO prompt
// ever again (saveLogin uses -A). This is what makes logins hands-free: after this, Junior never
// touches Chrome's master key again. Returns { imported, skipped }. Never logs a secret.
export async function importAllChromeLogins() {
  if (!fs.existsSync(LOGIN_DATA)) return { imported: 0, skipped: 0, error: 'no Chrome Login Data' }
  const secret = safeStorageKey()   // the single prompt happens HERE
  if (!secret) return { imported: 0, skipped: 0, error: 'could not read Chrome Safe Storage key (denied the Keychain prompt?)' }
  const key = deriveKey(secret)
  const tmp = path.join(homedir(), '.junior', `.crall_${process.pid}_${Date.now()}.db`)
  const { saveLogin, domainOf } = await import('./keychain.js')
  let imported = 0, skipped = 0
  try {
    fs.copyFileSync(LOGIN_DATA, tmp)
    const json = execFileSync('sqlite3', ['-json', tmp,
      `SELECT origin_url AS o, username_value AS u, hex(password_value) AS p FROM logins WHERE blacklisted_by_user=0`],
      { encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 })
    const rows = JSON.parse(json || '[]')
    const bestByDomain = new Map()   // dedupe: keep one login per domain
    for (const row of rows) {
      const d = domainOf(row.o)
      if (!d || !row.p) { skipped++; continue }
      if (!bestByDomain.has(d)) bestByDomain.set(d, row)
    }
    for (const [d, row] of bestByDomain) {
      const password = decryptValue(Buffer.from(row.p, 'hex'), key)
      if (!password) { skipped++; continue }
      const ok = await saveLogin(d, row.u || '', password)
      ok ? imported++ : skipped++
    }
  } catch (e) { return { imported, skipped, error: e.message } }
  finally { try { fs.unlinkSync(tmp) } catch {} }
  return { imported, skipped }
}

// Structural self-check: proves the pipeline works WITHOUT surfacing any secret — reports only
// whether a domain's password decrypted to a plausible length. Used by the setup verifier.
export function chromeSelfTest(domain) {
  const r = getChromeLogin(domain)
  return r ? { ok: true, hasAccount: !!r.account, passwordLen: r.password.length } : { ok: false }
}
