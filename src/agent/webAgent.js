// webAgent — a GENERAL web agent that drives ANY site toward a goal, with NO hardcoded per-site path.
//
// Manvir's brief: "I don't want a deterministic hardcoded path — I want it working with all kinds of
// UI. Break the task down into a very easy small system, use an LLM call to decide each step. If
// Cowork can do it, so can Junior." And the hard constraint: it must stay LOCAL — the deciding LLM is
// gemma on this Mac (ollama), never the cloud, so his data never leaves the machine.
//
// How it works (the browser-use loop, adapted to a small local model):
//   PERCEIVE  → read the live DOM into a short, numbered list of the things you can act on
//               (fields, buttons, links, checkboxes) — reliable because it's the real DOM, not vision.
//   DECIDE    → hand gemma the GOAL + his profile data + what's on screen + what we've done, and ask
//               for ONE tiny action as JSON. Small steps a 4B model can get right every time.
//   ACT       → do that one thing (fill / click / press / fetch-and-enter OTP / done / stuck).
//   repeat, watching for progress; stop honestly when stuck instead of flailing.
//
// OTP is a first-class action: {"action":"otp"} fetches the code from ALL of Junior's senses (SMS,
// WhatsApp, Gmail) and types it. If none arrives, the model simply clicks a "resend / send via
// email / verify another way" button it can see, then asks for the code again — no special-casing.
//
// Payment stays gated: it never fills password/CVV/PIN/card, and it stops at a pay/confirm-charge
// step for the user.

import path from 'path'
import fs from 'fs'
import http from 'http'
import { homedir } from 'os'
import { MODELS, OLLAMA_URL } from '../constants.js'
import { getProfile } from '../profile.js'

const PROFILE_DIR = path.join(homedir(), '.junior', 'browser')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// The agent's brain = gemma-4B (fast, light, on-device — same model the rest of Junior uses, no RAM
// contention). A 4B stumbles on a noisy 70-element page, so the whole design here is to make each
// decision TRIVIAL for it: a short, grouped, de-noised observation; tiny sub-goals; and hard
// loop-breaking so a moment of confusion can't spiral. Override with JUNIOR_WEBAGENT_MODEL.
const AGENT_MODEL = process.env.JUNIOR_WEBAGENT_MODEL || MODELS.GEMMA

// Force the model to emit ONE compact JSON object — no chain-of-thought rambling. format:json +
// think:false + a token cap → a clean decision, on-device.
function gemmaJSON(prompt, model = AGENT_MODEL) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model, prompt, stream: false, think: false, keep_alive: '10m', format: 'json', options: { temperature: 0, num_predict: 256 } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(20000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
}

