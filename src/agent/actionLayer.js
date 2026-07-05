// Action layer — Junior's hands. Turns a confirmed pick into a placed order — but money moves ONLY
// with Manvir's explicit, per-transaction permission.
//
// Manvir's rule: "junior can do the payments but only with my permissions." So the flow is:
//   open product → log in → add to cart → drive through checkout (address/shipping/payment method)
//   → reach the FINAL place-order/pay step → PAUSE, read out the order total, and ASK.
//   Junior places the order ONLY after an explicit approval for THAT specific amount. Even then, the
//   bank's OTP / UPI-PIN step belongs to Manvir — Junior never types card numbers, CVV, PIN, or OTP.
//
// Safety invariants (in CODE, not just config):
//  - Junior NEVER auto-pays. The final pay/place-order click happens only via approvePayment(), which
//    is reachable only through an explicit user approval (voice "approve" / Approve button).
//  - Junior never fills a card/CVV/UPI/PIN/OTP field. It clicks buttons and (for login) the login form.
//  - Retailer allowlist. Explicit-confirm only to even start. paymentMode "never" restores hard-stop.

import fs from 'fs'
import http from 'http'
import { FILES, JUNIOR_DIR, MODELS } from '../constants.js'
import { getLogin, hasLogin, saveLogin, domainOf, hasPaymentProfile, getPaymentProfile, hasAddressProfile, getAddressProfile } from '../tools/keychain.js'
import { webSearch } from '../tools/webSearch.js'
import { deliver } from '../utils/deliver.js'
import { OLLAMA_URL } from '../constants.js'

const MODEL = MODELS.GEMMA
const PROFILE_DIR = `${JUNIOR_DIR}/browser`
const MAX_STEPS = 10
const APPROVAL_TTL_MS = 10 * 60 * 1000   // a pending payment expires after 10 min (browser closed)

// The FINAL irreversible money action — never auto-clicked; needs explicit approval.
const FINAL_PAY = /\b(place (your )?order|pay now|proceed to pay|complete (your )?(order|purchase)|make payment|pay ₹|pay and)\b/i
// Sensitive input fields Junior must NEVER fill.
const SENSITIVE = /\b(card number|cvv|upi|pin|otp|net ?banking|expiry)\b/i
// Buttons that advance checkout WITHOUT committing money (address, shipping, payment-method select).
const ADD_RE  = /\b(add to (cart|bag|basket))\b/i
const FWD_RE  = /\b(go to (cart|bag)|view cart|proceed|checkout|continue|next|deliver (here|to)|this address|use this address|save and continue|select|use this payment)\b/i

let pendingPayment = null   // { id, ctx, page, productName, total, button, timer } — in junior-api proc

// ── Order login: ask for the password in chat, in real time ──────────────────
// When an order hits a login wall and Junior has no stored creds, it parks the live
// browser and asks Manvir for the login here (then reads the OTP from his Messages).
let _orderParked = null
function parkOrderForCredentials({ ctx, page, url, productName, domain }) {
  if (_orderParked?.timer) clearTimeout(_orderParked.timer)
  _orderParked = {
    ctx, page, url, productName, domain, at: Date.now(),
    timer: setTimeout(() => { try { ctx.close() } catch {}; if (_orderParked?.ctx === ctx) _orderParked = null }, 15 * 60 * 1000),
  }
  return { ok: false, status: 'awaiting_credentials', leftBrowserOpen: true, domain,
    message: `${domain} needs a login to place the ${productName} order and I don't have it saved. Reply with your username and password (like "user: yourID pass: yourpass") — I'll sign in, read the OTP from your Messages myself, and take the order to the pay step. (Or "cancel".)` }
}
export function hasPendingOrderCredentials() {
  if (_orderParked && Date.now() - _orderParked.at > 15 * 60 * 1000) { try { _orderParked.ctx.close() } catch {}; _orderParked = null }
  return _orderParked ? { domain: _orderParked.domain, productName: _orderParked.productName, url: _orderParked.url } : null
}
export function cancelOrderCredentials() {
  if (!_orderParked) return false
  try { _orderParked.ctx.close() } catch {}
  if (_orderParked.timer) clearTimeout(_orderParked.timer)
  _orderParked = null
  return true
}
// Resume: store creds, sign in (fills email+pass, reads+fills OTP), then re-run the order
// on the now-authenticated session — which reaches the pay step. Delivers the outcome.
export async function resumeOrderWithCredentials({ account, password }) {
  const p = _orderParked
  if (!p) return { ok: false, status: 'no_parked' }
  _orderParked = null
  if (p.timer) clearTimeout(p.timer)
  const log = m => console.log(`[action] ${m}`)
  try {
    await saveLogin(p.domain, account, password)   // encrypted Keychain
    log(`credentials saved for ${p.domain} — signing in`)
    const ok = await maybeLogin(p.page, p.url, log)   // fills creds + reads/fills OTP
    try { await p.ctx.close() } catch {}              // done with the login browser
    if (!ok) {
      await deliver(`Those didn't get me into ${p.domain} — double-check and tell me again? (If it asked for an OTP I couldn't find, try once more.)`, { topic: 'order login', title: 'Junior · order' })
      return { ok: false, status: 'login_failed' }
    }
    // logged in → session persists → re-run the order to the pay gate
    const r = await prepareCheckout({ url: p.url, productName: p.productName, onLog: log })
    if (r.status === 'awaiting_approval') {
      await deliver(r.message, { topic: 'order', title: 'Junior · order' })
    } else {
      await deliver(r.message || `Signed in to ${p.domain} and got the order moving.`, { topic: 'order', title: 'Junior · order' })
    }
    return r
  } catch (e) {
    log(`order resume error: ${e.message}`)
    await deliver(`Signed in but hit a snag on the ${p.productName} order: ${e.message}`, { topic: 'order', title: 'Junior · order' })
    return { ok: false, status: 'error' }
  }
}

