// Drive Manvir's REAL Chrome — the one where he's already signed into Google, LeetCode, everything.
//
// The rail's own persistent profile (~/.junior/browser) is a SEPARATE, signed-out Chrome profile
// ("Person 1") — so every OAuth site was logged out. The fix: attach Playwright over CDP to his
// actual Chrome via the remote-debugging port, using his real user-data-dir. No separate profile,
// no re-login: his live session IS the browser Junior drives.
//
// Chrome only exposes the debug port if it was launched with --remote-debugging-port. So: if the
// port's already up, connect; otherwise quit his Chrome and relaunch it in connected mode with
// --restore-last-session (his tabs come back). One relaunch, then it stays connectable.

import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
const pexec = promisify(execFile)

const PORT = 9222
const ENDPOINT = `http://127.0.0.1:${PORT}`
const CHROME_DIR = path.join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
const CHOICE_FILE = path.join(homedir(), '.junior', 'chrome_profile.json')

// Enumerate Chrome profiles from Local State (dir → display name). Lets Junior pick the one where
// he's actually signed in, instead of landing on the profile picker.
export function listChromeProfiles() {
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(CHROME_DIR, 'Local State'), 'utf8'))
    const cache = ls?.profile?.info_cache || {}
    return Object.entries(cache).map(([dir, info]) => ({ dir, name: info.name || dir }))
  } catch { return [] }
}

// The profile Junior should drive. Persisted choice → else a NAMED profile (skip the generic
// "Person N" default, which is usually the empty signed-out one) → else Default.
export function getChosenProfile() {
  try { const c = JSON.parse(fs.readFileSync(CHOICE_FILE, 'utf8')); if (c.dir) return c.dir } catch {}
  const profs = listChromeProfiles()
  if (profs.length === 1) return profs[0].dir
  const named = profs.find(p => !/^Person \d+$/i.test(p.name))
  return named?.dir || (profs.some(p => p.dir === 'Default') ? 'Default' : (profs[0]?.dir || 'Default'))
}

export function setChosenProfile(dirOrName) {
  const profs = listChromeProfiles()
  const hit = profs.find(p => p.dir === dirOrName)
    || profs.find(p => p.name.toLowerCase() === String(dirOrName).toLowerCase())
    || profs.find(p => p.name.toLowerCase().includes(String(dirOrName).toLowerCase()))
  if (!hit) return null
  try { fs.mkdirSync(path.dirname(CHOICE_FILE), { recursive: true }); fs.writeFileSync(CHOICE_FILE, JSON.stringify(hit)) } catch {}
  return hit
}

async function debugUp() {
  try {
    const res = await fetch(`${ENDPOINT}/json/version`, { signal: AbortSignal.timeout(2000) })
    return res.ok
  } catch { return false }
}

async function chromeRunning() {
  try { const { stdout } = await pexec('pgrep', ['-x', 'Google Chrome']); return !!stdout.trim() }
  catch { return false }
}

const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// Ensure a debuggable Chrome is up on his real profile. Returns { ok } or { ok:false, needsRelaunch }.
// relaunch:false (default) → never touches a running Chrome; just reports whether it's connectable.
export async function ensureDebugChrome({ relaunch = false, profileDir = null } = {}) {
  if (await debugUp()) return { ok: true }
  const running = await chromeRunning()
  if (running && !relaunch) return { ok: false, needsRelaunch: true }
  if (running) {
    // Quit and POLL until the process is actually gone — a debug launch races the profile lock
    // otherwise (the bug: Chrome auto-restored without the flag while `open -na` fought the lock).
    try { await pexec('osascript', ['-e', 'quit app "Google Chrome"']) } catch {}
    for (let i = 0; i < 20 && (await chromeRunning()); i++) await sleep(500)
    if (await chromeRunning()) { try { await pexec('pkill', ['-x', 'Google Chrome']) } catch {}; await sleep(1500) }
    try { fs.rmSync(path.join(CHROME_DIR, 'SingletonLock'), { force: true }) } catch {}
  }
  // Launch the Chrome BINARY DIRECTLY into a SPECIFIC profile (--profile-directory) so it skips the
  // "Who's using Chrome?" picker and lands in the signed-in profile — which is ALSO what makes the
  // debug port bind (the picker's system-profile state doesn't expose it). Detached so it outlives us.
  const prof = profileDir || getChosenProfile()
  try {
    const child = execFile(CHROME_BIN,
      [`--remote-debugging-port=${PORT}`, `--profile-directory=${prof}`, '--restore-last-session'],
      { detached: true, stdio: 'ignore' })
    child.unref()
  } catch { return { ok: false, error: 'could not launch Chrome' } }
  for (let i = 0; i < 30; i++) { if (await debugUp()) return { ok: true }; await sleep(700) }
  return { ok: false, error: 'Chrome did not open the debug port' }
}

// Connect Playwright to his real Chrome and return a usable page (reuses the front tab, or opens one).
// Caller must NOT close the browser (it's his) — just leave pages be.
export async function getRealChromePage() {
  const pw = await import('playwright')
  const browser = await pw.chromium.connectOverCDP(ENDPOINT, { timeout: 15000 })
  const ctx = browser.contexts()[0] || await browser.newContext()
  const pages = ctx.pages()
  const page = pages.find(p => !/^chrome:\/\//.test(p.url())) || pages[0] || await ctx.newPage()
  return { browser, ctx, page }
}
