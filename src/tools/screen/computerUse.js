// computerUse — the autonomous screen agent. Give it a goal ("post this photo on Instagram",
// "reply to mom", "open Notes and write X") and it drives the REAL screen to do it: perceive
// (accessibility elements + coordinates, screenshot for vision) → decide the next action → act via
// mac_control → verify → repeat until done or stuck.
//
// GEMMA-FIRST: the AX element list is a numbered, labelled, coordinate-tagged menu, so the local
// model picks by number for ordinary UIs (free, fast). Escalates to Claude VISION only when the
// screen is canvas-heavy (few AX elements) or gemma stalls — same free-then-smart pattern as the
// LeetCode rail.

import { mac, screenRead } from './macControl.js'
import http from 'http'
import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const MAX_STEPS = 24
const stripThought = (s) => String(s || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\|channel>thought[\s\S]*?<\|message>/gi, '').trim()

// Robust JSON extraction from a small model's reply — 4B models fence in ```json, add trailing
// prose, use single quotes, or leave trailing commas. Pull the first BALANCED {...} and try a few
// repairs before giving up. This is what stops the "gemma vision unparseable" bail-outs mid-task.
function extractJson(s) {
  if (!s) return null
  const t = String(s).replace(/```(?:json)?/gi, '').trim()
  const start = t.indexOf('{')
  if (start < 0) return null
  let depth = 0, end = -1
  for (let i = start; i < t.length; i++) {
    if (t[i] === '{') depth++
    else if (t[i] === '}') { depth--; if (depth === 0) { end = i; break } }
  }
  const body = t.slice(start, end >= 0 ? end + 1 : t.lastIndexOf('}') + 1)
  for (const cand of [body, body.replace(/,\s*([}\]])/g, '$1'), body.replace(/'/g, '"').replace(/,\s*([}\]])/g, '$1')]) {
    try { const j = JSON.parse(cand); if (j && typeof j === 'object') return j } catch {}
  }
  return null
}

// ── VERIFY-BEFORE-DONE — the anti-false-done check (the old battery's #1 fix, now built). gemma has
// a proven habit of declaring victory on a page that merely LOOKS related (goal "pytorch/pytorch
// Issues tab" → clicked the global "Issues" nav → /issues/assigned → said "done"). So a "done" claim
// on a free goal is CHECKED against the actual page (URL + words + screenshot) before it's accepted.
// STRICT by design; on infra error it accepts (never block a task on an ollama hiccup) but says so.
export async function verifyDone(goal, url, pageText = [], somPath = null) {
  try {
    const { MODELS, OLLAMA_URL } = await import('../../constants.js')
    let b64 = ''
    try {
      const shot = somPath || join('/tmp', `junior_verify_${Date.now()}.png`)
      if (!somPath) {
        const cap = await mac.screenshot(shot)
        if (cap.ok) { try { const si = await mac.screenInfo(); if (si?.ok) { const { execFileSync } = await import('child_process'); execFileSync('sips', ['-z', String(si.pointsH), String(si.pointsW), shot], { timeout: 8000 }) } } catch {} }
      }
      b64 = fs.readFileSync(shot).toString('base64')
    } catch {}
    const words = pageText.slice(0, 14).map(t => `- ${t.s}`).join('\n')
    const prompt = `An operator claims this GOAL is now COMPLETE: "${goal}".
Current page URL: ${url || '(unknown)'}
Page text:\n${words || '(none)'}
LOOK at the screenshot. Be STRICT: the page must ACTUALLY show the goal accomplished. A page that is merely RELATED does NOT count — e.g. goal "open pytorch/pytorch Issues tab" but the page is github.com/issues/assigned (your own assigned issues) = NOT complete; goal "article about the Eiffel Tower" but the page is a different article = NOT complete.
Reply ONLY JSON: {"verified":true|false,"why":"one short sentence"}`
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, images: b64 ? [b64] : [], stream: false, think: false, keep_alive: '10m' })
    const res = await fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body })
    const j = extractJson((await res.json()).response || '')
    if (j && typeof j.verified === 'boolean') return { verified: j.verified, why: j.why || '' }
    // FAIL CLOSED — an unparseable/absent verifier answer must NOT be read as success. Saying "done"
    // when we couldn't confirm is the worst trust break; return not-confirmed so the caller retries or
    // reports honest uncertainty instead of a false "it's done".
    return { verified: false, why: 'couldn\'t confirm (verifier output unreadable)', unconfirmed: true }
  } catch (e) { return { verified: false, why: `couldn't confirm (verifier unavailable: ${e.message})`, unconfirmed: true } }
}

// ── LOCAL gemma vision — sees the screen ON-DEVICE (no cloud, no data leaving the Mac). Gemma
// READS the screen well but points imprecisely, so it's used to IDENTIFY the right element from the
// accessibility list (which carries exact coordinates) — never to guess raw pixels when avoidable.
export async function gemmaVisionDecide(goal, history, elements = [], lastOutcome = null, pageText = [], somPath = null) {
  const { MODELS } = await import('../../constants.js')
  const { OLLAMA_URL } = await import('../../constants.js')
  let b64 = ''
  if (somPath) {
    // OMNI EYES mode: the perception layer already produced a Set-of-Mark image — the page with a
    // numbered box drawn on every element, numbers matching the list below. The marks-on-image are
    // what a 4B actually grounds on (A/B: 0/3 raw → 3/3 marked). No fresh screenshot needed.
    try { b64 = fs.readFileSync(somPath).toString('base64') } catch { return { action: 'stuck', why: 'som read failed' } }
  } else {
    // screenshot resized to POINT dims (Retina-correct) so any coords map 1:1
    const shot = join('/tmp', `junior_cu_${Date.now()}.png`)
    const cap = await mac.screenshot(shot)
    if (!cap.ok) return { action: 'stuck', why: 'screenshot failed' }
    try { const si = await mac.screenInfo(); if (si?.ok) { const { execFileSync } = await import('child_process'); execFileSync('sips', ['-z', String(si.pointsH), String(si.pointsW), shot], { timeout: 8000 }) } } catch {}
    try { b64 = fs.readFileSync(shot).toString('base64') } catch { return { action: 'stuck', why: 'read failed' } }
  }
  const list = elements.filter(e => !somPath || e.interactive !== false).map(e => `${e.i}: [${e.role}${e.field ? '/field' : ''}] "${e.label}"${somPath ? ` @(${e.x},${e.y})` : ''}`).join('\n')
  const done = history.length ? `\nAlready did: ${history.slice(-5).join(' → ')}` : ''
  // FEEDBACK: tell gemma what its LAST action actually did. Without this it can't tell whether the
  // path is working — it clicked a dead button 15× because it never knew the clicks changed nothing.
  const feedback = lastOutcome ? `\n\n⚠️ RESULT OF YOUR LAST ACTION: ${lastOutcome.note}` : ''
  // READ THE WORDS: the page's instructions/labels — what a human reads to know the required steps.
  // Without this Junior saw a checkbox but never the sentence "select the items to cancel" next to it.
  const words = pageText.map(t => `${t.instruction ? '» ' : (t.heading ? '# ' : '- ')}${t.s}`).join('\n')
  const reads = words ? `\n\nWHAT THE PAGE SAYS — read this FIRST (» = an instruction telling you a required step):\n${words}\n` : ''
  const marked = somPath ? '\nThe screenshot has a NUMBERED BOX drawn on every control — the numbers on the image match the numbers in the list.' : ''
  const prompt = `You are operating a Mac by LOOKING at the screen. Goal: "${goal}".${done}${feedback}${reads}${marked}
CONTROLS you can click (number: [role] "label"):
${list || '(none)'}

First READ "WHAT THE PAGE SAYS" above — the instructions tell you the ORDER of steps (e.g. "select the items you want to cancel and choose a reason" means you must TICK an item checkbox AND pick a reason BEFORE the confirm button will work). Then LOOK at the screenshot and decide the SINGLE next action that satisfies the next required step.
STRONGLY prefer picking an element by its NUMBER from the controls list (their coordinates are exact). Only give raw x,y if the thing you can SEE is genuinely not in the list.
If your last action produced NO CHANGE, do NOT repeat it — a prerequisite is unmet (an item checkbox / a required option or reason must be selected FIRST). Do that prerequisite instead.
TYPING — pick the RIGHT box by reading its label:
• To search a WHOLE site for something, use the MAIN / header search box (e.g. "Search or jump to…"). Do NOT use a box scoped to a sub-section — labels like "Find a repository" (that searches only YOUR repos), "search this page", "filter results", "Ask ..." are the WRONG box for a site-wide search.
• If the task needs TWO inputs (a starting point AND a destination, a "from" AND a "to", origin/destination), find and fill the TWO SEPARATE fields one at a time — NEVER type the whole request as a sentence into one box.
• After filling a search box, SUBMIT it: press Enter, or click the matching result / suggestion.
If the page is BUSY and you're unsure what a section requires, use "focus" to read JUST that section closely (its instruction + its controls, fewer distractions) before acting.
Reply ONLY JSON:
{"action":"click","i":<number>,"why":"..."} · {"action":"type","i":<number>,"text":"..."} · {"action":"click","x":<px>,"y":<px>,"why":"..."} · {"action":"focus","i":<number>,"why":"look closely at this section"} · {"action":"key","combo":"return"} · {"action":"done"} · {"action":"stuck","why":"..."}
Never guess — if nothing on screen clearly fits the goal, say stuck.`
  const body = JSON.stringify({ model: MODELS.GEMMA, prompt, images: [b64], stream: false, think: false, keep_alive: '10m' })
  const raw = await new Promise((resolve) => {
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d)) })
    req.setTimeout(90000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
  try { fs.unlinkSync(shot) } catch {}
  try {
    let outer = null; try { outer = raw ? JSON.parse(raw) : null } catch {}
    const resp = stripThought(outer?.response || '')
    const j = extractJson(resp)
    if (!j || !j.action) return { action: 'stuck', why: 'gemma vision unparseable' }
    if (j.i != null && elements[j.i]) { j._el = elements[j.i]; j._vision = true }
    else j._vision = true
    return j
  } catch { return { action: 'stuck', why: 'gemma vision unparseable' } }
}