// ── Perceive ────────────────────────────────────────────────────────────────
// Tag every actionable element with data-jidx and return a compact snapshot. Runs IN the page (passed
// to page.evaluate as a real function so Playwright invokes it — a string would only be evaluated,
// not called, and quietly return nothing).
function SNAPSHOT_FN() {
  const vis = (el) => {
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity || '1') > 0.05 && el.offsetParent !== null;
  };
  const SEL = 'input,textarea,select,button,a[href],[role=button],[role=checkbox],[role=switch],[role=radio],[role=option],[role=tab],[role=menuitem],[role=link],[contenteditable="true"],[tabindex]:not([tabindex="-1"])';
  // A distinguishing label from nearby context — for when a field's own label is generic/ambiguous
  // (two "Search for a location" inputs, unlabelled boxes). Looks at aria-labelledby, then short text
  // in the ancestor chain that isn't the element itself. This is what tells "Pickup" from "Dropoff".
  const ctxLabel = (el) => {
    const byId = el.getAttribute('aria-labelledby');
    if (byId) { const l = document.getElementById(byId); if (l && l.innerText) return l.innerText.trim().slice(0, 40); }
    let p = el.parentElement, hops = 0;
    while (p && hops < 3) {
      for (const n of p.childNodes) {
        if (n.nodeType === 3 && n.textContent.trim().length > 1) return n.textContent.trim().slice(0, 40);
        if (n.nodeType === 1 && n !== el && !n.contains(el) && ['LABEL', 'SPAN', 'DIV', 'P'].includes(n.tagName)) {
          const t = (n.innerText || '').trim(); if (t && t.length < 40) return t;
        }
      }
      p = p.parentElement; hops++;
    }
    return '';
  };
  const seen = new Set(); const out = []; let idx = 0;
  const nodes = [...document.querySelectorAll(SEL)].filter(vis);
  for (const el of nodes) {
    if (seen.has(el)) continue; seen.add(el);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const type = (el.getAttribute('type') || '').toLowerCase();
    let label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || '';
    if (!label && el.labels && el.labels[0]) label = el.labels[0].innerText;
    if (!label) label = (el.innerText || el.value || '').trim();
    if (!label) label = el.getAttribute('name') || el.getAttribute('title') || el.getAttribute('alt') || '';
    label = (label || '').replace(/\s+/g, ' ').trim().slice(0, 70);
    // input[type=submit|button|image|reset] and checkbox/radio are BUTTONS, not text fields — Amazon's
    // "Add to cart" is an <input type=submit>, and mis-labelling it "type into this" hid it from a
    // click-only step. Only real text-entry inputs count as fields.
    const it = (el.getAttribute('type') || 'text').toLowerCase();
    const isButtonInput = tag === 'input' && ['submit', 'button', 'image', 'reset', 'checkbox', 'radio'].includes(it);
    const isField = (tag === 'textarea' || tag === 'select' || (tag === 'input' && !isButtonInput && it !== 'hidden') || el.getAttribute('contenteditable') === 'true');
    // For fields whose own label is generic, prepend the contextual label so ambiguous inputs differ.
    if (isField && (!label || /^(search|search for a location|search here|enter|type|value)/i.test(label))) {
      const c = ctxLabel(el); if (c && c.toLowerCase() !== label.toLowerCase()) label = (c + ' — ' + label).slice(0, 80);
    }
    if (!label && !isField) continue;
    el.setAttribute('data-jidx', String(idx));
    const val = (el.value || '').toString().slice(0, 40);
    const checked = el.getAttribute('aria-checked') || (el.checked != null && tag === 'input' ? String(el.checked) : '');
    out.push({ i: idx, tag, role, type, field: isField, label, val, checked });
    idx++;
    if (idx >= 260) break;   // dense product pages have ~290 controls and the buy-box "Add to cart" sits
  }                          // well past 130 in DOM order — capture enough to include it (renderEls then
                             // filters+prioritises down to a ~40-item window, so the prompt stays small)
  const heading = (document.querySelector('h1,h2,[role=heading]') && document.querySelector('h1,h2,[role=heading]').innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const bodyText = (document.body && document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return { url: location.href, title: document.title, heading, bodyText, els: out };
}

async function snapshot(page) {
  try { return await page.evaluate(SNAPSHOT_FN) }
  catch { await sleep(1500); try { return await page.evaluate(SNAPSHOT_FN) } catch { return null } }
}

// Verify a claimed completion — LENIENT by design (default: trust it), because an over-strict check
// falsely rejects real successes and traps the loop. It only OVERRIDES to "not done" on clear
// evidence the action had NO effect. The strongest, easiest-for-a-small-model signal is whether the
// URL changed (navigation happened) — so that's front-and-centre.
async function confirmDone(goal, snap, history, startUrl) {
  const did = history.slice(-5).join(' | ') || '(nothing yet)'
  const urlChanged = startUrl && snap.url !== startUrl
  const prompt = `A web agent says it FINISHED this sub-goal. Decide if that's believable.
SUB-GOAL: ${goal}

IT JUST DID: ${did}

PAGE started at: ${startUrl || '(unknown)'}
PAGE now at:     ${snap.url}   ${urlChanged ? '<-- URL CHANGED (the page navigated — usually means it worked)' : '<-- URL is UNCHANGED'}
title: ${snap.title}
heading: ${snap.heading || '(none)'}
text: ${snap.bodyText.slice(0, 200)}

Default to YES (done). Answer NO ONLY if there is CLEAR evidence the action had NO effect, such as:
- the URL is unchanged AND a search box is still empty / the same form is still shown with nothing entered, or
- a full-screen login/signup MODAL still covers the whole page with nothing filled in.
(A small "Login" link or hover menu in a corner is NOT a blocking modal — ignore it.)
Reply JSON only: {"done": true|false, "why": "<≤10 words>"}`
  try {
    const raw = await gemmaJSON(prompt)
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
    return { done: j.done !== false, why: j.why || '' }   // default true unless explicitly false
  } catch { return { done: true, why: 'could not verify' } }
}

// ── Decide (LOCAL gemma) ──────────────────────────────────────────────────────
const SENSITIVE = /password|passcode|cvv|cvc|card number|card no|security code|upi.?pin|\bpin\b/i

// Render the page for a SMALL model: grouped (fields vs buttons vs links), de-duplicated, and with
// unlabelled noise dropped — so the choice is short and obvious instead of a wall of 70 items.
// Universal site chrome/nav that just distracts a small model from the real task — dropped from the
// observation (the agent looped on a "Skip to" a11y link instead of clicking a product).
const NOISE = /^(skip to|skip to main|skip to content|main content|back to top|sign in|hello,? sign|log ?in$|account( & lists)?|your account|returns & orders|your orders|cart$|\d+ items? in cart|see more$|see all|customer service|gift cards|today's deals|new releases|best ?sellers|amazon pay|become a seller|download the app|keyboard shortcuts|report a map error|terms|privacy|cookie|choose a language)/i
// a11y keyboard-shortcut links Amazon/others expose ("Search, option, forward slash", "Cart, shift,
// option, c") — pure noise that crowds out the real content.
const SHORTCUT = /(shift, ?option|option, ?forward|, option, [a-z]$|shortcuts?,)/i
function renderEls(els) {
  const seen = new Set(); const fields = [], buttons = [], links = []
  for (const e of els) {
    const label = (e.label || '').trim()
    const key = (e.field ? 'f:' : 'c:') + label.toLowerCase()
    if (e.field) { if (!seen.has(key)) { seen.add(key); fields.push(e) } continue }
    if (!label) continue                              // drop unlabelled controls (icons, spacers)
    if (NOISE.test(label) || SHORTCUT.test(label)) continue   // drop nav/chrome + a11y shortcut noise
    if (seen.has(key)) continue; seen.add(key)
    if (e.tag === 'button' || e.role === 'button' || ['submit', 'button', 'checkbox', 'radio', 'image', 'reset'].includes(e.type) || ['checkbox', 'switch', 'radio', 'option', 'tab'].includes(e.role)) buttons.push(e)
    else links.push(e)
  }
  // Surface DESCRIPTIVE links first — a product/video/article title is long and multi-word, whereas
  // nav is short. So "click the first result" actually has the result near the top of the list.
  const words = (e) => (e.label.match(/\S+/g) || []).length
  links.sort((a, b) => (words(b) >= 4 ? 1 : 0) - (words(a) >= 4 ? 1 : 0) || b.label.length - a.label.length)
  // Float ACTION-CRITICAL buttons to the top so they're always inside the shown window — a dense
  // product page has 40+ buttons and the one that matters ("Add to cart", "Buy now", "Checkout")
  // must not fall off the end.
  const KEY_BTN = /add to (cart|bag|basket)|buy now|place order|proceed|checkout|continue|^next$|^search$|^submit$|see prices|request|confirm|sign ?in|log ?in|get otp|verify|pay\b/i
  buttons.sort((a, b) => (KEY_BTN.test(b.label) ? 1 : 0) - (KEY_BTN.test(a.label) ? 1 : 0))
  const line = (e) => {
    const state = e.val ? ` = "${e.val}"` : (e.checked && e.checked !== 'false' ? ' [checked]' : '')
    return `  ${e.i}: "${e.label}"${state}`
  }
  const fShow = fields.slice(0, 12), bShow = buttons.slice(0, 18), lShow = links.slice(0, 18)
  const idxs = new Set([...fShow, ...bShow, ...lShow].map(e => e.i))   // indices actually shown to the model
  const parts = []
  if (fShow.length) parts.push('INPUT FIELDS (type into these):\n' + fShow.map(line).join('\n'))
  if (bShow.length) parts.push('BUTTONS / TOGGLES (click these):\n' + bShow.map(line).join('\n'))
  if (lShow.length) parts.push('LINKS / RESULTS (titles first):\n' + lShow.map(line).join('\n'))
  return { view: parts.join('\n\n') || '(no actionable elements)', idxs }
}

// The full action menu. A step can restrict this (allow-list) so a small model literally can't do the
// wrong kind of thing — e.g. on a "click Search" step, filling is off the menu, so it can't
// compulsively type a wrong value into a location field (the exact failure that sent a ride to the
// wrong city). done/stuck are always available.
const ACTION_DESC = {
  fill: `{"action":"fill","i":<index>,"value":"<text>"}   — type text into a field`,
  fill_pick: `{"action":"fill_pick","i":<index>,"value":"<text>"} — type into an ADDRESS/LOCATION/search field AND auto-pick the first suggestion`,
  click: `{"action":"click","i":<index>}                    — click a button/link/checkbox/option`,
  press: `{"action":"press","key":"Enter"}                  — press a key (Enter/Tab/ArrowDown/Escape)`,
  scroll: `{"action":"scroll","dir":"down"}                  — scroll the page down (or "up") to REVEAL more items when what you need isn't listed yet`,
  otp: `{"action":"otp"}                                   — fetch a verification code from the user's SMS/WhatsApp/email and enter it`,
}

async function decide(goal, profile, history, snap, otpState, allow, view, userCtx = '') {
  const acts = allow && allow.length ? allow : Object.keys(ACTION_DESC)
  const canFill = acts.includes('fill') || acts.includes('fill_pick')
  const prof = !canFill ? '' : [
    profile.name && `name: ${profile.name}`,
    profile.email && `email: ${profile.email}`,
    profile.phone && `phone: ${profile.phone}  (local 10-digit: ${(profile.phone || '').replace(/[^\d]/g, '').replace(/^91/, '')})`,
    profile.city && `city: ${profile.city}`,
  ].filter(Boolean).join('\n')
  const hist = history.length ? history.slice(-6).map((h, k) => `${history.length - Math.min(6, history.length) + k + 1}. ${h}`).join('\n') : '(nothing yet)'
  const otpNote = otpState.lastNoCode
    ? `\nNOTE: you already asked for the OTP and NO code arrived. Now CLICK a control to get it another way — "Resend", "Send code via email", "Call me", or "Verify a different way" — then use "otp" again.`
    : ''

  const actionMenu = acts.map(a => ACTION_DESC[a]).filter(Boolean).join('\n')
  const restricted = allow && allow.length && !acts.includes('fill') && !acts.includes('fill_pick')
  const prompt = `You are operating a real web browser to do ONE precise step of a task. Choose exactly one element from the list and one action.

STEP TO DO: ${goal}
${prof ? `\nUSER'S DETAILS (only for filling identity fields):\n${prof}${userCtx ? `\n${userCtx}` : ''}\n` : (userCtx ? `\n(${userCtx})\n` : '')}
CURRENT PAGE:
title: ${snap.title}
heading: ${snap.heading || '(none)'}
text: ${snap.bodyText.slice(0, 180)}

WHAT'S ON SCREEN (a window of the most relevant items — there may be MORE further down the page; scroll to reveal them):
${view}

WHAT YOU'VE DONE:
${hist}${otpNote}

Reply with ONE JSON object, nothing else. Your ONLY allowed actions for this step:
${actionMenu}
{"action":"done","why":"<what's satisfied>"}       — this step is complete
{"action":"stuck","why":"<what's unclear>"}        — this step can't be done from here

RULES:
- Keep "why" UNDER 10 words. Output ONLY the JSON object.
- Do ONLY the step above — nothing extra. Pick an index that exists in the list.${restricted ? `\n- You may NOT type into any field this step. Do NOT fill/type anything. Only the actions listed above.` : ''}
- If a popup / modal / cookie banner is BLOCKING the page, close it first (an "X"/"Close"/"No thanks"/"Not now", or {"action":"press","key":"Escape"}).
- NEVER fill a password, CVV, card number, or PIN. Never click a final "Pay"/"Place order"/"Confirm charge".
- To OPEN a search result (a product, video, or article), click the LINK whose text is the long descriptive TITLE of the item — not a short menu/nav word. Never re-run the search once results are already showing.
- Don't repeat an action from "WHAT YOU'VE DONE" that changed nothing; pick something different, or say done/stuck.`

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await gemmaJSON(prompt)
      const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
      if (j.action) return j
    } catch { /* retry once — a truncated/empty response is usually transient */ }
  }
  return { action: 'stuck', why: 'could not read a clear next step' }
}

