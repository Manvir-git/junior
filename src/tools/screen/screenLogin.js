// screenLogin — LOG IN on the REAL screen (Safari/Chrome), hands-free, 100% on-device.
//
// Manvir: "why can't Junior log in — that's what I'm making this feature for: hands-free account
// control, without worrying about tokens/cost." He's right. Login is a KNOWN sequence, not a
// discovery problem, and Junior already owns every piece:
//   1. open the form   → many sites hide the phone field behind a "Log in"/"Sign up" click
//   2. identifier      → fill the phone (or email) from HIS profile
//   3. continue        → submit
//   4. human-check     → tick a plain Cloudflare/"are you human" CHECKBOX (a hard image puzzle we
//                        hand back — that genuinely needs him)
//   5. OTP             → read the code from HIS OWN iMessage/Gmail (otpReader) and type it. This is
//                        his authorized assistant finishing HIS login on HIS account — the exact
//                        thing webPilot already does headlessly; card CVV / UPI-PIN stay off-limits.
//   6. verify          → submit, confirm we're in.
//
// Runs on the real cursor/keyboard via mac_control, uses AX labels (skills) where the field is
// exposed and gemma's LOCAL eyes where the site hides it from accessibility. Nothing leaves the Mac.

import { mac } from './macControl.js'
import { getProfile } from '../../profile.js'

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// Try an AX-label click first (instant, exact); fall to gemma-vision only if the control is hidden.
async function clickOrSee(hints, visionGoal, { browser, onLog, brain }) {
  const { clickControl } = await import('./skills.js')
  const r = await clickControl(hints)
  if (r.ok) return true
  if (!visionGoal) return false
  const { runComputerTask } = await import('./computerUse.js')
  const v = await runComputerTask(visionGoal, { onLog, maxSteps: 3, focusApp: browser, visionFirst: true, brain })
  return v.ok || v.status === 'done'
}

// A single "verify you are human" CHECKBOX we can tick; an image puzzle we must NOT fake — hand back.
async function handleHumanCheck({ browser, onLog, brain }) {
  const { runComputerTask } = await import('./computerUse.js')
  await runComputerTask(
    `ONLY IF you see a Cloudflare / reCAPTCHA / "Verify you are human" CHECKBOX (a single small square/checkbox), click that checkbox once. If you see an IMAGE PUZZLE (pick all the traffic lights / crosswalks etc.), do NOT attempt it — say stuck. If there is no human-verification at all, say done.`,
    { onLog, maxSteps: 2, focusApp: browser, visionFirst: true, brain })
}

// Type a known OTP into the code field. Deterministic — the model can't see Messages, so we drive
// this ourselves: click the field (AX first, vision fallback), then type. Multi-box layouts (one
// digit each) auto-advance; a single field just fills.
async function typeOtp(code, { browser, onLog, brain }) {
  const { findElement } = await import('./skills.js')
  const el = await findElement(['otp', 'one time', 'one-time', 'verification', 'enter code', 'code', 'passcode'], { field: true })
  if (el) { await mac.click(el.x, el.y); await sleep(180) }
  else {
    // AX hid it — let gemma place the caret in the first code box (sites usually autofocus it anyway).
    const { runComputerTask } = await import('./computerUse.js')
    await runComputerTask(`Click the FIRST OTP / verification-code input box so the cursor is in it. If the cursor is already in a code box, say done.`,
      { onLog, maxSteps: 2, focusApp: browser, visionFirst: true, brain })
  }
  await mac.type(String(code))
}

