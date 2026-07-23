/**
 * webPrimitives.js — the BASE layer for driving any website.
 *
 * Layer 1 of the hybrid web stack (Manvir's chosen architecture, 2026-07-05):
 *   1. PRIMITIVES (this file)  — generic, site-agnostic building blocks: search, open result,
 *      settle/classify a media page, login shapes, OTP entry, plan cards, card fill per gateway,
 *      outcome verification, robust clicking. One codebase for every site.
 *   2. SITE HINTS              — ~10 lines per site (selectors + quirks) in the caller.
 *   3. GEMMA + VISION          — the explore loop bridges anything the primitives can't classify.
 *
 * Every function here is defensive: it returns a signal instead of throwing, so callers can fall
 * back to the intelligent path. Nothing in this file ever types an OTP/CVV it wasn't handed, and
 * nothing here clicks a final Pay on its own — money authority stays with the caller's approve gate.
 */

import { getPaymentProfile } from '../tools/keychain.js'

// ── SEARCH ────────────────────────────────────────────────────────────────────
// Search a site either by a direct results-URL template ({q} placeholder — most deterministic)
// or by finding the search box. Returns true if a search was performed.
export async function searchOnSite(page, { searchUrl = null, searchSel = null, query, log = () => {} }) {
  if (searchUrl) {
    const u = searchUrl.replace('{q}', encodeURIComponent(query))
    try {
      await page.goto(u, { waitUntil: 'domcontentloaded', timeout: 20000 })
      await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {})
      await page.waitForTimeout(1200)
      log(`searched via URL: ${u}`)
      return true
    } catch (e) { log(`search URL failed (${e.message}) — trying the box`) }
  }
  const sel = searchSel || 'input[type=search], input[placeholder*="Search" i], input[name*="search" i], input[id*="search" i], [role=searchbox], [contenteditable=true][aria-label*="search" i]'
  let box = page.locator(sel).first()
  if (!(await box.isVisible({ timeout: 2500 }).catch(() => false))) {
    // Search often hides behind a nav item/icon that either reveals a box OR navigates to a search page
    // (e.g. a "Search" left-nav link). Click each candidate, WAIT for navigation/render, then re-scan —
    // the earlier 900ms-no-wait missed sites that route search to its own page. Universal, no hardcoding.
    const triggers = ['[aria-label*="search" i]', 'a[href*="search" i]', 'button[class*="search" i]',
      'button:has([class*="search" i])', 'a:has-text("Search")', 'button:has-text("Search")', 'nav >> text=/^\\s*search\\s*$/i']
    for (const t of triggers) {
      const el = page.locator(t).first()
      if (!(await el.isVisible({ timeout: 500 }).catch(() => false))) continue
      await el.click({ force: true }).catch(() => {})
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {})
      await page.waitForTimeout(1300)
      if (await page.locator(sel).first().isVisible({ timeout: 2000 }).catch(() => false)) break
    }
    box = page.locator(sel).first()
    if (!(await box.isVisible({ timeout: 1500 }).catch(() => false))) { log('no search box found'); return false }
  }
  await box.click().catch(() => {})
  await box.fill(query).catch(() => {})
  await page.keyboard.press('Enter').catch(() => {})
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {})
  await page.waitForTimeout(1500)
  log(`searched via box: "${query}"`)
  return true
}