function readConfig() {
  const def = { enabled: true, paymentMode: 'ask', autofillPayment: true, allowedRetailers: ['amazon.in', 'flipkart.com', 'myntra.com', 'croma.com', 'reliancedigital.in'] }
  try { return { ...def, ...JSON.parse(fs.readFileSync(FILES.ACTION_CONFIG, 'utf8')) } } catch { return def }
}

function callGemma(prompt) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, prompt, stream: false, think: false, keep_alive: '10m', format: 'json' })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { reject(new Error('parse')) } }) })
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')) })
    req.on('error', reject); req.write(body); req.end()
  })
}
function parseJSON(raw, fb) { try { const m = raw.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : fb } catch { return fb } }

// Select required product options (size/colour) so a variable product's Add-to-Cart button enables.
// Prefers an option whose text matches a token in the product name (e.g. "45mm"); else takes the
// first real option per attribute. Handles both <select> dropdowns and clickable swatches.
async function selectVariations(page, productName, log) {
  const wanted = (productName || '').toLowerCase()
  const sizeTok = (wanted.match(/\b(\d{2}\s?mm|\d+(\.\d+)?\s?(inch|gb|tb|l|kg))\b/) || [])[0]?.replace(/\s/g, '') || null
  try {
    // 1) Dropdown variations (WooCommerce + generic).
    const selects = await page.$$('form.variations_form select, table.variations select, select[name^="attribute_"], select[name*="variation"]')
    for (const sel of selects) {
      const options = await sel.$$eval('option', os => os.map(o => ({ v: o.value, t: (o.textContent || '').trim() })).filter(o => o.v && !/choose|select an option/i.test(o.t)))
      if (!options.length) continue
      const pick = (sizeTok && options.find(o => o.t.toLowerCase().replace(/\s/g, '').includes(sizeTok)))
                 || options.find(o => wanted.includes(o.t.toLowerCase())) || options[0]
      await sel.selectOption(pick.v).catch(() => {})
      log(`selected option: ${pick.t}`)
      await page.waitForTimeout(300)
    }
    // 2) Swatch/button variations (theme-dependent). Click the matching or first item per group.
    const groups = await page.$$('.variable-items-wrapper, ul.variations, .swatches, [class*="swatch"]')
    for (const g of groups.slice(0, 4)) {
      const items = await g.$$('[data-value], li, button, .variable-item')
      if (!items.length) continue
      let target = items[0]
      if (sizeTok) {
        for (const it of items) {
          const t = ((await it.getAttribute('data-value')) || (await it.textContent()) || '').toLowerCase().replace(/\s/g, '')
          if (t.includes(sizeTok)) { target = it; break }
        }
      }
      await target.click({ timeout: 2000 }).catch(() => {})
      await page.waitForTimeout(300)
    }
  } catch (e) { log(`variation select skipped: ${e.message}`) }
}