// ── App launching ──────────────────────────────────────────────────────────────
async function launchApp(name) {
  try { const { openApp } = await import('../macActions.js'); return await openApp(name) } catch { return null }
}

// ── Decide the next action from the element list (gemma) ────────────────────────
async function decideFromElements(goal, app, elements, history) {
  const { callLLM } = await import('../../agent/callLLM.js')
  const { MODELS } = await import('../../constants.js')
  const list = elements.map(e => `${e.i}: [${e.role}${e.field ? '/field' : ''}] "${e.label}"`).join('\n')
  const done = history.length ? `\nAlready did: ${history.slice(-6).join(' → ')}` : ''
  const prompt = `You are operating a Mac to accomplish a goal by controlling the real screen. Pick the SINGLE best next action.

GOAL: ${goal}
FRONT APP: ${app}${done}

INTERACTIVE ELEMENTS on screen (pick by number):
${list || '(none detected — the screen may be canvas/image-based)'}

Reply with ONLY one JSON object:
- click an element:   {"action":"click","i":<number>}
- type into a field:  {"action":"type","i":<number>,"text":"..."}   (click/focus it first if needed)
- press keys:         {"action":"key","combo":"cmd+c"}   (return, tab, esc, cmd+v, cmd+f …)
- open an app:        {"action":"open","app":"Instagram"}
- scroll:             {"action":"scroll","dy":-400}
- the goal is done:   {"action":"done"}
- genuinely stuck:    {"action":"stuck","why":"..."}

Rules:
- NEVER type into a field labelled password/OTP/CVV/PIN.
- CONFIDENCE: only act on an element that CLEARLY moves toward the goal. If NOTHING in the list clearly matches the next step, output {"action":"stuck","why":"nothing here matches — need to see the screen"}. It is FAR better to stop than to click a random element — a wrong click can do real damage.
- Do NOT repeat an action under "Already did" that changed nothing.
- Include a "why" on every click/type: {"action":"click","i":3,"why":"the 'Confirm' button"} — if you can't state why, don't do it. One step only.`
  try {
    let r = await callLLM([{ role: 'user', content: prompt }], null, MODELS.GEMMA, 0)
    r = stripThought(typeof r === 'string' ? r : r?.content ?? '')
    const j = JSON.parse(r.slice(r.indexOf('{'), r.lastIndexOf('}') + 1))
    if (!j.action) return { action: 'stuck', why: 'no decision' }
    // SAFETY: reject a click whose reason doesn't reference the chosen element's actual label — that's
    // the signature of a random guess. Require the pick's label to share a real word with the goal OR
    // the stated reason to name a concrete control. Otherwise force a look (vision) instead of guessing.
    if (j.action === 'click' && j.i != null) {
      const el = elements[j.i]
      if (el) {
        const gwords = new Set(String(goal).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3))
        const label = (el.label || '').toLowerCase()
        const reasonNamesControl = /\b(confirm|book|search|next|continue|submit|done|sign|login|send|pickup|drop|destination|address|where|location|field|button|input|first result|option)\b/i.test(j.why || '')
        const labelRelevant = [...gwords].some(w => label.includes(w)) || /confirm|book|search|next|continue|submit|pickup|drop|destination|address|location|where|sign|login/i.test(label)
        if (!reasonNamesControl && !labelRelevant) j._lowConfidence = true
      }
    }
    return j
  } catch { return { action: 'stuck', why: 'could not decide' } }
}

// ── Vision-GROUNDED decide — SEE the actual page, find what's relevant to the goal, act on it.
// This is the adaptive path (Manvir: "see what's on the page, find relevant things, work on it —
// not a fixed path that breaks"). Claude looks at the real screenshot AND the numbered element list
// (with coordinates), so it picks the RIGHT element by number for a precise click — or gives pixel
// coordinates for something the accessibility tree missed (map pins, canvas). Grounded every step.
async function decideFromVision(goal, history, elements = [], model = 'claude-haiku-4-5-20251001') {
  const done = history.length ? `\nAlready did: ${history.slice(-6).join(' → ')}` : ''
  const list = elements.map(e => `${e.i}: [${e.role}${e.field ? '/field' : ''}] "${e.label}" @(${e.x},${e.y})`).join('\n')
  const r = await screenRead(
    `I'm controlling this Mac to accomplish: "${goal}".${done}\n\n` +
    `Here are the clickable/typable elements the system detected (number: [role] "label" @(x,y)):\n${list || '(none detected)'}\n\n` +
    `LOOK at the screenshot and decide the SINGLE best next step toward the goal. Prefer an element from the list (click by its number). ` +
    `If the right target (e.g. a map suggestion, a button the list missed) is visible but NOT in the list, give its pixel coordinates. ` +
    `Reply JSON only:\n` +
    `{"action":"click","i":<number>,"why":"..."} — click a listed element\n` +
    `{"action":"click","x":<px>,"y":<px>,"why":"..."} — click something not in the list\n` +
    `{"action":"type","i":<number>,"text":"..."} — type into a listed field\n` +
    `{"action":"key","combo":"return"} · {"action":"done"} · {"action":"stuck","why":"nothing relevant is visible"}\n` +
    `Only act on something you can SEE that clearly moves toward the goal. Never guess.`,
    { model, timeout: 90000 })
  if (!r.ok) return { action: 'stuck', why: 'vision failed' }
  try {
    const t = r.text; const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    // If vision picked a listed element by number, use its precise AX coordinates (more reliable than
    // vision's own pixel estimate).
    if (j.action && j.i != null && elements[j.i]) { j._el = elements[j.i]; j._vision = true }
    else if (j.action === 'click' && j.x != null) { j._vision = true }
    else j._vision = true
    return j
  } catch { return { action: 'stuck', why: 'vision unparseable' } }
}

const SENSITIVE = /password|passcode|otp|one.?time|cvv|cvc|pin\b|card number|secure/i
// The FINAL money action — placing/paying for an order. Gated separately from "add to cart" /
// "proceed to checkout" (which are safe, pre-pay steps). Junior stops here for a yes unless the
// purchase was pre-authorized for this run.
const PAY_BTN = /\b(place (your |the )?order|buy now|pay now|pay ₹|pay \$|pay rs|complete (purchase|order|checkout|payment)|confirm (and pay|order|purchase|payment)|proceed to pay|order now|submit order)\b/i

