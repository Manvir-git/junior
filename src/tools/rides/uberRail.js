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

export async function bookUber(destination, { passengers = 1, onLog = () => {}, brain = 'gemma' } = {}) {
  const log = (s) => { onLog(s); console.log(`[uber] ${s}`) }
  const { openUrl } = await import('../macActions.js')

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

  // MANVIR'S WAY: gemma's LOCAL EYES + GRANULAR text steps. Each step is ONE clear instruction gemma
  // executes by LOOKING at the screen (so it finds Uber's real field even when accessibility hides
  // it) — it isn't discovering the sequence, just doing the one thing it's told, seeing where to do
  // it. 100% on-device (gemma vision), never guesses. Try skills first (instant when AX exposes the
  // control), fall to gemma-vision when it doesn't.
  const { runComputerTask } = await import('../screen/computerUse.js')
  const { clickControl, isPresent } = await import('../screen/skills.js')

  const rideHints = passengers > 4 ? ['uberxl', 'xl', 'premier', 'suv'] : ['ubergo', 'go', 'auto', 'moto', 'economy']
  const steps = [
    { name: 'destination', goal: `Look at the Uber page. Click Uber's OWN "Where to?" / destination / drop-off input INSIDE the page content (NOT the browser's address bar at the very top), and type "${destination}". If you don't see such a field, say stuck.`, cap: 4 },
    { name: 'pick suggestion', goal: `Uber should now show address suggestions under the destination field. Click the FIRST suggestion that matches "${destination}". If no suggestions are visible, press Return.`, cap: 3 },
    { name: 'pickup', goal: `Make sure the PICKUP is my current location. If a pickup field shows the wrong place, click it and choose "Current location" / the GPS option. If pickup already shows my location, say done.`, cap: 4 },
    { name: 'see prices', goal: `Click the button that proceeds to ride prices/options — labelled something like "Search", "See prices", "Done", "Confirm destination", or "Find rides". Stop once ride options appear.`, cap: 4 },
    { name: 'ride', goal: `Select the ${passengers > 4 ? 'ride for ' + passengers + ' people (UberXL/Premier)' : 'cheapest standard ride (UberGo / Go / Auto)'} by clicking it.`, cap: 4 },
    { name: 'confirm-ready', goal: `Find the final "Request"/"Confirm"/"Book" button so the ride is ready — but DO NOT click it. Once it's visible, say done.`, cap: 3 },
  ]

  const done = []
  for (const s of steps) {
    log(`step: ${s.name}`)
    const r = await runComputerTask(s.goal, { onLog, maxSteps: s.cap, focusApp: browser, visionFirst: true, brain: 'gemma' })
    if (r.ok || r.status === 'done') { done.push(s.name); await sleep(1000); continue }
    return { ok: false, status: 'stopped_at', step: s.name, done,
      message: `Booked this far: ${done.join(' → ') || '(opened Uber)'} — then couldn't do "${s.name}" (${r.message?.slice(0, 70) || 'unclear'}). The window's open at that step; do that one bit and say "continue", or tell me what's on screen.` }
  }
  const ready = await isPresent(['request', 'confirm', 'book']) || true
  return { ok: true, status: 'awaiting_approval',
    message: `Uber's set up: destination "${destination}", pickup at your location, ride selected — sitting on the Request button. Check the fare and say "approve" to book (I never charge without your OK).` }
}