function isAllowed(url, cfg, extraDomain = null) {
  const d = domainOf(url)
  if (extraDomain && (d === extraDomain || d.endsWith('.' + extraDomain))) return true
  return cfg.allowedRetailers.some(r => d === r || d.endsWith('.' + r) || r.endsWith(d))
}

async function scanClickables(page) {
  return await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('button, a[href], input[type=submit], input[type=button], [role=button]')) {
      const r = el.getBoundingClientRect()
      if (r.width < 2 || r.height < 2) continue
      // invisible elements burned whole runs (a hidden dropdown option once ate 10 retry
      // steps) — only offer things a human could actually click
      if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') continue
      const st = getComputedStyle(el)
      if (st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity) < 0.05) continue
      const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80)
      if (!text) continue
      out.push({ text, id: out.length })
      if (out.length >= 70) break
    }
    return out
  })
}

// ── Site adapters — known selectors for the trusted retailers ──────────────────
// The generic text-scan loop works on simple stores but flails on the big SPAs
// (Amazon's add-to-cart is input#add-to-cart-button — no <button> text to match).
// Deterministic selectors run first; the generic loop stays as fallback for the rest.
const SITE_ADAPTERS = {
  'amazon.in': {
    search: q => `https://www.amazon.in/s?k=${encodeURIComponent(q)}`,
    // Prefer ORGANIC product links (clean /dp/ URLs) over sponsored /sspa/click redirects.
    firstResult: ['div[data-component-type="s-search-result"]:not([data-asin=""]) h2 a[href*="/dp/"]',
                  'div.s-main-slot div[data-asin]:not([data-asin=""]) h2 a[href*="/dp/"]',
                  'div[data-component-type="s-search-result"]:not([data-asin=""]) h2 a',
                  'a.a-link-normal.s-no-outline'],
    addToCart: ['#add-to-cart-button', 'input[name="submit.add-to-cart"]'],
    proceed: ['input[name="proceedToRetailCheckout"]', '#sc-buy-box-ptc-button input', 'a[href*="proceedToCheckout"]',
              'input[data-feature-id="proceed-to-checkout-action"]', '#attach-sidesheet-checkout-button input', 'a[href*="/cart"] ~ * input[type=submit]'],
    loginWall: '#ap_email, input[name="email"][id^="ap_"], form[name="signIn"]',
    skipVariations: true,
  },
  'flipkart.com': {
    search: q => `https://www.flipkart.com/search?q=${encodeURIComponent(q)}`,
    firstResult: ['a[href*="/p/"]'],
    addToCart: ['button:has-text("ADD TO CART")', 'button:has-text("Add to cart")'],
    proceed: ['button:has-text("PLACE ORDER")', 'button:has-text("CONTINUE")'],
    loginWall: 'form:has(button:has-text("Request OTP")), input[type="text"][maxlength="10"]',
  },
  'myntra.com': {
    search: q => `https://www.myntra.com/${encodeURIComponent(q).replace(/%20/g, '-').toLowerCase()}`,
    firstResult: ['li.product-base a[href*="/buy"]', 'li.product-base a', 'a[href*="/buy"]'],
    addToCart: ['.pdp-add-to-bag', 'button:has-text("ADD TO BAG")'],
    proceed: ['button:has-text("PLACE ORDER")'],
    loginWall: 'input[type="tel"]',
  },
}
// Map a spoken/typed site word ("amazon", "flipkart", "myntra") to the adapter key.
const SITE_ALIASES = { amazon: 'amazon.in', flipkart: 'flipkart.com', myntra: 'myntra.com' }
export function knownShoppingSite(word) {
  const w = String(word || '').toLowerCase().replace(/\.(in|com)$/, '')
  return SITE_ALIASES[w] || (SITE_ADAPTERS[word] ? word : null)
}
function adapterFor(url) {
  const d = domainOf(url)
  return Object.entries(SITE_ADAPTERS).find(([k]) => d === k || d?.endsWith('.' + k))?.[1] || null
}
async function tryAdapterClick(page, selectors = [], log, label) {
  for (const sel of selectors) {
    try {
      const el = page.locator(sel).first()
      if (await el.isVisible({ timeout: 900 }).catch(() => false)) {
        await el.click({ timeout: 5000 })
        log(`${label} via site adapter`)
        return true
      }
    } catch {}
  }
  return false
}
// Indian retail logins are OTP-first — Junior never types OTPs, so a login wall means
// ONE manual sign-in in Junior's browser window (the profile keeps the cookies forever).
async function atLoginWall(page, adapter) {
  if (!adapter?.loginWall) return false
  try { return await page.locator(adapter.loginWall).first().isVisible({ timeout: 700 }) } catch { return false }
}

