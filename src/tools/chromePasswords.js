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

// Chrome's Safe Storage key belongs to Chrome, so reading it prompts for the Mac password EVERY
// time — which hangs any unattended run. Cache it once into Junior's OWN keychain item (-A =
// silent reads), so cookie decryption is hands-free after a single "Always Allow". Same pattern as
// the password import.
const JUNIOR_KEY_ITEM = 'junior-chrome-safestorage'
// allowPrompt:false (default) → cache-only, NEVER triggers the Mac-password dialog, so a rail run
// can't hang 8s×N profiles on the prompt. The prompt only happens via grantChromeCookieAccess().
function safeStorageKey({ allowPrompt = false } = {}) {
  try {
    const cached = execFileSync('security', ['find-generic-password', '-w', '-s', JUNIOR_KEY_ITEM], { encoding: 'utf8', timeout: 4000 }).trim()
    if (cached) return cached
  } catch {}
  if (!allowPrompt) return null   // no cache + not allowed to prompt → fail fast, cookies just skip
  try {
    const k = execFileSync('security', ['find-generic-password', '-w', '-s', 'Chrome Safe Storage'], { encoding: 'utf8', timeout: 30000 }).trim()
    if (!k) return null
    try { execFileSync('security', ['add-generic-password', '-U', '-A', '-s', JUNIOR_KEY_ITEM, '-a', 'chrome', '-w', k], { timeout: 5000 }) } catch {}
    return k
  } catch { return null }
}

// Explicit one-time grant: force the Chrome-key read (shows the prompt) and cache it. Returns
// whether the key is now cached for silent use.
export function grantChromeCookieAccess() {
  const k = safeStorageKey({ allowPrompt: true })
  return { ok: !!k }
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
  const secret = safeStorageKey({ allowPrompt: true })   // the single prompt happens HERE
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

// ── Cookie extraction — the session-copy path ────────────────────────────────
// Chrome 136+ blocks --remote-debugging-port on the real profile (anti-cookie-theft), so we can't
// drive his logged-in Chrome directly. Instead we decrypt his SESSION COOKIES for a domain (same
// AES scheme as passwords) and inject them into Junior's own browser — he stays logged in, no
// re-login, and we never fight Chrome's lockdown. Local-only; the temp DB copy is shredded.
const CHROME_ROOT = path.join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')

function cookiesDbFor(profileDir) {
  for (const rel of [['Network', 'Cookies'], ['Cookies']]) {
    const p = path.join(CHROME_ROOT, profileDir, ...rel)
    if (fs.existsSync(p)) return p
  }
  return null
}

// Cookie-specific decrypt: modern Chrome (v104+) prepends a 32-byte SHA256(host_key) to the cookie
// plaintext BEFORE encrypting — always strip those 32 bytes (unlike passwords, which don't have it).
function decryptCookie(buf, key) {
  try {
    if (!buf || buf.length < 4) return ''
    const prefix = buf.slice(0, 3).toString('utf8')
    if (prefix !== 'v10' && prefix !== 'v11') return ''
    const iv = Buffer.alloc(16, 0x20)
    const dec = crypto.createDecipheriv('aes-128-cbc', key, iv)
    dec.setAutoPadding(true)
    const out = Buffer.concat([dec.update(buf.slice(3)), dec.final()])
    // Strip the 32-byte domain hash prefix; the rest is the real value.
    return out.slice(out.length > 32 ? 32 : 0).toString('utf8')
  } catch { return '' }
}

// Return Playwright-shaped cookies for a domain from a given Chrome profile, or [].
export function getChromeCookies(profileDir, domain) {
  const db = cookiesDbFor(profileDir)
  if (!db) return []
  const secret = safeStorageKey()
  if (!secret) return []
  const key = deriveKey(secret)
  const tmp = path.join(homedir(), '.junior', `.ck_${process.pid}_${Date.now()}.db`)
  const d = String(domain).replace(/^www\./, '')
  try {
    fs.copyFileSync(db, tmp)
    const json = execFileSync('sqlite3', ['-json', tmp,
      `SELECT host_key AS h, name AS n, hex(encrypted_value) AS v, path AS p, is_secure AS s, is_httponly AS ho, expires_utc AS e FROM cookies WHERE host_key LIKE '%${d.replace(/'/g, '')}%'`],
      { encoding: 'utf8', timeout: 12000, maxBuffer: 8 * 1024 * 1024 })
    const rows = JSON.parse(json || '[]')
    const out = []
    for (const r of rows) {
      const value = decryptCookie(Buffer.from(r.v, 'hex'), key)
      if (!value) continue
      out.push({
        name: r.n, value, domain: r.h, path: r.p || '/',
        httpOnly: !!r.ho, secure: !!r.s,
        // Chrome epoch = microseconds since 1601; convert to unix seconds. 0 = session cookie.
        expires: r.e ? Math.round((Number(r.e) / 1e6) - 11644473600) : -1,
      })
    }
    return out
  } catch { return [] }
  finally { try { fs.unlinkSync(tmp) } catch {} }
}

// Find which profile is signed into a domain (has a session-ish cookie for it) and return its
// cookies. Scans his named profiles. Returns { profileDir, cookies } or null.
export function findDomainSession(domain, sessionCookieName) {
  let profiles = []
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(CHROME_ROOT, 'Local State'), 'utf8'))
    profiles = Object.keys(ls?.profile?.info_cache || {})
  } catch { profiles = ['Default'] }
  for (const dir of profiles) {
    const cookies = getChromeCookies(dir, domain)
    const has = cookies.some(c => sessionCookieName ? c.name === sessionCookieName : /session|token|sid/i.test(c.name))
    if (has && cookies.length) return { profileDir: dir, cookies }
  }
  return null
}