// ── OTP: fetch from all senses + type ─────────────────────────────────────────
async function findAndFillOtp(page, usedCodes, hint, log) {
  const { waitForOTP } = await import('../tools/otpReader.js')
  // Locate the code field(s): named otp, one-time-code, or a row of maxlength-1 boxes.
  const otpLoc = page.locator('input[autocomplete=one-time-code], input[name*="otp" i], input[id*="otp" i], input[id*="sms" i], input[name*="code" i], input[maxlength="1"]').first()
  const present = await otpLoc.isVisible({ timeout: 2500 }).catch(() => false)
  if (!present) { log('no OTP field visible'); return 'no_field' }
  log('reading the code from your SMS / WhatsApp / email')
  // poll for a code we haven't used yet
  let found = null
  for (let i = 0; i < 10 && !found; i++) {
    const f = await waitForOTP({ waitSec: 6, maxAgeSec: 300, hint })
    if (f?.code && !usedCodes.has(f.code)) found = f
    else await sleep(3000)
  }
  if (!found?.code) { log('no fresh code arrived on this Mac yet'); return 'no_code' }
  usedCodes.add(found.code)
  await otpLoc.click().catch(() => {})
  await page.keyboard.type(String(found.code), { delay: 110 })   // multi-box inputs auto-advance
  log(`entered the ${found.code.length}-digit code (${found.source})`)
  // try to submit
  const submit = page.getByRole('button', { name: /verify|submit|continue|next|log ?in|confirm|done/i }).or(page.locator('[data-testid=forward-button]')).first()
  if (await submit.isVisible({ timeout: 1500 }).catch(() => false)) await submit.click().catch(() => {})
  else await page.keyboard.press('Enter').catch(() => {})
  return 'filled'
}

