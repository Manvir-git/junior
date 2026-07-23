/**
 * ottPlay.js — "put on <title> on <OTT>" the universal, NO-HARDCODE way.
 *
 * Two hard facts this respects:
 *   1. DRM players (JioHotstar/Netflix/Prime) REFUSE to play in an automated browser. So Junior never
 *      plays video in the automation profile — it RESOLVES the watch URL there, then opens it in his REAL
 *      Chrome (Widevine works, not automation-flagged), which plays.
 *   2. Manvir's MANDATORY rule: never hardcode a site's URLs/params/selectors. Resolution READS the live
 *      page (universal searchOnSite/openBestResult) and dismisses the "Who's watching?" picker by selecting
 *      the first real profile — nothing site-specific is baked in, so it survives UI change.
 *
 * The browser work runs in a DEDICATED child process (ottResolveChild.mjs): the same flow is reliable
 * standalone but flaky inside the busy junior-api event loop (background jobs starve Playwright's timeouts).
 */
import { execFile } from 'child_process'
import { homedir } from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { resolveSiteUrl } from '../tools/resolveSite.js'

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ottResolveChild.mjs')
const REPO = path.join(homedir(), 'Documents', 'junior')

function openInRealChrome(url) {
  return new Promise((resolve) => { execFile('open', ['-a', 'Google Chrome', url], (err) => resolve(!err)) })
}

function frontTabUrl() {
  return new Promise((res) => execFile('osascript', ['-e', 'tell application "Google Chrome" to get URL of active tab of front window'], (e, o) => res(String(o || '').trim())))
}

// If the watch URL bounces to a "Who's watching?" picker in his REAL Chrome, select the SAME profile the
// resolver picked — using OS-level screen control (locate by accessibility label → REAL cursor click). This
// is NOT CDP, so Chrome 150's remote-debug block doesn't apply, and a real click fires hotstar's handler
// (an AX "press" alone doesn't). No coordinates hardcoded — the label is found live.
async function selectProfileInRealChrome(profileName, log) {
  try {
    await new Promise(r => setTimeout(r, 4500))                     // let the watch URL settle (may redirect to picker)
    const url = await frontTabUrl()
    if (!/onboarding|\/profile/i.test(url)) return                 // already on the player — no picker
    log(`real Chrome shows the profile picker — selecting "${profileName}" with the cursor`)
    await new Promise(res => execFile('osascript', ['-e', 'tell application "Google Chrome" to activate'], () => res()))
    await new Promise(r => setTimeout(r, 1000))
    const { smartClick, screenControlAvailable } = await import('../tools/screen/macControl.js')
    if (!screenControlAvailable()) return
    // HYBRID: vision + AX cross-check → real cursor click, VERIFIED by leaving the picker (retries the other
    // source if the first click had no effect).
    const verify = async () => { const u = await frontTabUrl(); return !/onboarding|\/profile/i.test(u) }
    const v = await smartClick(`the profile avatar labelled "${profileName}"`, { axLabel: profileName, verify })
    if (v.ok && v.verified) log(`selected "${profileName}" via ${v.via} at (${v.x},${v.y}) → playing`)
    else log(`couldn't reliably select "${profileName}" — it's one tap for you (${v.error || v.via || ''})`)
  } catch (e) { log('real-Chrome profile select failed: ' + (e?.message || e)) }
}

// Resolve the watch URL in a dedicated child process (reliable). Returns the child's JSON verdict.
function resolveWatchUrl(siteWord, title, log = () => {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CHILD, siteWord, title], { timeout: 90000, cwd: REPO, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (stderr) String(stderr).split('\n').filter(Boolean).forEach(l => log(l.replace('[ottchild] ', '')))
      const line = String(stdout || '').trim().split('\n').filter(Boolean).pop() || ''
      try { resolve(JSON.parse(line)) }
      catch { resolve({ ok: false, reason: err ? (/timed out|ETIMEDOUT/i.test(err.message) ? 'timeout' : 'error') : 'parse', message: err?.message }) }
    })
  })
}

// One resolution per title at a time (a single automation profile can't be driven twice; the gate can
// fire more than once). The duplicate no-ops silently.
const _inflight = new Set()

export async function playOnOtt(title, siteWord, { onLog = () => {} } = {}) {
  const log = m => { try { onLog(m) } catch {}; console.log(`[ott] ${m}`) }
  const key = `${siteWord}|${title}`.toLowerCase()
  if (_inflight.has(key)) { console.log(`[ott] "${title}" already resolving — skipping duplicate`); return { ok: false, reason: 'duplicate', message: '' } }
  _inflight.add(key)
  try {
    const home = await resolveSiteUrl(siteWord, { streaming: true })
    const host = (() => { try { return new URL(home).hostname.replace(/^www\./, '') } catch { return siteWord } })()
    log(`resolving "${title}" on ${host} by reading the page (dedicated process)…`)
    const r = await resolveWatchUrl(siteWord, title, log)
    log(`child verdict: ${JSON.stringify(r).slice(0, 220)}`)

    if (r.ok && r.watchUrl) {
      await openInRealChrome(r.watchUrl)
      log(`opened ${r.watchUrl} in real Chrome`)
      if (r.profileName) await selectProfileInRealChrome(r.profileName, log)   // clear the picker in real Chrome too
      return { ok: true, watchUrl: r.watchUrl, host, message: `▶ "${title}" is on ${host} in your Chrome — playing.` }
    }
    if (r.reason === 'blocked') {
      return { ok: false, reason: 'blocked', message: `${host} won't let me play "${title}" — it says "${r.errorText || 'not available'}". Might be your plan or region. Want me to open the page so you can check?` }
    }
    // not_found / timeout / error → degrade honestly: open the site in his real Chrome so he can pick.
    const back = r.home || home
    if (back) await openInRealChrome(back)
    return { ok: false, reason: r.reason || 'not_found', message: `I couldn't pin down "${title}" on ${host} by reading the site — I've opened it in your Chrome so you can pick it.` }
  } finally { _inflight.delete(key) }
}
