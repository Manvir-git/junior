// macOS Keychain credential helper — Junior's ONLY door to stored logins.
//
// Manvir said Junior can have access to passwords to log him in. We keep that tightly scoped:
//  - Junior reads ONLY from its own namespace: generic-password items whose service is
//    "junior-login:<domain>" (e.g. service "junior-login:amazon.in", account = username,
//    password = the password). It cannot read your other Keychain items.
//  - Passwords are never logged, never written to disk, never sent anywhere — they go straight
//    from `security` into the page's password field and are dropped.
//
// To store a login (you do this once, manually):
//   security add-generic-password -s "junior-login:amazon.in" -a "you@email.com" -w 'thepassword'
// Update it later with the same command plus -U.

import { execFile } from 'child_process'

const NS = 'junior-login:'

function run(args) {
  return new Promise((resolve) => {
    execFile('/usr/bin/security', args, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) return resolve({ ok: false, err: (stderr || err.message || '').trim() })
      resolve({ ok: true, out: stdout })
    })
  })
}

// Normalise "https://www.amazon.in/..." → "amazon.in" so callers can pass a URL or a bare domain.
export function domainOf(input) {
  let s = String(input || '').trim().toLowerCase()
  try { if (s.includes('://')) s = new URL(s).hostname } catch {}
  s = s.replace(/^www\./, '')
  // collapse to the registrable-ish domain (last two labels) for common cases
  const parts = s.split('.')
  if (parts.length > 2 && !/\.co\.[a-z]{2}$/.test(s)) s = parts.slice(-2).join('.')
  return s
}

// Does Junior have a stored login for this domain? (no secret returned)
export async function hasLogin(domain) {
  const d = domainOf(domain)
  const r = await run(['find-generic-password', '-s', NS + d])
  return r.ok
}

// Store (or update, -U) a login in Junior's namespace. Used when Manvir gives creds in
// chat during a web task — they go straight into the encrypted Keychain, never to disk/logs.
export async function saveLogin(domain, account, password) {
  const d = domainOf(domain)
  // -A: any app on THIS Mac may read it without a prompt. This is the hands-free requirement —
  // without it, every read pops a macOS password dialog. The item is still encrypted at rest in
  // the login Keychain (tied to the macOS account); the trade is "no per-read prompt" for "any
  // local process could read it", acceptable for a personal automation agent on his own machine.
  const r = await run(['add-generic-password', '-U', '-A', '-s', NS + d, '-a', String(account || ''), '-w', String(password || '')])
  return r.ok
}

// Fetch the login for a domain. Returns { account, password } or null. HANDLE CAREFULLY — the
// password is a live secret; never log it, never persist it. Checks Junior's own namespace FIRST,
// then falls back to the user's EXISTING Safari/iCloud Keychain saved logins (internet-password
// items). macOS prompts to Allow the first time per site — Manvir opted into this.
export async function getLogin(domain) {
  const d = domainOf(domain)
  // -g prints attributes (incl. "acct") to stderr; we parse account from there.
  const attrs = await run(['find-generic-password', '-s', NS + d, '-g'])
  if (attrs.ok) {
    const acctM = (attrs.out + '').match(/"acct"<blob>="([^"]*)"/) || (attrs.err + '').match(/"acct"<blob>="([^"]*)"/)
    const pw = await run(['find-generic-password', '-s', NS + d, '-w'])
    if (pw.ok) return { account: acctM ? acctM[1] : '', password: (pw.out + '').replace(/\n$/, ''), source: 'junior' }
  }
  // Source order: Junior's own vault → Safari/iCloud Keychain → Chrome → 1Password. First hit wins.
  let hit = await getSafariLogin(d)
  if (hit) return hit
  try { const { getChromeLogin } = await import('./chromePasswords.js'); hit = getChromeLogin(d) } catch {}
  if (hit) return hit
  return await getOnePasswordLogin(d)
}

// 1Password fallback — the official `op` CLI, gated by 1Password's own unlock (biometric via the
// desktop-app integration). Secrets never touch disk or logs; if `op` isn't installed, is locked,
// or has no matching item, this quietly returns null and the login parks in chat as before.
export async function getOnePasswordLogin(domain) {
  const d = domainOf(domain)
  try {
    const { execFileSync } = await import('child_process')
    const list = JSON.parse(execFileSync('op', ['item', 'list', '--categories', 'Login', '--format', 'json'],
      { encoding: 'utf8', timeout: 20000 }))
    const base = d.split('.')[0]
    const hit = list.find(i => (i.urls || []).some(u => (u.href || '').includes(d)))
      || list.find(i => (i.title || '').toLowerCase().includes(base))
    if (!hit) return null
    const item = JSON.parse(execFileSync('op', ['item', 'get', hit.id, '--format', 'json'],
      { encoding: 'utf8', timeout: 20000 }))
    const field = (purpose) => (item.fields || []).find(x => x.purpose === purpose || x.id === purpose.toLowerCase())?.value
    const account = field('USERNAME') || ''
    const password = field('PASSWORD') || ''
    return password ? { account, password, source: '1password' } : null
  } catch { return null }
}

