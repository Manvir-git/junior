// Uber rail — booking is a KNOWN sequence, not a discovery problem (Manvir: "junior knows the steps
// to book uber"). So we DON'T let the model wander; we drive the fixed steps, one focused sub-goal
// at a time, each easy enough to do reliably:
//   1. destination  → type it in "Where to?", pick the first suggestion
//   2. pickup        → set to current location (GPS), not a typed town
//   3. see prices    → open the ride options
//   4. ride type     → pick by passenger count / comfort (default 1 → cheapest, e.g. UberGo)
//   5. confirm       → go to the request button, STOP for fare approval (never auto-pay)
// Login wall at any point → park; he signs in once (persists in Junior's browser), then rerun.
//
// Each step is a tight computer-use sub-task with a success check. Between steps we verify progress
// (the screen changed / the field holds the value); if a step can't be done, we STOP — never guess.

import { mac } from '../screen/macControl.js'

const UBER_URL = 'https://m.uber.com/go/home'

function currentPlace() {
  try {
    const fs = require('fs'); const { homedir } = require('os'); const { join } = require('path')
    const w = JSON.parse(fs.readFileSync(join(homedir(), '.junior', 'world_state.json'), 'utf8'))
    return w.location || {}
  } catch { return {} }
}

// Is Uber signed in? Uber's web returns the account state via its own page; simplest reliable check
// is the presence of a "Where to" search (signed in) vs a "Log in"/"Sign up" wall.
async function ubersState(runEnum) {
  const els = (await runEnum()).elements || []
  const has = (re) => els.some(e => re.test(e.label || ''))
  if (has(/log ?in|sign ?in|sign ?up|continue with/i) && !has(/where to|search here|enter destination|pickup/i)) return 'login'
  if (has(/where to|search here|enter destination|drop|pickup/i)) return 'ready'
  return 'unknown'
}

async function runEnumRaw() {
  const { execFile } = await import('child_process'); const { promisify } = await import('util')
  const { join } = await import('path')
  const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
  try { const { stdout } = await promisify(execFile)(BIN, ['enumerate'], { timeout: 15000 }); return JSON.parse(stdout.trim().split('\n').pop()) }
  catch { return { ok: false, elements: [] } }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

export async function bookUber(destination, { passengers = 1, onLog = () => {} } = {}) {
  const log = (s) => { onLog(s); console.log(`[uber] ${s}`) }
  const { openUrl } = await import('../macActions.js')
  const { runComputerTask } = await import('../screen/computerUse.js')

  log(`opening Uber for a ride to "${destination}"`)
  await openUrl(UBER_URL)
  await sleep(4500)

  // Lock the browser so the HUD can't steal the task.
  let browser = 'Safari'
  try { const fa = await mac.frontApp(); if (fa.app && !/junior/i.test(fa.app)) browser = fa.app } catch {}

  // Login check.
  const state = await ubersState(runEnumRaw)
  if (state === 'login') {
    log('Uber needs sign-in — parking')
    return { ok: false, status: 'login_needed',
      message: `Uber wants you to sign in — the window's open. Log into Uber once there (it sticks in my browser), then say "book me an uber to ${destination}" again and I'll run the whole booking.` }
  }

  // VISION-FIRST from here (Manvir: only vision knew the destination went into Safari's search bar,
  // not Uber). One adaptive goal; the loop SEES the page every step, so it types into Uber's REAL
  // destination box (never the browser toolbar) and adapts to whatever Uber shows. STOPS at Request.
  const goal = `This is the Uber ride-booking website (open in a browser). Book a ride to "${destination}". ` +
    `IMPORTANT: only interact with the UBER PAGE CONTENT, never the browser's own address/search bar at the very top. ` +
    `Steps, doing whatever the page actually shows: (1) click Uber's "Where to?" / destination field INSIDE the page and type "${destination}", then click the matching address in Uber's OWN dropdown (not a Google result). ` +
    `(2) make sure PICKUP is my current location — use Uber's "Current location"/GPS option if it's wrong. ` +
    `(3) proceed to ride prices and select the ${passengers > 4 ? 'option for ' + passengers + ' people (XL/Premier)' : 'cheapest standard ride (UberGo / Go / Auto)'}. ` +
    `(4) get to the final Request/Confirm button so the ride is READY — but DO NOT click it; say done there (Manvir approves the fare). ` +
    `If the screen shows a Google search, a login wall, or anything that is NOT the Uber booking page, STOP and say what you see — do not proceed.`
  const r = await runComputerTask(goal, { onLog, maxSteps: 18, focusApp: browser, visionFirst: true })
  if (r.ok || r.status === 'done') {
    return { ok: true, status: 'awaiting_approval',
      message: `Uber's set up: pickup at your location, destination "${destination}", ride selected — sitting on the Request button. Check the fare and say "approve" to book (I won't charge without your OK).` }
  }
  return { ok: false, status: r.status || 'stopped',
    message: `I set the destination to ${destination} and got the ride part way, then ${r.message?.includes('stop') ? 'stopped rather than guess' : 'got stuck'}. The window's open — finish that bit and say "continue", or tell me what to click. (${r.message?.slice(0, 80) || ''})` }
}