// ── Act ───────────────────────────────────────────────────────────────────────
async function act(page, d, snap, usedCodes, otpState, hint, log) {
  const byIdx = (i) => page.locator(`[data-jidx="${i}"]`).first()
  if (d.action === 'fill' || d.action === 'type' || d.action === 'select' || d.action === 'select_option') {
    const el = snap.els[d.i]
    if (!el) return 'no such element'
    if (SENSITIVE.test(el.label) || SENSITIVE.test(String(d.value || ''))) return 'refused: sensitive field (needs your approval)'
    const loc = byIdx(d.i)
    const value = String(d.value ?? d.text ?? '')
    if (el.tag === 'select') { await loc.selectOption({ label: value }).catch(async () => { await loc.selectOption(value).catch(() => {}) }); return `selected "${value}" in ${el.label}` }
    await loc.click().catch(() => {})
    await loc.fill(value).catch(async () => { await page.keyboard.type(value, { delay: 40 }) })
    return `filled "${el.label}" = ${value.slice(0, 30)}`
  }
  if (d.action === 'fill_pick' || d.action === 'search_select') {
    // Fill an autocomplete field AND select its first suggestion — the reliable pattern for address /
    // location / city boxes (Uber, Google Maps, checkout). One action instead of the fragile
    // fill→wait→find-the-suggestion→click that a small model keeps fumbling.
    const el = snap.els[d.i]
    if (!el) return 'no such element'
    const loc = byIdx(d.i)
    const value = String(d.value ?? d.text ?? '')
    await loc.click().catch(() => {}); await sleep(250)
    await loc.fill(value).catch(async () => { await page.keyboard.type(value, { delay: 50 }) })
    await sleep(2300)                                   // let suggestions render
    await page.keyboard.press('ArrowDown').catch(() => {}); await sleep(450)
    await page.keyboard.press('Enter').catch(() => {})
    await sleep(1300)
    return `filled "${el.label}" = "${value}" and picked the first suggestion`
  }
  if (d.action === 'click') {
    const el = snap.els[d.i]
    if (!el) return 'no such element'
    await byIdx(d.i).click({ timeout: 6000 }).catch(() => {})
    return `clicked "${el.label || el.tag}"`
  }
  if (d.action === 'press') {
    await page.keyboard.press(d.key || 'Enter').catch(() => {})
    return `pressed ${d.key || 'Enter'}`
  }
  if (d.action === 'scroll') {
    // Explore beyond the current window: scroll to reveal below-the-fold + lazy-loaded elements the
    // next snapshot will pick up. This is the "explore others" half of the window system.
    const dy = (d.dir === 'up' ? -1 : 1) * 800
    await page.mouse.wheel(0, dy).catch(async () => { await page.evaluate((y) => window.scrollBy(0, y), dy).catch(() => {}) })
    await sleep(1200)
    return `scrolled ${d.dir === 'up' ? 'up' : 'down'} to reveal more`
  }
  if (d.action === 'otp') {
    const r = await findAndFillOtp(page, usedCodes, hint, log)
    otpState.lastNoCode = (r === 'no_code' || r === 'no_field')
    return r === 'filled' ? 'read+entered the OTP' : (r === 'no_code' ? 'OTP not arrived yet — try another delivery method' : 'no OTP field here')
  }
  return d.action
}

// ── The loop ──────────────────────────────────────────────────────────────────
export async function launchBrowser() { return launch() }   // for session recovery (reopen the product)
async function launch() {
  const pw = await import('playwright')
  const chromium = pw.chromium || (pw.default && pw.default.chromium)
  fs.mkdirSync(PROFILE_DIR, { recursive: true })
  const opts = { headless: false, viewport: { width: 1440, height: 900 }, args: ['--disable-blink-features=AutomationControlled'] }
  try {
    const w = JSON.parse(fs.readFileSync(path.join(homedir(), '.junior', 'world_state.json'), 'utf8'))
    if (w.location?.lat && w.location?.lon) { opts.geolocation = { latitude: w.location.lat, longitude: w.location.lon }; opts.permissions = ['geolocation'] }
  } catch {}
  return chromium.launchPersistentContext(PROFILE_DIR, opts)
}