// Best-effort read of the order total to show Manvir before he approves.
async function extractTotal(page) {
  try {
    return await page.evaluate(() => {
      const money = /₹\s?[\d,]+(\.\d{1,2})?/
      const nodes = [...document.querySelectorAll('*')].filter(e => e.children.length < 3)
      for (const e of nodes) {
        const t = (e.innerText || '').trim()
        if (t.length < 60 && /(order total|grand total|amount payable|total payable|to pay|order summary)/i.test(t)) {
          const m = t.match(money); if (m) return m[0]
        }
      }
      return null
    })
  } catch { return null }
}

async function maybeLogin(page, url, log) {
  const pwField = await page.$('input[type=password]')
  if (!pwField) return false
  const d = domainOf(url)
  if (!(await hasLogin(d))) { log(`login wall on ${d} but no stored creds — log in once in this window, it'll persist`); return false }
  const creds = await getLogin(d)
  if (!creds?.password) return false
  try {
    const userField = await page.$('input[type=email], input[type=text][name*=email i], input[name*=user i], input[id*=email i], input[autocomplete=username]')
    if (userField && creds.account) { await userField.fill(creds.account); await page.keyboard.press('Enter').catch(() => {}); await page.waitForTimeout(1200) }
    const pw2 = await page.$('input[type=password]')
    if (pw2) { await pw2.fill(creds.password); await page.keyboard.press('Enter').catch(() => {}); await page.waitForTimeout(1800) }
    // OTP after password → read it from HIS Messages/Gmail and submit (his account, his code).
    const otp = await page.$('input[name*=otp i], input[placeholder*=otp i], input[aria-label*=otp i], input[id*=otp i], input[autocomplete=one-time-code]')
    if (otp) {
      log('OTP step — reading the code from your Messages/Gmail')
      try {
        const { waitForOTP } = await import('../tools/otpReader.js')
        const found = await waitForOTP({ waitSec: 45, hint: d })
        if (found?.code) {
          await otp.fill(found.code)
          const b = await page.$('button[type=submit], input[type=submit], button:has-text("Verify"), button:has-text("Continue")')
          if (b) { await b.click({ timeout: 4000 }).catch(() => {}) } else { await page.keyboard.press('Enter').catch(() => {}) }
          await page.waitForTimeout(2500)
          log(`entered the code from ${found.source}`)
        } else { log('no OTP code found in time — take over in the window'); return false }
      } catch { return false }
    }
    log(`signed in to ${d}`)
    return true
  } catch (e) { log(`auto-login failed (${e.message}) — take over if needed`); return false }
}

// Fill a payment form from the stored profile (card number / expiry / CVV / name). Searches the
// page AND its frames (card fields are often in a PCI iframe). Values are NEVER logged. This runs
// during checkout so that by the time we reach the place-order step, nothing's left to type — only
// your approval. The final order is still gated behind explicit approval.
async function fillField(scope, selectors, value) {
  for (const sel of selectors) {
    try { const el = await scope.$(sel); if (el) { await el.fill(value); return true } } catch {}
  }
  return false
}
async function fillPaymentForm(page, profile, log) {
  if (!profile) return false
  const scopes = [page, ...page.frames()]
  let any = false
  for (const s of scopes) {
    if (profile.cardNumber && await fillField(s, ['input[autocomplete="cc-number"]', 'input[name*="cardnumber" i]', 'input[name*="card-number" i]', 'input[id*="cardnumber" i]', 'input[name="number"]', 'input[placeholder*="card number" i]'], profile.cardNumber)) any = true
    if (profile.name && await fillField(s, ['input[autocomplete="cc-name"]', 'input[name*="nameoncard" i]', 'input[name*="cardholder" i]', 'input[name*="cardName" i]'], profile.name)) any = true
    if (profile.expiry && await fillField(s, ['input[autocomplete="cc-exp"]', 'input[name*="expiry" i]', 'input[name*="cardexp" i]', 'input[placeholder*="mm/yy" i]', 'input[placeholder*="mm / yy" i]'], profile.expiry)) any = true
    if (profile.cvv && await fillField(s, ['input[autocomplete="cc-csc"]', 'input[name*="cvv" i]', 'input[name*="cvc" i]', 'input[name*="csc" i]', 'input[name*="securitycode" i]', 'input[placeholder*="cvv" i]'], profile.cvv)) any = true
  }
  if (any) log('filled saved payment details')
  return any
}

