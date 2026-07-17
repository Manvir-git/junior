// payFlow — Junior's GENERIC, site-agnostic payment executor.
//
// Manvir's explicit, authorised request: "make a generic paying system that works on all sites — Junior
// asks my permission in the app and can pay itself." So this is his own assistant, paying with his own
// saved card, on his own accounts, with a HARD per-transaction gate. The security model:
//
//   • CARD NUMBER / NAME / EXPIRY come from the encrypted macOS Keychain vault (never logged).
//   • CVV is NEVER stored. It is entered FRESH IN THE APP each time, inside the approval itself
//     (requestApproval returns { approved, value:cvv }), used once, and discarded.
//   • NOTHING is paid without an explicit in-app approval for THIS amount + THIS merchant.
//   • Only AFTER that approval may Junior fill the card + submit, and read/enter the bank OTP (3-D
//     Secure) — because the approval authorised the whole payment. The amount is re-checked on the
//     pay page before the OTP step; a gross mismatch aborts.
//   • Card fields on real gateways (Razorpay / PayU / CCAvenue / Stripe / bank pages) live in IFRAMES,
//     so every field is searched across page + all frames.
//
// This never logs a PAN, CVV, or OTP. Values are passed straight into inputs.

const SEL = {
  cardNum: ['input[autocomplete="cc-number"]', 'input[name*="card" i][name*="number" i]', 'input[id*="cardnumber" i]', 'input[id*="card-number" i]', 'input[name="cardNumber"]', 'input[placeholder*="card number" i]', 'input[aria-label*="card number" i]'],
  name: ['input[autocomplete="cc-name"]', 'input[name*="cardholder" i]', 'input[name*="nameoncard" i]', 'input[name="cardName"]', 'input[placeholder*="name on card" i]', 'input[aria-label*="name on card" i]'],
  expFull: ['input[autocomplete="cc-exp"]', 'input[name*="expiry" i]:not([name*="month" i]):not([name*="year" i])', 'input[placeholder*="MM/YY" i]', 'input[placeholder*="MM / YY" i]', 'input[aria-label*="expir" i]'],
  expMonth: ['input[autocomplete="cc-exp-month"]', 'select[name*="month" i]', 'input[name*="month" i]', 'select[id*="month" i]'],
  expYear: ['input[autocomplete="cc-exp-year"]', 'select[name*="year" i]', 'input[name*="year" i]', 'select[id*="year" i]'],
  cvv: ['input[autocomplete="cc-csc"]', 'input[name*="cvv" i]', 'input[name*="cvc" i]', 'input[id*="cvv" i]', 'input[id*="cvc" i]', 'input[placeholder*="cvv" i]', 'input[placeholder*="cvc" i]', 'input[name="securityCode"]', 'input[aria-label*="cvv" i]'],
  payBtn: ['button:has-text("Pay Now")', 'button:has-text("Make Payment")', 'button:has-text("Pay securely")', 'button:has-text("Pay ₹")', 'button:has-text("Pay $")', 'button[id*="pay" i]:not([id*="paypal" i]):not([id*="paylater" i])', 'input[value*="pay now" i]', 'button:has-text("Pay")', 'button:has-text("Complete Payment")'],
  otp: ['input[autocomplete="one-time-code"]', 'input[name*="otp" i]', 'input[id*="otp" i]', 'input[placeholder*="otp" i]', 'input[placeholder*="one time" i]', 'input[type="tel"][maxlength="6"]', 'input[maxlength="6"][name*="code" i]'],
  otpSubmit: ['button:has-text("Submit")', 'button:has-text("Verify")', 'button:has-text("Confirm")', 'button:has-text("Continue")', 'input[value*="submit" i]', 'button[id*="submit" i]', 'button[id*="verify" i]'],
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

// Fill the FIRST matching visible field (input or <select>) across a scope. Returns true if filled.
async function fillIn(scope, selectors, value) {
  for (const sel of selectors) {
    try {
      const el = scope.locator(sel).first()
      if (!(await el.count()) || !(await el.isVisible().catch(() => false))) continue
      const tag = await el.evaluate(n => n.tagName).catch(() => '')
      if (tag === 'SELECT') { await el.selectOption({ label: value }).catch(async () => { await el.selectOption(value).catch(() => {}) }) }
      else { await el.click({ timeout: 3000 }).catch(() => {}); await el.fill('').catch(() => {}); await el.type(value, { delay: 30 }) }
      return true
    } catch {}
  }
  return false
}

// Click the FIRST matching visible button across a scope. Returns true if clicked.
async function clickIn(scope, selectors) {
  for (const sel of selectors) {
    try {
      const el = scope.locator(sel).first()
      if ((await el.count()) && await el.isVisible().catch(() => false)) { await el.scrollIntoViewIfNeeded().catch(() => {}); await el.click({ timeout: 5000 }); return true }
    } catch {}
  }
  return false
}

const scopesOf = page => { try { return [page, ...page.frames()] } catch { return [page] } }

// Is this a card-payment form (as opposed to UPI / netbanking / a normal page)?
export async function isCardPaymentPage(page) {
  for (const scope of scopesOf(page)) {
    for (const sel of SEL.cardNum) { try { if ((await scope.locator(sel).first().count()) && await scope.locator(sel).first().isVisible().catch(() => false)) return true } catch {} }
  }
  return false
}

// Fill card number / name / expiry / CVV wherever they live (page or any iframe). Exported for testing.
export async function fillCardEverywhere(page, card, cvv) {
  const pan = String(card.cardNumber || '').replace(/\s/g, '')
  const em = String(card.expiry || '').match(/(\d{1,2})\s*[\/\-]?\s*(\d{2,4})/) || []
  const MM = (em[1] || '').padStart(2, '0'), YY = (em[2] || '').slice(-2), YYYY = (em[2] || '').length === 4 ? em[2] : ('20' + YY)
  let didNum = false, didCvv = false
  for (const scope of scopesOf(page)) {
    if (!didNum) didNum = await fillIn(scope, SEL.cardNum, pan)
    if (card.name) await fillIn(scope, SEL.name, card.name)
    // expiry: single MM/YY field, else split month + year
    if (!(await fillIn(scope, SEL.expFull, `${MM}/${YY}`))) { await fillIn(scope, SEL.expMonth, MM); if (!(await fillIn(scope, SEL.expYear, YY))) await fillIn(scope, SEL.expYear, YYYY) }
    if (!didCvv) didCvv = await fillIn(scope, SEL.cvv, cvv)
  }
  return { didNum, didCvv }
}

// Read the amount shown on the current page (best-effort) so we can sanity-check it before OTP.
async function amountOnPage(page) {
  try { const t = await page.evaluate(() => document.body.innerText.slice(0, 4000)); const m = t.match(/(?:₹|rs\.?|inr|\$)\s?([\d,]{2,})(?:\.\d+)?/i); return m ? parseInt(m[1].replace(/[^\d]/g, '')) : null } catch { return null }
}

// The whole flow. Returns { ok, status, message }.
//   status: 'paid' | 'denied' | 'no_card' | 'no_cvv' | 'form_not_found' | 'amount_mismatch' | 'otp_failed' | 'submitted_unconfirmed'
export async function payGeneric(page, { amount, amountNum = null, merchant = 'this store', item = '', otpHint = '', onLog = () => {}, dryRun = false } = {}) {
  const log = s => { onLog(s); console.log(`[pay] ${s}`) }
  const dry = dryRun || process.env.JUNIOR_PAY_DRYRUN === '1'

  // DRY-RUN — reach here, detect whether we're at a real card-payment form + read the amount, but NEVER
  // approve / fill / submit. Manvir: "test each app with payment — don't actually pay." Nothing sensitive.
  if (dry) {
    const isCard = await isCardPaymentPage(page)
    const onPage = await amountOnPage(page)
    let url = ''; try { url = new URL(page.url()).hostname } catch {}
    log(`[DRY-RUN] ${merchant}: card-form ${isCard ? 'DETECTED' : 'not found'}, amount on page ₹${onPage ?? '?'}, at ${url}`)
    return { ok: isCard, status: 'dry_run', dryRun: true, isCardPage: isCard, amountOnPage: onPage, message: isCard ? `[dry-run] reached the card payment form for ${amount} — did NOT pay.` : `[dry-run] didn't reach a card form (may need login / UPI / a different step) — did NOT pay.` }
  }

  const { getPaymentProfile } = await import('../tools/keychain.js')
  const card = await getPaymentProfile()
  if (!card?.cardNumber) return { ok: false, status: 'no_card', message: `I don't have a saved card yet — add one and I'll handle payment.` }
  const last4 = String(card.cardNumber).replace(/\s/g, '').slice(-4)

  // ── THE HARD GATE: explicit in-app approval for THIS amount + merchant, with the CVV entered fresh. ──
  const { requestApproval } = await import('../tools/screen/approvalGate.js')
  const { cvvApproval } = await import('./uiBlocks.js')
  log(`requesting your approval to pay ${amount} to ${merchant}`)
  const appr = await requestApproval({
    kind: 'card',
    prompt: `Pay ${amount} to ${merchant}${item ? ` for ${item}` : ''}? Approve with your card CVV (••••${last4}).`,
    waitSec: 240,
    blocks: [cvvApproval(null, { amount, merchant, last4 })],   // masked CVV box + Approve/Deny (posts straight to the approval endpoint)
  })
  if (!appr.approved) return { ok: false, status: 'denied', message: `Okay — I didn't pay.` }
  const cvv = String(appr.value || '').replace(/\D/g, '')
  if (!/^\d{3,4}$/.test(cvv)) return { ok: false, status: 'no_cvv', message: `I need the card's CVV to pay — it wasn't in the approval. Approve again with the CVV.` }

  // ── FILL + PAY ──
  if (!(await isCardPaymentPage(page))) {
    // Maybe a saved-card row that only needs CVV, or the card form is a click away — best-effort reveal.
    try { const { runWebTask } = await import('./webAgent.js'); await runWebTask(`Select "Credit / Debit card" as the payment method and reveal the card form. Do NOT submit.`, { ctx: page.context(), page, keepOpen: true, maxSteps: 5, allow: ['click'] }) } catch {}
  }
  const { didNum, didCvv } = await fillCardEverywhere(page, card, cvv)
  if (!didCvv && !didNum) return { ok: false, status: 'form_not_found', message: `I couldn't find the card form on this page — it may use UPI or a different flow. Want to try UPI?` }
  log(`card filled (••••${last4})${didNum ? '' : ' [saved card — CVV only]'}`)

  // amount sanity-check before committing
  if (amountNum) { const onPage = await amountOnPage(page); if (onPage && Math.abs(onPage - amountNum) > Math.max(2, amountNum * 0.02)) { log(`amount mismatch: page ₹${onPage} vs approved ₹${amountNum} — aborting`); return { ok: false, status: 'amount_mismatch', message: `The amount on the payment page (₹${onPage}) doesn't match what you approved (${amount}). I stopped — didn't pay.` } } }

  let clicked = false
  for (const scope of scopesOf(page)) { if (await clickIn(scope, SEL.payBtn)) { clicked = true; break } }
  if (!clicked) { try { const { addToCart } = await import('./webAgent.js'); void addToCart } catch {}; log('pay button not found by selector — exploring'); try { const { runWebTask } = await import('./webAgent.js'); await runWebTask(`Click the button that submits the payment (e.g. "Pay", "Pay Now", "Make Payment"). Done once it's submitting.`, { ctx: page.context(), page, keepOpen: true, maxSteps: 4, allow: ['click'] }) } catch {} }
  await sleep(4000)

  // ── 3-D SECURE / OTP (authorised by the approval above) ──
  const otpRes = await handlePaymentOtp(page, otpHint || merchant, log)

  // ── VERIFY success ──
  await sleep(2500)
  const done = await paymentConfirmed(page)
  if (done) return { ok: true, status: 'paid', message: `Paid ${amount} to ${merchant} — order confirmed. 🎉` }
  if (otpRes.entered) return { ok: true, status: 'submitted_unconfirmed', message: `Submitted the payment with the OTP — couldn't see a confirmation page, so please check your ${merchant} orders / bank SMS to be sure.` }
  return { ok: false, status: 'otp_failed', message: `Filled the card and submitted, but a bank OTP step didn't complete on its own. The payment page is open — enter the OTP to finish.` }
}

// Read the bank OTP (SMS / WhatsApp / email) and enter it across page/frames. ONLY runs after payGeneric's
// approval — that authorisation is what permits auto-entering the payment OTP.
async function handlePaymentOtp(page, hint, log) {
  // is there an OTP field anywhere?
  let hasOtp = false
  for (const scope of scopesOf(page)) { for (const sel of SEL.otp) { try { if ((await scope.locator(sel).first().count()) && await scope.locator(sel).first().isVisible().catch(() => false)) { hasOtp = true; break } } catch {} } if (hasOtp) break }
  if (!hasOtp) return { entered: false, reason: 'no_otp_field' }
  log('bank OTP step — reading it from your SMS/WhatsApp/email')
  let code = ''
  try { const { waitForOTP } = await import('../tools/otpReader.js'); code = await waitForOTP({ hint, timeoutMs: 90000 }) } catch {}
  if (!code) return { entered: false, reason: 'otp_not_received' }
  for (const scope of scopesOf(page)) {
    if (await fillIn(scope, SEL.otp, String(code).replace(/\D/g, ''))) { await sleep(600); await clickIn(scope, SEL.otpSubmit); log('OTP entered + submitted'); return { entered: true } }
  }
  return { entered: false, reason: 'otp_field_gone' }
}

async function paymentConfirmed(page) {
  try { return await page.evaluate(() => /order (placed|confirmed|successful)|payment (successful|received|confirmed)|thank you for your order|your order has been placed|transaction successful/i.test(document.body.innerText)) } catch { return false }
}

// For status/UI — is a card saved so Junior CAN pay?
export async function canPay() { try { const { hasPaymentProfile } = await import('../tools/keychain.js'); return await hasPaymentProfile() } catch { return false } }