// Deterministic pick of the OBVIOUS next control by label — the fallback when gemma-local vision
// chokes on a dense checkout page (the 4B model's failure mode: it returns unparseable/empty on a
// big prompt). Universal checkout buttons don't need a model. Ordered most-forward-first, so on any
// given page it clicks the furthest step actually present. Mirrors ground.js canonPick (the pattern
// that made the Playwright path reliable). The PAY_BTN money-gate still guards the final placement.
const CANON_FORWARD = [
  /^\s*place (your |the )?order\s*$/i,
  /^\s*(proceed to buy|proceed to pay|pay now|complete (purchase|order|payment))\s*$/i,
  /^\s*(proceed to checkout|proceed|checkout|continue to checkout)\s*$/i,
  /^\s*(pay on delivery|cash on delivery|\bcod\b)\s*$/i,
  /^\s*continue\s*$/i,
  /^\s*(go to cart|view cart|cart|your cart|\d+ items? in cart)\s*$/i,
  /^\s*add to cart\s*$/i,
]
function canonPick(elements) {
  for (const re of CANON_FORWARD) {
    const el = elements.find(e => re.test((e.label || '').trim()))
    if (el) return el
  }
  return null
}
// For the STEP-WALKER: pick the button that matches the CURRENT atomic step specifically (not the
// globally-most-forward one). This is what stops "Add to Cart" being skipped for a persistent "Cart"
// link. A step whose intent is JUDGMENT (open which product) matches nothing here → gemma decides.
function canonForStep(step, elements) {
  const s = String(step || '').toLowerCase()
  const rules = [
    { k: /use this payment|use .*payment method|confirm .*payment|apply payment/, re: /(use this payment method|use selected payment|apply and continue)/i },
    { k: /place .*order|^\s*place order|confirm.*(order|purchase)|submit.*order/, re: /^\s*place (your |the )?order\s*$/i },
    { k: /cash on delivery|\bcod\b|pay on delivery/, re: /(cash on delivery|pay on delivery|\bcod\b)/i },
    { k: /proceed to buy|proceed to checkout|checkout|proceed/, re: /(proceed to buy|proceed to checkout|proceed to pay|check ?out)/i },
    { k: /go to cart|open .*cart|view cart|the cart|your cart/, re: /(go to cart|view cart|^\s*cart\s*$|items? in cart|your cart)/i },
    { k: /add to cart|add to bag|add to basket|add it to/, re: /(add to cart|add to bag|add to basket)/i },
    { k: /\bcontinue\b|next step/, re: /^\s*continue\s*$/i },
  ]
  for (const r of rules) {
    if (r.k.test(s)) { const el = elements.find(e => r.re.test((e.label || '').trim())); if (el) return el }
  }
  return null
}