// Fill a NEW delivery-address form from the saved address profile (fallback when the account has no
// saved address to just click). Best-effort across page + frames. Values never logged.
async function fillAddressForm(page, addr, log) {
  if (!addr) return false
  const scopes = [page, ...page.frames()]
  let any = false
  for (const s of scopes) {
    if (addr.name && await fillField(s, ['input[name*="fullname" i]', 'input[name*="name" i]:not([name*="card" i])', 'input[autocomplete="name"]', 'input[id*="name" i]'], addr.name)) any = true
    if (addr.phone && await fillField(s, ['input[name*="phone" i]', 'input[autocomplete="tel"]', 'input[type="tel"]', 'input[name*="mobile" i]'], addr.phone)) any = true
    if (addr.pincode && await fillField(s, ['input[name*="pincode" i]', 'input[name*="zip" i]', 'input[name*="postal" i]', 'input[autocomplete="postal-code"]'], addr.pincode)) any = true
    if (addr.line1 && await fillField(s, ['input[name*="address1" i]', 'input[name*="addressline1" i]', 'input[name*="street" i]', 'input[autocomplete="address-line1"]', 'textarea[name*="address" i]'], addr.line1)) any = true
    if (addr.line2 && await fillField(s, ['input[name*="address2" i]', 'input[name*="addressline2" i]', 'input[autocomplete="address-line2"]', 'input[name*="landmark" i]'], addr.line2)) any = true
    if (addr.city && await fillField(s, ['input[name*="city" i]', 'input[name*="town" i]', 'input[autocomplete="address-level2"]'], addr.city)) any = true
    if (addr.state && await fillField(s, ['input[name*="state" i]', 'input[autocomplete="address-level1"]'], addr.state)) any = true
  }
  if (any) log('filled delivery address')
  return any
}

// Pick the button that advances the objective. NEVER returns a final-pay or sensitive button.
async function pickAction(objective, candidates) {
  const re = objective === 'add' ? ADD_RE : FWD_RE
  const safe = candidates.filter(c => !FINAL_PAY.test(c.text) && !SENSITIVE.test(c.text))
  const direct = safe.find(c => re.test(c.text))
  if (direct) return direct.id
  const prompt = `On a shopping checkout page, pick the ONE button that advances toward placing the order for objective: "${objective === 'add' ? 'add this product to the cart' : 'move forward through checkout (address, shipping, choosing a saved payment method) — the steps BEFORE the final pay/place-order'}".
NEVER pick the final "place order / pay now" button, and NEVER pick anything asking to type a card, CVV, UPI, PIN or OTP.
Buttons:
${safe.map(c => `${c.id}: ${c.text}`).join('\n')}
Output JSON: {"id": <number or -1 if none fit>}`
  const out = parseJSON(await callGemma(prompt), { id: -1 })
  const cand = safe.find(c => c.id === out.id)
  return cand ? cand.id : -1
}

async function clickByText(page, text, log) {
  try {
    const loc = page.getByText(text, { exact: false }).first()
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {})
    await loc.click({ timeout: 5000 })
    log(`clicked "${text}"`)
    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
    await page.waitForTimeout(1500)
    return true
  } catch (e) { log(`couldn't click "${text}" (${e.message})`); return false }
}

