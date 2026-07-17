// ground — the observe→act→cache primitive that makes a SMALL local model reliable on the web.
//
// The problem it fixes (Manvir's push, 2026-07-14): our old loop asked gemma to do TWO hard things at once
// every step — decide WHAT to do AND pick WHICH element — against a flat text list, with a broad allow-list.
// Small models wander at that ("click Submit" became "re-fill a field"). Every reliable web-agent framework
// (Stagehand, WebVoyager, browser-use) fixes it the same way: SEPARATE grounding from decision.
//
//   The PLANNER already decided WHAT ("click Submit order"). So per step we only need to GROUND it:
//     observe(instruction) → exactly ONE element {role,name} + a value   (a constrained call; it CANNOT
//                                                                          re-fill a field when asked to
//                                                                          find a click target)
//     act(grounded)        → execute deterministically via Playwright getByRole / locator
//     cache[uiSig][instr]  → replay with ZERO llm next time; re-observe only when the selector misses
//                            (this IS the hybrid: deterministic on known UIs, gemma only on new/changed ones)

import { MODELS, OLLAMA_URL } from '../constants.js'
import http from 'http'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'

const CACHE_FILE = path.join(homedir(), '.junior', 'ground_cache.json')
const SENSITIVE = /password|passcode|cvv|cvc|card ?number|security code|\bpin\b|\botp\b|one.?time/i

function gemmaJSON(prompt, numPredict = 120) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m', format: 'json', options: { temperature: 0, num_predict: numPredict } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(20000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const VISION_ON = process.env.JUNIOR_VISION !== '0'   // Set-of-Mark vision escalation (default on)

// gemma MULTIMODAL — same proven ollama path as webPilot: prompt + a base64 image. E4B is multimodal, and
// gemma is already shown to read screens accurately; we give it the exact list of letters as text too.
function gemmaVisionJSON(prompt, b64, numPredict = 120) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, images: [b64], stream: false, think: false, keep_alive: '10m', options: { temperature: 0, num_predict: numPredict } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(55000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
}
const stripThought = s => String(s).replace(/<\|?channel\|?>thought[\s\S]*?<\/?channel\|?>/gi, '').replace(/```json|```/g, '').trim()

// SET-OF-MARK: overlay a LETTER-labelled box on every in-viewport control, screenshot it, and let gemma pick
// the letter. Visual grounding beats a text list when controls read similarly in words but sit in clearly
// different places (a cart icon top-right vs an "Add to cart" button in a row). Letters, not numbers
// (numbers hallucinate — WebVoyager/Set-of-Mark finding). Returns { b64, marks:[{letter, el}] }.
async function markAndShoot(page, els) {
  const map = await page.evaluate(() => {
    document.getElementById('__jmark__')?.remove()
    const layer = document.createElement('div'); layer.id = '__jmark__'
    layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none'
    document.body.appendChild(layer)
    const letters = []; for (let c = 65; c <= 90; c++) letters.push(String.fromCharCode(c)); for (let c = 97; c <= 122; c++) letters.push(String.fromCharCode(c))
    const vw = window.innerWidth, vh = window.innerHeight
    const cand = [...document.querySelectorAll('[data-gidx]')].map(el => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.height > 0 && r.top < vh && r.bottom > 0 && r.left < vw && r.right > 0)
      .sort((a, b) => (a.r.top - b.r.top) || (a.r.left - b.r.left)).slice(0, letters.length)
    const out = []
    cand.forEach(({ el, r }, idx) => {
      const L = letters[idx]
      const box = document.createElement('div')
      box.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border:2px solid #ff1e1e;box-sizing:border-box`
      const lab = document.createElement('div')
      lab.textContent = L
      lab.style.cssText = `position:fixed;left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top - 14)}px;background:#ff1e1e;color:#fff;font:bold 12px monospace;padding:0 3px;line-height:14px`
      layer.appendChild(box); layer.appendChild(lab)
      out.push({ letter: L, gidx: el.getAttribute('data-gidx') })
    })
    return out
  }).catch(() => [])
  const shot = path.join(homedir(), '.junior', `mark_${process.pid}.jpg`)
  let b64 = ''
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 65 }).catch(() => null)
    if (buf) { fs.writeFileSync(shot, buf); try { execSync(`sips -Z 1200 "${shot}"`, { timeout: 8000, stdio: 'ignore' }) } catch {} ; b64 = fs.readFileSync(shot).toString('base64') }
  } catch {} finally { try { fs.unlinkSync(shot) } catch {} }
  await page.evaluate(() => document.getElementById('__jmark__')?.remove()).catch(() => {})
  const marks = map.map(m => ({ letter: m.letter, el: els.find(e => String(e.i) === m.gidx) })).filter(m => m.el)
  return { b64, marks }
}

// VISION grounding — the Set-of-Mark escalation when the text list can't ground the step confidently.
async function observeVision(instruction, page, els, secrets) {
  const { b64, marks } = await markAndShoot(page, els)
  if (!b64 || !marks.length) return { i: -1 }
  const legend = marks.map(m => `${m.letter} = [${m.el.field ? 'input' : m.el.role}] "${m.el.name || '(icon)'}"`).join('\n')
  const phLine = secrets ? `If typing a credential, use the EXACT token as the value: ${Object.keys(secrets).join(', ')}.\n` : ''
  const prompt = `This screenshot has each clickable/typable element outlined with a red box and a LETTER.
INSTRUCTION: "${instruction}"
Letters on screen:
${legend}
${phLine}Pick the LETTER of the element the instruction acts on (use what you SEE — position and icon, not just the words). For "the first result/product/article", pick the first prominent CONTENT item in the main area (a product image/title or a story headline), NOT a top-nav category, menu, or "skip to content" link. If it types text, give the value; if it clicks, value "". If nothing matches, letter "".
Reply JSON ONLY: {"letter":"X","value":"<text or empty>"}`
  const raw = stripThought(await gemmaVisionJSON(prompt, b64, 120))
  try {
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
    const L = String(j.letter || '').trim()
    const m = marks.find(x => x.letter === L)
    if (m) return { el: m.el, value: String(j.value ?? ''), via: 'vision' }
  } catch {}
  return { i: -1 }
}

