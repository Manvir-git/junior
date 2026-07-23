/**
 * ottResolveChild.mjs — resolve a title's watch URL on an OTT, in a DEDICATED process.
 *
 * Why a child process: the same headless-browser flow is reliable standalone but flaky when run inside
 * the busy junior-api event loop (music rebuilds + other requests starve Playwright's short timeouts, so
 * the search step races a mid-transition page). A dedicated process gives the browser its own event loop
 * → reliable. No hardcoding: it READS the page (universal searchOnSite/openBestResult) and dismisses the
 * "Who's watching?" picker by selecting the first real profile. Prints one JSON line to stdout:
 *   { ok:true, watchUrl } | { ok:false, reason, errorText?, home? }
 * Usage: node ottResolveChild.mjs "<siteWord>" "<title>"
 */
import { chromium } from 'playwright'
import { homedir } from 'os'
import path from 'path'
import { execSync } from 'child_process'
import { resolveSiteUrl } from '../tools/resolveSite.js'
import { searchOnSite, openBestResult } from './webPrimitives.js'

// DEDICATED profile dir — NOT the shared ~/.junior/browser that other features (shopSession, a server
// endpoint) pkill by user-data-dir. Sharing it meant an unrelated pkill killed this browser mid-resolve
// ("Target closed"). Cookies are injected fresh each run, so an isolated dir is fully signed-in anyway.
const PROFILE_DIR = path.join(homedir(), '.junior', 'ott_browser')
const REAL_BLOCK = /(not available in your (region|country)|only available in|geo.?restricted|subscribe to watch|premium to watch|upgrade your plan|rent or buy to watch|purchase to watch)/i
const RESULT_SEL = 'a[href]:has(img), a[href*="movie" i], a[href*="show" i], a[href*="watch" i], a[href*="video" i], a[href*="title" i], a[href*="detail" i], a[href*="content" i], a[href*="/in/" i]'
const bodyText = (page) => page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '')
const log = (m) => process.stderr.write(`[ottchild] ${m}\n`)
let PICKED_PROFILE = null   // the profile name we selected — passed back so real Chrome can be OS-clicked too

