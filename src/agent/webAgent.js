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
function gemmaJSON(prompt, model = AGENT_MODEL, numPredict = 256) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model, prompt, stream: false, think: false, keep_alive: '10m', format: 'json', options: { temperature: 0, num_predict: numPredict } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(30000, () => { req.destroy(); resolve('') })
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
async function extractProducts(page, resultSel = null) {
  return await page.evaluate((resultSel) => {
    // Currency-AGNOSTIC price — ₹/Rs/$/€/£/¥/AED… read from the page, never assume INR (works on any locale).
    const priceRe = /(?:₹|rs\.?|inr|\$|us\$|€|£|¥|aed|dhs|sar|₨|৳|₦|r\$)\s?[\d.,]{2,}(?:\.\d+)?/i
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    // Real search results only — never the "related / customers also viewed / sponsored" CAROUSELS. Try the
    // platform's known result selector, then Amazon's, then a GENERIC "card with a price + a product link"
    // heuristic so this works on platforms we've never seen (structure-agnostic).
    let containers = resultSel ? [...document.querySelectorAll(resultSel)] : []
    if (containers.length < 3) containers = [...document.querySelectorAll('[data-component-type="s-search-result"]')]
    if (containers.length < 3) {
      const isCarousel = c => c.closest('.a-carousel, [data-a-carousel-options], #similarities_feature_div, #sims-consolidated, [cel_widget_id*="similarities" i], [id*="sponsoredProducts" i], [data-cel-widget*="carousel" i], [class*="carousel" i], [class*="related" i], [class*="recommend" i]')
      const looksProductLink = a => a && /\/(dp|gp\/product|p|product|item|itm|itemdp|buy)\/|\/[A-Za-z0-9-]+\/p\//i.test(a.getAttribute('href') || '')
      containers = [...document.querySelectorAll('div[data-asin]:not([data-asin=""]), [data-id], li, article, div')].filter(c => {
        if (isCarousel(c)) return false
        const t = c.innerText || ''; return priceRe.test(t) && t.length < 700 && [...c.querySelectorAll('a[href]')].some(looksProductLink)
      })
    }
    const out = [], seen = new Set(); let k = 0
    for (const c of containers.slice(0, 60)) {
      // The clickable product link — Amazon's /dp/ if present, else ANY product-looking link (works on
      // Flipkart /p/, generic /product/ /item/ storefronts). Require a PRICE so we only take real cards.
      const dpLink = c.querySelector('a[href*="/dp/"]')                 // the clean Amazon link, if present
      const prodLink = dpLink || [...c.querySelectorAll('a[href]')].find(a => /\/(dp|gp\/product|p|product|item|itm|buy)\/|\/[A-Za-z0-9-]+\/p\//i.test(a.getAttribute('href') || ''))
      const link = prodLink || c.querySelector('a.a-link-normal[href]') || c.querySelector('a[href]')
      const priceEl = c.querySelector('.a-price .a-offscreen') || c.querySelector('.a-price-whole') || c.querySelector('[class*="price" i]')
      const txt = c.innerText || ''
      const price = clean(priceEl && priceEl.innerText) || (txt.match(priceRe) || [''])[0]
      if (!link || !price) continue
      // TITLE: the card's text BEFORE the rating/price (brand + model). Strip the swatch-count chrome
      // Amazon prepends ("+8 other colors/patterns") and sponsored/choice badges.
      let title = clean(txt.split(/[\d.]+\s*out of 5|₹|Rs\.?\s?\d/i)[0])
      if (title.replace(/^\+?\s*\d*\s*other colou?rs?\s*\/?\s*patterns?/i, '').trim().length < 5) title = clean((c.querySelector('h2') || {}).innerText)
      title = title.replace(/^\+?\s*\d*\s*other colou?rs?\s*\/?\s*patterns?/i, '').replace(/\b(sponsored|best seller|amazon'?s choice)\b/gi, '').replace(/^[\s|·—-]+/, '').trim()
      title = title.slice(0, 90)
      if (!title || seen.has(title)) continue
      seen.add(title)
      link.setAttribute('data-shopidx', String(k))                 // self-tag so we can click the winner
      const ratingEl = c.querySelector('[aria-label*="out of 5" i], .a-icon-alt')
      const rm = (clean(ratingEl && (ratingEl.getAttribute('aria-label') || ratingEl.innerText)) || txt).match(/([\d.]+)\s*out of\s*5/i)
      const cm = txt.match(/\b([\d,]{2,})\s*(?:ratings?|reviews?)\b/i)
      // Currency/structure-agnostic rating fallback — Flipkart & many stores show "4.1 (1,234)" (rating
      // then review count in parens). Gives BOTH so cross-platform ranking is fair, not Amazon-biased.
      let rating = rm ? rm[1] : '', reviews = cm ? cm[1] : ''
      if (!rating) { const fk = txt.match(/\b([1-5](?:\.\d)?)\s*\(\s*([\d,]{1,})\s*\)/); if (fk) { rating = fk[1]; reviews = reviews || fk[2] } }
      // CLEAN /dp/ product URL — lets us reopen the EXACT pick later (durable). Sponsored cards wrap the
      // link in /sspa/click?...&url=%2Fdp%2FXXXX; unwrap that so we store a real product URL, not a
      // tracking redirect (which ensureOnProduct can't match by ASIN → false "drifted" → rebuild loop).
      let url = ''
      try {
        if (dpLink) { const a = new URL(dpLink.getAttribute('href'), location.origin); const m = a.pathname.match(/\/dp\/[A-Z0-9]+/i); url = m ? location.origin + m[0] : a.href }
        else { const a = new URL(link.getAttribute('href'), location.origin); const inner = a.searchParams.get('url'); if (inner) { const u2 = new URL(inner, location.origin); const m = u2.pathname.match(/\/dp\/[A-Z0-9]+/i); url = m ? location.origin + m[0] : u2.origin + u2.pathname } else url = a.origin + a.pathname }   // strip tracking query on generic platforms too
      } catch {}
      // DELIVERY: Amazon shows "Get it by <date>" / "FREE delivery <date>" / "…as soon as Tomorrow".
      // Parse to a day-offset so Junior can rank by soonest arrival ("shortest delivery time").
      let delivery = '', deliveryDays = null
      const dm = txt.match(/(?:get it|free delivery|delivery|arriv\w*)[^.\n]{0,40}?(today|tomorrow|overnight|(?:by\s+)?(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s*\d{0,2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2})/i)
      if (dm) {
        delivery = clean(dm[0]).slice(0, 50)
        const when = dm[1].toLowerCase()
        if (/today|overnight/.test(when)) deliveryDays = 0
        else if (/tomorrow/.test(when)) deliveryDays = 1
        else { try { const now = new Date(); const parsed = new Date(when.replace(/^by\s+/, '') + (/\d{4}/.test(when) ? '' : ' ' + now.getFullYear())); if (!isNaN(parsed)) { let d = Math.round((parsed - now) / 86400000); if (d < 0) d += 365; deliveryDays = Math.max(0, Math.min(d, 60)) } } catch {} }
      }
      out.push({ shopidx: k, title, price: price || '', priceNum: price ? parseInt(String(price).replace(/[^\d]/g, '')) : null, rating, reviews, url, delivery, deliveryDays })
      k++
      if (out.length >= 40) break
    }
    return out
  }, resultSel)
}

// Does a product meet a numeric SPEC (e.g. ≥500 bytes)? Reads the value from its TITLE, incl. known NFC
// chip families (NTAG213=144B, 215=504B, 216=888B…). Returns { meets, known, found } — "known:false" means
// the title didn't state it (would need PDP exploration to be sure) so Junior shouldn't assume it passes.
const NTAG_BYTES = { ntag210: 48, ntag212: 128, ntag213: 144, ntag215: 504, ntag216: 888, ntag203: 144 }
const CAPACITY_UNIT = /^(byte|kb|mb|gb|tb|mah|mhz|ghz|dpi|ppi|hz|rpm|w|watt|psi)$/   // "at least" semantics
const WEIGHT_BASE = { mg: 0.001, g: 1, gm: 1, gram: 1, kg: 1000 }                    // → grams
const VOLUME_BASE = { ml: 1, l: 1000, litre: 1000, liter: 1000 }                     // → ml
function specCheck(title, spec) {
  const t = String(title).toLowerCase()
  // CAPACITY (storage, battery, clock…) — user wants AT LEAST this; take the max value in the title.
  if (CAPACITY_UNIT.test(spec.unit)) {
    const vals = []
    const re = new RegExp('(\\d[\\d,]*(?:\\.\\d+)?)\\s*' + spec.unit + 's?\\b', 'gi')
    let m; while ((m = re.exec(t))) vals.push(parseFloat(m[1].replace(/,/g, '')))
    if (/^byte/.test(spec.unit)) for (const k in NTAG_BYTES) if (t.includes(k)) vals.push(NTAG_BYTES[k])
    if (!vals.length) return { meets: false, known: false, found: null }
    const best = Math.max(...vals)
    return { meets: best >= spec.value * 0.999, known: true, found: `${best} ${spec.unit}` }
  }
  // MEASURE (weight/volume) — "about this much": normalise g/kg/ml/L to a base unit and take the CLOSEST
  // value; a 500g ask shouldn't match a 5kg drum. Meets if within 0.5×–2× of what was asked.
  const base = WEIGHT_BASE[spec.unit] ? WEIGHT_BASE : VOLUME_BASE[spec.unit] ? VOLUME_BASE : null
  if (base) {
    const want = spec.value * base[spec.unit]
    const unitRe = base === WEIGHT_BASE ? /(\d[\d.]*)\s*(mg|kg|gm|gram|g)\b/gi : /(\d[\d.]*)\s*(ml|litre|liter|l)\b/gi
    const found = []; let m; while ((m = unitRe.exec(t))) { const f = base[m[2].toLowerCase()]; if (f) found.push(parseFloat(m[1]) * f) }
    if (!found.length) return { meets: false, known: false, found: null }
    const closest = found.reduce((a, b) => Math.abs(b - want) < Math.abs(a - want) ? b : a)
    const disp = base === WEIGHT_BASE ? (closest >= 1000 ? `${closest / 1000}kg` : `${closest}g`) : (closest >= 1000 ? `${closest / 1000}L` : `${closest}ml`)
    return { meets: closest >= want * 0.5 && closest <= want * 2, known: true, found: disp }
  }
  // Generic same-unit fallback.
  const vals = []
  const re = new RegExp('(\\d[\\d,]*(?:\\.\\d+)?)\\s*' + spec.unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 's?\\b', 'gi')
  let m; while ((m = re.exec(t))) vals.push(parseFloat(m[1].replace(/,/g, '')))
  if (!vals.length) return { meets: false, known: false, found: null }
  const best = Math.max(...vals)
  return { meets: best >= spec.value * 0.999, known: true, found: `${best} ${spec.unit}` }
}

// Parse the CONSTRAINTS from a goal — not just a ceiling. Junior should act on what was actually asked:
//   "under 5000"          → { priceMax: 5000 }
//   "near/around 5000"    → { target: 5000, priceMin: 4000, priceMax: 6000 }   (a band, not a ceiling)
//   "between 3000 and 5000"/"3000-5000" → { priceMin: 3000, priceMax: 5000 }
//   "over/above 2000"     → { priceMin: 2000 }
//   "memory foam", "waterproof", "leather"… → { features: [...] }  (verified per-product, not by search)
export function parseConstraints(goal) {
  const g = String(goal || '').toLowerCase()
  const val = raw => /k\b/.test(raw) ? Math.round(parseFloat(raw) * 1000) : parseInt(String(raw).replace(/[^\d]/g, ''))
  const NUM = '(\\d+(?:\\.\\d+)?\\s*k|\\d[\\d,]{2,})'
  let priceMin = null, priceMax = null, target = null, m
  if ((m = g.match(new RegExp(`(?:between\\s*)?(?:₹|rs\\.?)?\\s*${NUM}\\s*(?:to|-|–|and)\\s*(?:₹|rs\\.?)?\\s*${NUM}`)))) { priceMin = val(m[1]); priceMax = val(m[2]) }
  if (priceMax == null && (m = g.match(new RegExp(`(?:near|around|about|approx\\w*|~|close to|roughly|in the range of|price range)\\s*(?:₹|rs\\.?)?\\s*${NUM}`)))) { target = val(m[1]); priceMin = Math.round(target * 0.8); priceMax = Math.round(target * 1.2) }
  if (priceMax == null && (m = g.match(new RegExp(`(?:under|below|upto|up to|within|less than|max|budget(?:\\s*of)?|cheaper than)\\s*(?:₹|rs\\.?)?\\s*${NUM}`)))) priceMax = val(m[1])
  if (priceMin == null && (m = g.match(new RegExp(`(?:over|above|more than|at least|minimum|min)\\s*(?:₹|rs\\.?)?\\s*${NUM}`)))) priceMin = val(m[1])
  if (priceMin == null && priceMax == null && target == null && (m = g.match(new RegExp(`(?:₹|rs\\.?|inr)\\s*${NUM}`)))) priceMax = val(m[1])   // bare "₹5000" → ceiling
  // Feature constraints — real attributes the search box can't reliably filter; matched against each
  // product's title/details (exploration) rather than assumed from the query.
  const FEATURES = ['memory foam', 'waterproof', 'water resistant', 'water-resistant', 'anti-skid', 'anti skid', 'breathable', 'leather', 'suede', 'mesh', 'lightweight', 'cushioned', 'extra cushion', 'arch support', 'non slip', 'non-slip', 'slip resistant', 'orthopedic', 'wide fit', 'vegan', 'gore-tex', 'gore tex']
  const features = FEATURES.filter(f => g.includes(f))
  // Numeric SPEC constraints — "500 byte storage", "128gb", "8gb ram", "1000mah", "500 ml". A capacity/
  // spec the user wants AT LEAST; enforced against each product (not assumable from the search box). Pack/
  // piece units are NOT specs — they're quantity (below).
  const specs = []
  // Longer units first so "kg"/"mg"/"ml" win over bare "g"/"l"; bare g/gm/l still need a digit before them.
  const SPEC_RE = /(\d[\d,]*(?:\.\d+)?)\s*(bytes?|gb|tb|kb|mb|mah|mhz|ghz|litres?|liters?|ml|mg|kg|grams?|gm|g|watts?|inch|cm|mm|dpi|ppi|hz|rpm|psi|l)\b/gi
  let sm; while ((sm = SPEC_RE.exec(g))) specs.push({ value: parseFloat(sm[1].replace(/,/g, '')), unit: sm[2].toLowerCase().replace(/s$/, ''), raw: sm[0].trim() })
  // QUANTITY — how many the user needs (packs vary hugely). Separate from specs so we can prefer the pack
  // that best matches (≥ wanted, closest). "10 pcs", "pack of 20", "need 5", "5 tags".
  let quantity = null
  const qm = g.match(/\b(?:pack of|set of)\s*(\d{1,4})\b/i) || g.match(/\b(\d{1,4})\s*(?:pcs?|pieces?|packs?|tags?|stickers?|cards?|nos|units?|count)\b/i) || g.match(/\bneed\s+(\d{1,4})\b/i) || g.match(/\bquant\w*\s*(?:of|:)?\s*(\d{1,4})\b/i)
  if (qm) quantity = parseInt(qm[1])
  // Delivery preference — "shortest/fastest/quickest delivery", "same/next day", "get it soonest".
  const fastDelivery = /\b(short|fast|quick|soon|earl|same.?day|next.?day)\w*\b[^.]{0,24}\b(deliver|shipping|arriv|ship)/i.test(g) || /\b(deliver|shipping)\w*\b[^.]{0,24}\b(short|fast|quick|soon|earl|today|tomorrow|same.?day|next.?day)/i.test(g)
  return { priceMin, priceMax, target, features, specs, quantity, fastDelivery }
}

// Pack size a listing offers, from its title ("100PCS", "Pack of 20", "Set of 10", "30 Tags").
export function packSize(title) {
  const t = String(title || '')
  const m = t.match(/\b(?:pack|set) of\s*(\d{1,4})\b/i) || t.match(/\b(\d{1,4})\s*(?:pcs?|pieces?|packs?|tags?|stickers?|cards?|count|nos)\b/i)
  return m ? parseInt(m[1]) : null
}

// DISCOVER which constraint AXES actually matter for THIS product, by reading the real listings — Manvir:
// "each product type has its own constraints; multani mitti sells by weight, some by quantity, some by
// quality/subscription — handle them dynamically." Instead of a fixed price/quantity script, we detect
// the dominant axis (weight / volume / quantity / grade / subscription) and collect the real options on
// offer, so Junior can clarify/filter on the RIGHT dimension for whatever's being bought.
const AXIS_DEFS = [
  { key: 'weight', re: /(\d[\d.]*)\s*(kg|g|gm|gram|mg)\b/i, label: 'weight', ask: 'how much do you need' },
  { key: 'volume', re: /(\d[\d.]*)\s*(l|ml|litre|liter)\b/i, label: 'volume', ask: 'what size' },
  { key: 'quantity', re: /\b(?:pack|set) of\s*(\d{1,4})\b|\b(\d{1,4})\s*(?:pcs?|pieces?|tags?|count|nos)\b/i, label: 'quantity', ask: 'how many do you need' },
  { key: 'grade', re: /\b(premium|organic|pure|natural|grade\s*[a-c]|food.?grade|100%|certified|export quality)\b/i, label: 'quality', ask: 'any quality preference' },
  { key: 'subscription', re: /\b(subscribe|subscription|monthly|auto.?deliver)\b/i, label: 'subscription', ask: 'one-time or subscription' },
]
export function discoverAxes(products) {
  const titles = products.map(p => p.title || '')
  const n = Math.max(titles.length, 1)
  const out = {}
  for (const ax of AXIS_DEFS) {
    const hits = titles.filter(t => ax.re.test(t))
    if (hits.length / n < 0.25) continue
    // collect the distinct option values offered for this axis (e.g. 100g/200g/500g)
    const opts = [...new Set(hits.map(t => { const m = t.match(ax.re); return m ? (m[0] || '').replace(/\s+/g, '').toLowerCase() : null }).filter(Boolean))]
    out[ax.key] = { label: ax.label, ask: ax.ask, options: opts.slice(0, 8), frac: hits.length / n }
  }
  return out
}

// The CORE product to search for, stripped of constraint clauses. Manvir's "nfc tag with 500byte storage
// and the ones with shortest delivery" must search "nfc tag" — the specs/delivery are constraints, not
// search words (Amazon's box can't match them and they poison relevance).
export function coreQuery(goal) {
  let q = String(goal || '').toLowerCase()
  q = q.replace(/^.*?\b(buy|order|find|get|search for|look for|purchase)\b\s+/i, '')
  q = q.replace(/\b(with|that has|that have|having|which has|featuring|and the ones?|and one|the ones?)\b.*$/i, ' ')   // drop the constraint clause
  q = q.replace(/\b(under|below|over|above|near|around|between|upto|up to|less than|cheaper than)\b.*$/i, ' ')          // drop price clause
  q = q.replace(/\b(short|fast|quick|soon|earl)\w*\b[^.]{0,20}\b(deliver|shipping|arriv)\w*/gi, ' ')                     // stray delivery words
  q = q.replace(/\b(for me|please|the best|best|a|an|the|me)\b/gi, ' ')
  q = q.replace(/[₹]|\brs\.?\b|\d[\d,]*\s*(bytes?|kb|mb|gb|tb|mah|mhz|ml|k)\b/gi, ' ')
  return q.replace(/\s+/g, ' ').trim()
}

// The effective price ceiling for filtering (max, or a band's upper edge). Kept for callers that only
// need a single number.
function parseBudget(goal) {
  const c = parseConstraints(goal)
  return c.priceMax || (c.target ? Math.round(c.target * 1.2) : null)
}

const _reviewsNum = p => parseInt(String(p.reviews || '').replace(/[^\d]/g, '')) || 0
const _ratingNum = p => parseFloat(p.rating) || 0

// Keep only products matching the BRAND/distinctive term the user named. Category/qualifier words are
// stripped first, so "best adidas running shoes under 5k" → brand "adidas"; "wireless mouse" → "wireless".
// If nothing matches (brand absent from results), don't filter — better to compare all than show nothing.
function brandFilter(products, goal) {
  const GENERIC = /\b(best|top|cheap|cheapest|good|great|nice|running|sports?|sport|casual|walking|gym|training|shoes?|sneakers?|footwear|mouse|keyboard|laptop|phone|mobile|smartphone|tablet|shirt|tshirt|t-shirt|jeans|watch|smartwatch|bag|backpack|bottle|earbuds?|earphones?|headphones?|headset|speaker|charger|cable|for|me|the|a|an|of|to|buy|order|find|get|please|under|below|budget|around|upto|within|rs|inr|men|man|mens|women|woman|womens|kids?|boys?|girls?|unisex|adult|size|with|and|pair|new)\b/gi
  const tokens = String(goal || '').toLowerCase().replace(/[₹]/g, ' ').replace(/\d[\d,]*/g, ' ').replace(GENERIC, ' ').replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3)
  const brand = tokens[0]
  if (!brand) return { products, brand: null }
  const hit = products.filter(p => p.title.toLowerCase().includes(brand))
  return hit.length ? { products: hit, brand } : { products, brand: null }
}

// gemma reads each shortlisted product's NAME/type/price and judges whether the FEATURES are worth the
// money — concrete pros/cons + a verdict — so Junior compares on value, not just star rating. Manvir:
// "consider the features and see if they are worth the money." Deterministic fallback if gemma fumbles.
async function featureVerdicts(shortlist, goal, budget) {
  const list = shortlist.map((p, i) => `${i + 1}. ${p.title} — ${p.price || 'price?'}${p.rating ? `, ${p.rating}★` : ''}`).join('\n')
  const prompt = `The user wants: "${goal}"${budget ? ` (budget up to ₹${budget})` : ''}.
For EACH product below, infer its likely FEATURES from the model name/brand/type and judge whether those features are WORTH ITS PRICE (cushioning, build, use-case, brand tech). Compare them.
${list}
Reply JSON only: {"items":[{"n":1,"pros":["short feature pro","another"],"cons":["short con"],"worth":"great value | fair | overpriced — one short reason tied to features vs price"}]}`
  try {
    const raw = await gemmaJSON(prompt, undefined, 700)   // 3 items × pros/cons/worth needs room — else it truncates
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
    if (Array.isArray(j.items)) return j.items
  } catch {}
  return null
}

// A fingerprint of the page's STABLE structure — the set of non-random element ids. Two pages of the same
// UI share almost all of these; a redesign changes them. This is how Junior tells "same UI" from "changed".
export async function uiSignature(page) {
  return await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(e => e.id)
      .filter(id => /^[a-zA-Z][\w-]{2,40}$/.test(id) && !/\d{3,}/.test(id))   // drop random/numeric ids
    return [...new Set(ids)].slice(0, 250)
  }).catch(() => [])
}

// ── smartStep — the ONE adaptive-action primitive every step flows through ──────────────────────────
// Manvir: "dynamic determinism isn't just sizes — it's EVERY step; be a smart agent, not a hardcoded bot."
// So for each step: (1) trust a LEARNED selector only when the UI signature still matches (a site can
// redesign anytime), (2) else try the KNOWN defaults, (3) VERIFY the step actually did what it should —
// never act blindly, (4) fall back to EXPLORATION (the gemma loop) on an unknown/changed UI, and (5)
// remember what worked, tagged with the UI it worked on. Any step (search, variant, cart, checkout) is
// just a different {key, knownSelectors, verify, exploreTask}.
export async function smartStep(page, { key, knownSelectors = [], action, verify, exploreTask, allow = ['click'], onLog = () => {} }) {
  const { getStep, recordStep, domainOf, uiSimilarity, UI_MATCH } = await import('./siteMemory.js')
  const domain = domainOf(page.url())
  const curUi = await uiSignature(page)
  const learned = getStep(domain, key)
  const sim = learned?.ui ? uiSimilarity(learned.ui, curUi) : 0
  const uiOk = sim >= UI_MATCH
  if (learned && !uiOk) onLog(`${key}: UI on ${domain} changed (${Math.round(sim * 100)}% match) — not trusting learned path, will re-explore`)
  const candidates = [uiOk ? learned.sel : null, ...knownSelectors].filter(Boolean)
  for (const sel of candidates) {
    try {
      const el = page.locator(sel).first()
      if (await el.count() && await el.isVisible().catch(() => false)) {
        await el.scrollIntoViewIfNeeded().catch(() => {})
        await (action ? action(el, sel) : el.click({ timeout: 5000 }))
        await sleep(2200)
        if (!verify || await verify(page)) {                 // VERIFY — don't trust the click blindly
          recordStep(domain, key, { sel, ui: curUi })        // learn it, tagged with this UI
          onLog(`${key}: ${uiOk && sel === learned?.sel ? 'LEARNED' : 'known'} selector ${sel} ✓`)
          return { ok: true, sel, learned: uiOk && sel === learned?.sel, explored: false }
        }
        onLog(`${key}: ${sel} clicked but verification failed — trying next`)
      }
    } catch {}
  }
  // Unknown or changed UI → EXPLORE with the gemma loop, verify, and remember the UI signature.
  onLog(`${key}: exploring (${learned ? 'UI changed' : 'no learned path'})`)
  await runWebTask(exploreTask, { ctx: page.context(), page, keepOpen: true, maxSteps: 6, allow, onLog })
  const ok = !verify || await verify(page)
  if (ok) recordStep(domain, key, { ui: curUi })             // at least remember the structure we handled
  return { ok, explored: true }
}

// Add-to-cart as a smartStep: learned/known selector when the UI matches, verify the cart actually changed,
// explore only on an unfamiliar/redesigned page. The template every other step follows.
export async function addToCart(page, { onLog = () => {} } = {}) {
  const { PLATFORMS, GENERIC, domainOf } = await import('./platforms.js')
  const known = (PLATFORMS[domainOf(page.url())]?.addToCart || []).concat(GENERIC.addToCart)   // platform + universal
  const cartCount = async () => { try { return await page.evaluate(() => parseInt((document.querySelector('#nav-cart-count, #nav-cart-count-container .a-size-mini, [class*="cart-count" i], [class*="cartCount" i]') || {}).textContent || '0') || 0) } catch { return 0 } }
  const before = await cartCount()
  return smartStep(page, {
    key: 'addToCart',
    knownSelectors: known,
    // VERIFY it worked: cart count went up, or a confirmation/checkout panel appeared.
    verify: async (p) => {
      if ((await cartCount()) > before) return true
      try { return await p.evaluate(() => /added to (your )?cart|proceed to (checkout|buy)/i.test(document.body.innerText) && !!document.querySelector('#sw-atc-confirmation, #attach-added-to-cart-message, #nav-cart-count')) } catch { return false }
    },
    exploreTask: `Click the main "Add to cart" button in the buy box (near the price and Buy Now). Done once it's in the cart.`,
    onLog,
  })
}

// Deterministic pros/cons from the hard data, used to fill any gaps gemma leaves.
function dataProsCons(p, peers, budget) {
  const pros = [], cons = []
  const rs = peers.map(_ratingNum), prices = peers.map(x => x.priceNum || Infinity).filter(x => x !== Infinity)
  const r = _ratingNum(p), pr = p.priceNum || Infinity
  if (r >= 4.95 && !_reviewsNum(p)) cons.push(`perfect ${r}★ but almost no reviews — rating unproven`)
  else if (r && r === Math.max(...rs)) pros.push(`highest rated here (${r}★)`)
  else if (r && rs.filter(Boolean).length > 1) cons.push(`${r}★ — below the top ${Math.max(...rs)}★`)
  if (prices.length && pr === Math.min(...prices)) pros.push(`easiest on the wallet (${p.price})`)
  if (prices.length && pr === Math.max(...prices)) cons.push(`priciest of these (${p.price})`)
  if (budget && pr !== Infinity && pr / budget < 0.35) cons.push(`very cheap for the budget — check the build`)
  if (!pros.length) pros.push(`solid all-rounder at ${p.price || 'this price'}`)
  if (!cons.length) cons.push(`nothing clearly against it`)
  return { pros, cons }
}

// Same results URL, page N — to sweep across pages while keeping the price-ascending sort.
function pageUrl(url, n) {
  try { const u = new URL(url); u.searchParams.set('page', String(n)); u.searchParams.set('ref', `sr_pg_${n}`); return u.href } catch { return url }
}

// Rank products quality-first ACROSS BATCHES (pages), decide if there's a CLEAR winner, and attach
// feature-based pros/cons + a worth-the-money verdict to the top few. Returns WITHOUT opening anything.
// Manvir: "pick the best per batch, then compare across batches → the best pair available." Because the
// results are price-ascending, we read page after page until an ENTIRE page is over budget, then rank the
// full accumulated in-budget set — so nothing affordable is missed, not just the first screen.
//   confident  → one pick clearly leads → caller opens it.
//   !confident → close call → caller shows the options and lets the user choose.
// Sweep a platform's result pages into a raw product list (tagged with the platform domain). Split out of
// rankProducts so SEVERAL platforms can be collected and then ranked together (cross-platform compare).
export async function collectProducts(page, goal, { maxBatches = 4, platform = null, onLog = () => {} } = {}) {
  const log = s => { onLog(s); console.log(`[shop] ${s}`) }
  const budget = parseBudget(goal)
  const baseUrl = page.url()
  const nextUrl = platform?.nextPageUrl || pageUrl
  const domain = (() => { try { return new URL(baseUrl).hostname.replace(/^www\./, '') } catch { return '' } })()
  const out = []; const seen = new Set()
  for (let b = 0; b < maxBatches; b++) {
    const batch = await extractProducts(page, platform?.resultSel || null)
    if (!batch.length) break
    let added = 0
    for (const p of batch) { const key = (p.url || p.title).toLowerCase(); if (seen.has(key)) continue; seen.add(key); p.platform = domain; out.push(p); added++ }
    const pagePastBudget = budget && batch.length >= 3 && batch.every(p => p.priceNum && p.priceNum > budget)
    log(`${domain} batch ${b + 1}: +${added} new (${out.length})${pagePastBudget ? ' — past budget, stop' : ''}`)
    if (pagePastBudget || added === 0) break
    if (b < maxBatches - 1) { try { await page.goto(nextUrl(baseUrl, b + 2), { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(2200) } catch { break } }
  }
  return out
}

// Collect from ONE platform's page then rank — the single-platform entry (unchanged behaviour).
export async function rankProducts(page, goal, { onLog = () => {}, maxBatches = 4, clarify: doClarify = true, platform = null } = {}) {
  const products = await collectProducts(page, goal, { maxBatches, platform, onLog })
  return rankList(products, goal, { onLog, clarify: doClarify })
}

// Rank a GIVEN product list (from one platform or merged across several). All the intelligence — brand,
// clarify, price/spec/quantity/delivery, confidence, feature verdicts, alternatives — lives here.
export async function rankList(allProducts, goal, { onLog = () => {}, clarify: doClarify = true } = {}) {
  const log = s => { onLog(s); console.log(`[shop] ${s}`) }
  const budget = parseBudget(goal)
  if (!allProducts.length) return { ok: false }
  // Honor the BRAND the user named: "best adidas shoes" must stay adidas, not jump to a higher-rated PUMA.
  // Distinctive term = the goal minus generic/category words; if products carry it, keep only those.
  const { products, brand } = brandFilter(allProducts, goal)
  if (brand) log(`brand "${brand}": ${products.length}/${allProducts.length} match — ranking within brand`)

  // CLARIFY the critical params a smart shopper would ask before committing — Manvir: "junior didn't ask
  // my price range or how many I need." Only when the ambiguity is IMPACTFUL and unstated, and only ONCE
  // (the re-run after his answer passes clarify:false so it never loops).
  if (doClarify) {
    const cc = parseConstraints(goal)
    const g = String(goal).toLowerCase()
    const prices = products.map(p => p.priceNum).filter(Boolean).sort((a, b) => a - b)
    // Robust range — 90th percentile as the "high" so one crazy wholesale listing (₹10 lakh) doesn't
    // distort the number Junior quotes.
    const lo = prices[0], hi = prices[Math.min(prices.length - 1, Math.floor(prices.length * 0.9))]
    const clarify = {}
    if (cc.priceMin == null && cc.priceMax == null && prices.length >= 4 && (hi >= lo * 3 || hi >= 1500)) clarify.budget = { lo, hi }
    // DYNAMIC axis — discover what dimension this product varies on and ask about the dominant one that
    // Manvir hasn't already specified (weight for multani mitti, quantity for tags, volume for liquids…).
    const axes = discoverAxes(products)
    const isSpecified = key =>
      (key === 'weight' && cc.specs.some(s => /^(kg|g|gram|gm|mg)$/.test(s.unit))) ||
      (key === 'volume' && cc.specs.some(s => /^(l|ml|litre|liter)$/.test(s.unit))) ||
      (key === 'quantity' && cc.quantity != null) ||
      (key === 'grade' && /\b(premium|organic|pure|natural|grade|food.?grade|certified|export)\b/i.test(g)) ||
      (key === 'subscription' && /\b(subscribe|subscription|one.?time|once)\b/i.test(g))
    for (const [key, ax] of Object.entries(axes).sort((a, b) => b[1].frac - a[1].frac)) {
      if (!isSpecified(key) && ax.options.length >= 2) { clarify.axis = { key, ask: ax.ask, options: ax.options }; break }
    }
    if (Object.keys(clarify).length) { log(`clarify: ${[clarify.budget && 'budget', clarify.axis && clarify.axis.key].filter(Boolean).join(' + ')}`); return { ok: true, clarify, priceLow: lo, priceHigh: hi } }
  }

  const quality = p => { const r = _ratingNum(p); if (!r) return 0; const trust = Math.min(_reviewsNum(p), 800) / 800; return r * (0.55 + 0.45 * trust) }
  const priced = products.filter(p => p.priceNum)
  // Apply the FULL price constraint — a range for "near/between", a ceiling for "under", a floor for "over".
  const { priceMin, priceMax, target, specs, quantity, fastDelivery } = parseConstraints(goal)
  const inRange = priced.filter(p => (priceMax == null || p.priceNum <= priceMax) && (priceMin == null || p.priceNum >= priceMin))
  // Nothing in the asked range → be honest, don't silently pick outside it. Report the nearest.
  if ((priceMin != null || priceMax != null) && priced.length && !inRange.length) {
    const nearRef = target || priceMax || priceMin
    const nearest = [...priced].sort((a, b) => Math.abs(a.priceNum - nearRef) - Math.abs(b.priceNum - nearRef))[0]
    const band = priceMin != null && priceMax != null ? `₹${priceMin}–₹${priceMax}` : priceMax != null ? `under ₹${priceMax}` : `over ₹${priceMin}`
    log(`no ${brand || ''} ${band} — nearest is ${nearest.price}`)
    return { ok: true, overBudget: true, band, brand, cheapest: nearest }
  }
  let pool = inRange.length ? inRange : priced.length ? priced : products

  // SPEC enforcement (e.g. "≥500 bytes") — Junior VERIFIES each product against the ask instead of
  // assuming. Reads the value from titles (incl. NFC chip families). Products that clearly MEET the spec
  // win; if none do, it keeps the ones it couldn't confirm (would need to open each PDP to be sure) and
  // says so — never silently offers a tag that fails the requirement.
  let specNote = ''
  if (specs?.length) {
    const checked = pool.map(p => ({ p, checks: specs.map(sp => ({ sp, ...specCheck(p.title, sp) })) }))
    const meetsAll = checked.filter(x => x.checks.every(c => c.meets)).map(x => x.p)
    const notFailed = checked.filter(x => x.checks.every(c => c.meets || !c.known)).map(x => x.p)   // meets or unstated
    const specStr = specs.map(s => `≥${s.value} ${s.unit}`).join(' & ')
    if (meetsAll.length) { pool = meetsAll; specNote = `${meetsAll.length} confirmed ${specStr}` }
    else if (notFailed.length) { pool = notFailed; specNote = `couldn't confirm ${specStr}`; var specUnconfirmed = true }   // don't auto-commit — flag it
    else { specNote = `none clearly meet ${specStr}`; var specFailed = true }   // honest: nothing matches → alternatives
    // tag each with its found spec value for display
    for (const { p, checks } of checked) p._spec = checks.map(c => c.known ? `${c.found} ${c.sp.unit}` : `${c.sp.unit}?`).join(', ')
    log(`spec: ${specNote}`)
  }

  // QUANTITY match — if Manvir said how many he needs, prefer the pack that best covers it (≥ wanted,
  // then closest to it); a "pack of 10" beats a 100-pack when he asked for 10.
  if (quantity != null) {
    const packFit = p => { const n = packSize(p.title); if (n == null) return 3; if (n >= quantity) return n - quantity < quantity * 2 ? 0 : 1; return 2 }  // 0=good cover, 1=way over, 2=under, 3=unknown
    pool = [...pool].sort((a, b) => packFit(a) - packFit(b))
    // keep the ones that cover the need if any exist
    const covering = pool.filter(p => { const n = packSize(p.title); return n != null && n >= quantity })
    if (covering.length) pool = covering
    log(`quantity ${quantity}: ${pool.length} packs cover it`)
  }

  // DELIVERY-first when asked ("shortest delivery time") — soonest arrival is the primary sort, then quality.
  const dDays = p => p.deliveryDays == null ? 99 : p.deliveryDays
  const packFit = p => { if (quantity == null) return 0; const n = packSize(p.title); return n != null && n >= quantity ? Math.abs(n - quantity) : 9999 }
  const ranked = [...pool].sort((a, b) =>
    (fastDelivery ? dDays(a) - dDays(b) : 0) ||
    (quantity != null ? packFit(a) - packFit(b) : 0) ||
    quality(b) - quality(a) || _reviewsNum(b) - _reviewsNum(a) || (a.priceNum || 1e9) - (b.priceNum || 1e9))
  if (fastDelivery) log(`delivery-first: soonest = ${ranked.slice(0, 3).map(p => `${p.title.slice(0, 18)} [${p.delivery || 'delivery?'}]`).join(' | ')}`)
  const top = ranked.slice(0, 3)
  // Clear winner ONLY when it's really unambiguous — one candidate, or a solid lead by a NON-suspicious
  // rating. Amazon hides review counts, so a bare 5.0★ is untrustworthy (usually 1-2 reviews); when the
  // leader is like that, or the field is tight, Junior offers the options and lets Manvir decide (his
  // rule: "if junior can't decide, give options + pros/cons"). Default is: show the comparison.
  const r0 = _ratingNum(top[0]), r1 = top[1] ? _ratingNum(top[1]) : 0
  const suspiciousTop = r0 >= 4.95 && !_reviewsNum(top[0])          // perfect score with no review evidence
  // Never auto-commit when a spec couldn't be confirmed or nothing matches — fall to options/alternatives.
  const confident = !specUnconfirmed && !specFailed && (ranked.length === 1 || (r0 >= 0.1 && r0 - r1 >= 0.5 && !suspiciousTop))
  const verdicts = await featureVerdicts(top, goal, budget)
  const choices = top.map((p, i) => {
    const v = verdicts && verdicts.find(x => x.n === i + 1)
    const fb = dataProsCons(p, top, budget)
    const cons = (v?.cons?.length ? v.cons : fb.cons).slice(0, 2)
    // Always flag an unverifiable perfect rating so Manvir judges it honestly, even when gemma didn't.
    if (_ratingNum(p) >= 4.95 && !_reviewsNum(p) && !cons.some(c => /review|unproven|unverif/i.test(c))) cons.unshift('perfect rating but few/no reviews — unverified')
    // Surface the spec Junior verified and the delivery ETA right in the pros, so the tradeoff is visible.
    const pros = (v?.pros?.length ? v.pros : fb.pros).slice(0, 3)
    if (p._spec) pros.unshift(`spec: ${p._spec}`)
    if (fastDelivery && p.delivery) pros.unshift(`delivery: ${p.delivery}`)
    return { product: p, pros: pros.slice(0, 4), cons: cons.slice(0, 3), worth: v?.worth || '', delivery: p.delivery || '', spec: p._spec || '', platform: p.platform || '' }
  })
  // The leader is solid (best of the field) but UNVERIFIED — no reviews to trust. That's the case where
  // Junior should TALK: "found a solid match, no reviews — proceed or explore more?" (Manvir's ask), rather
  // than silently pick or dump options.
  const unverifiedLeader = !confident && !specUnconfirmed && !specFailed && r0 > 0 && !_reviewsNum(top[0])
  const platforms = [...new Set(allProducts.map(p => p.platform).filter(Boolean))]
  log(`ranked ${pool.length}${platforms.length > 1 ? ` across ${platforms.join('+')}` : ''} → ${specFailed ? 'NO MATCH → alternatives' : specUnconfirmed ? 'spec unconfirmed → options+caveat' : confident ? 'clear winner' : unverifiedLeader ? 'unverified → proceed/explore' : 'options'}: ${top.map(p => `${p.title.slice(0, 18)}${p.platform ? '@' + p.platform.split('.')[0] : ''} ${p.price}`).join(' | ')}`)
  return { ok: true, budget, ranked, top, confident, unverifiedLeader, choices, specNote, noMatch: !!specFailed, noMatchReason: specFailed ? specNote : '', specUnconfirmed: !!specUnconfirmed, platforms }
}

// Back-compat single-pick entry (used by shopSmart): rank → open the top pick → return it.
export async function pickBestProduct(page, goal, { onLog = () => {} } = {}) {
  const r = await rankProducts(page, goal, { onLog })
  if (!r.ok) return { ok: false, reason: 'no products' }
  const choice = r.ranked[0]
  const c0 = r.choices[0]
  choice._why = c0?.worth || (c0 ? `${c0.pros.join(', ')}` : 'best quality within budget')
  if (choice.url) { try { await page.goto(choice.url, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(2500) } catch {} }
  else { await page.locator(`[data-shopidx="${choice.shopidx}"]`).first().click({ timeout: 6000 }).catch(() => {}); await sleep(2600); try { const pgs = page.context().pages().filter(p => !p.isClosed()); const nw = pgs[pgs.length - 1]; if (nw && nw !== page) { await nw.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {}); page = nw } } catch {} }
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

// The single fixed colourway of a product that has no colour PICKER (e.g. "FTWWHT/LGSOGR/MSILVE/CLBLUE"),
// read from the twister colour label / "Colour:" text. Lets Junior be honest ("comes in one colourway: X")
// instead of pretending it can show a colour that isn't offered.
export async function readSingleColour(page) {
  return await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const lbl = document.querySelector('#inline-twister-expanded-dimension-text-color_name, #variation_color_name .selection')
    if (lbl && clean(lbl.innerText)) return clean(lbl.innerText).slice(0, 40)
    for (const el of document.querySelectorAll('.a-row, .a-section, span, div')) {
      const t = clean(el.innerText)
      const m = /^colou?r\s*[:：]\s*([^₹|]+?)(?:\s*₹|\s*$)/i.exec(t.slice(0, 60))
      if (m && m[1].trim().length <= 40) return m[1].trim()
    }
    return ''
  }).catch(() => '')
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
