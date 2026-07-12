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
const pexec = promisify(execFile)

const PORT = 9222
const ENDPOINT = `http://127.0.0.1:${PORT}`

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

// Ensure a debuggable Chrome is up on his real profile. Returns { ok } or { ok:false, needsRelaunch }.
// relaunch:false (default) → never touches a running Chrome; just reports whether it's connectable.
export async function ensureDebugChrome({ relaunch = false } = {}) {
  if (await debugUp()) return { ok: true }
  const running = await chromeRunning()
  if (running && !relaunch) return { ok: false, needsRelaunch: true }
  if (running) {
    try { await pexec('osascript', ['-e', 'quit app "Google Chrome"']) } catch {}
    await new Promise(r => setTimeout(r, 2500))
  }
  // Launch his REAL Chrome (default user-data-dir = all his logins) with the debug port.
  try {
    execFile('open', ['-na', 'Google Chrome', '--args',
      `--remote-debugging-port=${PORT}`, '--restore-last-session'], () => {})
  } catch { return { ok: false, error: 'could not launch Chrome' } }
  for (let i = 0; i < 20; i++) { if (await debugUp()) return { ok: true }; await new Promise(r => setTimeout(r, 750)) }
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
