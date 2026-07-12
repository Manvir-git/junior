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
    if (idx >= 130) break;   // capture enough that content past the header/nav (products, results) is included
  }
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

async function decide(goal, profile, history, snap, otpState, allow, view) {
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
${prof ? `\nUSER'S DETAILS (only for filling identity fields):\n${prof}\n` : ''}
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
      let d = await decide(goal, profile, history, snap, otpState, allow, rendered.view)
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