// ── perception: every interactive control with its ACCESSIBLE NAME + role (the Stagehand/AX approach) ──
// Opacity-independent, aria-labelledby resolved via textContent, a stable data-gidx stamped for this pass.
// Runs per-frame (see collectInteractive) so payment-gateway iframe fields are captured too.
const COLLECT_FN = () => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const nameOf = (el) => {
      let n = el.getAttribute('aria-label') || ''
      if (!n) { const lb = el.getAttribute('aria-labelledby'); if (lb) n = lb.split(/\s+/).map(id => { const r = document.getElementById(id); return r ? (r.textContent || '') : '' }).join(' ') }
      if (!n) n = el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || ''
      return clean(n).slice(0, 60)
    }
    const roleOf = (el) => {
      const r = el.getAttribute('role'); if (r) return r
      const t = el.tagName
      if (t === 'A') return 'link'; if (t === 'BUTTON') return 'button'; if (t === 'SELECT') return 'combobox'; if (t === 'TEXTAREA') return 'textbox'
      if (t === 'INPUT') { const ty = (el.type || 'text').toLowerCase(); if (['submit', 'button', 'image', 'reset'].includes(ty)) return 'button'; if (ty === 'checkbox') return 'checkbox'; if (ty === 'radio') return 'radio'; return 'textbox' }
      return 'generic'
    }
    const out = []; let i = 0
    const vw = window.innerWidth * window.innerHeight
    // Real controls, PLUS every <a> (not just a[href]) — a label-less icon link like a cart is an <a> with no
    // href, invisible to an a[href] selector — and [data-test]/[role] hooks. Kept tight to avoid flooding.
    const sel = 'a,button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=combobox],[role=textbox],[onclick]'
    for (const el of document.querySelectorAll(sel)) {
      const s = getComputedStyle(el)
      if (s.display === 'none' || s.visibility === 'hidden' || el.getAttribute('aria-hidden') === 'true' || el.disabled) continue
      const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) continue
      if (r.width * r.height > vw * 0.9) continue   // skip page-sized wrappers
      // skip a NON-control wrapper that merely contains a real control (keep the innermost actionable thing);
      // never skip a real control (<a>/<button>/…) just because it holds an icon/badge.
      const strong = /^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || ['button', 'link'].includes(el.getAttribute('role'))
      if (!strong && el.querySelector('a,button,input,select,textarea,[role=button],[role=link]')) continue
      const role = roleOf(el); let name = nameOf(el)
      const field = ['textbox', 'combobox', 'searchbox'].includes(role)
      // A STABLE selector (data-test / id) — for icon-only controls it's the reliable replay handle, and it
      // also feeds a fallback NAME so gemma can still refer to a label-less cart/hamburger/close button.
      const dt = el.getAttribute('data-test') || el.getAttribute('data-testid') || el.getAttribute('data-qa') || ''
      let sel = ''
      if (dt) sel = `[${el.hasAttribute('data-test') ? 'data-test' : el.hasAttribute('data-testid') ? 'data-testid' : 'data-qa'}="${dt}"]`
      else if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) sel = '#' + CSS.escape(el.id)
      // Icon-only / badge-only control (name empty or junk like "1"): derive a REFERABLE name from stable
      // attributes so a label-less cart/menu/close button can still be named.
      const junkName = !name || name.length <= 2 || /^[\d\s.,]+$/.test(name)
      if (junkName) {
        const svgT = el.querySelector('svg title, title'); const img = el.querySelector('img')
        let hint = (svgT && svgT.textContent) || (img && img.getAttribute('alt')) || el.getAttribute('title') || dt || el.id || ''
        if (!hint) { const href = el.getAttribute('href') || ''; const m = href.match(/\/([a-z0-9_-]{2,})(?:\.[a-z]+)?(?:$|[?#])/i); if (m && !/^https?/i.test(m[1])) hint = m[1] }
        const derived = clean(String(hint).replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2'))
        if (derived) name = derived
      }
      if (!name && !field) continue
      const type = (el.getAttribute('type') || '').toLowerCase()
      const sensName = (el.getAttribute('name') || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.id || '').toLowerCase()
      const sens = type === 'password' || /passw|passcode|cvv|cvc|security code|\botp\b|one.?time/.test(sensName)
      // Region (nav/header/main/footer/aside) + ad flag — so "pick a result/product/article" can ground on
      // real CONTENT and ignore chrome + sponsored links (the #1 real-world grounding trap).
      let region = 'other'
      for (let n = el, d = 0; n && d < 8; n = n.parentElement, d++) {
        const t = n.tagName, ro = n.getAttribute && n.getAttribute('role')
        if (t === 'NAV' || ro === 'navigation') { region = 'nav'; break }
        if (t === 'HEADER' || ro === 'banner') { region = 'header'; break }
        if (t === 'FOOTER' || ro === 'contentinfo') { region = 'footer'; break }
        if (t === 'ASIDE' || ro === 'complementary') { region = 'aside'; break }
        if (t === 'MAIN' || ro === 'main' || t === 'ARTICLE') { region = 'main'; break }
      }
      const href = el.getAttribute && el.getAttribute('href') || ''
      const ad = /\/y\.js|ad_domain=|\/aclk|doubleclick|\/sponsored|adservice/i.test(href) || /\bsponsored\b|\bad\b\s*·|advertisement/i.test(name)
      el.setAttribute('data-gidx', String(i))
      out.push({ i, role, name, field, type, sel, tag: el.tagName.toLowerCase(), region, ad, value: sens ? (el.value ? '••••' : '') : clean(el.value || '').slice(0, 30), sens })
      i++; if (i >= 400) break
    }
    return out
}

// Collect across the MAIN document AND every child frame — payment gateways (Stripe/Razorpay/CCAvenue) render
// card fields in cross-origin iframes that Playwright can still read/act on. Ad/tracker frames are skipped;
// each element carries its frame index so act() targets the right document. For the main frame data-gidx == i,
// so the Set-of-Mark screenshot still lines up.
async function collectInteractive(page) {
  const SKIP_FRAME = /doubleclick|googlesyndication|google-analytics|googletagmanager|\/ads?[\/_.]|adservice|scorecardresearch|hotjar|facebook\.com\/(plugins|tr)|\/analytics/i
  const frames = page.frames()
  const all = []; let gi = 0
  for (let fi = 0; fi < frames.length && gi < 500; fi++) {
    if (fi > 0 && SKIP_FRAME.test(frames[fi].url() || '')) continue
    let els = []
    try { els = await frames[fi].evaluate(COLLECT_FN) } catch {}
    const cap = fi === 0 ? els.length : 40   // never let a child frame flood the list
    for (let k = 0; k < els.length && k < cap && gi < 500; k++) { all.push({ ...els[k], i: gi, gidx: els[k].i, frame: fi }); gi++ }
  }
  return all
}

// Resolve a Playwright locator for an element in whichever frame it lives (default main frame).
const elLoc = (page, el) => page.frames()[el.frame || 0].locator(`[data-gidx="${el.gidx != null ? el.gidx : el.i}"]`).first()

// PASS a Cloudflare "verify you are human" (Turnstile) interstitial. The interactive widget clears when a
// REAL cursor moves to the checkbox and clicks it (Cloudflare watches for humanlike pointer motion). We move
// the mouse in steps to the checkbox in the Turnstile iframe and click, then wait for the challenge to clear.
// (Non-interactive/hard challenges can still fail — Cloudflare fingerprints the browser — reported honestly.)
async function passCloudflare(page) {
  const CF = /just a moment|verify you are human|checking (if )?the|needs to review the security|attention required|cf-chl|please (wait|stand by)|www\.cloudflare\.com\/\?/i
  const bodyTxt = await page.evaluate(() => (document.body?.innerText || '').slice(0, 300)).catch(() => '')
  const cfFrame = page.locator('iframe[src*="challenges.cloudflare.com"], iframe[title*="Widget containing" i], iframe[title*="human" i], iframe[title*="Cloudflare" i]').first()
  const hasFrame = await cfFrame.count().catch(() => 0)
  if (!CF.test(bodyTxt) && !CF.test(page.url()) && !hasFrame) return false
  try {
    const box = hasFrame ? await cfFrame.boundingBox().catch(() => null) : null
    if (box) {
      const tx = box.x + Math.min(32, box.width / 2), ty = box.y + box.height / 2
      await page.mouse.move(box.x + box.width, box.y - 40, { steps: 10 }).catch(() => {})   // approach like a hand
      await sleep(350)
      await page.mouse.move(tx, ty, { steps: 22 }).catch(() => {})
      await sleep(500)
      await page.mouse.click(tx, ty).catch(() => {})
    }
    for (let i = 0; i < 8; i++) {   // wait up to ~12s for it to clear
      await sleep(1500)
      const t = await page.evaluate(() => (document.body?.innerText || '').slice(0, 200)).catch(() => '')
      if (!CF.test(t) && !(await cfFrame.count().catch(() => 0)) && !CF.test(page.url())) return true
    }
  } catch {}
  return false
}

// CLEAR BLOCKERS — dismiss a cookie/consent/newsletter overlay that covers the page. A universal real-world
// wall: the real controls sit UNDER a modal, so every step fails until it's gone. General: find a large
// high-z-index fixed/modal element and click its accept/agree/close control. Prefers ACCEPT (keeps the site
// working) then close; conservative (only fires on a genuinely large overlay) so it no-ops on normal pages.
async function clearBlockers(page) {
  // Consent modals are usually rendered in an IFRAME (Sourcepoint/OneTrust/Quantcast/etc. CMPs) with wildly
  // varied button text. Two CMP-agnostic passes across EVERY frame: (1) a bounded list of KNOWN CMP accept
  // selectors (how Consent-O-Matic works — covers the big platforms), (2) an accept button by accessible name.
  const CMP = ['#onetrust-accept-btn-handler', '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', '#CybotCookiebotDialogBodyButtonAccept', '#didomi-notice-agree-button', '#truste-consent-button', '.osano-cm-accept-all', '.qc-cmp2-summary-buttons button[mode="primary"]', '.sp_choice_type_11', 'button[title="Accept all" i]', 'button[aria-label="Accept all" i]', '[data-testid="accept-all"]', '[data-testid="cookie-accept-all"]', 'button[id*="accept" i]', 'button[class*="accept" i]']
  const RE = /\b(accept all|accept cookies|accept & continue|accept and continue|i accept|agree( & continue| and continue)?|got it|allow all|yes[, ].{0,10}(happy|accept|please)|yes please|enable all|i understand|i'?m ok|accept)\b/i
  for (const frame of page.frames()) {
    for (const sel of CMP) {
      try { const b = frame.locator(sel).first(); if ((await b.count().catch(() => 0)) && (await b.isVisible({ timeout: 250 }).catch(() => false))) { await b.click({ timeout: 3000 }).catch(() => {}); return sel.replace(/[#.\[].*/, '').slice(0, 30) || 'consent' } } catch {}
    }
    try {
      const btn = frame.getByRole('button', { name: RE }).first()
      if ((await btn.count().catch(() => 0)) && (await btn.isVisible({ timeout: 300 }).catch(() => false))) {
        const nm = ((await btn.textContent().catch(() => '')) || 'accept').replace(/\s+/g, ' ').trim().slice(0, 30)
        await btn.click({ timeout: 3000 }).catch(() => {})
        return nm || 'accept'
      }
    } catch {}
  }
  const done = await page.evaluate(() => {
    const vw = innerWidth, vh = innerHeight
    const cands = [...document.querySelectorAll('div,section,aside,dialog,[role=dialog],[aria-modal="true"]')].filter(el => {
      const s = getComputedStyle(el), r = el.getBoundingClientRect()
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false
      if (!['fixed', 'sticky', 'absolute'].includes(s.position)) return false
      const z = parseInt(s.zIndex || '0') || 0
      const area = r.width * r.height
      // a real blocker: sizable, on-screen, and either high z-index or an explicit dialog/consent role
      const looksModal = z >= 100 || el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true' || /cookie|consent|gdpr|privacy|modal|overlay|banner/i.test((el.className || '') + ' ' + (el.id || ''))
      return looksModal && area > vw * vh * 0.12 && r.width > 220 && r.height > 70 && r.top < vh && r.bottom > 0
    })
    if (!cands.length) return null
    const top = cands.sort((a, b) => (parseInt(getComputedStyle(b).zIndex || 0) || 0) - (parseInt(getComputedStyle(a).zIndex || 0) || 0))[0]
    const label = b => (b.innerText || b.value || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
    const btns = [...top.querySelectorAll('button,a[role=button],[role=button],input[type=button],input[type=submit],a')]
    const ACCEPT = /^(accept( all| cookies?| all cookies?)?|allow all|i agree|agree|got it|ok(ay)?|continue|allow|understood|enable all|yes,? ?i.?m over|i.?m over|save.*(accept|choices))$/i
    let t = btns.find(b => ACCEPT.test(label(b)))
    if (!t) t = btns.find(b => /^(close|dismiss|no thanks|not now|maybe later|×|✕|✖|x)$/i.test(label(b)) || /close|dismiss/i.test(b.getAttribute('aria-label') || ''))
    if (t) { const l = label(t) || t.getAttribute('aria-label') || 'dismiss'; t.click(); return l.slice(0, 30) }
    return null
  }).catch(() => null)
  return done
}

// Wait for the page to actually SETTLE before grounding — dynamic results/articles render AFTER navigation,
// and grounding too early makes the model pick header chrome (a skip-link/nav) because the content isn't there
// yet. General: domcontentloaded → networkidle → then poll until the interactive-element count stops growing.
async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {})
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {})
  let last = -1
  for (let k = 0; k < 6; k++) {
    const n = await page.locator('a,button,input,select,textarea,[role]').count().catch(() => 0)
    if (n > 0 && n === last) break
    last = n; await sleep(400)
  }
}

// A cheap EFFECT signature of the page — captured before/after an action to answer "did anything happen?".
// The reliability backbone: a click that produces NO change almost certainly hit the WRONG element (the
// add-to-cart-that-clicked-the-cart-icon bug), so we can detect it and re-ground instead of silently passing.
async function effectSig(page) {
  return await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const cartEl = document.querySelector('#nav-cart-count,[id*="cart-count" i],[class*="cart-count" i],[data-testid*="cart-count" i],[data-test*="cart-count" i],[data-test*="cart-quantity" i],[data-testid*="cart-quantity" i],[class*="CartCount"],[class*="bag-count" i],[aria-label*="items in cart" i],[class*="cart-quantity" i],.shopping_cart_badge,[class*="cart_badge" i],[data-test="shopping-cart-badge"],[data-test="cart-quantity"]')
    const cart = cartEl ? clean(cartEl.innerText || cartEl.getAttribute('aria-label') || '') : ''
    const toast = /added to (cart|bag|basket)|item added|added to your|successfully added|added \d+ item/i.test((document.body?.innerText || '').slice(0, 4000))
    return { u: location.href, t: document.title, n: document.querySelectorAll('a,button,input,select,textarea,[role=button]').length, L: (document.body?.innerText || '').length, cart, toast, modal: !!document.querySelector('[role=dialog],[aria-modal="true"]') }
  }).catch(() => ({}))
}
// Did the page meaningfully change between two effect signatures?
const sigChanged = (a, b) => !a || !b || a.u !== b.u || a.t !== b.t || (a.cart !== b.cart && b.cart !== '') || !!b.toast || (b.modal && !a.modal) || Math.abs((a.n || 0) - (b.n || 0)) > 2 || Math.abs((a.L || 0) - (b.L || 0)) > 40
// A stable identity for a grounded element, used to EXCLUDE a wrong pick from the next re-ground attempt.
const elKey = e => `${e.frame || 0}|${e.role}|${(e.name || '').toLowerCase()}`
const firstNum = s => { const m = String(s || '').match(/\d+/); return m ? +m[0] : 0 }

// Read a VISIBLE form-validation / page error, if any ("Last Name is required", "Invalid coupon", out of
// stock). Shared by describePage (so a re-plan fixes the named field) and the submit effect-check (so a
// rejected Continue/Place-order is recognised as a form problem, NOT a wrong-element — see groundedStep).
async function pageError(page) {
  return await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    for (const sel of ['[data-test*="error" i]', '[role=alert]', '[aria-live=assertive]', '.error-message', '.field-error', '.form-error', '.error', '[class*="-error" i]', '[class*="error-" i]', '[class*="errorMessage" i]']) {
      for (const el of document.querySelectorAll(sel)) {
        const s = getComputedStyle(el), r = el.getBoundingClientRect()
        if (s.display === 'none' || s.visibility === 'hidden' || r.height < 1) continue
        const t = clean(el.innerText || el.textContent)
        if (t && t.length > 3 && t.length < 180 && /required|invalid|incorrect|must|please|enter|select|missing|empty|not match|valid|error|wrong|unavailable|out of stock|try again|cannot|failed/i.test(t)) return t
      }
    }
    const inv = document.querySelector('[aria-invalid="true"]')
    if (inv) return `the field "${clean(inv.getAttribute('aria-label') || inv.getAttribute('placeholder') || inv.getAttribute('name') || 'input')}" is invalid`
    // Out-of-stock: only when PROMINENT (top of page) — not a single out-of-stock card buried in a listing grid
    // (that gave a false "out of stock" error on store homepages). A real OOS product page states it up top.
    if (/out of stock|sold out|currently unavailable|no longer available|temporarily unavailable/i.test((document.body?.innerText || '').slice(0, 350))) return 'the item appears to be out of stock / unavailable'
    return ''
  }).catch(() => '')
}

// Canonical e-commerce action buttons have UNIVERSAL labels — match them deterministically so a small model
// can't confuse "Add to cart" (a button) with the cart ICON ("0 items in cart"). Not per-site: standard labels.
const CANON_ACTIONS = [
  { intent: /\badd\b[^.]{0,12}\b(cart|bag|basket)\b/i, name: /^\s*add to (cart|bag|basket)\b/i },
  { intent: /\bbuy( it)? now\b/i, name: /^\s*buy( it)? now\b/i },
  { intent: /\bplace (the |your )?order\b/i, name: /^\s*place (your )?order\b|place order/i },
  // "proceed to buy / checkout / pay" AND a plain "checkout" step both ground to the ONE forward button —
  // crucially "Proceed to Buy" (Amazon) counts as a "checkout" button, so a seed step worded "…for checkout"
  // still hits the real button instead of drifting to a nav link like "Sell".
  { intent: /\b(proceed to (buy|checkout|pay)|check ?out)\b/i, name: /^\s*(proceed to (buy|checkout|pay)|check ?out|checkout)\b/i },
  { intent: /\b(cash|pay) on delivery|\bcod\b/i, name: /\b(cash|pay) on delivery|\bcod\b/i },
]
function canonPick(instruction, cands) {
  for (const c of CANON_ACTIONS) {
    if (!c.intent.test(instruction)) continue
    const m = cands.find(e => !e.field && (e.role === 'button' || e.role === 'link') && c.name.test(e.name || ''))
    if (m) return m
  }
  return null
}

// A cheap, stable-ish signature of the page STATE so the cache keys per distinct UI (not per pixel).
function uiSignature(url, els) {
  let pathname = ''; try { pathname = new URL(url).pathname } catch { pathname = url.slice(0, 40) }
  const names = els.filter(e => !e.field).map(e => e.role + '|' + e.name).sort().join(',')
  let h = 0; for (let i = 0; i < names.length; i++) { h = (h * 31 + names.charCodeAt(i)) | 0 }
  return `${pathname}#${els.length}#${h}`
}

// CONTENT-LIST detection via STRUCTURAL REPETITION — the general, gemma-4B-friendly way to handle "open the
// first result/product/article". Search results, product grids and article feeds are ALWAYS rendered as
// repeated near-identical DOM cards. Find the biggest group of same-shape sibling cards (each holding a link),
// and that IS the results list — turning a cluttered 200-element page into a CLEAN ~15-title choice a small
// model handles easily. No per-site rules: it's pure structure. Stamps data-jitem on each card's link.
async function contentItems(page) {
  return await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const groups = new Map()
    for (const el of document.querySelectorAll('li, article, div, section')) {
      const a = el.querySelector('a[href]'); if (!a) continue
      // a result/product/article card ALWAYS has a title (a heading or a substantial link); a price/rating
      // sub-card does not — requiring a title keeps the group to real items and drops the noise.
      const hasTitle = !!el.querySelector('h1,h2,h3,h4') || [...el.querySelectorAll('a')].some(x => (x.innerText || '').trim().length > 15)
      if (!hasTitle) continue
      const r = el.getBoundingClientRect()
      if (r.width < 80 || r.height < 40 || r.height > 900) continue         // real cards, not tiny nav links or huge wrappers
      const s = getComputedStyle(el); if (s.display === 'none' || s.visibility === 'hidden') continue
      const parent = el.parentElement; if (!parent) continue
      const sig = el.tagName + '.' + ((el.className || '').toString().split(/\s+/)[0] || '')
      const key = (parent.className || parent.id || parent.tagName).toString().slice(0, 40) + '>>' + sig
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(el)
    }
    // Pick the group that is a real RESULTS LIST: the one with the most items pointing to DISTINCT real
    // destinations. A product/result/article list has N cards → N different links; a promo/deals strip or a
    // price row does not. This beats "biggest group" (which can be a deals carousel or repeated price rows).
    let best = null, bestScore = 2
    for (const [, arr] of groups) {
      const dests = new Set()
      for (const el of arr) {
        const a = [...el.querySelectorAll('a[href]')].find(x => { const h = x.getAttribute('href') || ''; return h && !/^(javascript:|#|mailto:|tel:)/i.test(h) })
        if (a) dests.add((a.getAttribute('href') || '').split('?')[0].slice(0, 60))
      }
      if (dests.size > bestScore) { bestScore = dests.size; best = arr }
    }
    if (!best) return []
    // Score how NAME-like a piece of card text is. A product/result NAME is letter-rich and is NOT a price
    // ("Rs. 500"), a rating ("4.3 stars"), or a generic call-to-action ("View Product", "Add to cart"). This
    // is the fix for grids whose name lives in a <p> (not an h-tag) sitting next to a price <h2> — reading the
    // h2 gave us the price and dropped every card. We now pick the best-scoring text anywhere in the card.
    const nameScore = t => {
      const letters = t.replace(/[^a-z]/gi, '').length
      if (letters < 4) return -1                                                                             // pure prices/ratings ("Rs. 500", "4.3") die here
      let s = letters
      if (/^\s*(rs\.?|₹|\$|€|£|inr|usd)\b/i.test(t)) s -= 20                                                 // starts with a currency price (keeps "50 inch TV", "3M Hooks")
      if (/\b(off|save|mrp|deal|rating|stars?|reviews?|sold|bought)\b/i.test(t)) s -= 12                     // price/rating chrome
      if (/^(view|shop|buy|add|see|open|details?|more|quick|select|choose|options?|compare)\b/i.test(t.trim()) || /\b(view (product|details?)|add to (cart|bag|basket)|buy (it )?now|quick view|shop now|read more|learn more|see (more|details))\b/i.test(t)) s -= 25   // generic CTA, not a name
      return s
    }
    const out = []; let idx = 0; const seen = new Set()
    for (const el of best.slice(0, 40)) {
      // pick the card's REAL navigable link — skip dead javascript:void(0)/# overlays (Amazon's "Sponsored"
      // placeholder is exactly such a dead anchor sitting in front of the real product title link).
      const a = [...el.querySelectorAll('a[href]')]
        .filter(x => { const h = x.getAttribute('href') || ''; return h && !/^(javascript:|#|mailto:|tel:)/i.test(h) })
        .find(x => x.querySelector('h1,h2,h3,h4') || (x.innerText || '').trim().length > 8)
        || [...el.querySelectorAll('a[href]')].find(x => { const h = x.getAttribute('href') || ''; return h && !/^(javascript:|#|mailto:|tel:)/i.test(h) }) || null
      if (!a) continue
      // Gather every candidate name text in the card (headings, name/title-classed nodes, <p>, links, alt/aria)
      // and keep the most name-like one — so "Blue Top" (a <p>) beats "Rs. 500" (an <h2>) and "View Product".
      const cand = []
      for (const q of ['h1', 'h2', 'h3', 'h4', '[class*="name" i]', '[class*="title" i]', 'p', 'a']) { for (const n of el.querySelectorAll(q)) { const t = clean(n.innerText); if (t && t.length >= 3 && t.length < 90) cand.push(t) } }
      const img = el.querySelector('img[alt]'); if (img) cand.push(clean(img.getAttribute('alt')))
      cand.push(clean(a.getAttribute('aria-label') || ''), clean(a.innerText || ''))
      let title = '', bestS = 0
      for (const t of cand) { const sc = nameScore(t); if (sc > bestS) { bestS = sc; title = t } }
      if (!title) continue                                                                                    // no name-like text → not a real card
      title = title.slice(0, 75)
      const k = title.toLowerCase(); if (seen.has(k)) continue; seen.add(k)                                   // dedup image+text link of same card
      const href = (a.getAttribute('href') || '')
      const ad = /\/y\.js|ad_domain=|\/aclk|doubleclick|adservice/i.test(href) || /\bsponsored\b/i.test((el.innerText || '').slice(0, 40))
      a.setAttribute('data-jitem', String(idx))
      out.push({ idx, title, ad }); idx++
      if (out.length >= 20) break
    }
    return out
  }).catch(() => [])
}

// ── observe: the CONSTRAINED grounding call. Given the instruction + the element list, pick ONE element and
// (for typing) the value. That's ALL the model does — it cannot choose to do something else. ──
async function observe(instruction, els, secrets) {
  const list = els.map(e => `  ${e.i}. [${e.field ? 'input:' + (e.type || 'text') : e.role}] "${e.name}"${e.ad ? ' [sponsored]' : ''}${e.value ? ` (has: ${e.value})` : ''}`).join('\n')
  const phLine = secrets ? `If the instruction types a credential, use the EXACT token as the value: ${Object.keys(secrets).join(', ')}.\n` : ''
  const prompt = `Ground ONE instruction to ONE element on this page. The action is ALREADY decided — only pick which element it refers to.
INSTRUCTION: "${instruction}"
ELEMENTS:
${list}
${phLine}Rules:
- Match the ROLE the instruction implies: "go to / open / view the cart" or "cart icon" is a LINK (e.g. "shopping cart link"), which is DIFFERENT from an "Add to cart" BUTTON. Don't confuse a navigation icon with a same-worded action button.
- Prefer the element whose name matches MOST of the instruction's target words, not just one.
- IGNORE "skip to content"/skip links, cookie/consent buttons, and top-nav/category/footer chrome UNLESS the instruction is specifically about them. For "the first result/product/article", pick the first prominent CONTENT link (a product title or a story headline), NOT a menu item, category, or skip link.
- If the instruction types text, give the exact text (or token) as "value". If it clicks/selects/checks, "value" is "".
- If NO element genuinely matches, use i = -1 (do NOT force a wrong pick).
Reply JSON ONLY: {"i": <number>, "value": "<text or empty>"}`
  const raw = await gemmaJSON(prompt, 120)
  try {
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
    const i = Number.isInteger(j.i) ? j.i : parseInt(j.i, 10)
    if (i === -1) return { i: -1 }
    const el = els.find(e => e.i === i)
    if (el) return { el, value: String(j.value ?? '') }
  } catch {}
  return { i: -1 }
}

// ── act: execute a grounded target DETERMINISTICALLY. `loc` is a Playwright locator (fresh data-gidx for a
// live observe, or getByRole for a cached replay). Method is inferred from the element, not the model. ──
async function execute(page, loc, descriptor, value, secrets, onLog, loginCtx = false) {
  const { role, name, field, type, sens, tag } = descriptor
  if (field) {
    let v = String(value ?? ''), secret = false
    const ph = v.trim().match(/^\{\{[A-Z_]+\}\}$/); if (ph && secrets && ph[0] in secrets) { v = String(secrets[ph[0]]); secret = true }
    // login mode: a password field ALWAYS gets the vault password, whatever the model typed (never refuse → stall)
    if (!secret && secrets && secrets['{{PASSWORD}}'] && (type === 'password' || /passw|passcode/i.test(name))) { v = String(secrets['{{PASSWORD}}']); secret = true }
    // login mode: the EMAIL/USERNAME/PHONE field gets the vault value too — a small model sometimes types a FAKE
    // example ("jane.doe@example.com") instead of the {{EMAIL}} token, which fails the login. Only in a login
    // context (a password field is on the page) so we never hijack a newsletter/other email box.
    if (!secret && loginCtx && secrets) {
      const isCred = type === 'email' || type === 'tel' || /e-?mail|user.?name|user.?id|\blogin\b|mobile|phone/i.test(name)
      const tok = secrets['{{EMAIL}}'] || secrets['{{USERNAME}}'] || secrets['{{PHONE}}']
      if (isCred && tok && String(tok) !== v) { v = String(tok); secret = true }
    }
    if (!secret && (sens || SENSITIVE.test(name))) return { ok: false, why: 'sensitive field — needs approval' }
    // NEVER type a credential (phone/OTP/password/email token) into a SEARCH box — the login field often isn't
    // on screen yet, and a small model grounds "enter my phone" to the only visible input (the search bar),
    // leaking the value and derailing the flow (the Flipkart drift). Refuse → the step fails → the plan advances
    // to the point where the REAL phone/login field appears.
    if (secret && /search|find\b|query|\bsearch for\b/i.test(name)) return { ok: false, why: 'that is a search box, not the login field — waiting for the real one', notField: true }
    // A fill step with NO value ("enter name" with no concrete text) would just fill "" and look like a no-op —
    // wasting retries. Fail FAST with a distinct signal so the planner re-plans WITH a concrete value.
    if (!secret && !v.trim()) return { ok: false, why: 'no value to type', empty: true }
    // selectOption ONLY for a real <select>. A search box is often role=combobox but is a text input — those
    // must be TYPED into, never selectOption'd (that silently no-ops → the whole search/step fails).
    if (tag === 'select') { await loc.selectOption({ label: v }).catch(async () => { await loc.selectOption(v).catch(() => {}) }); return { ok: true, detail: `selected "${v}" in ${name}` } }
    await humanClick(page, loc)
    // In a LOGIN/credential context, type like a HUMAN — char-by-char with a small delay — instead of an
    // instant .fill() paste. Instant-filling a password box is a classic bot tell that gets a login flagged;
    // real keystrokes look human AND reliably bind Angular/React form models. (Manvir's idea: cursor+keyboard
    // login isn't flagged as a bot, and it covers the case where even his own browser is logged out.)
    if ((loginCtx || secret) && v) {
      await loc.fill('').catch(() => {})
      await loc.pressSequentially(v, { delay: 45 + Math.floor((v.length % 5) * 8) }).catch(async () => { await loc.fill(v).catch(async () => { await page.keyboard.type(v, { delay: 40 }) }) })
    } else {
      await loc.fill(v, { timeout: 5000 }).catch(async () => { await page.keyboard.type(v, { delay: 30 }) })
    }
    // Framework forms (Angular reactive / React controlled) validate their OWN model, not the DOM value — and
    // .fill() alone can leave that model empty → "Email is required" on submit even though the box shows text.
    // Fire the real input/change/blur events so the framework binds the value (general fix for modern checkouts).
    await loc.evaluate(el => { try { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); el.dispatchEvent(new Event('blur', { bubbles: true })) } catch {} }).catch(() => {})
    return { ok: true, secret, detail: secret ? `filled "${name}" (secret ✓)` : `filled "${name}" = ${v.slice(0, 30)}` }
  }
  await humanClick(page, loc)
  return { ok: true, detail: `clicked "${name}"` }
}

// HUMAN-LIKE click: scroll into view, glide the real cursor to the element (stepped mouse move) and click at
// its centre — a moved pointer + real click reads as human to anti-bot, unlike a zero-movement synthetic click.
// Falls back to a plain locator click if the geometry can't be read. (The DOM-click fallback in groundedStep
// still covers the persistent-context "real click no-ops" case; this is about looking human, not last-resort.)
async function humanClick(page, loc) {
  await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {})
  try {
    const box = await loc.boundingBox()
    if (box) {
      const cx = box.x + box.width / 2, cy = box.y + box.height / 2
      await page.mouse.move(cx - 14, cy - 10, { steps: 4 }).catch(() => {})
      await page.mouse.move(cx, cy, { steps: 6 }).catch(() => {})
      await loc.click({ timeout: 6000 }).catch(() => {})
      return
    }
  } catch {}
  await loc.click({ timeout: 6000 }).catch(() => {})
}

const readCache = () => { try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) } catch { return {} } }
const writeCache = (m) => { try { fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(m, null, 2)) } catch {} }

// ── the public primitive: ground ONE planner step and do it. Cache-first (0 llm), observe on miss, self-heal. ──
export async function groundedStep(page, instruction, { secrets = null, onLog = () => {}, stopBeforePay = false, maxTotal = 0 } = {}) {
  const log = s => { onLog(s); console.log(`[ground] ${s}`) }
  // NEW-TAB follow: many sites (Amazon products, search results) open links in target=_blank. The click
  // WORKS but the old tab doesn't change, so it looked like a wall. General fix: if a click spawns a tab,
  // switch to it (and close blank strays). `page` is reassigned here and returned so the caller follows too.
  const liveTabs = () => page.context().pages().filter(p => !p.isClosed())
  const STRAY_TAB = /doubleclick|googlesyndication|google-analytics|googletagmanager|adservice|scorecardresearch|facebook\.com\/(tr|plugins)|\/aclk|about:blank|^data:/i
  // Follow a click's NEW tab — but only to a REAL http(s) content tab; close ad/blank/tracker popups so a
  // stray can't hijack `page` (and so a leftover stray isn't mistaken for the target on the next click).
  const followTab = async (nBefore) => {
    const pgs = liveTabs()
    if (pgs.length <= nBefore) return false
    let target = null
    for (const t of pgs.slice(nBefore)) {   // the newly-opened tabs, in open order
      if (t === page) continue
      await t.waitForLoadState('domcontentloaded', { timeout: 9000 }).catch(() => {})
      const u = t.url() || ''
      if (!/^https?:/i.test(u) || STRAY_TAB.test(u)) { await t.close().catch(() => {}); continue }   // stray/ad/blank → close it
      target = t   // a genuine content tab
    }
    if (target && target !== page) { await sleep(300); page = target; return true }
    return false
  }
  await settle(page)
  if (await passCloudflare(page)) { log(`passed a Cloudflare human-check`); await settle(page) }   // "verify you are human"
  const cleared = await clearBlockers(page); if (cleared) { log(`dismissed a blocking overlay ("${cleared}")`); await sleep(700) }   // cookie/consent walls
  const wantsEnter = /\b(press enter|hit enter|and search|then search|submit the search)\b/i.test(instruction)
  // OTP sub-flow = a step that READS + ENTERS the one-time code — NOT one that merely CLICKS a button
  // labelled "…OTP" ("click Sign in with an OTP" is a normal click; misrouting it made login hunt for a
  // code that didn't exist yet). Require an enter/type verb AND no click/select word.
  const isOtp = /\b(enter|type|input|fill|paste|read|submit)\b[^.]{0,30}\b(otp|one.?time|verification code|passcode|the code)\b/i.test(instruction)
    && !/\b(click|choose|select|tap|press|pick|button|link|option|instead|sign ?in with)\b/i.test(instruction)

  let els = await collectInteractive(page)
  if (!els.length) { log(`no interactive elements (page loading?)`); return { ok: false, status: 'empty', page } }
  const loginCtx = els.some(e => e.field && (e.type === 'password' || /passw|passcode/i.test(e.name || '')))   // a password field on the page = login/signup context (email/username also gets the vault value)
  const sig = uiSignature(page.url(), els)
  const cache = readCache()
  const key = instruction.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80)

  // 1) CACHE-FIRST — replay the learned grounding with getByRole (self-healing selector, ZERO llm).
  const hit = cache[sig] && cache[sig][key]
  if (hit) {
    try {
      // prefer the stable selector (survives icon-only controls); fall back to getByRole (self-healing name).
      let loc = null
      if (hit.sel) { const l = page.locator(hit.sel).first(); if (await l.count().catch(() => 0)) loc = l }
      if (!loc && hit.name) { const l = page.getByRole(hit.role, { name: hit.name, exact: false }).first(); if (await l.count().catch(() => 0)) loc = l }
      if (loc) {
        const tb = liveTabs().length; const before = await effectSig(page)
        const r = await execute(page, loc, hit, hit.value ?? '', secrets, onLog, loginCtx)
        if (r.ok) {
          if (wantsEnter) await page.keyboard.press('Enter').catch(() => {})
          const followed = !hit.field && await followTab(tb)
          // VERIFY the cached grounding still WORKS — a cached pick that produces no effect is poisoned; drop
          // it and re-observe instead of blindly trusting it (prevents a bad learned selector recurring forever).
          const expectEff = /\b(add to (cart|bag|basket)|buy|check ?out|checkout|proceed|continue|next|open|go ?to|submit|place order|sign ?in|log ?in|search|finish|view|confirm|apply)\b/i.test(instruction)
          if (hit.field || followed || !expectEff) { log(`cache ✓ ${r.detail}`); return { ok: true, status: 'done', cached: true, detail: r.detail, page } }
          await sleep(700)
          if (sigChanged(before, await effectSig(page))) { log(`cache ✓ ${r.detail}`); return { ok: true, status: 'done', cached: true, detail: r.detail, page } }
          // Real click no-op (persistent headful context) → escalate to a DOM click before giving up, so a good
          // learned grounding STICKS instead of being re-observed every run.
          if (!hit.field) { await loc.evaluate(el => el.click()).catch(() => {}); if (wantsEnter) await page.keyboard.press('Enter').catch(() => {}); await sleep(900); if (await followTab(tb) || sigChanged(before, await effectSig(page))) { log(`cache ✓ ${r.detail} (DOM-click)`); return { ok: true, status: 'done', cached: true, detail: r.detail, page } } }
          try { delete cache[sig][key]; writeCache(cache) } catch {}   // poisoned entry → forget it
          log(`cached grounding had no effect — dropping it, re-observing`)
        }
      }
      if (!(cache[sig] && cache[sig][key])) {} else log(`cache miss (selector gone) — re-observing`)
    } catch { log(`cache stale — re-observing`) }
  }

  // 2) OTP steps: reading the code from SMS/WhatsApp/email is a specialised sub-flow — defer to webAgent.
  if (isOtp) {
    // OTP is a SENSE, not a decision: gemma can't type a code that isn't on screen, so the engine reads the
    // FRESH code from the user's messages (SMS/iMessage, WhatsApp, Gmail) and types it. What CHANNEL to use,
    // whether to click "Get OTP via SMS", resend, etc. is left to gemma's own re-planning — no scaffolding.
    try {
      const { waitForOTP } = await import('../tools/otpReader.js')
      const hint = (() => { try { return new URL(page.url()).hostname.replace(/^www\.|\.(in|com|org|net)$/g, '') } catch { return '' } })()
      const requestedAt = Date.now()
      // Find the OTP INPUT robustly — a visible code box (Amazon's is often type=tel with an "otp" id, which
      // the old `:not([type=tel])` selector wrongly skipped), while EXCLUDING the phone/email/zip/name/card
      // boxes. Stamps data-jotp so we can act on the exact one. Re-runs each check (the field renders a moment
      // AFTER clicking "Send OTP by SMS/WhatsApp" — the old code checked once and gave up → cycled forever).
      const findOtp = async () => page.evaluate(() => {
        const vis = el => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 4 && r.height > 4 }
        const attrs = el => (el.id + ' ' + el.name + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.autocomplete || '')).toLowerCase()
        const bad = /phone|mobile|\btel\b|e-?mail|zip|postal|pin ?code|pincode|country|\barea\b|card ?number|cvv|cvc|\bname\b|address|city|state|search|coupon|promo/
        const inputs = [...document.querySelectorAll('input')].filter(vis).filter(el => !['hidden', 'checkbox', 'radio', 'submit', 'button', 'password', 'email', 'search'].includes((el.type || 'text').toLowerCase()))
        document.querySelectorAll('[data-jotp]').forEach(e => e.removeAttribute('data-jotp'))
        let f = inputs.find(el => ((el.autocomplete || '') === 'one-time-code' || /\b(otp|one.?time|verification|passcode|\bmfa\b)\b/.test(attrs(el))) && !bad.test(attrs(el)))
        if (!f) f = inputs.find(el => { const a = attrs(el); if (bad.test(a)) return false; const ml = +(el.getAttribute('maxlength') || 0); return (ml >= 4 && ml <= 8) || (el.inputMode || '').toLowerCase() === 'numeric' })
        if (!f) return false; f.setAttribute('data-jotp', '1'); return true
      }).catch(() => false)
      const otpLoc = () => page.locator('[data-jotp="1"]').first()
      const otpPresent = async () => await findOtp()
      // POLL for the field to appear (up to ~14s) — it renders shortly after the "send OTP" click.
      let present = false
      for (let i = 0; i < 9 && !present; i++) { present = await otpPresent(); if (!present) await sleep(1500) }
      if (!present) { log('no OTP field appeared after waiting'); return { ok: false, status: 'no_otp_field', page } }
      log('OTP field is ready — waiting for the fresh code to arrive…')
      // THE FIX for "Junior read the OLD code, errored, closed — THEN the real OTP came" (Manvir): DON'T grab a
      // code already sitting in the inbox. Only accept one that ARRIVED at/after this request (notBeforeTs), and
      // WAIT PATIENTLY for it (the fresh SMS lands a few seconds after the Send-OTP click). On a rejection, wait
      // for a code strictly NEWER than the one just rejected — never re-try a stale code and never bail early.
      let notBeforeTs = Math.floor(Date.now() / 1000) - 70   // covers the gap from the earlier "Send OTP" click
      const used = new Set()
      for (let attempt = 0; attempt < 4; attempt++) {
        log(attempt ? 'that code was old/rejected — waiting for a newer one…' : 'reading the one-time code from your messages…')
        let found = null; const until = Date.now() + 50000        // patient: up to ~50s for a genuinely fresh code
        while (Date.now() < until && !found) {
          const f = await waitForOTP({ waitSec: 5, maxAgeSec: 400, hint, notBeforeTs })
          if (f?.code && !used.has(f.code)) found = f; else await sleep(2500)
        }
        if (!found?.code) { log(`no FRESH code arrived (rate-limited or that channel isn't readable here)`); return { ok: false, status: 'no_otp_code', page } }
        used.add(found.code)
        const fld = otpLoc(); await fld.click().catch(() => {}); await fld.fill('').catch(() => {})
        await page.keyboard.type(String(found.code), { delay: 110 })
        log(`entered the ${found.code.length}-digit code (from ${found.source})`)
        await sleep(600)
        const urlB = page.url(), titB = await page.title().catch(() => '')
        const submit = page.getByRole('button', { name: /verify|submit|continue|sign ?in|confirm|log ?in|done/i }).first()
        if (await submit.count().catch(() => 0)) await submit.click().catch(() => {}); else await page.keyboard.press('Enter').catch(() => {})
        await sleep(2800)
        // VERIFY acceptance: the OTP prompt must be GONE (or the page moved) and NO error shown.
        const stillPrompt = await otpPresent()
        const err = await page.evaluate(() => /invalid|incorrect|wrong code|didn.t match|try again|expired/i.test(document.body?.innerText?.slice(0, 700) || '')).catch(() => false)
        const moved = page.url() !== urlB || (await page.title().catch(() => '')) !== titB
        if ((!stillPrompt || moved) && !err) { return { ok: true, status: 'done', detail: `entered the one-time code (${found.source})`, page } }
        notBeforeTs = (found.ts || Math.floor(Date.now() / 1000)) + 1   // next code MUST be newer than this rejected one
      }
      return { ok: false, status: 'otp_rejected', page }
    } catch (e) { return { ok: false, status: 'otp_failed', page } }
  }

  // 3) OBSERVE — ground the step to ONE element. Small page → text-first (fast), escalate to Set-of-Mark
  // VISION if text can't match. BIG/complex page (a long flat text list floods a small model) → VISION-first
  // (gemma's eyes read a labelled screenshot far better than a 200-item list), text as last resort.
  // SCROLL-TO-FIND: if nothing grounds, the target may be lazy-loaded / below the fold — scroll and retry.
  let el = null, value = '', via = 'text'

  // CONTENT-SELECTION intent ("open the first result/product/article…") → use the repeating-card detector to
  // give gemma a CLEAN list instead of a cluttered page. "first" = card #0 (deterministic); else gemma picks
  // from titles. Ads deprioritised. This is the gemma-4B-only answer to picking the right item on a real page.
  const contentIntent = /\b(result|product|article|story|item|listing|post|video|headline|website)\b/i.test(instruction) && /\b(open|click|select|choose|first|go to|visit|pick)\b/i.test(instruction)
  if (contentIntent) {
    let items = await contentItems(page)
    const organic = items.filter(x => !x.ad)
    if (organic.length >= 3) items = organic          // prefer real results when we have enough
    if (items.length >= 3) {
      // Build the ordered list of candidates to TRY. "first" → items in order (so a dead/void first anchor
      // just falls through to the next real one); otherwise gemma picks the best-matching title, tried first.
      let order = items
      if (!/\bfirst\b/i.test(instruction)) {
        const listStr = items.map(it => `  ${it.idx}. "${it.title}"`).join('\n')
        const raw = await gemmaJSON(`Pick the ONE item that best matches the request: "${instruction}"\nITEMS:\n${listStr}\nReply JSON ONLY: {"idx": <number>}`, 60)
        let chosen = null; try { const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); chosen = items.find(x => x.idx === Number(j.idx)) } catch {}
        if (chosen) order = [chosen, ...items.filter(x => x !== chosen)]
      }
      log(`content list (${items.length} cards) — trying "${order[0]?.title.slice(0, 40)}"`)
      for (const pick of order.slice(0, 4)) {   // try up to 4 until one actually opens (dead anchors fall through)
        const loc = page.locator(`[data-jitem="${pick.idx}"]`).first()
        if (!(await loc.count().catch(() => 0))) continue
        const urlB = page.url(), titB = await page.title().catch(() => ''), nb = liveTabs().length
        await loc.scrollIntoViewIfNeeded().catch(() => {}); await loc.click({ timeout: 6000 }).catch(() => {})
        await sleep(900)
        if (await followTab(nb)) { log(`opened "${pick.title.slice(0, 40)}" in a new tab`); return { ok: true, status: 'done', detail: `opened "${pick.title.slice(0, 42)}"`, page } }
        let navd = page.url() !== urlB || (await page.title().catch(() => '')) !== titB
        if (!navd) { await loc.evaluate(el => el.click()).catch(() => {}); await sleep(900); if (await followTab(nb)) return { ok: true, status: 'done', detail: `opened "${pick.title.slice(0, 42)}"`, page }; navd = page.url() !== urlB || (await page.title().catch(() => '')) !== titB }
        if (navd) return { ok: true, status: 'done', detail: `opened "${pick.title.slice(0, 42)}"`, page }
      }
      log(`content items didn't navigate — falling back to normal grounding`)
    }
  }

  // GROUND → ACT → VERIFY-EFFECT → (no effect ⇒ re-ground EXCLUDING the wrong pick) → retry. This converts
  // gemma-4B's stochastic single-shot grounding into reliable multi-shot: a wrong element that does nothing
  // (the "Add to cart" that hit the cart icon) can't silently derail the task — we detect the no-op and try a
  // different candidate. Steps that MUST visibly change the page are effect-checked; subtle picks are not.
  const excluded = new Set()
  const isAddCart = /\badd\b[^.]{0,12}\b(cart|bag|basket)\b/i.test(instruction)
  // A SUBMIT-like step ("Continue", "Place order", "Sign in", "Register"…). If one of these clicks produces no
  // navigation but a validation ERROR appears, the button was RIGHT and the FORM is incomplete — we must NOT
  // re-ground to a random control (that clicks Cancel/X and walks away from the form, losing the error). We
  // detect that below and return form_error so the planner fixes the field the error names, staying on the form.
  const isSubmit = /\b(continue|next|submit|place (the |your )?order|pay( now)?|sign ?in|log ?in|register|sign ?up|create account|save|confirm|apply|check ?out|proceed|finish|complete)\b/i.test(instruction)
  const subtle = /\b(expand|collapse|show more|read more|see more|view more|show details|tab|accordion|toggle the)\b/i.test(instruction)   // may legitimately not change much
  let r = null, acted = false, everFound = false
  for (let attempt = 0; attempt < 3 && !acted; attempt++) {
    el = null; value = ''; via = 'text'
    for (let scan = 0; scan <= (attempt === 0 ? 2 : 0) && !el; scan++) {
      if (scan > 0) { await page.mouse.wheel(0, await page.evaluate(() => Math.round(window.innerHeight * 0.85)).catch(() => 700)).catch(() => {}); await sleep(1000); els = await collectInteractive(page); log(`scrolled to reveal more (${scan})`) }
      let cands = excluded.size ? els.filter(e => !excluded.has(elKey(e))) : els
      // For ADD-TO-CART, drop the header/nav CART ICON from candidates — its name ("Cart", "My Bag") looks
      // add-cart-ish so a small model grounds to it, navigates to the empty cart, and the real "ADD TO CART"
      // button (in main content, sometimes below the fold) is never clicked (the Flipkart miss). Excluding it
      // forces canon/observe/vision onto the real button, and if it's off-screen, leaves el null → scroll finds it.
      if (isAddCart) { const nav = cands.filter(e => !/\badd\b/i.test(e.name || '') && /^(cart|my cart|bag|my bag|view cart|go to cart|shopping cart|basket|cart icon)$/i.test((e.name || '').trim())); if (nav.length && nav.length < cands.length) cands = cands.filter(e => !nav.includes(e)) }
      // DETERMINISTIC first: a canonical action button (Add to cart / Buy now / Place order) beats a guess.
      const canon = canonPick(instruction, cands)
      if (canon) { el = canon; value = ''; via = 'canon' }
      const big = cands.length > 60
      if (!el && !big) { const t = await observe(instruction, cands, secrets); if (t.el) { el = t.el; value = t.value; via = 'text' } }
      if (!el && VISION_ON && (big || process.env.JUNIOR_VISION_ALWAYS === '1')) { const v = await observeVision(instruction, page, cands, secrets); if (v.el && !excluded.has(elKey(v.el))) { el = v.el; value = v.value; via = 'vision'; log(`grounded by vision → "${el.name}"`) } }
      if (!el && big) { const t = await observe(instruction, cands, secrets); if (t.el) { el = t.el; value = t.value; via = 'text' } }
    }
    if (!el) { if (attempt === 0 && !everFound) { log(`no element matched "${instruction}"`); return { ok: false, status: 'not_found', page } } break }
    everFound = true
    // MONEY GATE — a final pay/place-order click commits REAL money (Amazon 1-click / COD both place a real
    // order). Matched on the BUTTON about to be clicked. Two modes:
    //   • stopBeforePay → HARD stop, hand back for approval (the default safe behavior).
    //   • maxTotal set  → AUTHORIZED order, but only if the read order total is at/under the cap; over the cap
    //                     it refuses (so an autonomous order can't over-spend). Under the cap, it places it.
    const isPayBtn = !el.field && /\b(place (your |the )?order|pay ?(now|₹|rs\.?|inr|\$|£|€|\d)|pay for (the )?order|complete (the )?(purchase|order|payment)|confirm (order|purchase|and pay|payment|& pay)|make payment|submit (the )?(order|payment)|buy now|order now|proceed to pay)\b/i.test(el.name || '')
    if (isPayBtn) {
      if (stopBeforePay) {
        log(`reached the pay/place-order button ("${el.name}") — STOPPING for your approval (nothing charged)`)
        return { ok: false, status: 'needs_approval', detail: `Ready at the final step — I stopped before "${el.name}". Approve to place the order.`, page }
      }
      if (maxTotal) {
        const total = await page.evaluate(() => { const m = (document.body?.innerText || '').match(/(order total|grand total|amount payable|total payable|total amount|order summary)[^₹$£€\d]{0,24}(?:₹|rs\.?|inr|\$|£|€)\s*([\d,]+(?:\.\d{1,2})?)/i); return m ? +m[2].replace(/,/g, '') : null }).catch(() => null)
        if (total != null && total > maxTotal) { log(`order total ₹${total} is OVER the ₹${maxTotal} cap — NOT placing the order`); return { ok: false, status: 'over_budget', detail: `The order total (₹${total}) is above the ₹${maxTotal} cap, so I did NOT place it.`, page } }
        log(`placing the order — total ₹${total ?? '(unread)'} is within the ₹${maxTotal} cap — clicking "${el.name}"`)
      }
    }
    const before = await effectSig(page); const tabsBefore = liveTabs().length
    const loc = elLoc(page, el)
    r = await execute(page, loc, el, value, secrets, onLog, loginCtx)
    if (!r.ok) { log(`✗ ${r.why || 'could not act'}`); if (/sensitive/.test(r.why || '')) return { ok: false, status: 'refused', why: r.why, page }; if (r.empty) return { ok: false, status: 'need_value', why: r.why, page }; excluded.add(elKey(el)); continue }
    log(r.detail)
    if (wantsEnter) { await sleep(300); await page.keyboard.press('Enter').catch(() => {}) }

    // VERIFY the effect — TYPE-AWARE, and by DEFAULT (no keyword gate). A wrong element that does nothing (or
    // the wrong thing, e.g. the cart-icon nav instead of an add) is caught here and re-grounded.
    let verified = false
    if (el.role === 'checkbox' || el.role === 'radio') {   // state read-back; DOM-click fallback if the real click didn't toggle it
      verified = await loc.isChecked().catch(() => true)
      if (!verified) { await loc.evaluate(el => el.click()).catch(() => {}); await sleep(400); verified = await loc.isChecked().catch(() => true) }
    }
    else if (el.tag === 'select') {   // real <select>: verify by the SELECTED OPTION's LABEL (inputValue is the option VALUE, e.g. "2" for label "Two")
      const selText = await loc.evaluate(s => { try { return s.options && s.selectedIndex >= 0 ? (s.options[s.selectedIndex].text || s.value || '') : (s.value || '') } catch { return '' } }).catch(() => '')
      const a = selText.toLowerCase(), b = String(value || '').toLowerCase()
      verified = !!selText && (!b || a.includes(b.slice(0, 3)) || b.includes(a.slice(0, 3)))
    }
    else if (el.field) { const v = await loc.inputValue().catch(() => null); verified = (v == null) || v !== ''; if (!verified && value) { await loc.fill(String(value)).catch(() => {}); verified = true } }   // fill/search-combobox landed (re-fill once)
    else if (isAddCart) {
      // Confirm the add by EFFECT — any of: cart count up, an "added to cart" toast, the clicked button
      // FLIPPING (Add → Remove/Added/In cart), or a DOM change WITHOUT navigating to the cart page (a
      // mini-cart drawer / confirmation modal). A nav to the CART page = we hit the cart ICON, not an Add
      // button → go back and re-ground.
      const checkAdded = async () => {
        const aft = await effectSig(page)
        const navedAway = page.url() !== before.u && /\/cart|\/bag|\/basket|\/checkout|\/co\b/i.test(page.url())
        const flipped = await loc.evaluate(el => /\b(remove|added|in cart|in bag|in your (cart|bag)|✓)\b/i.test((el.innerText || el.value || el.getAttribute('aria-label') || '')) || el.getAttribute('aria-pressed') === 'true').catch(() => false)
        return { ok: firstNum(aft.cart) > firstNum(before.cart) || !!aft.toast || flipped || (sigChanged(before, aft) && !navedAway), navedAway }
      }
      await sleep(900)
      let res = await checkAdded()
      // A real click can silently NO-OP on a site's onClick handler in a persistent headful context (proven on
      // saucedemo — real clicks don't register, DOM clicks do). Escalate to a DOM click, then re-check.
      if (!res.ok && !res.navedAway) { await loc.evaluate(el => el.click()).catch(() => {}); await sleep(1100); res = await checkAdded(); if (res.ok) log('(added via DOM-click)') }
      if (!res.ok && !res.navedAway) { await sleep(900); res = await checkAdded() }                            // slow AJAX cart — one grace poll
      if (!res.ok && res.navedAway) { await page.goBack({ timeout: 8000 }).catch(() => {}); await settle(page); els = await collectInteractive(page) }   // clicked the cart icon → go back & retry
      verified = res.ok
    }
    else if (subtle) { verified = true }
    else {   // a button/link that should move/change the page
      if (await followTab(tabsBefore)) { log(`followed a new tab → ${page.url().slice(0, 55)}`); verified = true }
      else { await sleep(800); verified = sigChanged(before, await effectSig(page)) }
      if (!verified) { await loc.evaluate(e => e.click()).catch(() => {}); await sleep(900); if (await followTab(tabsBefore)) verified = true; else verified = sigChanged(before, await effectSig(page)); if (verified) log(`(took effect via DOM-click)`) }
      // SUBMIT rejected by validation: the button was correct, the form is incomplete/invalid. Surface the
      // error and STOP re-grounding (don't click Cancel/X). The planner re-plans to fix the field it names.
      if (!verified && isSubmit) { const fe = await pageError(page); if (fe) { log(`form rejected: "${fe}"`); return { ok: false, status: 'form_error', detail: fe, page } } }
    }
    if (verified) { acted = true; break }
    log(`"${el.name}" didn't produce the expected effect — re-grounding without it`); excluded.add(elKey(el))
  }
  if (!acted) { log(`couldn't make "${instruction}" take effect`); return { ok: false, status: everFound ? 'no_effect' : 'not_found', page } }

  // LEARN — store the grounding (verified it took effect above) so next time is a deterministic replay.
  try {
    cache[sig] = cache[sig] || {}
    cache[sig][key] = { role: el.role, name: el.name, sel: el.sel || '', field: el.field, type: el.type, tag: el.tag, sens: el.sens, value: r.secret ? (String(value).match(/^\{\{[A-Z_]+\}\}$/) ? value : '') : (el.field ? value : '') }
    writeCache(cache)
  } catch {}
  return { ok: true, status: 'done', detail: r.detail, page }
}