// ── OPEN THE BEST RESULT ─────────────────────────────────────────────────────
// Click the top result matching the site's result-link pattern. Prefers a result whose label
// (img alt / text / href slug) shares words with the wanted title; falls back to the first.
// Returns { href, label } or null.
export async function openBestResult(page, { resultSel, title = '', log = () => {} }) {
  // ONE evaluate collects all candidates (per-element locator round-trips cost ~30s on heavy DOMs
  // like YouTube's); score in Node; one click.
  const items = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel)].slice(0, 12).map(a => {
      const img = a.querySelector && a.querySelector('img[alt]')
      return {
        href: a.getAttribute('href') || '',
        label: ((img && img.getAttribute('alt')) || (a.innerText || '').trim() || '').replace(/\s+/g, ' ').slice(0, 80),
      }
    }).filter(x => x.href || x.label)
  }, resultSel).catch(() => [])
  if (!items.length) { log('no results matched the pattern'); return null }
  const want = String(title).toLowerCase().split(/\s+/).filter(w => w.length > 2)
  let best = 0, bestScore = -1
  for (let i = 0; i < items.length; i++) {
    const hay = (items[i].label + ' ' + items[i].href).toLowerCase()
    const score = want.length ? want.filter(w => hay.includes(w)).length : 0
    if (score > bestScore) { bestScore = score; best = i }
    if (want.length && score === want.length) break   // perfect match — stop scanning
  }
  // A wanted title with ZERO word overlap in every candidate = the site did NOT return it.
  // Opening "whatever's first" once opened Pathaan for a Jawan request (2026-07-05) — and a
  // wrong title flowing toward the pay chain is how a wrong purchase happens. Honest null.
  if (want.length && bestScore === 0) { log(`no result matches "${title}" — refusing to open a random title`); return null }
  const pick = items[best]
  log(`opening result: ${pick.label || pick.href}`)
  await page.locator(resultSel).nth(best).click({ force: true }).catch(() => {})
  await page.waitForLoadState('domcontentloaded', { timeout: 9000 }).catch(() => {})
  await page.waitForTimeout(1500)
  return pick
}

// ── SETTLE + CLASSIFY A MEDIA PAGE ───────────────────────────────────────────
// After opening a title, the player/paywall renders ASYNC (checking too early was the #1 cause of
// "stuck — no Play button"). Poll until a definitive signal shows: video playing, trailer notice,
// a plans CTA, or a login wall. Fast when the page is fast.
export async function settleMediaPage(page, { budgetMs = 12000, extraPaywallRe = null } = {}) {
  const t0 = Date.now()
  let s = {}
  const payRe = extraPaywallRe ? new RegExp(extraPaywallRe.source, 'i') : null
  while (Date.now() - t0 < budgetMs) {
    s = await page.evaluate(() => {
      const txt = (document.body?.innerText || '').slice(0, 6000)
      const vids = [...document.querySelectorAll('video')].filter(v => !v.paused && !v.ended && v.currentTime > 0.2 && v.readyState >= 2)
      const playing = vids.length > 0
      // maxDur exposes WHAT is playing: title pages autoplay short PROMOS (<5 min) that look like
      // "playing" — a movie goal must not call that success (the Hotstar false-"Kalki is playing" bug).
      const maxDur = Math.max(0, ...vids.map(v => (isFinite(v.duration) ? v.duration : 0)))
      const trailer = /you'?re watching (a |the )?trailer|now playing:?\s*trailer|watching (a |the )?trailer/i.test(txt)
      const viewPlans = [...document.querySelectorAll('a,button,div,span')].some(e => /^\s*(view plans?|subscribe now|get premium|upgrade)\s*$/i.test(e.innerText || ''))
      // Only a BLOCKING wall counts ("Login or sign up to continue"), never a header "Sign in"
      // link — YouTube's header + search box must not read as a login page.
      const strongLogin = /login or sign ?up to continue|login to (watch|continue)|sign in to (watch|continue|buy|rent|subscribe)|continue with email|enter (your )?mobile number to (login|continue)|scan qr code or enter phone/i.test(txt)
      const loginish = strongLogin ? !!document.querySelector('input[type=password], input[type=email], input[type=tel], input[type=text]')
                                   : !!document.querySelector('input[type=password]') && /\b(sign in|log ?in)\b/i.test(txt)
      // A Watch/Play CTA means the page is WAITING for a click to start real playback.
      // Prime phrasings included: "Watch with Prime", "Sign in to watch" (that one doubles as an
      // auth signal — the click leads to login, which the watchCta branch already handles).
      const watchCta = [...document.querySelectorAll('a,button,[role=button]')].some(e => /^\s*(watch now|watch free|watch|play now|play|resume|watch with prime|sign in to watch|watch movie)\s*$/i.test((e.innerText || '').trim().replace(/\s+/g, ' ')))
      return { playing, maxDur, trailer, viewPlans, loginish, watchCta, txt: txt.slice(0, 800) }
    }).catch(() => ({}))
    if (payRe && s.txt && payRe.test(s.txt)) s.viewPlans = true
    if (s.playing || s.trailer || s.viewPlans || s.loginish) break
    await page.waitForTimeout(500)
  }
  return s
}