// ── DECLUTTER: eradicate the unwanted data so Junior sees its real OPTIONS clearly ──
// NOT a crop (a crop can HIDE a real option, e.g. cut off a payment method). This only DELETES known
// noise — recommendation carousels, "customers also bought", sponsored ads, category-nav chrome,
// footer — and keeps every real control + its linked buttons. Because it never removes a real option,
// it's safe to apply on any noisy page. Two mechanisms: (1) label match for nav/footer junk;
// (2) region cut — everything BELOW the first "Recommended for you"-type heading is a recommendation
// block (which also strips recommendation PRODUCTS, whose labels look like real products).
const NOISE_LABEL = /^\s*(fresh|sell|mx player|pet supplies|grocery.*foods|sports.*outdoors|subscribe & save|amazon business|today's deals|browsing history|open all categories menu|open rufus panel|choose a language.*|customer service|gift cards|registry|conditions of use|privacy notice|back to top|get to know us|connect with us|make money with us|let us help you|your account|international shopping|new releases|best ?sellers)\s*$/i
const NOISE_HEADING = /recommended for you|customers who (bought|viewed)|customers also (bought|viewed)|frequently bought together|products? related to|related to (items|these)|inspired by your|more items to explore|based on your (browsing|recent)|you might also (like|need|be)|sponsored products|top picks for you|trending|explore more|similar items|4 stars and above|deals related to|buy it again|compare with similar|what other items|brands? you might/i

export function declutter(elements = [], text = []) {
  // 1. where does the recommendations/footer noise begin? (lowest Y among the first such headings)
  let cutY = Infinity
  for (const t of text) if (t.s && NOISE_HEADING.test(t.s)) cutY = Math.min(cutY, t.y ?? Infinity)
  const below = (y) => cutY !== Infinity && y != null && y > cutY - 4
  // 2. drop nav/footer chrome (by label) + anything inside the recommendations region (by position)
  let els = elements.filter(e => !NOISE_LABEL.test(e.label || '') && !below(e.y))
  let txt = text.filter(t => !NOISE_HEADING.test(t.s || '') && !below(t.y))
  // SAFETY: if the region-cut removed too much (a mislabelled/early heading), keep only the label
  // filter — never strip the page down to nothing and hide real options.
  if (els.length < Math.max(4, Math.floor(elements.length * 0.3))) {
    els = elements.filter(e => !NOISE_LABEL.test(e.label || ''))
    txt = text.filter(t => !NOISE_HEADING.test(t.s || ''))
    cutY = Infinity
  }
  els = els.map((e, i) => ({ ...e, i }))   // re-index for pick-by-number
  return { elements: els, text: txt, cutY: cutY === Infinity ? null : cutY, removed: elements.length - els.length }
}

// ── SHOW THE MODEL WHAT MEANS WHAT — structured semantic perception ────────────────
// A 4B model lacks web PRIORS and we hand it a flat bag of boxes, so it can't tell a global header
// search from a local one, or that two stacked boxes are a from/to pair. This derives that MEANING
// from the UNIVERSAL structure every site shares — where a control sits (region), a search box's
// scope (global vs local), field GROUPS (from/to pairs), the section heading above it — and attaches
// it so the model KNOWS, on any site, without per-task hints.
function semanticTag(elements, text = [], wa = null) {
  if (!wa || !wa.h) return elements   // native app / no web structure → leave as-is
  const headerY = wa.y + 96, footerY = wa.y + wa.h - 70
  const leftX = wa.x + 230, rightX = wa.x + wa.w - 230
  const headings = text.filter(t => t.heading || t.instruction).sort((a, b) => (a.y || 0) - (b.y || 0))
  const regionOf = (e) => {
    if (e.y <= headerY) return 'header'
    if (e.y >= footerY) return 'footer'
    if (e.x <= leftX || e.x >= rightX) return 'sidebar'
    return 'content'
  }
  const sectionOf = (e) => { let best = ''; for (const h of headings) { if ((h.y || 0) < e.y - 6) best = h.s || ''; else break } return best.slice(0, 34) }
  // GROUP: text fields stacked close together vertically = a from/to pair / option set.
  const fields = elements.filter(e => e.field).sort((a, b) => a.y - b.y)
  const groups = []; let cur = []
  for (const f of fields) {
    if (!cur.length) cur = [f]
    else if (f.y - cur[cur.length - 1].y <= 90) cur.push(f)
    else { if (cur.length >= 2) groups.push(cur); cur = [f] }
  }
  if (cur.length >= 2) groups.push(cur)
  const groupOf = new Map()
  groups.forEach(g => g.forEach((f, i) => groupOf.set(f, `field ${i + 1} of ${g.length} in a group`)))
  return elements.map(e => {
    const region = regionOf(e)
    const isSearch = e.field && /search|find|jump|query|look ?up/i.test(e.label || '')
    const scope = isSearch ? (region === 'header' ? 'GLOBAL site-wide search' : 'scoped/local search') : null
    return { ...e, region, scope, group: groupOf.get(e) || null, section: sectionOf(e) }
  })
}

// ── UNIVERSAL SKILLS — the "verbs" of the web, each done RELIABLY once so gemma reasons about
// verbs not pixels. The failures were never about the STEPS, but the HOW: gemma knew "search" but
// didn't find the box / press Enter; knew "directions" but didn't fill the two fields. These bake in
// the universal mechanics (incl. the Enter trick) so any site's step executes reliably.
async function skillSearch(query, elements) {
  const findField = (els) => els.find(e => e.field && /global/i.test(e.scope || ''))
    || els.find(e => e.field && /search|find|jump|query|look ?up/i.test(e.label || '') && !/address and search bar/i.test(e.label || ''))
  let el = findField(elements)
  // VARIANT: many sites (GitHub, etc.) make the site-wide search a BUTTON/icon that OPENS an overlay
  // box, not a plain field. If no search field is visible, click that button, then find the revealed box.
  if (!el) {
    const btn = elements.find(e => !e.field && /(^|\b)search\b|jump to|search or jump/i.test(e.label || ''))
    if (btn) {
      await mac.click(btn.x, btn.y); await sleep(1000)
      const r2 = await runEnum(); el = findField(r2.elements || []) || (r2.elements || []).find(e => e.field && !/address and search bar/i.test(e.label || ''))
    }
  }
  if (!el) el = elements.find(e => e.field && !/address and search bar/i.test(e.label || ''))
  if (!el) return { ok: false, why: 'no search box or search button found' }
  await mac.click(el.x, el.y); await sleep(220)
  await mac.key('cmd+a'); await sleep(70); await mac.type(String(query)); await sleep(320)
  await mac.key('return')                       // the universal submit — works even with no visible button
  return { ok: true, label: el.label }
}
async function skillFillFromTo(from, to, elements) {
  // the two fields are a "group" (semantic tag); else two stacked text fields.
  let pair = elements.filter(e => e.field && e.group).sort((a, b) => a.y - b.y)
  if (pair.length < 2) pair = elements.filter(e => e.field && !/address and search bar|search/i.test(e.label || '')).sort((a, b) => a.y - b.y)
  if (pair.length < 2) return { ok: false, why: 'the two from/to fields are not visible — click "Directions" (or whatever reveals them) FIRST, then fill_from_to' }
  const [f1, f2] = pair
  await mac.click(f1.x, f1.y); await sleep(220); await mac.key('cmd+a'); await sleep(60); await mac.type(String(from)); await sleep(600); await mac.key('return'); await sleep(1000)
  await mac.click(f2.x, f2.y); await sleep(220); await mac.key('cmd+a'); await sleep(60); await mac.type(String(to)); await sleep(600); await mac.key('return'); await sleep(1000)
  return { ok: true, from: f1.label, to: f2.label }
}

// ── The FEEDBACK LOOP: know the consequence of each action ────────────────────────
// A compact signature of the screen state. url catches navigation; the sorted label set catches
// on-page mutation (a panel opened, an item got selected, an error appeared) vs a true no-op.
function stateSig(url, elements) {
  return { url: url || '', labels: elements.map(e => e.label || '').sort().join('¦'), n: elements.length }
}
// Compare before/after → what the last action DID. This is the signal gemma was missing.
function classifyOutcome(before, after) {
  if (!before) return null
  if (before.url && after.url && before.url !== after.url) return { kind: 'navigated', note: 'the page moved forward (navigation happened) — good, keep going toward the goal' }
  if (before.labels === after.labels && before.url === after.url) return { kind: 'no_change', note: 'NOTHING on the screen changed — your last action had NO effect. That control is disabled or a prerequisite is unmet (an item/option/reason must be selected first). Do NOT repeat it; find and do the missing prerequisite.' }
  return { kind: 'mutated', note: 'the page changed (an option/panel/field/error appeared) — read the new state and continue from it' }
}

// Handle a sensitive field WITH permission (Manvir's rule: do it, but ask first). Fetches the value
// Junior can (OTP from Messages, password from the vault), asks him to approve, and on yes fills it.
async function fillSensitive(el, wantText, goal, domain = '') {
  const { requestApproval } = await import('./approvalGate.js')
  const label = (el?.label || '') + ' ' + (wantText || '')
  let kind = 'action', value = wantText || null, prompt = ''
  if (/otp|one.?time|code/i.test(label)) {
    kind = 'otp'
    try { const { waitForOTP } = await import('../otpReader.js'); const o = await waitForOTP({ waitSec: 25 }); if (o?.code) value = o.code } catch {}
    prompt = value ? `Enter the OTP ${value} for "${goal}"?` : `Waiting for an OTP to enter for "${goal}" — approve when it arrives?`
  } else if (/password|passcode/i.test(label)) {
    kind = 'password'
    // NEVER use gemma's guessed text for a password. Fetch the REAL saved password for this site from
    // Junior's own vault (imported from Chrome, read locally — never shown to him or logged).
    value = null
    try {
      const { getChromeLogin } = await import('../chromePasswords.js')
      const login = domain ? getChromeLogin(domain) : null
      if (login?.password) value = login.password
    } catch {}
    prompt = value
      ? `Sign in on ${domain || 'this site'} with your saved password to continue "${goal}"?`
      : `${domain || 'This site'} wants a password for "${goal}" but I don't have one saved — sign in yourself, then say "continue".`
  } else if (/cvv|cvc|card/i.test(label)) {
    kind = 'card'; prompt = `Enter your card details for "${goal}"?`
  } else { prompt = `Enter sensitive info for "${goal}"?` }

  const { approved, value: approvedVal } = await requestApproval({ kind, prompt, value })
  if (!approved) return { filled: false }
  const toType = approvedVal || value
  if (!toType) return { filled: false, reason: 'no value available' }
  await mac.click(el.x, el.y); await new Promise(r => setTimeout(r, 120)); await mac.type(String(toType))
  // SUBMIT it — filling the field alone left Amazon's sign-in sitting there (the order stalled). Enter
  // submits password/OTP forms; a CVV/card field is NOT auto-submitted (payment stays gated).
  if (kind === 'password' || kind === 'otp') { await new Promise(r => setTimeout(r, 200)); await mac.key('return') }
  return { filled: true }
}

// ── The loop ────────────────────────────────────────────────────────────────────
export async function runComputerTask(goal, { onLog = () => {}, maxSteps = MAX_STEPS, focusApp = null, visionFirst = false, brain = 'gemma', authorizedPurchase = false, excludeLabels = null, steps = null, eyes = 'ax', resetUrl = null } = {}) {
  const log = (s) => { onLog(s); console.log(`[computerUse] ${s}`) }
  const history = []
  const sigCount = {}
  const submitted = new Set()   // search texts we've already pressed Enter on — don't re-submit forever
  // brain: 'gemma' (local, cheap) or a Claude model id (capable computer-use driver, like Cowork).
  const visionModel = brain !== 'gemma' ? brain : 'claude-haiku-4-5-20251001'
  // The task's target app. ANY app that isn't the target stealing focus (HUD, VS Code, a
  // notification) was killing runs — lock on and re-activate it whenever focus drifts away.
  let targetApp = focusApp
  const HUD = /^(junior|notification ?cent|control cent)/i
  const typed = new Set()   // texts already entered — don't re-type (the "creen now" garble)
  const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim()

  // SPEED: deterministic first move. If the goal names an app to open and it isn't already the front
  // app, open it directly — skip an entire perceive+gemma round-trip.
  const openM = goal.match(/\bopen (?:the )?([a-z][a-z .]{1,22}?)(?:\s+app)?\b/i)
  if (openM) {
    const fa0 = await mac.frontApp()
    const want = openM[1].trim().toLowerCase()
    if (!String(fa0.app || '').toLowerCase().includes(want)) {
      const opened = await launchApp(openM[1].trim())
      if (opened) { history.push(`opened ${opened}`); log(`opened ${opened} (deterministic)`); await sleep(1200) }
    }
  }

  let lastFingerprint = ''
  let noProgress = 0
  // STEP-WALKER state (plan-once-then-walk): when `steps` is given, the loop advances through the
  // atomic instructions one at a time. A step is "done" when the page navigates (URL changes) after
  // acting on it; a step that can't progress after a few tries is best-effort skipped (mechanical) or
  // ends the run (final). This is what makes a 4B model reliable — ONE decision per step.
  let stepIdx = 0, stepAttempts = 0
  // FEEDBACK-LOOP state: prevSig = screen signature captured right before the last action; lastOutcome
  // = what that action DID (navigated / mutated / no_change), fed into the next decision.
  let prevSig = null, lastOutcome = null
  // FOCUS state: when gemma "looks closely" at a section, focusPt holds its centre; reads narrow to a
  // band around it (fewer distractions on dense pages) until the page navigates.
  let focusPt = null
  let retypeStuck = 0   // re-typing text that's already filled+confirmed → count → bail (no infinite skip)
  let doneRejected = 0  // "done" claims the page failed to verify — 3 → return unverified, honestly
  let resetsUsed = 0    // RESET-RAIL uses (max 1): dead-end → back to the start page, try DIFFERENTLY
  // RESET-RAIL — the recovery instinct both battery fails lacked: when an approach dead-ends (same
  // click 3× no effect / a done-claim that won't verify / a fill that won't take), a human goes BACK
  // TO THE START and tries another way — they don't keep poking the same page. Deterministic (no
  // model decides the reset itself), bounded (once per task), free-goal only (a step-walk has its own
  // best-effort ladder and a money-gate — never yank a checkout back to the homepage).
  const tryReset = async (reason) => {
    if (!resetUrl || resetsUsed >= 1 || (steps && steps.length)) return false
    resetsUsed++
    log(`↩ dead end (${reason}) — going back to the start page to try a DIFFERENT way`)
    try {
      const { execFile } = await import('child_process'); const { promisify } = await import('util')
      await promisify(execFile)('osascript', ['-e', `tell application "Google Chrome" to set URL of active tab of front window to "${resetUrl}"`], { timeout: 10000 })
    } catch { return false }
    history.push(`(DEAD END: ${reason}. RESET — you are back at the start page. The previous route FAILED; take a DIFFERENT one: use another control (e.g. the site's main search box) than last time)`)
    typed.clear(); submitted.clear()
    for (const k of Object.keys(sigCount)) delete sigCount[k]
    retypeStuck = 0; noProgress = 0; lastFingerprint = ''; focusPt = null; lastOutcome = null; prevSig = null
    await sleep(3200)
    return true
  }
  // COLLABORATIVE HELP — when Junior truly can't proceed, don't silently give up: pull Manvir in.
  // Speak the situation + raise a help card (Take control / Later, plus a typed/spoken hint), then act
  // on the answer: a hint feeds the next decision (like tryReset's injected guidance), "take control"
  // opens the live mirror on the phone and waits for "continue", "later" parks the thread as needs-you.
  let helpCardId = null
  const ensureHelpCard = async () => {
    const { currentTask, startTask } = await import('../../agent/liveTask.js')
    const cur = currentTask()
    if (cur && !cur.endedAt) { helpCardId = cur.id; return cur.id }
    const id = 'cu-' + Date.now(); startTask(id, goal.slice(0, 56)); helpCardId = id; return id
  }
  const collaborate = async (situation, why) => {
    const lt = await import('../../agent/liveTask.js')
    const cardId = await ensureHelpCard()
    try { const { speak } = await import('../tts.js'); await speak(`I'm stuck. ${why || situation}. Want to hint me, take control, or leave it for later?`, { force: true }) } catch {}
    try { const { deliver } = await import('../../utils/deliver.js'); await deliver(`I'm stuck — ${situation}. Tell me what to try, tap Take control to do it yourself, or Later to park it.`, { topic: 'task', title: 'Junior needs a hand', transactional: true }) } catch {}
    lt.askApproval(cardId, `Stuck: ${situation}`, { options: [{ label: 'Take control', verdict: 'takeover' }, { label: 'Later', verdict: 'later' }], kind: 'help', hintable: true })
    // Open the FOCUSED hint window — a spoken/typed reply about THIS problem resolves the card; the
    // voice router routes only relevant utterances here (unrelated speech is ignored). "Show me" shares.
    try { const { openHelpWindow } = await import('../../agent/helpRouter.js'); openHelpWindow({ cardId, goal, situation }) } catch {}
    const res = await lt.waitForResponse(cardId, 10 * 60000)
    try { const { closeHelpWindow } = await import('../../agent/helpRouter.js'); closeHelpWindow(cardId) } catch {}
    if (res?.verdict === 'hint' && res.value) {
      history.push(`(HELP FROM MANVIR: ${res.value})`); lt.reArm(cardId)
      log(`hint from Manvir: ${String(res.value).slice(0, 60)}`); return { act: 'continue', reset: false }
    }
    if (res?.verdict === 'takeover') {
      try { const { startScreenShare } = await import('./screenShare.js'); await startScreenShare({}) } catch {}
      try { const { sendToPhone } = await import('../../api/server.js'); sendToPhone?.('task', { kind: 'takeover' }) } catch {}
      try { const { speak } = await import('../tts.js'); await speak('Go ahead — I put the screen on your phone. Do the step, then tap Junior continue.', { force: true }) } catch {}
      lt.askApproval(cardId, 'You have control — do the step, then tap Continue (or say "continue").', { options: [{ label: 'Junior, continue', verdict: 'continue' }, { label: 'Park it', verdict: 'later' }], kind: 'takeover' })
      const r = await lt.waitForResponse(cardId, 15 * 60000)
      if (r?.verdict === 'continue') { log('resuming after your takeover — re-reading the screen'); return { act: 'continue', reset: true } }
    }
    // later / park / timeout → park the thread as "needs you"
    try { const { enqueueTask } = await import('../../agent/taskBrain.js'); enqueueTask({ goal, priority: 2, blocker: { type: 'event', ref: 'user-help:' + Date.now() }, source: 'computeruse', note: situation }) } catch {}
    try { lt.endTask(cardId, { ok: false, note: 'parked — needs you' }) } catch {}
    return { act: 'park' }
  }
  // Funnel a give-up into the help loop. Returns true if the caller should `continue` the loop, false
  // if it should return a "parked" result (message provided on `parkMsg`).
  let parkMsg = ''
  const escalate = async (situation, why) => {
    const c = await collaborate(situation, why)
    if (c.act === 'continue') {
      if (c.reset) { focusPt = null; prevSig = null; lastFingerprint = ''; noProgress = 0; targetApp = null; for (const k of Object.keys(sigCount)) delete sigCount[k]; await sleep(600) }
      else await sleep(300)
      return true
    }
    parkMsg = `Parked "${goal}" — it's on your plate as "needs you". Say "continue" or give me the next step whenever you're ready.`
    return false
  }
  if (steps && steps.length) log(`walking ${steps.length} atomic steps`)
  for (let step = 0; step < maxSteps; step++) {
    let fa = await mac.frontApp()
    let app = fa.app || 'unknown'
    // Focus guard: if ANYTHING other than the target app grabbed focus (HUD, VS Code, a
    // notification), raise the target back and re-read. Front app flipping to Junior/VS Code
    // mid-task is what wrecked the Uber runs.
    if (targetApp && !sameApp(app, targetApp)) {
      log(`focus drifted to "${app}" — re-activating "${targetApp}"`)
      await mac.activate(targetApp); await sleep(600)
      fa = await mac.frontApp(); app = fa.app || app
    }
    // Lock the target on the first NON-HUD app we land in (so drift is detectable thereafter).
    if (!targetApp && !HUD.test(app)) targetApp = app
    // Perceive: OMNI EYES (OmniParser detect+describe, cropped to the page, AX labels merged) when
    // enabled; else the AX path. Focus-band reads stay AX (the band is an AX feature).
    let enumRes
    if (eyes === 'omni' && !focusPt) {
      const { omniEnum } = await import('./opEyes.js')
      enumRes = await omniEnum()
      // FAIL-SAFE: page not isolated (loading/blocked) → there are NO trustworthy elements. Wait —
      // never hand the model an un-isolated screen (browser chrome clicks = the old window-spray).
      if (enumRes.notIsolated) { log('page not isolated yet (loading) — eyes wait'); await sleep(1400); continue }
      if (enumRes.som) log(`👁 omni: ${(enumRes.elements || []).filter(e => e.interactive).length} controls (${enumRes.ms}ms parse)`)
    } else {
      enumRes = focusPt ? await focusEnum(focusPt.x, focusPt.y) : await runEnum()
    }
    let elements = enumRes.elements || []
    const somPath = enumRes.som || null   // Set-of-Mark image — numbers drawn on the page match element i
    const pageText = enumRes.text || []   // the WORDS on screen — instructions/headings a human reads
    if (focusPt) log(`🔍 focused view (section around y=${Math.round(focusPt.y)}): ${elements.length} controls`)
    // Drop controls the caller wants hidden (e.g. the browser URL bar on a web task where we've
    // already navigated) — they only confuse the pick. Re-index so pick-by-number stays valid.
    // OMNI mode: no re-indexing EVER (i == the number drawn on the image); the URL bar isn't in the
    // crop anyway, so the exclusion is moot there.
    if (excludeLabels && eyes !== 'omni') elements = elements.filter(e => !excludeLabels.test(e.label || '')).map((e, idx) => ({ ...e, i: idx }))
    // What the deterministic pickers may CLICK: omni elements include static text (numbered on the
    // image for gemma's reading) — canon buttons must come from the interactive ones only.
    const actionable = eyes === 'omni' ? elements.filter(e => e.interactive !== false) : elements
    log(`step ${step + 1}: ${app}, ${elements.length} elements`)

    // Page mid-transition (AX tree momentarily empty after a click/nav) — don't ask the model to pick
    // from nothing (it guesses a bad index). Wait and re-read. Bounded: repeated emptiness → maxSteps.
    if (!elements.length) { log('no elements yet (page loading) — waiting'); await sleep(1300); continue }

    // ── FEEDBACK: what did my LAST action do? Compare the screen now vs right before that action.
    const curUrl = await currentTabUrl()
    const curSig = stateSig(curUrl, elements)
    lastOutcome = classifyOutcome(prevSig, curSig)
    if (lastOutcome) {
      log(`↳ last action → ${lastOutcome.kind}`)
      // Annotate the last history line so the consequence travels with the action gemma sees.
      if (history.length && lastOutcome.kind === 'no_change') history[history.length - 1] += ' [NO EFFECT]'
      // The page changed under us → drop the focus band; the section it framed is gone. And if a
      // FOCUSED action did nothing, the control it needs may be OUTSIDE the band — widen back to the
      // full page so focus can never trap it.
      if (lastOutcome.kind === 'navigated') focusPt = null
      else if (focusPt && lastOutcome.kind === 'no_change') { focusPt = null; log('focused action had no effect — widening back to the full page') }
    }

    // ── STEP-WALKER: pick the current atomic step's action ───────────────────────
    // Steps advance when their ACTION is actually performed (a button clicked), NOT on any URL change
    // — a checkout sign-in redirect is a URL change but not a step completion, and treating it as one
    // sailed past the money-gate. The advance happens after the act block below (`actedForStep`).
    let microGoal = goal
    let decision = null   // may be set deterministically by the walker; else the model decides below
    if (steps && steps.length) {
      stepAttempts++
      if (stepAttempts > 6) {
        // Can't perform this step after several tries.
        const stalled = steps[stepIdx] || ''
        // A PAYMENT-METHOD step (Cash on Delivery) is REQUIRED — never best-effort past it, or the
        // order could place on a saved card/UPI instead. Stop and hand back honestly.
        if (/cash on delivery|\bcod\b|payment method|pay on delivery/i.test(stalled)) {
          return { ok: false, status: 'awaiting_you', message: `Couldn't select Cash on Delivery for this item — it may not offer COD. Everything else is ready; pick a different item, or tell me to use another payment method.`, steps: step + 1 }
        }
        // Other mechanical steps → move on best-effort; the final (place-order) step must not be skipped.
        if (stepIdx < steps.length - 1) { log(`step ${stepIdx + 1} stalled — moving on best-effort`); stepIdx++; stepAttempts = 0 }
        else return { ok: false, status: 'awaiting_you', message: `Everything's in the cart and I reached the last step of "${goal}" but couldn't confirm the final button — take a look and say "approve" or tell me the exact click.`, steps: step + 1 }
      }
      microGoal = steps[stepIdx]
      // DETERMINISTIC-FIRST: mechanical steps (add to cart / go to cart / proceed / COD / confirm
      // payment / place order) are clicked by label — no model needed. gemma is reserved for the
      // JUDGMENT step ("open the first genuine product"), which has no canon match.
      const canonEl = canonForStep(microGoal, actionable)
      const mechanical = /(add to cart|\bcart\b|proceed|check ?out|cash on delivery|pay on delivery|\bcod\b|use this payment|payment method|\bplace\b|\bpay\b|continue)/i.test(microGoal)
      if (canonEl) {
        log(`step ${stepIdx + 1}/${steps.length}: deterministic → "${canonEl.label}"`)
        decision = { action: 'click', _el: canonEl, _vision: true, why: `step "${microGoal}" → "${canonEl.label}"`, _stepAction: true }
      } else if (mechanical && stepAttempts <= 5) {
        // The button for this mechanical step isn't visible — it may be BELOW the fold (the COD radio
        // was) OR ABOVE it ("Place your order" sits at the TOP of the review page; scrolling only down
        // pushed it out of view). So SWEEP: first jump to the top, then scroll down. Never let the
        // model guess a payment/place button — gemma is used ONLY for the judgment step.
        if (stepAttempts === 1) { log(`step ${stepIdx + 1}: "${microGoal.slice(0, 32)}…" not visible — jumping to top`); await mac.key('cmd+up') }
        else { log(`step ${stepIdx + 1}: scrolling down to find "${microGoal.slice(0, 32)}…"`); await mac.scroll(0, -430) }
        await sleep(900); continue
      }
      // else (judgment step, or mechanical step exhausted): fall through to gemma vision below
    }

    // DECIDE. visionFirst (web/GUI tasks): SEE the screen every step — the accessibility list alone
    // led Junior to type into Safari's search bar thinking it was Uber's box; only vision knew the
    // truth. So vision leads; the element list just supplies precise coordinates. For simple native
    // tasks (visionFirst=false) gemma+AX is the fast path, with vision as the safety net.
    if (decision) {
      // already chosen deterministically by the step-walker above — skip the model
    } else if (visionFirst) {
      const localVision = brain === 'gemma'   // gemma's own eyes — 100% on-device, nothing leaves the Mac
      log(`SEEING the screen (${localVision ? 'gemma-local' : brain.replace(/-\d.*/, '')})`)
      decision = localVision
        ? await gemmaVisionDecide(microGoal, history, elements, lastOutcome, pageText, somPath)
        : await decideFromVision(microGoal, history, elements, visionModel)
      // Transient failure → retry vision (up to 3 tries total). A 4B model returns malformed JSON now
      // and then; a single miss shouldn't abort a whole order. Never fall back to a blind text pick —
      // that recreated the wrong action.
      let vtry = 0
      while (vtry < 2 && decision.action === 'stuck' && /vision (failed|unparseable|screenshot|read)/.test(decision.why || '')) {
        vtry++; await sleep(700)
        decision = localVision ? await gemmaVisionDecide(microGoal, history, elements, lastOutcome, pageText, somPath) : await decideFromVision(microGoal, history, elements, visionModel)
      }
      // DETERMINISTIC FALLBACK: gemma still couldn't parse (it chokes on dense checkout pages). Don't
      // abort the order — click the obvious forward button by label. This is what makes multi-step
      // buys reliable on a 4B model: the model handles judgment (which product), plain code handles
      // the universal checkout controls. The PAY_BTN gate below still guards the final placement.
      if (decision.action === 'stuck' && /vision (failed|unparseable)/.test(decision.why || '')) {
        const canon = canonForStep(microGoal, actionable) || canonPick(actionable)
        if (canon) { log(`vision unavailable — deterministic forward pick: "${canon.label}"`); decision = { action: 'click', _el: canon, _vision: true, why: `canonical forward button "${canon.label}"`, _stepAction: true } }
      }
      // A JUDGMENT step ("open the first genuine product") has no canon button — gemma's own click IS
      // the step's action, so flag it to advance. Mechanical steps only advance on a canon match, so
      // gemma clicks that HANDLE an interruption (sign-in) don't wrongly advance the buy step.
      if (steps && steps.length && decision.action === 'click' && !decision._stepAction) {
        const cur = steps[stepIdx] || ''
        const mechanical = /(add to cart|\bcart\b|proceed|check ?out|cash on delivery|\bcod\b|\bplace\b|payment|\bpay\b|continue)/i.test(cur)
        if (!mechanical) decision._stepAction = true
      }
    } else {
      decision = elements.length >= 2 ? await decideFromElements(goal, app, elements, history) : { action: 'stuck', why: 'thin' }
      // Escalate to vision on low-confidence / no-progress / thin list — the exact points where the
      // AX list can't be trusted.
      const needVision = decision.action === 'stuck' || decision._lowConfidence || noProgress >= 2 || elements.length < 6
      if (needVision) {
        log(`SEEING the screen (vision) — ${decision._lowConfidence ? 'low-confidence pick' : noProgress >= 2 ? 'no progress' : 'thin/stuck'}`)
        const vd = await decideFromVision(goal, history, elements)
        if (vd.action && vd.action !== 'stuck') decision = vd
        else if (decision._lowConfidence || decision.action === 'stuck') decision = { action: 'stuck', why: vd.why || 'nothing clearly relevant on screen — not guessing' }
      }
    }
    log(`decision: ${JSON.stringify(decision).slice(0, 140)}`)

    // FOCUS action: gemma chose to "look closely" at a section → narrow the next reads to a band
    // around that element. Sticky until the page navigates. This is the "shift your gaze" behaviour.
    if (decision.action === 'focus') {
      const el = decision._el || (decision.i != null ? elements[decision.i] : null)
      if (el && el.x != null) { focusPt = { x: el.x, y: el.y }; log(`🔍 focusing on the section around "${el.label}"`); history.push(`looked closely at "${String(el.label).slice(0, 24)}"`) }
      else { focusPt = null; log('focus target unclear — reverting to full page') }
      await sleep(200); continue
    }

    if (decision.action === 'done') {
      // In a step-walk, gemma saying "done" means THIS atomic step is done, not the whole task.
      if (steps && steps.length && stepIdx < steps.length - 1) { log(`step ${stepIdx + 1} reported done — advancing`); stepIdx++; stepAttempts = 0; await sleep(600); continue }
      // VERIFY-BEFORE-DONE (free goals only — a completed step-walk is its own evidence): check the
      // claim against the actual page. Rejected claim → keep working with the reason in history;
      // three rejections → stop honestly as "unverified" instead of looping or lying.
      if (!steps || !steps.length) {
        const vUrl = await currentTabUrl()
        const v = await verifyDone(goal, vUrl, pageText, somPath)
        if (!v.verified) {
          doneRejected++
          log(`✋ done-claim rejected (${doneRejected}/3): ${v.why}`)
          history.push(`(said done — but the page does NOT confirm it: ${String(v.why).slice(0, 70)}. The goal is NOT complete — do the missing part)`)
          if (doneRejected >= 2 && await tryReset(`my "done" claim keeps failing verification: ${String(v.why).slice(0, 50)}`)) continue
          if (doneRejected >= 3) return { ok: false, status: 'unverified', message: `I believe I finished "${goal}" but the page doesn't confirm it (${v.why}) — take a look before trusting it.`, steps: step + 1 }
          await sleep(400); continue
        }
        log('✓ done verified against the page')
      }
      return { ok: true, status: 'done', message: `Done: ${goal}`, steps: step + 1 }
    }
    if (decision.action === 'stuck') {
      // During a step-walk a plain 'stuck' means "this attempt didn't find it" (often the page is
      // still rendering) — DON'T abort the order. Retry; the stepAttempts budget best-effort-advances
      // or ends the run if it truly can't proceed.
      if (steps && steps.length) { log(`step ${stepIdx + 1} not ready (${(decision.why || '').slice(0, 48)}) — retrying`); await sleep(900); continue }
      // Instead of silently handing back: pull Manvir in (speak + help card + hint/takeover/later).
      if (await escalate(`on ${app}, trying to ${goal}`, decision.why || "the next step isn't clear")) continue
      return { ok: false, status: 'parked', message: parkMsg, steps: step + 1 }
    }

    // Redundant-type guard: if we already entered this text INTO THIS FIELD (or the field shows it),
    // don't re-type garbled remainders. Keyed on (field, text) — NOT text alone: on the Maps run,
    // "Mumbai" was refused for the EMPTY start field because "Mumbai to Pune" had been typed into the
    // SEARCH box earlier — a different field's history must never block a legitimate fill.
    if (decision.action === 'type' && decision.text) {
      const n = norm(decision.text)
      const tgtEl = decision._el || (decision.i != null ? elements[decision.i] : null)
      const fkey = norm(tgtEl?.label || '')
      const already = [...typed].some(k => {
        const cut = k.indexOf('|'); const f = k.slice(0, cut), t = k.slice(cut + 1)
        return f === fkey && (t.includes(n) || n.includes(t) || (n.length > 4 && t.endsWith(n)))
      })
      // "Field shows it" = THIS field's label contains the text (a filled field's AX label becomes its
      // value). Only when the target is unknown fall back to the old any-field check.
      const onScreen = n.length > 3 && (tgtEl ? (tgtEl.field && norm(tgtEl.label).includes(n)) : elements.some(e => e.field && norm(e.label).includes(n)))
      if (already || onScreen) {
        // The text is already in the field — the model keeps re-deciding because it was never
        // SUBMITTED / CONFIRMED. Press Enter ONCE to submit/confirm it: this submits a search AND
        // selects+locks an autocomplete value like a Maps start/destination. (Broadened from
        // "search-only" — the Maps run filled Mumbai+Pune correctly then looped 12× because it never
        // confirmed them.)
        if (!submitted.has(`${fkey}|${n}`)) {
          submitted.add(`${fkey}|${n}`)
          log('text already in the field — pressing Enter to submit/confirm it')
          await mac.key('return'); history.push('confirmed field (return)')
          await sleep(1500); lastFingerprint = ''; continue
        }
        // Already confirmed this text and gemma STILL wants to type it → stuck (a suggestion needs
        // clicking, or it's the wrong field). Count; a few of these end the run honestly instead of an
        // invisible infinite skip that never reaches the loop-guard.
        if (++retypeStuck >= 3) {
          if (await tryReset(`the "${String(decision.text).slice(0, 20)}" fill kept being re-asked`)) continue
          if (await escalate(`on ${app}, I keep being asked to re-type "${String(decision.text).slice(0, 24)}"`, 'likely a missing autocomplete suggestion to click, or the wrong field')) continue
          return { ok: false, status: 'parked', message: parkMsg, steps: step + 1 }
        }
        history.push('(already entered + confirmed — not re-typing)')
        log('text already present + confirmed — not re-typing')
        continue
      }
    }

    // Loop guard: same action on the same TARGET 3× → bail. Key on the action + the element identity
    // ONLY — never the whole decision, because gemma rewords its "why" each time, so 15 identical
    // clicks looked unique and it hammered a dead button 15× (the cancel-page "Request cancellation"
    // that did nothing because an item/reason wasn't selected). Now it stops after 3 and says so.
    const tgt = decision._el?.label ?? (decision.i != null ? `#${decision.i}` : (decision.x != null ? `${decision.x},${decision.y}` : ''))
    const sig = `${decision.action}|${tgt}|${decision.combo || ''}|${norm(decision.text || '')}`
    sigCount[sig] = (sigCount[sig] || 0) + 1
    if (sigCount[sig] >= 3) {
      if (await tryReset(`clicking "${(decision._el?.label || tgt).toString().slice(0, 30)}" did nothing 3×`)) continue
      if (await escalate(`on ${app}, clicking "${(decision._el?.label || tgt).toString().slice(0, 40)}" isn't doing anything`, 'a prerequisite is probably missing — an item or a reason to select first')) continue
      return { ok: false, status: 'parked', message: parkMsg, steps: step + 1 }
    }

    // MONEY GATE: the final place-order / pay click. Everything up to here (search, add-to-cart,
    // proceed-to-checkout, address) runs freely; the actual purchase does NOT unless pre-authorized
    // for this run, or Manvir says yes now. Mirrors the Playwright engine's stop-before-pay.
    // Bad index (gemma named a number past the list — its hallucination signature) with no _el/coords:
    // don't waste the step or misfire the gate. Take the deterministic forward button if one exists.
    const _pickedEl = decision.i != null ? elements[decision.i] : decision._el
    if (decision.action === 'click' && decision.i != null && decision.x == null && (!_pickedEl || _pickedEl.interactive === false)) {
      if (_pickedEl && _pickedEl.interactive === false) { decision._el = null }   // static text is not a click target
      const canon = canonPick(actionable)
      if (canon) { log(`bad index ${decision.i} — deterministic forward pick: "${canon.label}"`); decision = { action: 'click', _el: canon, _vision: true, why: `canonical forward button "${canon.label}"` } }
    }
    if (decision.action === 'click') {
      // The gate must test a REAL button's label, never gemma's free-text reasoning (which mentions
      // "buy"/"order" constantly and would false-fire). Fall back to '' when the target is unknown.
      const tgtEl = decision._el || (decision.i != null ? elements[decision.i] : null)
      const clickLabel = tgtEl?.label || ''
      if (PAY_BTN.test(clickLabel)) {
        if (authorizedPurchase) {
          log(`placing the order (you pre-authorized this run): "${clickLabel.slice(0, 44)}"`)
        } else {
          log(`money gate → asking before I pay/place: "${clickLabel.slice(0, 44)}"`)
          const { requestApproval } = await import('./approvalGate.js')
          const { approved } = await requestApproval({ kind: 'action', prompt: `Place the order / pay for "${goal}"?  (button: "${clickLabel.slice(0, 40)}")`, waitSec: 120 })
          if (!approved) return { ok: false, status: 'awaiting_you', message: `Stopped right before placing the order for "${goal}" — everything's filled in; say "approve" to place it, or take over from here.`, steps: step + 1 }
          log('you approved — placing the order')
        }
      }
    }

    // Snapshot the screen state RIGHT BEFORE acting, so next iteration can tell what this action did.
    prevSig = curSig

    // Act.
    try {
      if (decision.action === 'open') {
        const opened = await launchApp(decision.app)
        history.push(`opened ${decision.app}`); log(`opened ${opened || decision.app}`)
        await sleep(1300)
      } else if (decision.action === 'key') {
        await mac.key(decision.combo); history.push(`key ${decision.combo}`)
      } else if (decision.action === 'scroll') {
        await mac.scroll(decision.dx || 0, decision.dy || -300); history.push('scrolled')
      } else if (decision._vision && decision.action === 'click' && decision._el) {
        // vision picked a listed element by number → use its precise AX coordinates
        await mac.click(decision._el.x, decision._el.y); history.push(`clicked "${decision._el.label}" (saw it)`)
      } else if (decision._vision && decision.action === 'click') {
        await mac.click(decision.x, decision.y); history.push(`clicked ${decision.x},${decision.y} (saw it)`)
      } else if (decision._vision && decision.action === 'type' && decision._el) {
        if (SENSITIVE.test(decision._el.label) || SENSITIVE.test(decision.text || '')) { const host = await currentWebHost(); const r = await fillSensitive(decision._el, decision.text, goal, host); history.push(r.filled ? '(filled sensitive)' : '(declined)'); if (!r.filled) return { ok: false, status: 'awaiting_you', message: `Paused at a sensitive field${host ? ' on ' + host : ''} — approve (say "approve") or fill it yourself, then say continue.`, steps: step + 1 }; await sleep(500); lastFingerprint = ''; continue }
        await mac.click(decision._el.x, decision._el.y); await sleep(120); await mac.type(decision.text); typed.add(`${norm(decision._el.label)}|${norm(decision.text)}`); history.push(`typed "${String(decision.text).slice(0, 20)}" in ${decision._el.label}`)
      } else if (decision._vision && decision.action === 'type') {
        if (SENSITIVE.test(decision.text || '')) { history.push('(sensitive — asked permission)'); continue }
        await mac.type(decision.text); typed.add(`|${norm(decision.text)}`); history.push(`typed "${String(decision.text).slice(0, 20)}"`)
      } else {
        const el = elements[decision.i]
        if (!el) { history.push('(bad index)'); continue }
        if (decision.action === 'type') {
          if (SENSITIVE.test(el.label) || SENSITIVE.test(decision.text || '')) {
            log('sensitive field — asking your permission (push + chat)')
            const host = await currentWebHost()
            const r = await fillSensitive(el, decision.text, goal, host)
            history.push(r.filled ? '(filled sensitive field with your OK)' : '(sensitive field — you declined or no value)')
            if (!r.filled) return { ok: false, status: 'awaiting_you', message: `"${goal}" is paused at a ${el.label.slice(0, 24)} field — approve it (push or say "approve") or fill that one field yourself, then say continue.`, steps: step + 1 }
            typed.add(`${norm(el.label)}|${norm(decision.text || '')}`)
            await sleep(400); lastFingerprint = ''; continue
          }
          await mac.click(el.x, el.y); await sleep(120); await mac.type(decision.text)
          typed.add(`${norm(el.label)}|${norm(decision.text)}`)
          history.push(`typed "${String(decision.text).slice(0, 20)}" in ${el.label}`)
        } else { // click
          await mac.click(el.x, el.y); history.push(`clicked "${el.label}"`)
        }
      }
    } catch (e) { log(`act failed: ${e.message}`); history.push('(action failed)') }
    // Adaptive settle: opens/navigation need longer; a plain click/type settles fast.
    await sleep(decision.action === 'key' && /return|enter/i.test(decision.combo || '') ? 700 : 400)

    // STEP-WALKER advance: ONLY when the action was THIS step's own action — a deterministic canon
    // pick (_stepAction) or the judgment-step's product click (also flagged _stepAction). A click that
    // handled an INTERRUPTION (e.g. a checkout sign-in "Continue") is NOT the step's action and must
    // NOT advance — that false-completed the "place order" step on a sign-in click last run.
    if (steps && steps.length && decision._stepAction) {
      stepIdx++; stepAttempts = 0
      if (stepIdx >= steps.length) return { ok: true, status: 'done', message: `Completed all steps for: ${goal}`, steps: step + 1 }
      log(`✓ step ${stepIdx}/${steps.length} → now: ${steps[stepIdx]}`)
      await sleep(1400)   // let the resulting page render before the next step decides
      continue
    }
    // Reliability: did anything change? If the screen fingerprint is identical after acting, the
    // click likely missed → count it as no-progress (2 in a row forces a vision look next step, so
    // we stop guessing from labels and actually SEE the UI).
    const fp = `${app}|${elements.length}`
    if (fp === lastFingerprint && (decision.action === 'click' || decision.action === 'scroll')) {
      noProgress++; history.push('(no visible change — try differently)')
    } else { noProgress = 0 }
    lastFingerprint = fp
  }
  return { ok: false, status: 'incomplete', message: `Ran ${maxSteps} steps on "${goal}" without a clear finish. Window's where I left it — want me to keep going or take over?`, steps: maxSteps }
}

// ── Drive the user's REAL, logged-in Chrome to do a web task end-to-end ──────────
// This is the anti-bot-proof path (Manvir: "use the real browser + cursor — it won't be flagged").
// Because it's the actual Chrome (real fingerprint, real cookies, already signed in), sites that
// serve an automated Playwright browser a stripped/blocked page (Flipkart/Myntra/Cloudflare) render
// normally. Junior navigates and acts with OS-level cursor/keyboard (indistinguishable from a human)
// and SEES the page with gemma-local vision + the clean web-area AX list (precise coordinates).
// 100% on-device: nothing about the page leaves the Mac.
export async function runWebTask(goal, { onLog = () => {}, startUrl = '', maxSteps = 30, authorizedPurchase = false, newTab = true, steps = null, eyes = process.env.JUNIOR_EYES || 'ax' } = {}) {
  const log = (s) => { onLog(s); console.log(`[webTask] ${s}`) }
  // 2. Navigate to the start URL via Chrome's own scripting API — deterministic (typing the URL into
  //    the address bar via keystrokes was landing on the new-tab search box → Google, not the site).
  //    The page still loads in the REAL Chrome (real fingerprint + cookies), so anti-bot is unaffected;
  //    only HOW the URL is entered changes.
  if (startUrl) {
    const osa = async (script) => {
      try {
        const { execFile } = await import('child_process'); const { promisify } = await import('util')
        const { stdout } = await promisify(execFile)('osascript', ['-e', script], { timeout: 15000 })
        return stdout.trim()
      } catch (e) { return '' }
    }
    // launch/create-tab + set URL in one AppleScript (also brings Chrome to the front)
    await osa(`tell application "Google Chrome"
      activate
      if (count of windows) = 0 then make new window
      ${newTab ? 'tell front window to make new tab at end of tabs with properties {URL:"' + startUrl + '"}' : 'set URL of active tab of front window to "' + startUrl + '"'}
    end tell`)
    log(`navigating to ${startUrl}`)
    // Wait until the page has actually loaded the target host (poll URL + loading state).
    const host = (startUrl.match(/^https?:\/\/([^/]+)/) || [, ''])[1].replace(/^www\./, '')
    let loaded = false
    for (let i = 0; i < 14; i++) {
      await sleep(700)
      const st = await osa('tell application "Google Chrome" to get (URL of active tab of front window) & "||" & (loading of active tab of front window)')
      const [u, ld] = st.split('||')
      if (u && u.replace(/^https?:\/\/(www\.)?/, '').includes(host) && ld === 'false') { loaded = true; break }
    }
    log(loaded ? `loaded ${host}` : `page didn't confirm load — proceeding anyway`)
    await sleep(600)
  }
  // Make sure Chrome is really frontmost before we drive the cursor.
  await mac.activate('Google Chrome'); await sleep(500)
  let fa = await mac.frontApp()
  if (!/chrome/i.test(fa.app || '')) {
    log('launching Chrome'); await launchApp('Google Chrome'); await sleep(1800)
    await mac.activate('Google Chrome'); await sleep(700)
    fa = await mac.frontApp()
  }
  if (!/chrome/i.test(fa.app || '')) return { ok: false, status: 'stuck', message: `Couldn't bring Chrome to the front to do "${goal}".` }
  // 3. See→decide→act on the real page (gemma-local vision leads; clean web-area AX gives exact coords).
  //    Hide the browser URL bar from the pick list — we've already navigated, and its presence made
  //    gemma type the query into the address bar instead of the site's own search box.
  //    eyes:'omni' → OmniParser perception (detect+describe+SoM marks, AX labels merged). The eyes
  //    process lives only for this task — killed in finally = the RAM cap (2.1GB → 0 when idle).
  try {
    return await runComputerTask(goal, { onLog, maxSteps, focusApp: 'Google Chrome', visionFirst: true, brain: 'gemma', authorizedPurchase, steps, eyes, resetUrl: startUrl || null, excludeLabels: /address and search bar|reload this page|^back$|^forward$/i })
  } finally {
    if (eyes === 'omni') { try { (await import('./opEyes.js')).closeEyes() } catch {} }
  }
}

async function runEnum() {
  const { execFile } = await import('child_process')
  const { promisify } = await import('util')
  const { join } = await import('path')
  const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
  try {
    const { stdout } = await promisify(execFile)(BIN, ['enumerate'], { timeout: 15000 })
    return JSON.parse(stdout.trim().split('\n').pop())
  } catch { return { ok: false, elements: [] } }
}
// FOCUS — read only the controls + text in a vertical band around (x,y): the local section, fewer
// distractions. Used when gemma asks to "look closely" at a busy page.
async function focusEnum(x, y) {
  const { execFile } = await import('child_process')
  const { promisify } = await import('util')
  const { join } = await import('path')
  const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
  try {
    const { stdout } = await promisify(execFile)(BIN, ['focus', String(Math.round(x)), String(Math.round(y))], { timeout: 15000 })
    return JSON.parse(stdout.trim().split('\n').pop())
  } catch { return { ok: false, elements: [] } }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
// The full URL of Chrome's active tab (for step-walker progress detection). '' if not Chrome.
async function currentTabUrl() {
  try {
    const { execFile } = await import('child_process'); const { promisify } = await import('util')
    const { stdout } = await promisify(execFile)('osascript', ['-e', 'tell application "Google Chrome" to get URL of active tab of front window'], { timeout: 8000 })
    return String(stdout).trim()
  } catch { return '' }
}
// The host of Chrome's active tab (for vault lookups on a password/login prompt). '' if not Chrome.
async function currentWebHost() {
  const u = await currentTabUrl()
  return (u.match(/^https?:\/\/([^/]+)/) || [, ''])[1].replace(/^www\./, '')
}
// Loose app-name match (Playwright/Chrome variants, "Google Chrome" vs "Chrome").
function sameApp(a, b) {
  const n = (s) => String(s || '').toLowerCase().replace(/google |the /g, '').trim()
  const x = n(a), y = n(b)
  return x === y || x.includes(y) || y.includes(x)
}
function sensitive(goal, step) {
  return { ok: false, status: 'sensitive', message: `"${goal}" needs a password/OTP/card field I won't fill for safety — take that one field over, then tell me to continue.`, steps: step + 1 }
}