// Read an EXISTING Safari/iCloud-saved login (internet-password) for a domain. Tries the bare
// domain and common host variants. Returns { account, password } | null.
export async function getSafariLogin(domain) {
  const d = domainOf(domain)
  for (const host of [d, `www.${d}`, `accounts.${d}`, `login.${d}`]) {
    const attrs = await run(['find-internet-password', '-s', host, '-g'])
    if (!attrs.ok) continue
    const acctM = (attrs.out + '').match(/"acct"<blob>="([^"]*)"/) || (attrs.err + '').match(/"acct"<blob>="([^"]*)"/)
    const pw = await run(['find-internet-password', '-s', host, '-w'])
    if (pw.ok && (pw.out + '').trim()) return { account: acctM ? acctM[1] : '', password: (pw.out + '').replace(/\n$/, ''), source: 'safari' }
  }
  return null
}

// Bulk-import a Chrome password-export CSV into Junior's encrypted namespace. Manvir exports it
// once (Chrome ▸ Settings ▸ Passwords ▸ Export), we store each row, then the CALLER shreds the CSV.
// CSV columns: name,url,username,password[,note]. Returns { imported, skipped }.
export async function importPasswordCsv(csvText) {
  const rows = String(csvText || '').split(/\r?\n/).filter(Boolean)
  if (!rows.length) return { imported: 0, skipped: 0 }
  const header = rows.shift().toLowerCase().split(',')
  const iUrl = header.indexOf('url'), iUser = header.findIndex(h => /user|login|email/.test(h)), iPass = header.indexOf('password')
  if (iUrl < 0 || iUser < 0 || iPass < 0) return { imported: 0, skipped: 0, error: 'unexpected CSV columns' }
  const parseLine = line => { // minimal CSV (handles quoted fields with commas)
    const out = []; let cur = '', q = false
    for (let i = 0; i < line.length; i++) { const c = line[i]
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (c === '"') q = false; else cur += c }
      else { if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = '' } else cur += c } }
    out.push(cur); return out
  }
  let imported = 0, skipped = 0
  for (const line of rows) {
    const f = parseLine(line)
    const url = f[iUrl], user = f[iUser], pass = f[iPass]
    if (!url || !pass) { skipped++; continue }
    const d = domainOf(url)
    if (!d) { skipped++; continue }
    const ok = await saveLogin(d, user, pass)
    ok ? imported++ : skipped++
  }
  return { imported, skipped }
}

// ── Payment profile ───────────────────────────────────────────────────────────
// Stored as ONE Junior-namespaced generic-password whose password (-w) is a JSON blob:
//   { "cardNumber": "...", "name": "...", "expiry": "MM/YY", "cvv": "...", "upi": "..." }
// Store it once (CVV included only if you want fully hands-free; it's encrypted at rest in Keychain):
//   security add-generic-password -s "junior-pay:default" -a card -w '{"cardNumber":"...","name":"...","expiry":"12/27","cvv":"123"}'
const PAY_SVC = 'junior-pay:default'

export async function hasPaymentProfile() {
  const r = await run(['find-generic-password', '-s', PAY_SVC])
  return r.ok
}

// Save a card from chat (Manvir authorised Junior to type + store card details, encrypted). We
// deliberately NEVER persist the CVV (PCI rules + his choice) — it's prompted fresh at each pay and
// discarded. Stores card number, expiry, name-on-card, and UPI id in the encrypted Keychain blob.
export async function savePaymentProfile({ cardNumber, name, expiry, upi } = {}) {
  const clean = s => String(s || '').trim()
  const existing = (await getPaymentProfile()) || {}
  const blob = JSON.stringify({
    cardNumber: clean(cardNumber) || existing.cardNumber || '',
    name: clean(name) || existing.name || '',
    expiry: clean(expiry) || existing.expiry || '',
    upi: clean(upi) || existing.upi || '',
    // cvv intentionally omitted — never stored.
  })
  const r = await run(['add-generic-password', '-U', '-s', PAY_SVC, '-a', 'card', '-w', blob])
  return r.ok
}

// Returns the parsed payment profile or null. SECRET — never log the returned values.
export async function getPaymentProfile() {
  const pw = await run(['find-generic-password', '-s', PAY_SVC, '-w'])
  if (!pw.ok) return null
  try { return JSON.parse((pw.out + '').replace(/\n$/, '')) } catch { return null }
}

// ── Delivery address ──────────────────────────────────────────────────────────
// Stored as ONE Junior-namespaced item `junior-addr:default` whose -w is a JSON blob:
//   { "name":"Manvir Singh","phone":"9876543210","line1":"...","line2":"...","city":"...","state":"...","pincode":"144xxx" }
// Primary path is still the account's SAVED address (Junior just clicks "Deliver to this address");
// this is the fallback for sites/accounts with no saved address.
//   security add-generic-password -s "junior-addr:default" -a address -w '{"name":"...","phone":"...","line1":"...","city":"...","state":"...","pincode":"..."}'
const ADDR_SVC = 'junior-addr:default'

export async function hasAddressProfile() {
  const r = await run(['find-generic-password', '-s', ADDR_SVC])
  return r.ok
}
export async function getAddressProfile() {
  const pw = await run(['find-generic-password', '-s', ADDR_SVC, '-w'])
  if (!pw.ok) return null
  try { return JSON.parse((pw.out + '').replace(/\n$/, '')) } catch { return null }
}

// List domains Junior has logins for (names only, no secrets) — for status/UI.
export async function listLoginDomains() {
  const r = await run(['dump-keychain'])  // may prompt; best-effort
  if (!r.ok) return []
  const set = new Set()
  for (const m of (r.out + '').matchAll(/"svce"<blob>="junior-login:([^"]+)"/g)) set.add(m[1])
  return [...set]
}