// Click the page's main Watch/Play CTA (title pages often need one click to enter real playback).
export async function clickWatchCta(page, { log = () => {} } = {}) {
  for (const sel of ['button:has-text("Watch Now")', 'a:has-text("Watch Now")', 'button:has-text("Watch Free")', 'button:has-text("Play Now")', 'a:has-text("Play Now")', 'button:has-text("Watch Movie")', 'a:has-text("Watch Movie")', 'button:has-text("Watch with Prime")', 'a:has-text("Watch with Prime")', 'button:has-text("Sign in to watch")', 'a:has-text("Sign in to watch")', 'button:has-text("Watch")', 'button:has-text("Play")', 'button:has-text("Resume")']) {
    const el = page.locator(sel).first()
    if (await el.isVisible({ timeout: 500 }).catch(() => false)) {
      await el.click({ timeout: 3500, force: true }).catch(() => {})
      log(`pressed "${sel.match(/"([^"]+)"/)[1]}"`)
      await page.waitForTimeout(2500)
      return true
    }
  }
  return false
}

// ── ROBUST CLICK ─────────────────────────────────────────────────────────────
// SPAs re-render between observe and act, so a captured selector goes stale. Selector → label by
// role → label by text → forced. Returns true if any strategy landed.
export async function robustClick(page, el) {
  try { await page.locator(el.selector).first().click({ timeout: 3500 }); return true } catch {}
  const label = (el.label || '').trim()
  if (label.length > 1 && !label.startsWith('(')) {
    for (const mk of [
      () => page.getByRole('link', { name: label, exact: false }).first(),
      () => page.getByRole('button', { name: label, exact: false }).first(),
      () => page.getByText(label, { exact: false }).first(),
    ]) {
      try { await mk().click({ timeout: 2500 }); return true } catch {}
    }
  }
  try { await page.locator(el.selector).first().click({ timeout: 2500, force: true }); return true } catch {}
  return false
}

// ── CONSENT / TERMS CONTROL ──────────────────────────────────────────────────
// "I agree" controls lie about their type (ZEE5's checkbox is <input type=radio>). Find the input
// nearest an agree/terms text, click its label[for] (fires the framework handler), verify checked.
export async function tickConsentControl(page, { log = () => {} } = {}) {
  const target = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input[type=checkbox], input[type=radio]')]
    for (const i of inputs) {
      const scope = i.closest('label')?.innerText || i.parentElement?.innerText || ''
      if (/agree|terms|privacy|proceeding/i.test(scope)) return i.id || null
    }
    return inputs.length === 1 ? (inputs[0].id || null) : null
  }).catch(() => null)
  if (!target) return false
  const inp = page.locator(`[id="${target}"]`).first()
  const isOn = async () => await inp.isChecked().catch(() => false)
  if (await isOn()) return true
  await page.locator(`label[for="${target}"]`).first().click({ force: true, timeout: 2000 }).catch(() => {})
  await page.waitForTimeout(400)
  if (await isOn()) { log('consent ticked (label)'); return true }
  await inp.click({ force: true, timeout: 2000 }).catch(() => {})
  await page.waitForTimeout(400)
  const ok = await isOn()
  if (ok) log('consent ticked (input)')
  return ok
}

