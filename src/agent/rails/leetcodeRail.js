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

  // Drive HIS real Chrome (where he's already signed into LeetCode/Google), not an isolated profile.
  const { ensureDebugChrome, getRealChromePage } = await import('../../tools/realChrome.js')
  const chk = await ensureDebugChrome({ relaunch: false })
  if (chk.needsRelaunch) {
    const relaunched = await ensureDebugChrome({ relaunch: true })
    if (!relaunched.ok) return { ok: false, status: 'chrome_setup', message: `I need to drive your real Chrome (where you're logged into LeetCode) but couldn't connect — ${relaunched.error || 'it may need a manual restart'}. Quit Chrome once and try again.` }
    log('relaunched your Chrome in connected mode (tabs restored)')
  } else if (!chk.ok) {
    return { ok: false, status: 'chrome_setup', message: `Couldn't connect to your Chrome — ${chk.error || 'unknown'}.` }
  }
  let browser, page
  try {
    ({ browser, page } = await getRealChromePage())
  } catch (e) {
    return { ok: false, status: 'chrome_setup', message: `Couldn't attach to your Chrome (${e.message.slice(0, 60)}).` }
  }
  const closeIn = () => { try { browser.close() } catch {} }   // detaches CDP; his Chrome stays open
  try {
    log(`opening ${url} in your Chrome`)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForTimeout(5000)   // editor + question hydrate

    // In HIS Chrome he's already signed in — but verify, and if not, park (he signs into his own
    // browser normally, no automation needed).
    const signedOut = await page.locator('a[href*="/accounts/login"]').first().isVisible().catch(() => false)
    if (signedOut) {
      // Signed out on THIS profile — his LeetCode login is probably under a different one.
      const { listChromeProfiles, getChosenProfile } = await import('../../tools/realChrome.js')
      const profs = listChromeProfiles(); const cur = getChosenProfile()
      const others = profs.filter(p => p.dir !== cur)
      log(`signed out on profile "${cur}" — offering ${others.length} others`)
      closeIn()
      return { ok: false, status: 'wrong_profile',
        message: others.length
          ? `I'm on your "${profs.find(p => p.dir === cur)?.name || cur}" Chrome profile and it's not signed into LeetCode. Which profile are you signed in on?\n${others.map(p => `• ${p.name} (${p.dir})`).join('\n')}\nSay "use chrome profile <Profile N>" and I'll switch, then ask again.`
          : `This Chrome profile isn't signed into LeetCode — sign in once, then ask again.` }
    }
    log('signed in ✓ (your Chrome session)')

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
    if (!code || code.length < 20) { closeIn(); return { ok: false, status: 'no_solution', message: `Couldn't generate a solution for ${title}.` } }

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
      closeIn()
      return { ok: false, status: 'run_failed', title,
        message: `${title}: wrote a solution but the test run says "${runVerdict || 'unclear'}". The window's open with my code in the editor — want me to retry with the error, or take it from here?` }
    }

    if (!submit) { closeIn(); return { ok: true, status: 'ran', title, message: `${title}: test cases pass. Left it un-submitted (window's open).` } }
    log('tests green — submitting')
    await page.locator('button[data-e2e-locator="console-submit-button"], button:has-text("Submit")').first().click({ timeout: 8000 })
    const subVerdict = await readVerdict('[data-e2e-locator="submission-result"], span[class*="text-green"], span:has-text("Accepted")', 30, 2000)
    log(`submission: ${subVerdict || 'unclear'}`)
    closeIn()
    return {
      ok: /accepted/i.test(subVerdict), status: 'submitted', title,
      message: /accepted/i.test(subVerdict)
        ? `✅ ${title} — Accepted and submitted.`
        : `${title}: submitted, verdict "${subVerdict || 'unclear'}" — window's open if you want to look.`,
    }
  } catch (e) {
    closeIn()
    return { ok: false, status: 'error', message: `LeetCode run broke at "${e.message.slice(0, 80)}" — window's open.` }
  }
}
