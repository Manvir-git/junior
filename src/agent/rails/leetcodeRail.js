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

  // PERSISTENT PROFILE + one real login. Copied cookies do NOT authenticate for LeetCode (verified:
  // the session is device-bound, LeetCode's API returns signed-out for a transplanted session). What
  // WORKS is a genuine login in Junior's OWN persistent browser — it sticks in ~/.junior/browser
  // forever, so it's a one-time sign-in, then every run is automatic.
  fs.mkdirSync(PROFILE_DIR, { recursive: true })
  let ctx
  try {
    ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
      headless: false, viewport: { width: 1440, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'],
    })
  } catch (e) { return { ok: false, status: 'browser_busy', message: `Browser busy — try again in a minute. (${e.message.slice(0, 50)})` } }
  const closeIn = (ms = 60000) => setTimeout(() => { try { ctx.close() } catch {} }, ms)
  const page = ctx.pages()[0] || await ctx.newPage()
  try {
    log(`opening ${url}`)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForTimeout(5000)   // editor + question hydrate

    // Reliable auth check: LeetCode's own API says whether THIS browser is signed in (the DOM
    // selector was ambiguous — a hidden login link read as signed-out even when authenticated).
    const authedUser = async () => {
      try {
        const r = await page.evaluate(async () => {
          const res = await fetch('/api/problems/all/', { credentials: 'include' })
          const j = await res.json(); return j.user_name || ''
        })
        return r
      } catch { return '' }
    }
    let user = await authedUser()
    if (!user) {
      // WAIT (window stays open) and poll for his login — up to 5 min. This is what keeps the
      // window alive: the function awaits here instead of returning, so the browser can't be
      // killed by the caller. The moment he signs in, we detect it and continue to solve.
      log('not signed in — the window is open; sign in and I\'ll continue automatically (waiting up to 5 min)')
      for (let i = 0; i < 60 && !user; i++) {
        await page.waitForTimeout(5000)
        user = await authedUser()
        if (i % 4 === 3 && !user) log(`still waiting for you to sign in… (${Math.round((60 - i) * 5 / 60)} min left)`)
      }
      if (!user) {
        closeIn(1000)
        return { ok: false, status: 'login_needed',
          message: `I waited 5 min but didn't see a LeetCode login. Say "solve valid parentheses on leetcode" again when you're ready to sign in — the window stays open while I wait.` }
      }
    }
    log(`signed in ✓ as ${user}`)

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