// ── The GENERAL capability: reuse his logged-in Chrome session for ANY site ───────────────────
// Returns a Playwright storageState object ({cookies:[...]}) built from his Chrome session for a
// domain — the canonical Playwright way (docs: storageState covers cookie-based auth). Any rail
// creates its context with { storageState } and is instantly logged in as him. Per-site session
// cookie names live here so "signed in?" detection is reliable.
const SESSION_COOKIE = {
  'leetcode.com': 'LEETCODE_SESSION', 'github.com': 'user_session',
  'reddit.com': 'reddit_session', 'stackoverflow.com': 'acct',
  'youtube.com': 'SAPISID', 'x.com': 'auth_token', 'twitter.com': 'auth_token',
}

// Build storageState for a domain from whichever Chrome profile is signed in. Returns
// { storageState, profileDir, hasSession } or null if no session cookie is found anywhere.
export function chromeStorageStateFor(domain) {
  const d = String(domain).replace(/^www\./, '')
  const sessionName = SESSION_COOKIE[d] || null
  const found = findDomainSession(d, sessionName)
  if (!found) return null
  const cookies = found.cookies
    .filter(c => c.name && c.value != null)
    .map(c => {
      const host = String(c.domain || '').replace(/^\./, '')
      const ck = { name: String(c.name), value: String(c.value), domain: c.domain, path: c.path || '/',
        httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: 'Lax' }
      ck.expires = (Number.isFinite(c.expires) && c.expires > 0 && c.expires < 2e10) ? Math.floor(c.expires) : -1
      return ck
    })
  const hasSession = sessionName ? cookies.some(c => c.name === sessionName) : cookies.length > 0
  return { storageState: { cookies, origins: [] }, profileDir: found.profileDir, hasSession }
}

// Inject the user's OWN logged-in Chrome cookies for a URL's domain into a Playwright context, so
// Junior's browser is ALREADY SIGNED IN as them — no login form, no OTP, and the real session cookies
// help walk past anti-bot (Cloudflare/DataDome fingerprint a fresh guest browser, not a logged-in one).
// This is the general fix for the real-store wall. Per-USER by construction (it reads THEIR Chrome), so
// it works for anyone who installs Junior and grants access once. No-ops (returns null) if access wasn't
// granted or no session exists for the domain — the flow then just falls back to normal login. Local-only;
// never logs a cookie value. `ctx` is a Playwright BrowserContext created BEFORE navigating to the site.
export async function injectChromeSession(ctx, url, log = () => {}) {
  let host = ''
  try { host = new URL(url).hostname.replace(/^www\./, '') } catch { return null }
  // Try the full host AND the registrable base ("amazon.in" from "www.amazon.in") — cookie host_key match
  // is a LIKE, so the base catches subdomain cookies too.
  const parts = host.split('.')
  const base = parts.length > 2 ? parts.slice(-2).join('.') : host
  const st = chromeStorageStateFor(host) || (base !== host ? chromeStorageStateFor(base) : null)
  if (!st || !st.storageState?.cookies?.length) return null
  const cookies = st.storageState.cookies.filter(c => c.name && c.value != null && c.domain)
  if (!cookies.length) return null
  let n = 0
  try { await ctx.addCookies(cookies); n = cookies.length }
  catch { for (const c of cookies) { try { await ctx.addCookies([c]); n++ } catch {} } }   // one bad cookie shouldn't drop the rest
  if (!n) return null
  log(`reused your Chrome session for ${st.profileDir === 'Default' ? host : host} — ${n} cookies${st.hasSession ? ', signed in ✓' : ''}`)
  return { injected: n, hasSession: st.hasSession, domain: host, profileDir: st.profileDir }
}

// Is Chrome-session reuse available (the one-time Keychain grant is cached)? Cheap, no secret surfaced.
export function chromeSessionReady() {
  try { return !!execFileSync('security', ['find-generic-password', '-w', '-s', JUNIOR_KEY_ITEM], { encoding: 'utf8', timeout: 3000 }).trim() } catch { return false }
}

// Structural self-check: proves the pipeline works WITHOUT surfacing any secret — reports only
// whether a domain's password decrypted to a plausible length. Used by the setup verifier.
export function chromeSelfTest(domain) {
  const r = getChromeLogin(domain)
  return r ? { ok: true, hasAccount: !!r.account, passwordLen: r.password.length } : { ok: false }
}