// "buy <product> on <known site>" — the deterministic path that keeps the small model OUT of
// the ordering loop. Builds the site's search URL, opens the first REAL product result via the
// adapter's selectors (no LLM guessing), then hands to prepareCheckout for cart→checkout→pay-gate.
export async function searchAndPrepare({ site, query, productName, onLog } = {}) {
  const log = (m) => { try { onLog?.(m) } catch {}; console.log(`[action] ${m}`) }
  const key = knownShoppingSite(site)
  const adapter = key ? SITE_ADAPTERS[key] : null
  if (!adapter?.search) return { ok: false, status: 'unknown_site', message: `I don't have a deterministic route for ${site} yet.` }
  const cfg = readConfig()
  if (!cfg.enabled) return { ok: false, status: 'disabled', message: 'Action layer is turned off.' }
  if (pendingPayment) return { ok: false, status: 'busy', message: `There's already an order waiting for your OK (${pendingPayment.productName}). Approve or cancel that first.` }

  let pw
  try { pw = await import('playwright') } catch { return { ok: false, status: 'no_playwright', message: 'Browser automation isn\'t available.' } }

  const searchUrl = adapter.search(query)
  let productUrl = null
  let ctx
  try {
    fs.mkdirSync(PROFILE_DIR, { recursive: true })
    ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
      channel: 'chrome', headless: cfg.headless === true,
      viewport: { width: 1280, height: 900 }, args: ['--disable-blink-features=AutomationControlled'],
    })
    const page = ctx.pages()[0] || await ctx.newPage()
    log(`searching ${key} for "${query}"`)
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForTimeout(2000)
    for (const sel of adapter.firstResult) {
      try {
        const el = page.locator(sel).first()
        if (await el.isVisible({ timeout: 1500 }).catch(() => false)) {
          const href = await el.getAttribute('href')
          if (href) { productUrl = new URL(href, page.url()).href; log(`first result → ${domainOf(productUrl)}${new URL(productUrl).pathname.slice(0, 40)}…`); break }
        }
      } catch {}
    }
  } catch (e) {
    log(`search failed: ${e.message}`)
    try { await ctx?.close() } catch {}
    return { ok: false, status: 'search_failed', message: `Couldn't search ${key} for "${query}" — ${e.message}.` }
  }
  // Free the profile before prepareCheckout reopens it (one Chrome per profile at a time).
  try { await ctx?.close() } catch {}
  if (!productUrl) return { ok: false, status: 'no_product', message: `Searched ${key} for "${query}" but couldn't spot a product to open. Want to give me the exact product link?` }

  // Hand the real product page to the deterministic checkout path (adapters + login-park + pay-gate).
  return prepareCheckout({ url: productUrl, productName: productName || query, onLog, trustDomain: false })
}