async function dismissPicker(page) {
  try {
    for (let i = 0; i < 7; i++) {
      const body = await bodyText(page)
      const isPicker = /who'?s watching|whos watching|select (a |your )?profile|choose (a |your )?profile/i.test(body)
      if (isPicker) {
        // Find a REAL profile tile + its CENTER COORDINATES. Exclude the brand/logo (it sits top-left and
        // its text is the site name) and the top nav row, so we click an actual "Who's watching?" avatar.
        const host = (() => { try { return new URL(page.url()).hostname } catch { return '' } })()
        const prof = await page.evaluate((hostName) => {
          const skip = /^(edit|add|manage|new profile|create|done|kids?|children|\+|search|home\b.*menu)$/i
          const brand = (hostName || '').replace(/^www\./, '').replace(/\.(com|in|tv|video|net|co).*$/, '').replace(/[^a-z]/gi, '').toLowerCase()
          const cands = []
          for (const b of document.querySelectorAll('button, a, [role="button"], [data-testid*="profile" i], img[alt], div[class*="profile" i]')) {
            const t = (b.getAttribute('aria-label') || b.getAttribute('alt') || b.innerText || '').trim()
            if (!t || t.length > 20 || skip.test(t)) continue
            const low = t.toLowerCase().replace(/[^a-z]/g, '')
            if (brand && low && (low.includes(brand) || brand.includes(low))) continue   // the logo/brand
            const r = b.getBoundingClientRect()
            if (r.width < 36 || r.height < 36 || r.y < 90) continue    // avatars are sizable + below the top bar
            cands.push({ name: t, x: r.x + r.width / 2, y: r.y + r.height / 2 })
          }
          cands.sort((a, b) => a.y - b.y || a.x - b.x)   // topmost-leftmost profile in the grid
          return cands[0] || null
        }, host)
        if (prof) {
          // REAL pointer click at the profile's coordinates (a JS DOM .click() didn't fire hotstar's React
          // handler, so the picker never cleared). This is the "just click the profile" your way.
          PICKED_PROFILE = prof.name
          await page.mouse.click(prof.x, prof.y)
          // Wait until we actually LEAVE the picker (URL off /profile OR the "who's watching" text is gone).
          for (let j = 0; j < 10; j++) {
            await page.waitForTimeout(700)
            if (!/onboarding|\/profile/i.test(page.url())) { log(`clicked profile "${prof.name}" → ${page.url()}`); return true }
            const b2 = await bodyText(page)
            if (!/who'?s watching|select (a |your )?profile/i.test(b2)) { log(`clicked profile "${prof.name}"`); return true }
          }
          log(`clicked "${prof.name}" at (${Math.round(prof.x)},${Math.round(prof.y)}) but picker didn't clear`)
        }
      } else if (!/onboarding|\/profile/i.test(page.url())) return false
      await page.waitForTimeout(1000)
    }
  } catch (e) { log('dismiss error: ' + e.message) }
  return false
}

async function main() {
  const siteWord = process.argv[2] || ''
  const title = process.argv[3] || ''
  const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0) }
  const home = await resolveSiteUrl(siteWord, { streaming: true })
  let ctx
  try {
    try { execSync(`pkill -f "user-data-dir=${PROFILE_DIR}" 2>/dev/null || true`, { shell: '/bin/bash' }) } catch {}
    ctx = await chromium.launchPersistentContext(PROFILE_DIR, { channel: 'chrome', headless: true, args: ['--disable-blink-features=AutomationControlled'] })
    const page = ctx.pages()[0] || await ctx.newPage()
    try { const { injectChromeSession } = await import('../tools/chromePasswords.js'); await injectChromeSession(ctx, home, () => {}) } catch {}
    await page.goto(home, { waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(1800)
    // Select a profile if the picker is up — then proceed on THIS page (re-navigating home re-triggers the
    // onboarding redirect, which was the bug). A modest settle lets the post-selection home render.
    if (await dismissPicker(page)) await page.waitForTimeout(1500)

    let searched = await searchOnSite(page, { query: title, log })
    // picker can re-appear after a nav click; dismiss + retry
    if (!searched && await dismissPicker(page)) { await page.waitForTimeout(1200); searched = await searchOnSite(page, { query: title, log }) }
    if (!searched) { await page.waitForTimeout(2000); searched = await searchOnSite(page, { query: title, log }) }
    if (!searched) { const b = await bodyText(page); return out({ ok: false, reason: REAL_BLOCK.test(b) ? 'blocked' : 'not_found', home, errorText: (b.match(REAL_BLOCK) || [])[0] }) }

    const picked = await openBestResult(page, { resultSel: RESULT_SEL, title, log })
    if (!picked) { const b = await bodyText(page); return out({ ok: false, reason: REAL_BLOCK.test(b) ? 'blocked' : 'not_found', home, errorText: (b.match(REAL_BLOCK) || [])[0] }) }

    await page.waitForTimeout(1200)
    try {
      const cta = page.locator('a, button, [role="button"]').filter({ hasText: /^\s*(watch now|watch|play|play now|resume|watch from start|start watching)\s*$/i }).first()
      if (await cta.isVisible({ timeout: 2500 }).catch(() => false)) { await cta.click({ force: true }).catch(() => {}); await page.waitForTimeout(2500) }
    } catch {}

    const watchUrl = page.url()
    const body = await bodyText(page)
    if (REAL_BLOCK.test(body)) return out({ ok: false, reason: 'blocked', errorText: (body.match(REAL_BLOCK) || [])[0], home })
    return out({ ok: true, watchUrl, profileName: PICKED_PROFILE })
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, reason: 'error', message: String(e?.message || e), home })); process.exit(0)
  } finally { try { await ctx?.close() } catch {} }
}
main()