// RECON — "know the space" before planning. Read the ACTUAL page (more reliable than a web search) and tell
// the planner what KIND of page it is and what it affords, so gemma stops guessing (the fix for planner
// drift). Critically, when there's a results/product list it names the exact move — "open the first result"
// — which is the step that triggers the structural content-detector. Fully local, one cheap DOM pass.
export async function describePage(page) {
  let path = ''; try { const u = new URL(page.url()); path = u.pathname + u.search } catch {}
  const els = await collectInteractive(page).catch(() => [])
  const hasSearch = els.some(e => e.field && /search|find|query/i.test(e.name))
  const hasPassword = els.some(e => e.field && (e.type === 'password' || /passw|passcode/i.test(e.name)))
  const hasCart = els.some(e => /\bcart\b|\bbag\b|basket/i.test(e.name))
  // ALREADY SIGNED IN — a sign-out / my-account control is present and there's no password field. On a
  // login-gated checkout the login step redirects away, and a small model then loops trying to log in AGAIN;
  // telling it plainly "you're signed in, don't log in" is what lets it resume toward address/payment.
  const loggedIn = !hasPassword && els.some(e => /sign ?out|log ?out|my account|my orders|hello,|hi,\s|welcome back/i.test(e.name || ''))
  const fieldEls = els.filter(e => e.field)
  const fields = fieldEls.length
  const items = await contentItems(page).catch(() => [])
  // FORM-ERROR / OUT-OF-STOCK recovery: surface a visible error message so the re-plan fixes what it points to
  // (e.g. "Postal Code is required") instead of blindly retrying or declaring success.
  const error = await pageError(page)
  // The form's REAL fields (non-secret, non-search), with filled/empty state. Naming the exact fields kills two
  // failure modes at once: (1) gemma inventing fields that aren't there ("type email…" on a form with no email
  // field → not_found loop), and (2) skipping a required field it didn't guess ("skipped Last Name → rejected").
  const formFields = fieldEls.filter(e => !e.sens && !/search|find|query|coupon|promo|gift ?card|discount/i.test(e.name || '') && e.name).map(e => ({ name: e.name, filled: !!e.value })).slice(0, 10)
  const emptyFields = formFields.filter(f => !f.filled).map(f => f.name)
  // DEAD / BLOCKED page — the site is down or hard-blocking (host error, 5xx, DNS fail, "you have been
  // blocked"). There is nothing to accomplish here, so the runner must STOP honestly instead of clicking
  // random links (the luma "Host Error" → wandered onto cloudflare-docs failure). Only when there are also NO
  // real task affordances (no search, no items, no form) — a normal page that merely mentions "error" is fine.
  // ONLY very specific hard-fail / hard-block phrases — NOT "enable javascript"/"enable cookies", which appear
  // in ordinary SPA <noscript> fallbacks (that false-positived a live Ajio product page as "dead").
  const fatalTxt = await page.evaluate(() => /host error|error 5\d\d\b|\berror 10\d\d\b|this site can.?t be reached|took too long to respond|dns_probe|err_name_not_resolved|err_connection|err_address|service unavailable|bad gateway|gateway time-?out|origin is unreachable|web server is down|you have been blocked|sorry, you have been blocked|access denied|account has been suspended|502 bad gateway|503 service unavailable|504 gateway|attention required.{0,20}cloudflare|checking your browser before|verify you are (a )?human to continue/i.test((document.body?.innerText || '').slice(0, 800))).catch(() => false)
  // A real content page (product/cart/checkout/results) is never "dead" — guards against a transient SPA blank.
  const dead = fatalTxt && !hasSearch && items.length < 2 && fields === 0 && !/product|cart|checkout|\/p\/|\/dp\/|results|search/i.test(path)
  // How many items are ALREADY in the cart — so the planner ADVANCES to checkout instead of adding again.
  const cartN = await page.evaluate(() => {
    const el = document.querySelector('#nav-cart-count,[id*="cart-count" i],[class*="cart-count" i],[data-testid*="cart-count" i],[data-test*="cart-count" i],[data-test*="cart-quantity" i],[class*="CartCount"],[aria-label*="items in cart" i],.shopping_cart_badge,[data-test="shopping-cart-badge"],[data-test="cart-quantity"]')
    const m = ((el && (el.innerText || el.getAttribute('aria-label'))) || '').match(/\d+/); return m ? +m[0] : 0
  }).catch(() => 0)
  // An OPEN MODAL/DIALOG intercepts clicks — a "go to cart" or "checkout" step that grounds to a control
  // BEHIND the modal silently no-ops (the automationexercise "Added to cart" popup → the nav Cart click was
  // blocked). Surface the modal's OWN buttons so the plan clicks one of THEM (e.g. "View Cart"), not the page
  // behind it. Cookie/consent modals are excluded (clearBlockers dismisses those before we act).
  const modalBtns = await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const dlg = [...document.querySelectorAll('[role=dialog],[aria-modal="true"],.modal.show,.modal.in,.modal.fade.in,[class*="modal" i][class*="open" i],[class*="modal" i][class*="show" i],[class*="Modal" i][class*="visible" i]')]
      .find(el => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && +s.opacity !== 0 && r.width > 120 && r.height > 70 })
    if (!dlg) return null
    const btns = [...dlg.querySelectorAll('a,button,[role=button]')].map(b => clean(b.innerText || b.getAttribute('aria-label'))).filter(t => t && t.length >= 2 && t.length < 32)
    if (!btns.length) return null
    if (btns.every(t => /accept|agree|cookie|consent|allow|got it|reject|decline|privacy/i.test(t))) return null   // consent modal → clearBlockers handles it
    return [...new Set(btns)].slice(0, 6)
  }).catch(() => null)
  let type = 'a general page'
  if (hasPassword) type = 'a login page'
  else if (/\/dp\/|\/product|\/p\/|product_id=/i.test(path)) type = 'a product page'
  else if (/checkout|\/co\b|\/gp\/buy|\/ap\/signin.*checkout|payselect|payment|order.?review/i.test(path)) type = 'a checkout page'
  else if (/\bcart\b/i.test(path)) type = 'a cart page'
  else if (items.length >= 4 && /search|\/s\b|s\?|results|[?&]q=|[?&]k=/i.test(path)) type = 'a search-results page'
  else if (items.length >= 4) type = 'a list/feed page'
  // The single FORWARD button on a cart/checkout page ("Proceed to Buy"/"Proceed to checkout"/"Checkout"/
  // "Place order"). Naming its EXACT label is what stops a small model grounding "checkout" to a nav link or a
  // recommendation card (the Amazon cart→review drift: it hit "Fashion"/"Sell"/a gift checkbox instead).
  const forwardBtn = els.find(e => !e.field && (e.role === 'button' || e.role === 'link') && /^\s*(proceed to (buy|checkout|pay)|place (your |the )?order|pay now|continue to (checkout|payment)|checkout)\b/i.test(e.name || ''))?.name || ''
  const onResultsList = items.length >= 4 && /search-results|list\/feed/.test(type)   // recommendation carousels on cart/product pages are NOT a results list
  // CASH-ON-DELIVERY / PAY-ON-DELIVERY option on the payment page — name it so a "pay by COD" step selects the
  // RIGHT radio (Amazon's payment page also lists Amazon Pay Balance / gift card / net-banking / Airtel that a
  // small model otherwise grabs by mistake). Match a control OR a nearby label mentioning cash/pay on delivery.
  const codOption = els.find(e => /\b(cash on delivery|pay on delivery|cash\/pay on delivery|\bcod\b|cash on\b)\b/i.test(e.name || ''))?.name
    || (await page.evaluate(() => { const el = [...document.querySelectorAll('label,span,div,[role=radio],input')].find(e => /\b(cash on delivery|pay on delivery|\bcod\b)\b/i.test((e.innerText || e.getAttribute('aria-label') || '').slice(0, 60))); return el ? (el.innerText || el.getAttribute('aria-label') || 'Cash on Delivery').replace(/\s+/g, ' ').trim().slice(0, 40) : '' }).catch(() => '')) || ''
  // OTP-LOGIN affordance — a "Sign in with OTP" / "Login via OTP" / "Use OTP" control. When the page demands a
  // password (and Junior may not have it, or the account OTPs a new device), the RIGHT move is to log in with a
  // ONE-TIME CODE instead: click this, then read the OTP from the messages (SMS-forwarding/WhatsApp/Gmail).
  // A small model doesn't reach for this on its own (Manvir: "there was a clear 'login via OTP' button and it
  // didn't use it") — so name it explicitly and tell the plan to PREFER it over the password.
  const otpLoginBtn = els.find(e => !e.field && /\b(otp|one.?time (code|password|pin))\b/i.test(e.name || '') && /\b(sign ?in|log ?in|login|use|via|with|get|send|request|receive|continue|email|sms)\b/i.test(e.name || ''))?.name
    || els.find(e => !e.field && /^(sign ?in|log ?in|login|continue) with (an )?(otp|one.?time)|^(use|via|get|send|request) (an )?otp|^login via otp$|^otp$/i.test((e.name || '').trim()))?.name || ''
  // ORDER-REVIEW detection + TOTAL — only trust a total when we're genuinely on the final review page (a
  // place-order button AND order-summary/address/payment context), so the "confirm total first" flow never
  // reports a stray ₹ off a listing page (the ₹18/₹1,099 garbage reads). Total = the amount adjacent to an
  // "Order total"/"Grand total"/"Amount payable" LABEL, not any random price on the page.
  const review = await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const body = (document.body?.innerText || '')
    const hasPlaceOrder = [...document.querySelectorAll('a,button,input[type=submit],input[type=button],[role=button]')].some(b => /place (your |the )?order|pay now|complete (the )?(purchase|order|payment)|confirm (order|and pay|& pay)/i.test(clean(b.innerText || b.value || b.getAttribute('aria-label') || '')))
    const m = body.match(/(order total|grand total|amount payable|total payable|total amount|order summary)[^₹$£€\d]{0,24}(₹|rs\.?|inr|\$|£|€)\s*([\d,]+(?:\.\d{1,2})?)/i)
    const total = m ? clean((m[2] + m[3]).replace(/rs\.?/i, '₹')) : ''
    const isReview = hasPlaceOrder && /order (total|summary)|review (your )?(order|items)|grand total|delivery address|shipping address|payment method|placing (your |the )?order/i.test(body)
    return { hasPlaceOrder, total, isReview }
  }).catch(() => ({ hasPlaceOrder: false, total: '', isReview: false }))
  const summary = [
    `This is ${type}.`,
    // A modal takes PRIORITY — while it's open, only its own buttons work.
    modalBtns ? `A popup/dialog is OPEN and blocks the rest of the page — you MUST click one of ITS buttons: ${modalBtns.map(b => `"${b}"`).join(', ')}. Pick the one matching the goal (e.g. "View Cart"/"Checkout"/"Proceed"); do NOT click anything behind the popup.` : '',
    hasSearch ? 'There is a search box.' : '',
    onResultsList ? `There is a list of ${items.length} items/results here — to open one, plan a step worded exactly like "open the first result" (or "open the <name> result"); do NOT click a nav category, filter, or menu.` : '',
    // On a CART/CHECKOUT page, name the forward button and DISMISS the recommendation clutter.
    /cart page|checkout page/.test(type) && forwardBtn ? `To move toward payment, the ONE button to click next is "${forwardBtn}". IGNORE every product recommendation/carousel and nav link on this page — they are NOT the task; only "${forwardBtn}" moves you forward.` : (/cart page|checkout page/.test(type) ? 'This is a cart/checkout page — click the button that proceeds to buy / checkout / place order; ignore product recommendations and nav links.' : ''),
    // On the PAYMENT step, point straight at the Cash-on-Delivery option (and away from the paid methods).
    codOption ? `For CASH ON DELIVERY, select the option "${codOption}" — do NOT pick Amazon Pay Balance, gift card, card, UPI or net-banking. After selecting it, click "Use this payment method" / "Continue" if shown, then Place Order.` : '',
    loggedIn ? 'You are ALREADY SIGNED IN — do NOT enter login details or click Sign in again; continue toward the goal (open the cart → checkout → address → payment).' : '',
    hasPassword && !loggedIn ? 'There is a login form (a username/email field and a password field).' : '',
    // PREFER OTP-login when it's offered — Junior can read the one-time code; it doesn't need the password.
    otpLoginBtn && !loggedIn ? `You can sign in with a ONE-TIME CODE instead of a password — click "${otpLoginBtn}", then a step to enter the OTP (Junior reads the code from the messages). PREFER this OTP route over typing a password.` : '',
    cartN > 0 && !/cart page|checkout/i.test(type) ? `There ${cartN === 1 ? 'is 1 item' : 'are ' + cartN + ' items'} ALREADY in the cart — do NOT add to cart again; the NEXT step toward buying is to OPEN THE CART, then Checkout.` : (hasCart && !/cart|checkout/i.test(type) ? 'There is a cart icon.' : ''),
    // Name the form's EXACT fields (with state) so the plan fills every empty one and INVENTS NONE.
    formFields.length >= 2 && !hasPassword ? `This form's ONLY fields are: ${formFields.map(f => `"${f.name}"${f.filled ? ' (already filled)' : ' (EMPTY — fill it)'}`).join(', ')}. Do NOT invent any other field (no email/phone/etc. unless it is listed). Fill each EMPTY field, then click Continue/Submit.` : '',
    error ? `⚠ There is an ERROR on the page: "${error}" — your next step MUST address it (fill/refill the field it names, or choose a different item).` : '',
  ].filter(Boolean).join(' ')
  return { type, summary, items: items.length, hasSearch, hasPassword, hasCart, cartN, fields, emptyFields, error, dead, modalBtns, loggedIn, forwardBtn, otpLoginBtn, codOption, atReview: review.isReview, orderTotal: review.total, hasPlaceOrder: review.hasPlaceOrder }
}

export { collectInteractive, uiSignature, observe, contentItems, clearBlockers }