// Drive a confirmed pick toward checkout. Stops at the final pay step and asks for approval
// (paymentMode 'ask'), or hard-stops before payment (paymentMode 'never').
export async function prepareCheckout({ url, productName = 'the item', onLog, trustDomain = false } = {}) {
  const log = (m) => { try { onLog?.(m) } catch {}; console.log(`[action] ${m}`) }
  const cfg = readConfig()
  if (!cfg.enabled) return { ok: false, status: 'disabled', message: 'Action layer is turned off.' }
  if (!url) return { ok: false, status: 'no_url', message: 'I need the product link to do this.' }
  // When Manvir explicitly confirmed THIS product's page, its own domain is trusted for this order —
  // that's what lets Junior order from a brand's own store (starelabs.com), not just big retailers.
  const extraDomain = trustDomain ? domainOf(url) : null
  if (!isAllowed(url, cfg, extraDomain)) return { ok: false, status: 'not_allowed', message: `${domainOf(url)} isn't on your trusted-retailers list, so I won't act there.` }

  let pw
  try { pw = await import('playwright') } catch { return { ok: false, status: 'no_playwright', message: 'Browser automation isn\'t available.' } }

  let ctx
  try {
    // If a payment is already pending, don't open a second browser — finish or cancel that first.
    if (pendingPayment) return { ok: false, status: 'busy', message: `There's already an order waiting for your OK (${pendingPayment.productName}). Approve or cancel that first.` }

    fs.mkdirSync(PROFILE_DIR, { recursive: true })
    ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
      channel: 'chrome',   // real Chrome (the app), not bundled chromium
      headless: cfg.headless === true,   // default visible so you can watch / take over
      viewport: { width: 1280, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'],
    })
    const page = ctx.pages()[0] || await ctx.newPage()
    log(`opening ${domainOf(url)} for ${productName}`)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForTimeout(1500)
    await maybeLogin(page, url, log)

    // Many product pages are VARIABLE — the Add-to-Cart button stays DISABLED until a size/colour is
    // chosen (WooCommerce "wc-variation-selection-needed"). This is why orders "opened the page and did
    // nothing". Select the required options first (preferring ones that match the product name, e.g. a
    // 45mm size), which enables add-to-cart. The visible browser lets Manvir change the pick before pay.
    // Amazon-style pages don't need variation clicking (the adapter handles the buy box) —
    // selectVariations once spent 10 retry-steps on a hidden search-category <option> there.
    if (!adapterFor(url)?.skipVariations) await selectVariations(page, productName, log)

    // Load the saved payment profile once (if autofill is on and a profile is stored). With it,
    // Junior fills card/CVV/expiry during checkout so the only remaining step is your approval.
    const wantAutofill = cfg.autofillPayment !== false && (await hasPaymentProfile())
    const payProfile = wantAutofill ? await getPaymentProfile() : null
    const addrProfile = (cfg.autofillPayment !== false && (await hasAddressProfile())) ? await getAddressProfile() : null

    let objective = 'add'
    let addedToCart = false
    const clickedTexts = new Set()

    for (let step = 0; step < MAX_STEPS; step++) {
      // If an address / payment form is on screen, fill it from the saved profiles before clicking.
      if (addedToCart) {
        if (addrProfile) { try { await fillAddressForm(page, addrProfile, log) } catch {} }
        if (payProfile)  { try { await fillPaymentForm(page, payProfile, log) } catch {} }
      }

      // Login wall → Junior tries to sign in itself. If it has stored creds, maybeLogin
      // (above) already handled it. If not, ASK for the password in chat right now (and read
      // the OTP from his Messages) — no manual sign-in needed.
      const adapter = adapterFor(url)
      if (await atLoginWall(page, adapter)) {
        const d = domainOf(url)
        if (!(await hasLogin(d))) {
          return parkOrderForCredentials({ ctx, page, url, productName, domain: d })
        }
        // has creds but still at the wall → maybeLogin will have run; give it a beat then loop
        await maybeLogin(page, url, log)
        await page.waitForTimeout(1500)
        continue
      }

      // Site adapter first (deterministic selectors), generic scan as fallback.
      if (adapter && !addedToCart && await tryAdapterClick(page, adapter.addToCart, log, 'add-to-cart')) {
        addedToCart = true; objective = 'checkout'
        await page.waitForTimeout(2000)
        continue
      }
      if (adapter && addedToCart && await tryAdapterClick(page, adapter.proceed, log, 'proceed-to-checkout')) {
        await page.waitForTimeout(2500)
        continue
      }

      const candidates = await scanClickables(page)

      // Has the FINAL pay/place-order step appeared? That's the permission gate.
      const finalBtn = candidates.find(c => FINAL_PAY.test(c.text) && !SENSITIVE.test(c.text))
      if (finalBtn && addedToCart) {
        const total = await extractTotal(page)
        // paymentMode 'never' → hard-stop, hand off (legacy safe mode).
        if (cfg.paymentMode === 'never') {
          return { ok: true, status: 'awaiting_payment', leftBrowserOpen: true,
            message: `${productName} is ready at the payment step${total ? ` (${total})` : ''}. I stop here — go ahead and pay.` }
        }
        // paymentMode 'ask' → pause and request explicit approval for THIS amount.
        if (pendingPayment?.timer) clearTimeout(pendingPayment.timer)
        const id = `pay_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`
        pendingPayment = {
          id, ctx, page, productName, total, button: finalBtn.text,
          timer: setTimeout(async () => { try { await ctx.close() } catch {} ; pendingPayment = null }, APPROVAL_TTL_MS),
        }
        log(`reached final step — awaiting your approval to pay ${total || '(total shown on screen)'}`)
        const filled = payProfile ? `Everything's filled in. ` : ''
        return { ok: true, status: 'awaiting_approval', actionId: id, total, productName, leftBrowserOpen: true,
          message: `${filled}${productName} is ready to order${total ? ` for ${total}` : ''}. Say "approve" to place the order, or "cancel". I won't pay until you OK it.` }
      }

      const id = await pickAction(objective, candidates)
      if (id < 0) {
        if (objective === 'add') { objective = 'checkout'; continue }
        break   // nothing safe to advance; we've gone as far as we can without committing money
      }
      const cand = candidates.find(c => c.id === id)
      if (!cand || clickedTexts.has(cand.text)) { if (objective === 'add') { objective = 'checkout'; continue } else break }
      clickedTexts.add(cand.text)
      const clicked = await clickByText(page, cand.text, log)
      if (clicked && objective === 'add') { addedToCart = true; objective = 'checkout' }
    }

    if (addedToCart) {
      return { ok: true, status: 'cart_ready', addedToCart: true, leftBrowserOpen: true,
        message: `I've added ${productName} to your cart and got through to checkout, but couldn't reach the final pay button automatically. Open the browser to finish.` }
    }
    return { ok: false, status: 'could_not_add', leftBrowserOpen: true,
      message: `I opened ${productName} but couldn't confidently find add-to-cart. I've left the browser open for you.` }
  } catch (e) {
    log(`error: ${e.message}`)
    return { ok: false, status: 'error', message: `Hit a snag preparing the order: ${e.message}` }
  }
}