// ── OTP ──────────────────────────────────────────────────────────────────────
// Find an OTP entry spot anywhere (any frame): N single-char boxes or one code field.
export async function findOtpSpot(page) {
  for (const fr of page.frames()) {
    const multi = fr.locator('input[maxlength="1"]')
    if ((await multi.count().catch(() => 0)) >= 3) return { fr, kind: 'multi' }
    const single = fr.locator('input[name*=otp i], input[id*=otp i], input[autocomplete=one-time-code], input[placeholder*="otp" i], input[placeholder*="one time" i], input[placeholder*="code" i]').first()
    if (await single.isVisible({ timeout: 200 }).catch(() => false)) return { fr, kind: 'single', el: single }
  }
  return null
}

// Type a code into whatever OTP spot exists. Returns true if entered.
export async function enterOtpAnywhere(page, code, { log = () => {} } = {}) {
  const spot = await findOtpSpot(page)
  if (!spot) return false
  if (spot.kind === 'multi') {
    await spot.fr.locator('input[maxlength="1"]').first().click({ force: true }).catch(() => {})
    await page.keyboard.type(String(code), { delay: 120 })
  } else {
    await spot.el.fill(String(code)).catch(() => {})
  }
  log('otp entered')
  await spot.fr.locator('button:has-text("Verify"), button:has-text("Submit"), button:has-text("Confirm"), button:has-text("Continue"), input[type=submit]').first().click({ timeout: 3000, force: true }).catch(() => {})
  return true
}

// Wait for an OTP field to appear (redirect/iframe can take a while — banks especially), then read
// a FRESH code from Messages and submit it. freshSec small = never types a stale code from a prior
// attempt (that race cost a debugging hour on ZEE5). 'no_otp_field' | 'need_manual' | 'submitted'.
export async function awaitOtpAndSubmit(page, { fieldWaitSec = 60, otpWaitSec = 90, freshSec = 45, hint = '', log = () => {} } = {}) {
  let spot = null
  const tries = Math.ceil(fieldWaitSec / 2)
  for (let i = 0; i < tries && !spot; i++) { spot = await findOtpSpot(page); if (!spot) await page.waitForTimeout(2000) }
  if (!spot) { log('no OTP field appeared'); return 'no_otp_field' }
  log('OTP field found — reading Messages')
  const { waitForOTP } = await import('../tools/otpReader.js')
  const res = await waitForOTP({ waitSec: otpWaitSec, maxAgeSec: freshSec, hint })
  const code = res && (res.code || res)
  if (!code || typeof code !== 'string') { log('OTP not read'); return 'need_manual' }
  await enterOtpAnywhere(page, code, { log })
  return 'submitted'
}

// ── PLAN CARDS (subscriptions) ───────────────────────────────────────────────
// Read visible plan options: a named card with a ₹/₨/$ price and a plan-scope marker. Cards often
// carry NO "month/plan" keyword and TWO prices (strikethrough + offer) — present "Name — offer".
export async function readPlanCards(page) {
  const plans = []
  for (const fr of page.frames()) {
    try {
      const found = await fr.evaluate(() => {
        const out = []
        const nodes = [...document.querySelectorAll('div,li,section,article,label')].filter(e => e.children.length <= 5)
        for (const e of nodes) {
          const t = (e.innerText || '').replace(/\s+/g, ' ').trim()
          if (t.length < 12 || t.length > 120) continue
          if (!/[₹$₨]\s?\d/.test(t) || !/[a-zA-Z]{3,}/.test(t)) continue
          if (/discount|visa card|coupon|apply code|% off|enjoy an additional|save more|best value|most popular/i.test(t)) continue
          if (!/(month|year|mo\b|yr\b|annual|quarter|premium|pack|plan|device|all access|language|live tv|kidz|•)/i.test(t)) continue
          const prices = t.match(/[₹$₨]\s?[\d,]+/g) || []
          const name = t.replace(/[₹$₨].*/, '').replace(/[•]/g, '·').replace(/\s+/g, ' ').trim()
          const price = prices.length ? prices[prices.length - 1].replace(/\s+/g, '') : ''
          out.push(name && price ? `${name} — ${price}` : t)
        }
        return [...new Set(out)].slice(0, 8)
      })
      for (const p of found) if (!plans.includes(p)) plans.push(p)
    } catch {}
  }
  return plans
}

