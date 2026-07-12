// bookRide — a real cab-booking flow (not a blind web scrape). Manvir: "book me an Uber should
// open Uber and book a cab from my current location to wherever I ask."
//
// Flow: parse service + destination (ASK if no destination) → pickup = his live location → open the
// ride service and drive the booking → PAUSE before payment for his approval. Payment/booking is a
// real commitment, so the final confirm always goes through the approval gate.

const SERVICES = {
  uber: { name: 'Uber', url: 'https://m.uber.com/looking' },
  ola: { name: 'Ola', url: 'https://book.olacabs.com/' },
  rapido: { name: 'Rapido', url: 'https://www.rapido.bike/' },
}

// Pending-destination state: when he says "book an uber" with no destination, we ask and his next
// short reply (a place) completes it. TTL 5 min. Escape: a clear new command isn't a destination.
import fs from 'fs'
import { homedir } from 'os'
import { join } from 'path'
const RIDE_PENDING = join(homedir(), '.junior', 'ride_pending.json')
export function setRidePending(service) { try { fs.writeFileSync(RIDE_PENDING, JSON.stringify({ service, ts: Date.now() })) } catch {} }
export function getRidePending() {
  try { const p = JSON.parse(fs.readFileSync(RIDE_PENDING, 'utf8')); return Date.now() - p.ts < 300000 ? p : null } catch { return null }
}
export function clearRidePending() { try { fs.unlinkSync(RIDE_PENDING) } catch {} }
const NEW_CMD = /^(play|open|stop|pause|what|who|when|where|why|how|weather|news|remind|set|turn|check|read|tell|solve|search|no|cancel|nvm|forget)/i
export function looksLikeDestination(msg) {
  const m = String(msg || '').trim()
  return m.length > 1 && m.length < 60 && !NEW_CMD.test(m)
}

export function parseRide(text) {
  const t = String(text || '')
  const svc = /\bola\b/i.test(t) ? 'ola' : /\brapido\b/i.test(t) ? 'rapido' : 'uber'
  // "book [me] [a/an] uber/cab/ride [from X] to Y"
  const to = (t.match(/\bto\s+(.+?)(?:\s+from\s+.+)?$/i) || [])[1]
  const from = (t.match(/\bfrom\s+(.+?)(?:\s+to\s+.+)?$/i) || [])[1]
  return { service: svc, destination: to ? to.trim().replace(/[.?!]+$/, '') : null, pickup: from ? from.trim() : null }
}

// Current location as a human place string, from Junior's live location data.
function currentPlace() {
  try {
    const fs = require('fs'); const { homedir } = require('os'); const { join } = require('path')
    const w = JSON.parse(fs.readFileSync(join(homedir(), '.junior', 'world_state.json'), 'utf8'))
    const loc = w.location || {}
    const label = [loc.area, loc.district].filter(Boolean).join(', ')
    return { label: label || null, lat: loc.lat, lon: loc.lon }
  } catch { return { label: null } }
}

// Returns { needsDestination } | { started, message }.
export async function bookRide(text, { onLog = () => {} } = {}) {
  const { service, destination, pickup } = parseRide(text)
  const svc = SERVICES[service]
  if (!destination) {
    return { needsDestination: true, service, message: `Where to? Tell me the destination and I'll book the ${svc.name} from your location.` }
  }
  // Pickup: PREFER the app's "current location" / GPS (his exact spot) over a typed town name — the
  // stored label ("Banga") is coarse and can be km off his real position. Only type an address if he
  // explicitly gave a pickup.
  // Uber gets the dedicated step-rail (known sequence, reliable). Ola/Rapido use the generic flow.
  if (service === 'uber') {
    const { bookUber } = await import('./uberRail.js')
    ;(async () => {
      const r = await bookUber(destination, { onLog })
      try { const { deliver } = await import('../../utils/deliver.js'); await deliver(r.message, { topic: 'action', title: '🚕 Junior · Uber' }) } catch {}
    })()
    return { started: true, service: 'uber', destination,
      message: `On it — booking your Uber to ${destination} from your current location. I'll set up pickup, destination and ride, then stop at the fare for your OK.` }
  }

  const here = currentPlace()
  const from = pickup || 'my current location (use the GPS / "current location" option, not a typed city)'
  onLog(`booking ${svc.name}: ${pickup || 'current GPS location'} → ${destination}`)

  // Ride apps are map + login + payment heavy → run ON SCREEN (he can see it, help with the map pin
  // or a login if needed) and drive toward the confirm. The final book pauses for approval.
  const goal = `On ${svc.name} (open ${svc.url}), book a ride. ` +
    `PICKUP: ${pickup ? `"${pickup}"` : `use the "Use current location" / GPS option so it's his EXACT position (do NOT type a city name for pickup)`}. ` +
    `DESTINATION: type "${destination}" in the destination/drop field and pick the correct suggestion. ` +
    `Then pick the standard/cheapest ride and go up to the CONFIRM/BOOK step — but do NOT confirm payment; stop there so Manvir approves the fare. ` +
    `If you can't clearly identify the pickup or destination field, STOP and say so — never guess.`
  const { runComputerTask } = await import('../screen/computerUse.js')
  ;(async () => {
    // Open the service first (deterministic), then drive.
    let browser = 'Safari'
    try { const { openUrl } = await import('../macActions.js'); await openUrl(svc.url) } catch {}
    await new Promise(r => setTimeout(r, 3500))
    try { const fa = await (await import('../screen/macControl.js')).mac.frontApp(); if (fa.app && !/junior/i.test(fa.app)) browser = fa.app } catch {}
    const r = await runComputerTask(goal, { onLog, focusApp: browser })   // lock the browser so the HUD can't steal the task
    try {
      const { deliver } = await import('../../utils/deliver.js')
      await deliver(
        r.status === 'awaiting_you'
          ? `${svc.name} is set up: ${from} → ${destination}. It's at the confirm step — check the fare and say "approve" to book (or take over).`
          : r.message,
        { topic: 'action', title: `🚕 Junior · ${svc.name}` })
    } catch {}
  })()
  return { started: true, service, from, destination,
    message: `On it — booking a ${svc.name} from ${from} to ${destination}. I'll set it all up and stop at the fare so you approve before it books.` }
}