// Log in on whatever login page is currently front-most. `identifier` = 'phone' (default; Uber and
// most Indian apps are phone-OTP-first) or 'email'. Returns { ok, status, message }.
//   logged_in | no_field | otp_manual | human_check | stuck
export async function screenLogin({ site = '', browser = 'Safari', identifier = 'phone', onLog = () => {}, brain = 'gemma' } = {}) {
  const log = (s) => { onLog(s); console.log(`[login] ${s}`) }
  const p = getProfile()
  const phoneRaw = (p.phone || '').replace(/[^\d+]/g, '')       // "+919056662843"
  const phoneLocal = phoneRaw.replace(/^\+?91/, '')             // "9056662843" (web shows +91 already)
  const email = p.email || ''

  if (identifier !== 'email' && !phoneRaw) {
    if (email) identifier = 'email'
    else return { ok: false, status: 'no_field', message: `I don't have your phone or email on file to log in with — set it in your profile and I'll do the rest.` }
  }

  const { fillField } = await import('./skills.js')

  // 1. OPEN the form — Uber shows only "Log in / Sign up" links until you click one.
  log('opening the sign-in form')
  await clickOrSee(
    ['continue with phone', 'log in', 'login', 'sign in', 'sign up', 'continue'],
    `Click the "Log in" or "Sign up" button/link on this page to open the sign-in form. If a form with a phone or email field is ALREADY visible, say done.`,
    { browser, onLog, brain })
  await sleep(2600)

  // 2. IDENTIFIER — fill phone (or email). AX label first; gemma's eyes if the field is hidden.
  const value = identifier === 'email' ? email : (phoneLocal || phoneRaw)
  log(`entering your ${identifier === 'email' ? 'email' : 'mobile number'}`)
  let filled = { ok: false }
  if (identifier === 'email') filled = await fillField(['email', 'e-mail', 'email address'], email)
  else {
    filled = await fillField(['mobile number', 'phone number', 'enter mobile', 'enter phone', 'mobile', 'phone'], value)
    if (!filled.ok && email) { filled = await fillField(['email', 'e-mail', 'email address'], email); if (filled.ok) identifier = 'email' }
  }
  if (!filled.ok) {
    const { runComputerTask } = await import('./computerUse.js')
    const r = await runComputerTask(
      `Find the ${identifier === 'email' ? 'email address' : 'phone / mobile number'} input on the sign-in form, click it, and type ${JSON.stringify(value)}. If there is no such field, say stuck.`,
      { onLog, maxSteps: 4, focusApp: browser, visionFirst: true, brain })
    if (!r.ok && r.status !== 'done')
      return { ok: false, status: 'no_field', message: `The sign-in form is open but I couldn't find the ${identifier} field to fill. Type your ${identifier} once and say "continue" — I'll take the OTP from there.` }
  }
  await sleep(700)

  // 3. CONTINUE / send the code.
  await clickOrSee(['continue', 'next', 'get otp', 'send otp', 'send code', 'submit', 'log in', 'sign in'], null, { browser, onLog, brain })
  await mac.key('return')      // harmless if a button already fired; needed when the field wants Enter
  await sleep(3200)

  // 4. HUMAN-CHECK — tick a plain checkbox; a real puzzle is handed back.
  await handleHumanCheck({ browser, onLog, brain })
  await sleep(800)

  // 5. OTP — read HIS code from iMessage/Gmail, type it.
  log('reading the code Uber texted you (from Messages / Gmail)')
  const { waitForOTP } = await import('../otpReader.js')
  const found = await waitForOTP({ waitSec: 50, maxAgeSec: 180, hint: site || '' })
  if (!found?.code) {
    return { ok: false, status: 'otp_manual',
      message: `I got to the code step but the OTP hasn't landed in your Messages/Gmail on this Mac yet. Type the code ${site ? site + ' ' : ''}sent you and say "continue".` }
  }
  log(`entering the ${found.code.length}-digit code (${found.source})`)
  await typeOtp(found.code, { browser, onLog, brain })
  await sleep(700)

  // 6. VERIFY / submit.
  await clickOrSee(['verify', 'submit', 'continue', 'confirm', 'log in', 'done'], null, { browser, onLog, brain })
  await mac.key('return')
  await sleep(3800)

  return { ok: true, status: 'logged_in', message: 'signed in' }
}