// Select a plan CARD. Sites often have NO real radios (styled divs); the reliable target is the
// smallest element containing the plan NAME + its PRICE (name alone matches page headers — a
// money-path bug), price-match disambiguates similar names. Real Playwright click fires React.
export async function selectPlanCard(page, chosen) {
  const nameKey = String(chosen).replace(/[—–].*/, '').replace(/[₹$₨].*/, '').replace(/[·•]/g, ' ').replace(/\s+/g, ' ').trim()
  const wantPrice = (String(chosen).match(/[₹$₨]\s?[\d,]+/g) || []).pop()?.replace(/[₹$₨,\s]/g, '') || ''
  const ok = await page.evaluate(([nameKey, wantPrice]) => {
    const norm = s => (s || '').toLowerCase().replace(/[·•]/g, ' ').replace(/\s+/g, ' ').trim()
    const words = norm(nameKey).split(' ').filter(w => w.length > 2).slice(0, 4)
    if (!words.length) return false
    const priceRe = wantPrice ? new RegExp('[₹$₨]\\s?' + wantPrice + '(\\D|$)') : null
    const cards = [...document.querySelectorAll('div, li, label, button')].filter(e => /[₹$₨]\s?\d/.test(e.innerText || ''))
    const scored = cards.map(c => {
      const t = norm(c.innerText)
      return { c, score: words.filter(w => t.includes(w)).length, priceMatch: priceRe && priceRe.test(c.innerText || '') ? 1 : 0, len: (c.innerText || '').length }
    }).filter(x => x.score > 0).sort((a, b) => b.priceMatch - a.priceMatch || b.score - a.score || a.len - b.len)
    if (!scored.length) return false
    document.querySelectorAll('[data-junior-pick]').forEach(e => e.removeAttribute('data-junior-pick'))
    scored[0].c.setAttribute('data-junior-pick', '1')
    return true
  }, [nameKey, wantPrice]).catch(() => false)
  if (!ok) return false
  try { await page.locator('[data-junior-pick="1"]').first().click({ timeout: 3000, force: true }); return true } catch {}
  return false
}

// Read the PAYABLE total. Order matters: pages show a strikethrough original price above the offer,
// so "first ₹ on the page" is the WRONG number — the Pay button carries the true amount.
export async function extractPayableTotal(page) {
  for (const fr of page.frames()) {
    try {
      const t = await fr.evaluate(() => {
        const money = /[₹$₨]\s?[\d,]+(\.\d{1,2})?/
        for (const b of [...document.querySelectorAll('button, a[role=button], [role=button], input[type=submit]')]) {
          const s = (b.innerText || b.value || '').replace(/\s+/g, ' ').trim()
          if (/\b(pay|proceed to pay|make payment|confirm & pay|buy now)\b/i.test(s)) { const m = s.match(money); if (m) return m[0].replace(/\s+/g, '') }
        }
        for (const e of [...document.querySelectorAll('*')].filter(x => x.children.length < 3)) {
          const s = (e.innerText || '').replace(/\s+/g, ' ').trim()
          if (s.length < 60 && /(amount payable|total|to pay|payable|grand total|order total|you pay)/i.test(s)) { const m = s.match(money); if (m) return m[0].replace(/\s+/g, '') }
        }
        const any = (document.body.innerText || '').match(money)
        return any ? any[0].replace(/\s+/g, '') : null
      })
      if (t) return t
    } catch {}
  }
  return null
}