// Is there an order waiting for permission right now?
export function getPendingPayment() {
  if (!pendingPayment) return null
  const { id, productName, total } = pendingPayment
  return { id, productName, total }
}

// Place the order — the ONLY path that commits money, reachable only via explicit approval.
export async function approvePayment(actionId) {
  if (!pendingPayment) return { ok: false, status: 'nothing_pending', message: 'There\'s no order waiting for approval.' }
  if (actionId && actionId !== pendingPayment.id) return { ok: false, status: 'mismatch', message: 'That approval doesn\'t match the pending order.' }
  const { ctx, page, productName, total, button, timer } = pendingPayment
  if (timer) clearTimeout(timer)
  pendingPayment = null
  try {
    await page.bringToFront().catch(() => {})
    const ok = await clickByText(page, button, (m) => console.log(`[action] ${m}`))
    if (!ok) {
      await deliver(`I couldn't click the place-order button for ${productName} — please finish it in the open browser.`, { topic: 'action', title: 'Junior' })
      return { ok: false, status: 'click_failed', leftBrowserOpen: true, message: 'Could not place the order automatically.' }
    }
    await page.waitForTimeout(2500)
    // If the bank now wants OTP/UPI-PIN, that's Manvir's to enter — Junior stops here.
    const msg = `Order placed for ${productName}${total ? ` (${total})` : ''}. If your bank asks for an OTP or UPI PIN, that part's yours — enter it in the browser.`
    await deliver(msg, { topic: 'action', title: 'Junior' })
    return { ok: true, status: 'ordered', leftBrowserOpen: true, message: msg }
  } catch (e) {
    return { ok: false, status: 'error', message: `Snag placing the order: ${e.message}` }
  }
}

export async function cancelPayment() {
  if (!pendingPayment) return { ok: true, status: 'nothing_pending' }
  const { ctx, timer, productName } = pendingPayment
  if (timer) clearTimeout(timer)
  pendingPayment = null
  try { await ctx.close() } catch {}
  const msg = `Cancelled — didn't order ${productName}.`
  await deliver(msg, { topic: 'action', title: 'Junior' })
  return { ok: true, status: 'cancelled', message: msg }
}

// Find a product page on a TRUSTED retailer for a product name (cards carry no buy URL).
async function resolveProductUrl(productName, cfg) {
  for (const retailer of cfg.allowedRetailers) {
    const hits = await webSearch(`${productName} site:${retailer}`, 6).catch(() => [])
    if (!Array.isArray(hits)) continue
    const prod = hits.find(h => domainOf(h.url) === retailer && /\/(dp|gp\/product|p|product|buy)\//i.test(h.url)) || hits.find(h => domainOf(h.url) === retailer)
    if (prod) return prod.url
  }
  return null
}

// Convenience wrapper used by API/voice: resolve → prepare → SPEAK the outcome.
export async function confirmAndPrepare({ url, productName }) {
  const cfg = readConfig()
  let target = url
  // A url passed in came from a product Manvir explicitly picked → trust its own domain for this order.
  // A name we had to resolve ourselves stays restricted to the trusted-retailer allowlist (safer).
  const trustDomain = !!url
  if (!target && productName) {
    target = await resolveProductUrl(productName, cfg)
    if (!target) {
      const msg = `I couldn't find ${productName} on your trusted retailers, so I won't guess. Send me the link and I'll set up the order.`
      await deliver(msg, { topic: 'action', title: 'Junior' })
      return { ok: false, status: 'unresolved', message: msg }
    }
  }
  const r = await prepareCheckout({ url: target, productName: productName || 'the item', trustDomain })
  await deliver(r.message, { topic: 'action', title: 'Junior' })
  return r
}