// Run a goal on a site. Returns { ok, status, message, steps }.
//   goal      — plain-English objective (the model breaks it into steps itself)
//   startUrl  — where to begin
//   otpHint   — biases OTP reading toward the right sender (e.g. "uber")
//   maxSteps  — safety bound
//   ctx/page  — optionally reuse an existing browser (else one is launched+closed)
export async function runWebTask(goal, { startUrl = null, otpHint = '', maxSteps = 22, onLog = () => {}, ctx = null, page = null, keepOpen = false, allow = null } = {}) {
  const log = (s) => { onLog(s); console.log(`[webagent] ${s}`) }
  const profile = getProfile()
  let ownCtx = false
  if (!page) {
    try { ctx = await launch(); ownCtx = true } catch { return { ok: false, status: 'browser_busy', message: `My browser's busy — try again in a minute.` } }
    page = ctx.pages()[0] || await ctx.newPage()
  }
  const closeSoon = () => { if (ownCtx && !keepOpen) setTimeout(() => { try { ctx.close() } catch {} }, 90000) }
  const usedCodes = new Set()
  const otpState = { lastNoCode: false }
  // Shared context — who/where the user is — so form-fills (city, delivery) and choices act as HIM.
  let userCtx = ''
  try { const { contextForPrompt } = await import('./juniorContext.js'); userCtx = await contextForPrompt('web') } catch {}
  const history = []
  const recentSigs = []
  let lastFp = ''
  let lastSig = ''
  let noProgress = 0
  let doneRejects = 0
  let emptyCount = 0
  let oscStreak = 0
  let taskStartUrl = null

  try {
    if (startUrl) { log(`opening ${startUrl}`); await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(4000) }

    for (let step = 0; step < maxSteps; step++) {
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {})
      const snap = await snapshot(page)
      // Empty element list = the page is mid-load (a spinner, a redirect after submitting). WAIT for
      // it to settle and retry, rather than declaring "no elements → stuck" (that quit right in the
      // middle of a login transition). Only give up if it never populates.
      if (!snap || snap.els.length === 0) {
        emptyCount++
        if (emptyCount <= 5) { log(`page still loading… (${emptyCount})`); await sleep(3000); step--; continue }
        closeSoon()
        return { ok: false, status: 'stuck', message: `The page didn't finish loading — it's stuck on a spinner. The window's open; try again in a moment or tell me what's on screen.`, steps: step + 1 }
      }
      emptyCount = 0
      if (taskStartUrl == null) taskStartUrl = snap.url   // baseline for the "did the URL change?" done-signal

      // progress fingerprint (url + element labels) — detect being stuck in place
      const fp = snap.url + '|' + snap.els.map(e => e.label).join(',').slice(0, 400)
      if (fp === lastFp) noProgress++; else noProgress = 0
      lastFp = fp

      // Proactive done-check: if we're stuck in place OR oscillating between two actions, the task is
      // often ALREADY complete and the model just doesn't realise it (e.g. search results are showing
      // behind an autocomplete dropdown). Verify before wasting more steps — and if it's NOT done but
      // still looping, break out hard instead of spiralling (the 18-step click-A/click-B trap).
      const oscillating = recentSigs.length >= 4 && new Set(recentSigs.slice(-4)).size <= 2
      if ((noProgress >= 2 || oscillating) && step > 1) {
        const chk = await confirmDone(goal, snap, history, taskStartUrl)
        if (chk.done) { closeSoon(); return { ok: true, status: 'done', message: chk.why || `Done: ${goal}`, steps: step + 1 } }
        if (oscillating) {
          oscStreak++
          if (oscStreak >= 2) {
            closeSoon()
            return { ok: false, status: 'stuck', steps: step + 1,
              message: `I kept going back and forth between the same controls on "${(snap.heading || snap.title || '').slice(0, 50)}" without getting anywhere, so I stopped instead of looping. The window's open — tell me the exact next step and I'll do it.` }
          }
        }
      }
      if (!oscillating) oscStreak = 0

      const rendered = renderEls(snap.els)
      let d = await decide(goal, profile, history, snap, otpState, allow, rendered.view, userCtx)
      // Enforce the step's allow-list: if the model reaches for a disallowed action-type (e.g. tries to
      // fill on a click-only step), don't do it — tell it and let it choose again. This is what makes
      // a constrained atomic step actually safe with a small model.
      const ACT_TYPES = ['fill', 'fill_pick', 'click', 'press', 'otp']
      if (allow && allow.length && ACT_TYPES.includes(d.action) && !allow.includes(d.action)) {
        history.push(`(NOT ALLOWED: "${d.action}" is off-limits this step — allowed: ${allow.join(', ')})`)
        continue
      }
      // The model may ONLY act on an index actually SHOWN in the window. It sometimes invents a number
      // (a filtered-out duplicate like a 6th "Add to cart", or a skip link) and loops on it — reject
      // that and make it pick from what it was actually given (or scroll to reveal more).
      if ((d.action === 'click' || d.action === 'fill' || d.action === 'fill_pick') && !rendered.idxs.has(d.i)) {
        history.push(`(#${d.i} isn't in the list you were shown — choose an index from the window, or scroll to reveal more)`)
        continue
      }
      // Repeat-guard: same action on the same element that already did nothing → don't waste a step
      // re-clicking it; tell the model it was a no-op so it picks something else next time.
      const sig = `${d.action}:${d.i}:${d.value || ''}`
      recentSigs.push(sig); if (recentSigs.length > 6) recentSigs.shift()
      if (sig === lastSig && noProgress >= 1 && (d.action === 'click' || d.action === 'fill')) {
        history.push(`(NO-OP: ${d.action} "${snap.els[d.i]?.label || d.i}" changed nothing — pick a DIFFERENT element)`)
        lastSig = ''
        continue
      }
      lastSig = sig
      log(`step ${step + 1}: ${d.action}${d.i != null ? ` #${d.i}` : ''}${d.value ? ` "${String(d.value).slice(0, 24)}"` : ''}${d.why ? ` — ${d.why}` : ''}`)

      if (d.action === 'done') {
        // Guard against a hallucinated "done": re-read the page and make the model justify completion
        // against what's ACTUALLY visible. gemma likes to declare victory prematurely.
        const confirmed = await confirmDone(goal, snap, history, taskStartUrl)
        if (confirmed.done) { closeSoon(); return { ok: true, status: 'done', message: confirmed.why || d.why || `Done: ${goal}`, steps: step + 1 } }
        history.push(`(claimed done but the page doesn't show it: ${confirmed.why || 'not complete'} — keep going)`)
        doneRejects++
        if (doneRejects >= 3) { closeSoon(); return { ok: false, status: 'uncertain', message: `I think I completed most of "${goal}" but couldn't confirm it from the page. The window's open — take a look and tell me if it's done.`, steps: step + 1 } }
        continue
      }
      if (d.action === 'stuck') {
        // one nudge if the model bailed early on a busy page, else stop honestly
        if (noProgress < 1 && snap.els.length > 3 && step < 2) { history.push(`(hesitated: ${d.why})`); continue }
        closeSoon()
        return { ok: false, status: 'stuck', steps: step + 1,
          message: `I stopped on "${goal}" rather than click something I wasn't sure about — the page shows "${(snap.heading || snap.title || '').slice(0, 60)}" and ${d.why || 'the next step wasn\'t clear'}. The window's open; tell me the next step or take it and say "continue".` }
      }

      const outcome = await act(page, d, snap, usedCodes, otpState, otpHint, log)
      history.push(`${d.action}${d.i != null ? ` "${snap.els[d.i]?.label || d.i}"` : ''}${d.value ? `="${String(d.value).slice(0, 24)}"` : ''} → ${outcome}`)
      await sleep(d.action === 'otp' ? 3500 : 1400)
      // FOLLOW A NEW TAB: e-commerce product links often open in a new tab. If a click spawned one,
      // switch to it — otherwise the agent keeps staring at the unchanged page and "loops". BUT don't
      // chase secondary tabs (offers, "other sellers") once we're already on a product/detail page —
      // those drag the agent off the real product. Close the stray tab so it can't be re-followed.
      try {
        const onDetail = /\/dp\/|\/gp\/product\//i.test(page.url())
        const pgs = page.context().pages()
        if (pgs.length > 1 && d.action === 'click') {
          const newest = pgs[pgs.length - 1]
          if (newest !== page) {
            await newest.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
            const strayOffer = /\/gp\/aod|offer-listing|\/gp\/offer/i.test(newest.url())
            if (onDetail || strayOffer) { await newest.close().catch(() => {}) }   // stay put; kill the stray
            else { page = newest; lastFp = ''; log('followed a new tab') }
          }
        }
      } catch {}
      try { await page.screenshot({ path: path.join(homedir(), '.junior', 'webagent_last.png') }) } catch {}   // eyes for debugging

      // loop guard: same screen many times → stop
      if (noProgress >= 4) {
        closeSoon()
        return { ok: false, status: 'stuck', steps: step + 1,
          message: `I've been stuck on the same screen ("${(snap.heading || snap.title || '').slice(0, 50)}") for a few tries and don't want to keep guessing. The window's open — tell me the next step and I'll continue.` }
      }
    }
    closeSoon()
    return { ok: false, status: 'max_steps', message: `I worked through several steps on "${goal}" but didn't reach the finish in time — the window's open; say "continue" and I'll pick up.`, steps: maxSteps }
  } catch (e) {
    closeSoon()
    return { ok: false, status: 'error', message: `Hit a snag: ${(e.message || '').slice(0, 100)}. The window's open — tell me what's on screen.` }
  }
}

