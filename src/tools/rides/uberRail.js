// Uber rail — now a THIN wrapper over the general web agent (Manvir: "I don't want a deterministic
// hardcoded path — I want it working with all kinds of UI. Break the task into a very easy small
// system, use an LLM call to do each step").
//
// So there is no Uber-specific selector logic here anymore. We hand the general agent ([webAgent.js])
// a plain-English breakdown of the ride booking and it reads each screen with the LOCAL model
// (gemma, on-device) and does one small step at a time — login (phone + OTP from his own
// SMS/WhatsApp/email), dropoff, pickup, prices, ride — exactly the way it would on any other site.
// Payment stays gated: it stops at the fare/Request step for his approval and never enters CVV/PIN.

const UBER_URL = 'https://m.uber.com/go/home'

export async function bookUber(destination, { passengers = 1, onLog = () => {} } = {}) {
  const { runWebFlow } = await import('../../agent/webAgent.js')

  // ATOMIC, PRECISE, one-at-a-time steps (Manvir: "don't give all steps at once — give each sub-step
  // one by one, a precise thing to do, so it's easier for the LLM"). Each is a SINGLE action described
  // in plain language; the model still finds the real element on screen, so it stays adaptive, not a
  // brittle selector path. Login is its own optional step (it may or may not appear).
  // Each step ALSO restricts which actions are allowed — so the model literally can't (say) type a
  // location on a "click Search" step. That's what stops the 4B from compulsively filling fields.
  const rideWord = passengers > 4 ? `the ride for ${passengers} people (UberXL or Premier)` : `the cheapest ride (UberGo, Go, Auto, or Moto)`
  const subGoals = [
    { goal: `Set the trip DESTINATION: use fill_pick on the "Dropoff location" field with the value "${destination}" (it types it and picks the first address suggestion). Say done once the destination shows "${destination}".`, allow: ['fill_pick'], maxSteps: 4 },
    { goal: `Set the PICKUP to the current location: first click the "Pickup location" field to open its dropdown, then click the "Current location" option (the row with a location/GPS icon). Say done once pickup shows a place.`, allow: ['click'], maxSteps: 5, optional: true },
    { goal: `Click the "Search" button to see ride prices. (Do not touch any location field.) Say done once ride options, prices, or a sign-in screen appear.`, allow: ['click'], maxSteps: 4, optional: true },
    { goal: `If a SIGN-IN or verification-code screen is showing, complete it: enter the phone number or email, then use the otp action for the code (switch delivery method if the code doesn't arrive; tick "I agree" and continue if asked). If there is NO sign-in screen (you can see a map, ride list, or "Choose a ride"), say done immediately.`, allow: ['fill', 'click', 'otp'], maxSteps: 14, optional: true },
    { goal: `Select a ride: in the list of ride types with prices, click ${rideWord}. If no ride list is visible yet, say done.`, allow: ['click'], maxSteps: 5, optional: true },
    { goal: `Find the "Request" / "Confirm" / "Book" button and say DONE as soon as it is visible. Do NOT click it. If you can see a fare/price with a confirm button, that counts as done.`, allow: ['click'], maxSteps: 4, optional: true },
  ]

  const r = await runWebFlow(subGoals, { startUrl: UBER_URL, otpHint: 'uber', onLog })

  if (r.ok) return { ok: true, status: 'awaiting_approval',
    message: `Uber's set up for a ride to "${destination}" — pickup at your location, ${passengers > 4 ? 'a larger ride' : 'the cheapest ride'} selected, sitting at the Request button. Check the fare in the window and say "approve" to book (I never charge without your OK).` }
  return { ok: false, status: r.status || 'stopped', message: r.message }
}