// ── CARD FILL (payment gateways) ─────────────────────────────────────────────
// Gateways use predictable field names inside their frames:
//   Juspay  — cc-number / cc-exp / cc-csc          (ZEE5, Swiggy, BookMyShow, …)
//   Razorpay— card_number / card_expiry / card_cvv
//   Stripe  — cardnumber / exp-date / cvc
// Card number+expiry come from the encrypted Keychain vault; the CVV comes from the caller
// (prompted per-pay, NEVER stored). Opens a Credit/Debit tab if the gateway shows method tabs.
// Returns 'no_card' | 'no_fields' | 'paid_clicked'.
const CC_FIELDS = [
  { num: 'input[name="cc-number"], input[autocomplete="cc-number"]', exp: 'input[name="cc-exp"], input[autocomplete="cc-exp"]', csc: 'input[name="cc-csc"]' },
  { num: 'input[name="card_number"], input[id*="card_number"]', exp: 'input[name="card_expiry"], input[id*="card_expiry"]', csc: 'input[name="card_cvv"], input[id*="card_cvv"]' },
  { num: 'input[name="cardnumber"]', exp: 'input[name="exp-date"]', csc: 'input[name="cvc"]' },
  { num: 'input[placeholder*="card number" i]', exp: 'input[placeholder*="MM/YY" i]', csc: 'input[placeholder*="cvv" i], input[placeholder*="cvc" i]' },
]
export async function fillCardOnGateway(page, { cvv, log = () => {} }) {
  const card = await getPaymentProfile()
  if (!card?.cardNumber || !card?.expiry) return 'no_card'
  // open a card tab if the gateway shows method tabs (Playwright text engine — JS clicks don't switch them)
  for (const fr of page.frames()) {
    const tab = fr.getByText(/credit\s*\/?\s*debit card|^card$/i).first()
    if (await tab.isVisible({ timeout: 700 }).catch(() => false)) { await tab.click({ timeout: 3000 }).catch(() => {}); log('card tab open'); break }
  }
  await page.waitForTimeout(2200)
  for (const fr of page.frames()) {
    for (const F of CC_FIELDS) {
      const num = fr.locator(F.num).first()
      if (!(await num.isVisible({ timeout: 400 }).catch(() => false))) continue
      await num.click().catch(() => {})
      await num.pressSequentially(String(card.cardNumber).replace(/[\s-]/g, ''), { delay: 40 }).catch(() => {})
      const exp = fr.locator(F.exp).first()
      await exp.click().catch(() => {})
      await exp.pressSequentially(String(card.expiry).replace(/[^\d/]/g, ''), { delay: 40 }).catch(() => {})
      const csc = fr.locator(F.csc).first()
      await csc.click().catch(() => {})
      await csc.pressSequentially(String(cvv), { delay: 40 }).catch(() => {})
      log(`card filled (…${String(card.cardNumber).slice(-4)})`)
      const pay = fr.locator('button:has-text("Pay")').last()
      if (await pay.isVisible({ timeout: 1500 }).catch(() => false)) { await pay.click({ timeout: 4000, force: true }).catch(() => {}); log('clicked gateway Pay') }
      return 'paid_clicked'
    }
  }
  return 'no_fields'
}

// ── OUTCOME VERIFICATION ─────────────────────────────────────────────────────
// Never claim success without SEEING it. Poll every frame for definitive success/failure text.
// 'success' | 'failed' | 'unknown'.
const DEFAULT_OK = /payment (was )?successful|payment received|successfully subscribed|subscription (is )?(now )?active|thank you for (subscribing|your order)|order (confirmed|placed)|premium (is )?active|booking confirmed/i
const DEFAULT_BAD = /payment (has )?failed|transaction (has )?failed|declined|could ?n[o']t (be )?process|payment unsuccessful|txn failed|order (failed|cancelled)/i
export async function verifyOutcome(page, { successRe = DEFAULT_OK, failRe = DEFAULT_BAD, budgetMs = 100000, log = () => {} } = {}) {
  const t0 = Date.now()
  while (Date.now() - t0 < budgetMs) {
    for (const fr of page.frames()) {
      const t = await fr.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '')
      if (successRe.test(t)) { log('outcome: SUCCESS (on-page)'); return 'success' }
      if (failRe.test(t)) { log('outcome: FAILED (on-page)'); return 'failed' }
    }
    if (/payment[_-]?(success|failed)|status=(success|failure)/i.test(page.url())) return /success/i.test(page.url()) ? 'success' : 'failed'
    await page.waitForTimeout(2500)
  }
  log('outcome: UNKNOWN (budget exhausted)')
  return 'unknown'
}