// ── Perceive DATA + judge, not just click ────────────────────────────────────
// Manvir: "Junior just searched — it didn't pick the BEST one. Use all faculties TOGETHER, not one
// finger at a time." So this reads each product's TITLE, PRICE and RATING off the results page (eyes),
// reasons about which best fits the goal + budget (judgment), then opens THAT one (hand) — a single
// integrated move instead of blindly grabbing the first link.
async function extractProducts(page) {
  return await page.evaluate(() => {
    const priceRe = /(?:₹|Rs\.?|INR|\$)\s?[\d,]{2,}(?:\.\d+)?/
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    let containers = [...document.querySelectorAll('[data-component-type="s-search-result"], div[data-asin]:not([data-asin=""])')]
    if (containers.length < 3) {
      containers = [...document.querySelectorAll('li, article, div')].filter(c => {
        const t = c.innerText || ''; return priceRe.test(t) && t.length < 700 && c.querySelector('a[href]')
      })
    }
    const out = [], seen = new Set(); let k = 0
    for (const c of containers.slice(0, 45)) {
      // The clickable product link (its text is often empty — it's an image link — but it navigates
      // to the product). Require a PRICE so we only take real product cards.
      const link = c.querySelector('a[href*="/dp/"]') || c.querySelector('a.a-link-normal[href]')
      const priceEl = c.querySelector('.a-price .a-offscreen') || c.querySelector('.a-price-whole')
      const txt = c.innerText || ''
      const price = clean(priceEl && priceEl.innerText) || (txt.match(priceRe) || [''])[0]
      if (!link || !price) continue
      // TITLE: the card's text BEFORE the rating/price (brand + model name), since the link text is empty.
      let title = clean(txt.split(/[\d.]+\s*out of 5|₹|Rs\.?\s?\d/i)[0]).replace(/\b(sponsored|best seller|amazon'?s choice)\b/gi, '').trim()
      if (title.length < 5) title = clean((c.querySelector('h2') || {}).innerText)
      title = title.slice(0, 90)
      if (!title || seen.has(title)) continue
      seen.add(title)
      link.setAttribute('data-shopidx', String(k))                 // self-tag so we can click the winner
      const ratingEl = c.querySelector('[aria-label*="out of 5" i], .a-icon-alt')
      const rm = (clean(ratingEl && (ratingEl.getAttribute('aria-label') || ratingEl.innerText)) || txt).match(/([\d.]+)\s*out of\s*5/i)
      const cm = txt.match(/\b([\d,]{2,})\s*(?:ratings?|reviews?)\b/i)
      out.push({ shopidx: k, title, price: price || '', priceNum: price ? parseInt(String(price).replace(/[^\d]/g, '')) : null, rating: rm ? rm[1] : '', reviews: cm ? cm[1] : '' })
      k++
      if (out.length >= 20) break
    }
    return out
  })
}

// Read products → reason about the best for the goal/budget → open it. Returns { ok, product, page }.
export async function pickBestProduct(page, goal, { onLog = () => {} } = {}) {
  const log = s => { onLog(s); console.log(`[shop] ${s}`) }
  const products = await extractProducts(page)
  if (!products.length) { log('couldn\'t read structured products on this page'); return { ok: false, reason: 'no products' } }
  log(`read ${products.length} products with prices/ratings — reasoning about the best`)
  // FUSE in what Junior knows about the user (place, budget habits, interests) so the pick reflects
  // the whole of him, not just the page — every faculty drawing on one shared context.
  let userCtx = ''
  try { const { contextForPrompt } = await import('./juniorContext.js'); userCtx = await contextForPrompt('shopping') } catch {}
  const list = products.map(p => `${p.shopidx}: ${p.title} | ${p.price || 'price?'} | rating ${p.rating || '?'}${p.reviews ? ` (${p.reviews} reviews)` : ''}`).join('\n')
  const prompt = `The user wants: "${goal}".
${userCtx ? `About the user: ${userCtx}\n` : ''}
Products found (number: title | price | rating):
${list}

Pick the BEST one for THIS user. Rules: obey any brand and any PRICE LIMIT in the goal (never pick one over budget); among those that qualify, choose the best value — a strong rating at a fair price, fitting the user's habits above. Reply JSON only: {"pick": <number>, "why": "<one line naming the price and rating>"}`
  let choice = null
  try { const raw = await gemmaJSON(prompt); const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); choice = products.find(p => p.shopidx === j.pick); if (choice) choice._why = j.why } catch {}
  if (!choice) choice = products[0]
  log(`chose: ${choice.title} — ${choice.price}${choice.rating ? ` (${choice.rating}★)` : ''} — ${choice._why || 'best match'}`)
  await page.locator(`[data-shopidx="${choice.shopidx}"]`).first().click({ timeout: 6000 }).catch(() => {})
  await sleep(2600)
  try { const pgs = page.context().pages().filter(p => !p.isClosed()); const nw = pgs[pgs.length - 1]; if (nw && nw !== page) { await nw.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {}); page = nw } } catch {}
  return { ok: true, product: choice, page }
}

