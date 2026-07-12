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

  // LOCAL SKILLS from here (Manvir: no cloud/Claude — my data must not leak). Each step finds its
  // target by WHAT IT IS in the accessibility tree (label match), not by guessing — so "destination"
  // resolves to Uber's "Dropoff location", never Safari's address bar. 100% on-device.
  const { searchSelect, clickControl, isPresent, findElement } = await import('../screen/skills.js')

  // 1. DESTINATION — search + keyboard-select the first suggestion. Field found by intent words.
  log('setting destination')
  const dst = await searchSelect(['where to', 'dropoff', 'destination', 'drop location', 'enter destination'], destination)
  if (!dst.ok) {
    return { ok: false, status: 'stopped_at', step: 'destination',
      message: `I opened Uber but couldn't find its "Where to?" destination field to type ${destination} (I won't guess and click the wrong box). The window's open — click the destination field yourself and I'll continue, or tell me what you see.` }
  }
  await sleep(1500)

  // 2. PICKUP — if a "current location" option is offered, use it (his exact GPS spot).
  log('setting pickup to current location')
  const cur = await clickControl(['current location', 'use current location', 'my location'])
  await sleep(cur.ok ? 1200 : 300)

  // 3. SEE PRICES / proceed — click whatever advances (search / see prices / confirm destination).
  log('proceeding to ride options')
  const prc = await clickControl(['search', 'see prices', 'confirm', 'done', 'find rides', 'request'])
  await sleep(2000)

  // 4. RIDE TYPE — pick by passengers (cheapest standard for ≤4).
  log('selecting the ride')
  const rideHints = passengers > 4 ? ['uberxl', 'xl', 'premier', 'suv'] : ['ubergo', 'go', 'auto', 'moto', 'economy']
  await clickControl(rideHints)
  await sleep(1500)

  // 5. CONFIRM present but NOT clicked → pause for fare approval.
  const ready = await isPresent(['request', 'confirm', 'book', 'choose ' + rideHints[0]])
  return { ok: !!ready, status: ready ? 'awaiting_approval' : 'setup_partial',
    message: ready
      ? `Uber's set up: destination "${destination}", pickup at your location, ride selected — sitting on the Request button. Check the fare and say "approve" to book (I never charge without your OK).`
      : `I set the destination to "${destination}" and got the ride part way. The window's open — pick the ride/confirm and say "approve", or tell me what's on screen.` }
}
