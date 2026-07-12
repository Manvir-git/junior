// LeetCode rail — solve a problem END-TO-END: open → (login persists in the pilot's browser
// profile) → read the question → Claude writes the solution (subscription CLI — the 4B local
// model can't solve mediums) → set Monaco directly (no keyboard typing) → Run → read verdict →
// Submit when green → report. Deterministic flow, zero exploration loop.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const PROFILE_DIR = path.join(homedir(), '.junior', 'browser')

const slugify = (s) => String(s).trim().toLowerCase().replace(/['"]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

export async function solveLeetcode(problem, { onLog = () => {}, submit = true } = {}) {
  const log = (s) => { onLog(s); console.log(`[leetcode] ${s}`) }
  const pw = await import('playwright')
  const url = /^https?:/.test(problem) ? problem : `https://leetcode.com/problems/${slugify(problem)}/`
  fs.mkdirSync(PROFILE_DIR, { recursive: true })
  let ctx
  try {
    // Real Chrome channel + a normal fingerprint so Cloudflare's "are you human" check is far more
    // likely to pass automatically (it flags Chromium + navigator.webdriver). Falls back to bundled
    // Chromium if the Chrome channel isn't available.
    const launchOpts = { headless: false, viewport: { width: 1440, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'] }
    try { ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, { ...launchOpts, channel: 'chrome' }) }
    catch { ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, launchOpts) }
    // Hide the automation flag Cloudflare keys on.
    await ctx.addInitScript(() => { try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }) } catch {} })
  } catch (e) {
    return { ok: false, status: 'browser_busy', message: `The browser profile is busy with another task — try again in a minute. (${e.message.slice(0, 60)})` }
  }
  const closeIn = (ms) => setTimeout(() => { try { ctx.close() } catch {} }, ms)
  const page = ctx.pages()[0] || await ctx.newPage()
  try {
    log(`opening ${url}`)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForTimeout(5000)   // editor + question hydrate

    // Signed in? Run/Submit need auth; the persistent profile keeps the session after login.
    let signedOut = await page.locator('a[href*="/accounts/login"]').first().isVisible().catch(() => false)
    if (signedOut) {
      // AUTO-LOGIN from the credential chain (Chrome/Safari/1Password/Junior vault).
      let creds = null
      try { const { getLogin } = await import('../../tools/keychain.js'); creds = await getLogin('leetcode.com') } catch {}
      if (creds?.password) {
        log(`signing in with saved credentials (source: ${creds.source})`)
        await page.goto('https://leetcode.com/accounts/login/', { waitUntil: 'domcontentloaded', timeout: 30000 })
        await page.waitForTimeout(2500)
        try {
          await page.locator('input[name="login"], #id_login, input[autocomplete="username"]').first().fill(creds.account || '', { timeout: 6000 })
          const pwField = page.locator('input[name="password"], #id_password, input[type="password"]').first()
          await pwField.fill(creds.password, { timeout: 6000 })
          // Enter is more reliable than a button click (button selector varies + can sit under a
          // captcha overlay). Fall back to a forced button click if Enter doesn't navigate.
          await pwField.press('Enter').catch(() => {})
          await page.waitForTimeout(4000)
          if (await page.locator('input[type="password"]').first().isVisible().catch(() => false)) {
            await page.locator('button[type="submit"], #signin_btn, button:has-text("Sign In")').first().click({ timeout: 5000, force: true }).catch(() => {})
            await page.waitForTimeout(4000)
          }
        } catch (e) { log(`auto-login fill failed: ${e.message}`) }
        // Back to the problem, re-check.
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
        await page.waitForTimeout(4000)
        signedOut = await page.locator('a[href*="/accounts/login"]').first().isVisible().catch(() => false)
      }
      // Native login didn't take (most LeetCode accounts are "Sign in with Google"). Try the Google
      // button — INSTANT if this profile already has a Google session from a prior sign-in.
      if (signedOut) {
        try {
          await page.goto('https://leetcode.com/accounts/login/', { waitUntil: 'domcontentloaded', timeout: 30000 })
          await page.waitForTimeout(2500)
          const g = page.locator('a:has-text("Google"), button:has-text("Google"), a[href*="google"]').first()
          if (await g.isVisible().catch(() => false)) {
            log('trying Sign in with Google (instant if the profile has a Google session)')
            await g.click({ timeout: 6000 })
            await page.waitForTimeout(6000)
            // If Google shows a one-tap/account chooser already authed, pick the first account.
            const acct = page.locator('div[data-identifier], [role="link"][data-identifier]').first()
            if (await acct.isVisible().catch(() => false)) { await acct.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(6000) }
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
            await page.waitForTimeout(4000)
            signedOut = await page.locator('a[href*="/accounts/login"]').first().isVisible().catch(() => false)
          }
        } catch (e) { log(`google login attempt failed: ${e.message}`) }
      }
      if (signedOut) {
        // Distinguish a captcha wall (creds are filled, just needs the human check) from no-creds.
        const hasCaptcha = await page.locator('iframe[src*="cloudflare"], iframe[src*="turnstile"], iframe[title*="challenge" i], iframe[src*="hcaptcha"], iframe[src*="recaptcha"]').first().isVisible().catch(() => false)
        log(`still signed out — ${hasCaptcha ? 'captcha wall' : 'no creds / login failed'} — parking`)
        closeIn(10 * 60 * 1000)
        return { ok: false, status: 'login_needed', leftBrowserOpen: true,
          message: creds?.password && hasCaptcha
            ? `Your login's filled in — LeetCode just wants the "I'm human" checkbox ticked (it blocks bots from clicking it, so this is the one bit only you can do). Tick it in the open window; I stay signed in after, so you'll never see this again. Then say "solve two sum on leetcode".`
            : creds?.password
            ? `Your LeetCode is a "Sign in with Google" account — there's no password for me to type, and Google won't let a fresh browser in without you. Sign in ONCE in the open window (click "Continue with Google", pick your account). It sticks in my profile — after that, every "solve X on leetcode" runs fully automatic. Then ask again.`
            : `I don't have a LeetCode login saved. Sign in once in the open window (it persists), then ask again — or say "import my chrome passwords" if it's saved in Chrome.` }
      }
      log('signed in ✓')
    }

    // Read the problem.
    const title = (await page.locator('div[data-cy="question-title"], .text-title-large').first().innerText().catch(() => '')) || (await page.title()).replace(/ - LeetCode.*/i, '')
    const desc = await page.locator('[data-track-load="description_content"], .elfjS').first().innerText().catch(() => '')
    if (!desc || desc.length < 40) {
      closeIn(5 * 60 * 1000)
      return { ok: false, status: 'no_question', message: `Couldn't read the problem statement at ${url} — is the problem name right? Window's open.` }
    }
    log(`read: ${title.slice(0, 60)} (${desc.length} chars)`)

    // Starter code + language straight from Monaco.
    const starter = await page.evaluate(() => { try { return monaco.editor.getModels()[0].getValue() } catch { return '' } })
    const lang = await page.evaluate(() => {
      try { return document.querySelector('button[aria-haspopup="dialog"] .text-sm, [data-cy="lang-select"] ')?.innerText || '' } catch { return '' }
    }).catch(() => '') || 'the language already selected in the editor'

    // Claude writes the solution (subscription CLI — smart enough for hards; local 4B is not).
    log('writing the solution (Claude)')
    const { claudeCLI } = await import('../claudeCLI.js')
    const r = await claudeCLI(
      `Solve this LeetCode problem. Output ONLY the complete, submittable solution code — no markdown fences, no commentary.
Language: ${lang}
Keep EXACTLY this signature/starter structure:
${starter || '(no starter visible — infer the standard one)'}

Problem:
${desc.slice(0, 6000)}`,
      { model: 'claude-opus-4-8', timeout: 180000 })
    let code = (r?.ok ? r.text : '').trim().replace(/^```[a-z0-9]*\s*/i, '').replace(/```\s*$/, '').trim()
    if (!code || code.length < 20) { closeIn(5 * 60 * 1000); return { ok: false, status: 'no_solution', message: `Couldn't generate a solution for ${title}.` } }

    // Set the editor directly via the Monaco API — reliable, instant, no keyboard simulation.
    await page.evaluate((c) => { monaco.editor.getModels()[0].setValue(c) }, code)
    log('code in editor — running test cases')

    const readVerdict = async (sel, tries, waitMs) => {
      for (let i = 0; i < tries; i++) {
        const t = (await page.locator(sel).first().innerText().catch(() => '')).trim()
        if (t && !/pending|judging|running/i.test(t)) return t
        await page.waitForTimeout(waitMs)
      }
      return ''
    }

    await page.locator('button[data-e2e-locator="console-run-button"], button:has-text("Run")').first().click({ timeout: 8000 })
    const runVerdict = await readVerdict('[data-e2e-locator="console-result"]', 25, 1500)
    log(`run verdict: ${runVerdict || 'unclear'}`)
    if (!/accepted/i.test(runVerdict)) {
      closeIn(10 * 60 * 1000)
      return { ok: false, status: 'run_failed', title,
        message: `${title}: wrote a solution but the test run says "${runVerdict || 'unclear'}". The window's open with my code in the editor — want me to retry with the error, or take it from here?` }
    }

    if (!submit) { closeIn(5 * 60 * 1000); return { ok: true, status: 'ran', title, message: `${title}: test cases pass. Left it un-submitted (window's open).` } }
    log('tests green — submitting')
    await page.locator('button[data-e2e-locator="console-submit-button"], button:has-text("Submit")').first().click({ timeout: 8000 })
    const subVerdict = await readVerdict('[data-e2e-locator="submission-result"], span[class*="text-green"], span:has-text("Accepted")', 30, 2000)
    log(`submission: ${subVerdict || 'unclear'}`)
    closeIn(60 * 1000)
    return {
      ok: /accepted/i.test(subVerdict), status: 'submitted', title,
      message: /accepted/i.test(subVerdict)
        ? `✅ ${title} — Accepted and submitted.`
        : `${title}: submitted, verdict "${subVerdict || 'unclear'}" — window's open if you want to look.`,
    }
  } catch (e) {
    closeIn(5 * 60 * 1000)
    return { ok: false, status: 'error', message: `LeetCode run broke at "${e.message.slice(0, 80)}" — window's open.` }
  }
}