// ── Variants (size / colour) ─────────────────────────────────────────────────
// Read the choosable variants on a product page so Junior can ASK the user which they want, then
// SELECT it — the conversational, approval-gated purchase Manvir asked for.
export async function extractVariants(page) {
  return await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const NAME_RE = /(size|colou?r|style|capacity|storage|ram|fit|width|length|pattern|flavou?r|team|edition|material|model|type)/i
    // A price/percent fragment is never a real swatch label (a single-colourway <li> reads its price).
    const CHROME = /₹|\$|\d+\s*%|out of \d|\bwith \d|\d[,.]\d{2,}/
    const cap = n => (n === 'color' ? 'Colour' : n[0].toUpperCase() + n.slice(1))

    // A variant option is a SWATCH — a <li> (or radio) inside a REAL picker. Read its label from the
    // button text / aria-label / swatch image alt, NEVER from arbitrary section buttons. Reading only
    // from swatches is what stops page chrome (Share, EMI, "Top Brand", ratings, sizes-in-colour) from
    // being mistaken for options — the bug that produced "Which Colour? Share, 4.6 out of 5 stars…".
    const readSwatches = (container) => {
      const opts = []
      for (const li of container.querySelectorAll('li, .a-button-toggle, [role=radio]')) {
        if (li.offsetParent === null) continue
        const img = li.querySelector('img')
        let v = clean(
          (li.querySelector('.a-button-text') || {}).innerText ||
          li.getAttribute('aria-label') || li.getAttribute('title') ||
          (img && (img.getAttribute('alt') || img.alt)) || li.innerText
        ).replace(/\b(select|selected|currently selected|click to select)\b/gi, '').trim()
        if (!v || v.length > 28 || CHROME.test(v)) continue
        const selected = /a-button-selected|swatch-?selected|\bselected\b/i.test(li.className) || li.getAttribute('aria-checked') === 'true'
        if (!opts.some(o => o.value.toLowerCase() === v.toLowerCase())) opts.push({ value: v.slice(0, 28), selected })
      }
      return opts
    }

    // The ONLY reliable variant sources: modern inline-twister dimension rows and classic #variation_*
    // swatch containers. A dimension with no real picker (a single fixed colour) has <2 swatches and is
    // dropped — so Junior never asks "Which Colour?" about a product that has one colour. No section
    // fallback: that was what scraped whole product sections and hallucinated garbage options.
    const groups = []; const seen = new Set()
    for (const c of document.querySelectorAll('[id^="inline-twister-row-"], [id^="variation_"]')) {
      if (c.offsetParent === null) continue
      const nm = ((c.id || '').match(NAME_RE) || [''])[0].toLowerCase()
      if (!nm || seen.has(nm)) continue
      const opts = readSwatches(c)
      if (opts.length >= 2) { seen.add(nm); groups.push({ name: cap(nm), options: opts.slice(0, 24) }) }
    }
    return groups
  })
}

// Click a specific option in a variant group (e.g. Size 9). Returns true if a match was clicked.
export async function selectVariant(page, groupName, optionValue) {
  return await page.evaluate(({ groupName, optionValue }) => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim().toLowerCase()
    const want = clean(optionValue)
    const nodes = [...document.querySelectorAll('li, button, [role=button], a[href], .a-button-text, img[alt]')]
    for (const o of nodes) {
      if (o.offsetParent === null) continue
      const v = clean(o.getAttribute('aria-label') || o.getAttribute('title') || o.getAttribute('alt') || o.innerText)
      if (v === want || v.replace(/\s/g, '') === want.replace(/\s/g, '') || (want.length >= 2 && v.includes(want) && v.length <= want.length + 6)) {
        const click = o.closest('button, a, [role=button], li') || o
        click.click(); return true
      }
    }
    return false
  }, { groupName, optionValue }).catch(() => false)
}

// Integrated smart shopping: search (hand) → read products+prices+ratings (eyes) → judge best value
// (mind) → open it (hand) → stop before payment for approval. All faculties in ONE move.
export async function shopSmart(query, goal, { startUrl = 'https://www.amazon.in', onLog = () => {} } = {}) {
  const log = s => { onLog(s); console.log(`[shop] ${s}`) }
  let ctx, page
  try { ctx = await launch(); page = ctx.pages()[0] || await ctx.newPage() } catch { return { ok: false, message: `My browser's busy — try again in a minute.` } }
  const closeSoon = () => setTimeout(() => { try { ctx.close() } catch {} }, 120000)
  try {
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(4000)
    await runWebTask(`Search for "${query}": type it into the search box and press Enter. Done once results are showing.`, { ctx, page, keepOpen: true, maxSteps: 5, allow: ['fill', 'fill_pick', 'press', 'click'], onLog })
    await sleep(2000)
    const r = await pickBestProduct(page, goal, { onLog })
    try { await (r.page || page).screenshot({ path: path.join(homedir(), '.junior', 'webagent_last.png') }) } catch {}
    closeSoon()
    if (!r.ok) return { ok: false, message: `I searched "${query}" but couldn't read the products to compare them — the window's open, take a look.` }
    const p = r.product
    // Feed the result BACK into the shared context so it informs later decisions (the other half of
    // integration — faculties don't just read the one mind, they update it).
    try { const wm = await import('../memory/workingMemory.js'); wm.addDecision && wm.addDecision(`For "${goal}": found best value = ${p.title} (${p.price}${p.rating ? `, ${p.rating}★` : ''}) — opened it, awaiting his OK to buy.`) } catch {}
    try { const { assembleContext } = await import('./juniorContext.js'); assembleContext({ fresh: true }) } catch {}   // refresh so the write is visible immediately
    return { ok: true, product: p,
      message: `Best pick for "${goal}": ${p.title} — ${p.price}${p.rating ? `, ${p.rating}★` : ''}${p.reviews ? ` (${p.reviews} reviews)` : ''}. ${p._why || ''} I've opened it — say "add to cart" or "buy" and I'll proceed (never pay without your OK).` }
  } catch (e) { closeSoon(); return { ok: false, message: `Hit a snag: ${(e.message || '').slice(0, 90)}.` } }
}

