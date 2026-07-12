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
  const url = /^https?:/.test(problem) ? problem : `https://leetcode.com/problems/${slugify(problem)}/`
  const pw = await import('playwright')

  // Chrome 136+ blocks driving his real profile (anti-cookie-theft, MACOS stays v10-encrypted). So
  // build a Playwright storageState from his decrypted Chrome session and create Junior's OWN
  // browser already authenticated as him — the canonical Playwright pattern, no re-login.
  let sess = null
  try {
    const { chromeStorageStateFor } = await import('../../tools/chromePasswords.js')
    sess = chromeStorageStateFor('leetcode.com')
    if (sess) log(`using your LeetCode session from Chrome profile "${sess.profileDir}" (${sess.storageState.cookies.length} cookies, session=${sess.hasSession})`)
  } catch (e) { log(`session lookup failed: ${e.message}`) }

  // CLEAN context created WITH his session (canonical Playwright storageState) — NOT a persistent
  // profile: a persistent profile accumulates leftover/expired LeetCode cookies from prior runs that
  // conflict with the fresh injection (the "worked once then signed-out" bug). A fresh context with
  // exactly his cookies has no such conflict. We inject fresh every run, so persistence isn't needed.
  let browser, ctx
  try {
    browser = await pw.chromium.launch({ headless: false, args: ['--disable-blink-features=AutomationControlled'] })
    const cookies = (sess?.storageState?.cookies || []).map(c => {
      const host = String(c.domain || '').replace(/^\./, '')
      const ck = { name: c.name, value: String(c.value), url: `https://${host}${c.path && c.path !== '/' ? c.path : '/'}`,
        secure: !!c.secure, httpOnly: !!c.httpOnly, sameSite: 'Lax' }
      if (c.expires > 0) ck.expires = c.expires
      return ck
    }).filter(c => c.name && c.value != null && /^https:\/\/[^/]+/.test(c.url))
    ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: { cookies, origins: [] } })
    log(`session context: ${cookies.length} cookies`)
  } catch (e) { return { ok: false, status: 'browser_busy', message: `Browser busy — try again in a minute. (${e.message.slice(0, 50)})` } }
  const closeIn = (ms = 60000) => setTimeout(() => { try { browser.close() } catch {} }, ms)
  const page = await ctx.newPage()
  try {
    log(`opening ${url}`)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForTimeout(5000)   // editor + question hydrate

    // Signed-in check: injected cookies take effect on the NEXT request, so if it looks signed out,
    // reload once (cookies now sent) and re-check before giving up.
    const isSignedOut = async () => await page.locator('a[href*="/accounts/login"]').first().isVisible().catch(() => false)
    let signedOut = await isSignedOut()
    if (signedOut && sess?.hasSession) {
      log('signed-out on first paint — reloading with the injected session')
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
      await page.waitForTimeout(4000)
      signedOut = await isSignedOut()
    }
    if (signedOut) {
      log('not signed in — parking for one manual login in Junior\'s own window (persists)')
      closeIn(5 * 60 * 1000)   // give him time to complete a Google OAuth login
      return { ok: false, status: 'login_needed',
        message: sess?.hasSession
          ? `I copied your LeetCode session from Chrome but it didn't take. Sign in once in THIS open window (it's my own browser — the login sticks here forever), then ask again.`
          : `Sign in to LeetCode once in THIS open window — it's my own browser, so the login persists and every future "solve X on leetcode" runs fully automatic. (Or, for zero re-login, say "grant chrome cookies" and click Always Allow once — then I reuse your existing Chrome session.)` }
    }
    log('signed in ✓')

    // Read the problem.
    const title = (await page.locator('div[data-cy="question-title"], .text-title-large').first().innerText().catch(() => '')) || (await page.title()).replace(/ - LeetCode.*/i, '')
    const desc = await page.locator('[data-track-load="description_content"], .elfjS').first().innerText().catch(() => '')
    if (!desc || desc.length < 40) {
      closeIn()
      return { ok: false, status: 'no_question', message: `Couldn't read the problem statement at ${url} — is the problem name right? Window's open.` }
    }
    log(`read: ${title.slice(0, 60)} (${desc.length} chars)`)

    // Starter code + language straight from Monaco.
    const starter = await page.evaluate(() => { try { return monaco.editor.getModels()[0].getValue() } catch { return '' } })
    const lang = await page.evaluate(() => {
      try { return document.querySelector('button[aria-haspopup="dialog"] .text-sm, [data-cy="lang-select"] ')?.innerText || '' } catch { return '' }
    }).catch(() => '') || 'the language already selected in the editor'

    const prompt = (extra = '') => `Solve this LeetCode problem. Output ONLY the complete, submittable solution code — no markdown fences, no commentary.
Language: ${lang}
Keep EXACTLY this signature/starter structure:
${starter || '(no starter visible — infer the standard one)'}

Problem:
${desc.slice(0, 6000)}${extra}`
    const clean = (t) => String(t || '').trim().replace(/^```[a-z0-9]*\s*/i, '').replace(/```\s*$/, '').trim()

    const readVerdict = async (sel, tries, waitMs) => {
      for (let i = 0; i < tries; i++) {
        const t = (await page.locator(sel).first().innerText().catch(() => '')).trim()
        if (t && !/pending|judging|running/i.test(t)) return t
        await page.waitForTimeout(waitMs)
      }
      return ''
    }
    const runTests = async (code) => {
      await page.evaluate((c) => { monaco.editor.getModels()[0].setValue(c) }, code)
      await page.locator('button[data-e2e-locator="console-run-button"], button:has-text("Run")').first().click({ timeout: 8000 })
      return readVerdict('[data-e2e-locator="console-result"]', 25, 1500)
    }

    // GEMMA FIRST — local, free, ~10s. Escalate to Claude ONLY if gemma's tests fail (mediums/hards
    // gemma can't crack). Most practice problems are easy → gemma solves them at zero cost.
    const { callLLM } = await import('../callLLM.js')
    const { MODELS } = await import('../../constants.js')
    let runVerdict = '', usedModel = ''

    log('solving with gemma (local)')
    let gemmaRaw = await callLLM([{ role: 'user', content: prompt() }], null, MODELS.GEMMA, 0.2).catch(() => '')
    let code = clean(typeof gemmaRaw === 'string' ? gemmaRaw : gemmaRaw?.content)
    if (code && code.length >= 20) {
      log('gemma solution in editor — running tests')
      runVerdict = await runTests(code)
      usedModel = 'gemma'
      log(`gemma run verdict: ${runVerdict || 'unclear'}`)
    }

    // Escalate to Claude if gemma missing/failed.
    if (!/accepted/i.test(runVerdict)) {
      log(gemmaRaw ? 'gemma failed the tests — escalating to Claude' : 'gemma unavailable — using Claude')
      const { claudeCLI } = await import('../claudeCLI.js')
      const r = await claudeCLI(prompt(runVerdict ? `\n\n(A previous attempt got: "${runVerdict}". Fix it.)` : ''),
        { model: 'claude-opus-4-8', timeout: 180000 })
      const cCode = clean(r?.ok ? r.text : '')
      if (!cCode || cCode.length < 20) { closeIn(); return { ok: false, status: 'no_solution', message: `Couldn't generate a working solution for ${title}${usedModel ? ' (gemma tried, Claude too)' : ''}.` } }
      log('Claude solution in editor — running tests')
      runVerdict = await runTests(cCode)
      usedModel = usedModel ? 'gemma→claude' : 'claude'
      log(`claude run verdict: ${runVerdict || 'unclear'}`)
    }

    if (!/accepted/i.test(runVerdict)) {
      closeIn()
      return { ok: false, status: 'run_failed', title,
        message: `${title}: tried a solution (${usedModel}) but the test run says "${runVerdict || 'unclear'}". The window's open with the code — want me to retry, or take it from here?` }
    }

    if (!submit) { closeIn(); return { ok: true, status: 'ran', title, message: `${title}: test cases pass (${usedModel}). Left it un-submitted (window's open).` } }
    log('tests green — submitting')
    await page.locator('button[data-e2e-locator="console-submit-button"], button:has-text("Submit")').first().click({ timeout: 8000 })
    const subVerdict = await readVerdict('[data-e2e-locator="submission-result"], span[class*="text-green"], span:has-text("Accepted")', 30, 2000)
    log(`submission: ${subVerdict || 'unclear'}`)
    closeIn()
    const via = usedModel === 'gemma' ? ' (solved locally by gemma)' : usedModel === 'gemma→claude' ? ' (gemma tried, Claude finished)' : ' (Claude)'
    return {
      ok: /accepted/i.test(subVerdict), status: 'submitted', title,
      message: /accepted/i.test(subVerdict)
        ? `✅ ${title} — Accepted and submitted${via}.`
        : `${title}: submitted, verdict "${subVerdict || 'unclear'}" — window's open if you want to look.`,
    }
  } catch (e) {
    closeIn()
    return { ok: false, status: 'error', message: `LeetCode run broke at "${e.message.slice(0, 80)}" — window's open.` }
  }
}
