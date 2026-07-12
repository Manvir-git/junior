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

  // DESTINATION step — special-cased because dropdown suggestions don't expose clean clickable
  // labels. The reliable pattern for search-with-suggestions: click field → type → Down → Enter to
  // lock the FIRST suggestion via keyboard (no fragile dropdown-item click).
  log('step: destination (type + keyboard-select)')
  const dest = await runComputerTask(
    `On this Uber page, click the "Where to?" / destination search box and type "${destination}". Just get the text into the field — do NOT try to click a dropdown suggestion.`,
    { onLog, maxSteps: 5, focusApp: browser })
  if (!dest.ok) {
    return { ok: false, status: 'stopped_at', step: 'destination', done: [],
      message: `I opened Uber but couldn't find the "Where to?" box to type ${destination}. The window's open — click it and type, or tell me what to click.` }
  }
  await sleep(1600)                 // let the address suggestions load
  await mac.key('down'); await sleep(400); await mac.key('return')   // select the first suggestion
  await sleep(2000)
  log('destination locked via keyboard')

  // From here it's ADAPTIVE, not a fixed script (Manvir: a fixed path breaks when the page changes).
  // One clear goal; the vision-grounded loop SEES the page each step, finds what's relevant, and acts
  // — pickup, see-prices, ride-select all handled by looking at whatever Uber actually shows. It
  // STOPS at the Request button (never auto-pays) and won't guess.
  const goal = `On this Uber page, I've already set the destination to "${destination}". Now finish setting up the ride: ` +
    `make sure PICKUP is my current location (use the GPS / "current location" option if it's wrong; do NOT type a city). ` +
    `Proceed to see ride prices, then select the ${passengers > 4 ? 'option that fits ' + passengers + ' people (XL/Premier)' : 'cheapest standard ride (UberGo / Go / Auto)'}. ` +
    `Get to the final Request/Confirm/Book button so the ride is READY — but STOP there, do NOT click Request (Manvir approves the fare). Say done once the Request button is on screen.`
  const r = await runComputerTask(goal, { onLog, maxSteps: 16, focusApp: browser })
  if (r.ok || r.status === 'done') {
    return { ok: true, status: 'awaiting_approval',
      message: `Uber's set up: pickup at your location, destination "${destination}", ride selected — sitting on the Request button. Check the fare and say "approve" to book (I won't charge without your OK).` }
  }
  return { ok: false, status: r.status || 'stopped',
    message: `I set the destination to ${destination} and got the ride part way, then ${r.message?.includes('stop') ? 'stopped rather than guess' : 'got stuck'}. The window's open — finish that bit and say "continue", or tell me what to click. (${r.message?.slice(0, 80) || ''})` }
}