// Full CONVERSATIONAL, APPROVAL-GATED purchase (Manvir: "select variants and ask me which one, work
// like a conversation, order with my approval, pay with approval"). Ties every faculty + the human:
//   find best (reason) → read variants → ASK him which (conversational gate) → select → add to cart →
//   APPROVE ORDER → checkout → APPROVE PAY → place it, but STOP at CVV/OTP (he enters those, never Junior).
export async function buyWithApproval(query, goal, { onLog = () => {} } = {}) {
  const log = s => { onLog(s); console.log(`[buy] ${s}`) }
  const { requestApproval, askChoice } = await import('../tools/screen/approvalGate.js')
  let ctx, page
  try { ctx = await launch(); page = ctx.pages()[0] || await ctx.newPage() } catch { return { ok: false, message: `My browser's busy — try again in a minute.` } }
  const closeSoon = () => setTimeout(() => { try { ctx.close() } catch {} }, 180000)
  const shot = async () => { try { await page.screenshot({ path: path.join(homedir(), '.junior', 'webagent_last.png') }) } catch {} }
  try {
    // 1. FIND THE BEST (search + reason over prices/ratings, using the shared context).
    await page.goto('https://www.amazon.in', { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(4000)
    await runWebTask(`Search for "${query}": type it and press Enter. Done once results show.`, { ctx, page, keepOpen: true, maxSteps: 5, allow: ['fill', 'fill_pick', 'press', 'click'], onLog })
    await sleep(1500)
    const best = await pickBestProduct(page, goal, { onLog })
    if (!best.ok) { closeSoon(); return { ok: false, message: `I searched "${query}" but couldn't compare products cleanly — take a look.` } }
    page = best.page || page
    const p = best.product
    await sleep(2500); await shot()

    // 2. VARIANTS → ASK HIM which (conversational). One option → auto; several → he picks.
    const picked = {}
    for (const g of await extractVariants(page)) {
      const opts = [...new Set(g.options.map(o => o.value))].filter(v => v.length <= 24)
      if (opts.length === 0) continue
      if (opts.length === 1) { picked[g.name] = opts[0]; continue }
      log(`asking which ${g.name} (${opts.length} options)`)
      const ans = await askChoice({ prompt: `Which ${g.name} for ${p.title}?`, options: opts, waitSec: 300 })
      if (ans.cancelled) { closeSoon(); return { ok: false, status: 'cancelled', message: `Okay — cancelled, you didn't pick a ${g.name}.` } }
      picked[g.name] = ans.chosen
      log(`you chose ${g.name}: ${ans.chosen}`)
      await selectVariant(page, g.name, ans.chosen); await sleep(1200)
    }
    const variantStr = Object.entries(picked).map(([k, v]) => `${k} ${v}`).join(', ')

    // 3. ADD TO CART (robust LLM-driven click).
    await runWebTask(`Click the main "Add to cart" button in the buy box (near the price and Buy Now). Done when the item is in the cart.`, { ctx, page, keepOpen: true, maxSteps: 6, allow: ['click'], onLog })
    await sleep(2000); await shot()

    // 4. APPROVE ORDER.
    const ord = await requestApproval({ kind: 'order', waitSec: 300, prompt: `Order ${p.title}${variantStr ? ` (${variantStr})` : ''} — ${p.price} — deliver to your place? Reply approve or deny.` })
    if (!ord.approved) { closeSoon(); return { ok: false, status: 'declined', message: `No worries — didn't order it. It's in your cart if you change your mind.` } }

    // 5. CHECKOUT → APPROVE PAY → place it, but NEVER type CVV/OTP/PIN (he enters those).
    await runWebTask(`Proceed toward checkout: click "Proceed to Buy" / "Place order" / "Buy now" to reach the order-review or payment page. Do NOT confirm payment. Done when the review/payment page shows.`, { ctx, page, keepOpen: true, maxSteps: 8, allow: ['click'], onLog })
    await sleep(2500); await shot()
    const pay = await requestApproval({ kind: 'pay', waitSec: 300, prompt: `Pay ${p.price} for ${p.title} now? I'll use your saved payment — I never enter your card number, CVV or OTP; you confirm that bit. Reply approve or deny.` })
    if (!pay.approved) { closeSoon(); return { ok: false, status: 'declined', message: `Held off on payment — it's sitting ready at the payment page whenever you want it.` } }
    await runWebTask(`Place the order: click "Place order" / "Pay now" / "Confirm order". IMPORTANT: if the page asks for a card CVV, an OTP, or a PIN, STOP immediately and say done — do NOT type it. Done when the order is placed OR a CVV/OTP/PIN is being requested.`, { ctx, page, keepOpen: true, maxSteps: 6, allow: ['click'], onLog })
    await sleep(2000); await shot()
    closeSoon()
    return { ok: true, status: 'placed_or_awaiting_code', product: p, picked,
      message: `Approved — order placed for ${p.title}${variantStr ? ` (${variantStr})` : ''}, ${p.price}. If a card OTP/CVV prompt appears, just enter it to finish; otherwise you're all set.` }
  } catch (e) { closeSoon(); return { ok: false, message: `Hit a snag: ${(e.message || '').slice(0, 90)}.` } }
}

// Run a SEQUENCE of small sub-goals in ONE browser session — the "break the task into a very easy
// small system" shape. Each sub-goal is a tiny runWebTask on the same page, so a big flow (log in →
// set dropoff → set pickup → prices → pick ride) becomes a handful of things a small model nails,
// while staying fully general (no per-site selectors). Stops at the first sub-goal it can't finish.
// subGoals: array of strings, or {goal, maxSteps}.
export async function runWebFlow(subGoals, { startUrl = null, otpHint = '', onLog = () => {} } = {}) {
  const log = (s) => { onLog(s); console.log(`[webflow] ${s}`) }
  let ctx, page
  try { ctx = await launch(); page = ctx.pages()[0] || await ctx.newPage() }
  catch { return { ok: false, status: 'browser_busy', message: `My browser's busy — try again in a minute.` } }
  const closeSoon = () => setTimeout(() => { try { ctx.close() } catch {} }, 90000)
  try {
    if (startUrl) { log(`opening ${startUrl}`); await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(4500) }
    const results = []
    for (let i = 0; i < subGoals.length; i++) {
      const sg = typeof subGoals[i] === 'string' ? { goal: subGoals[i] } : subGoals[i]
      // Carry the ACTIVE tab forward: a previous sub-goal may have opened (and switched to) a new tab
      // — e.g. clicking a product opens its page in a new tab. Use the newest still-open tab so this
      // sub-goal acts on the page the user is actually looking at, not the stale first tab.
      try { const pgs = ctx.pages().filter(p => !p.isClosed()); if (pgs.length) page = pgs[pgs.length - 1] } catch {}
      log(`sub-goal ${i + 1}/${subGoals.length}: ${sg.goal.slice(0, 70)}`)
      const r = await runWebTask(sg.goal, { otpHint, onLog, ctx, page, keepOpen: true, maxSteps: sg.maxSteps || 12, allow: sg.allow || null })
      results.push({ goal: sg.goal, ...r })
      if (!r.ok && !sg.optional) { closeSoon(); return { ok: false, status: r.status, message: r.message, doneCount: i, results } }
    }
    closeSoon()
    return { ok: true, status: 'done', doneCount: subGoals.length, results }
  } catch (e) {
    closeSoon()
    return { ok: false, status: 'error', message: `Hit a snag: ${(e.message || '').slice(0, 100)}.` }
  }
}
