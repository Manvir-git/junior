/**
 * webPilot.js — Junior drives a real browser to do a task, then remembers the route.
 *
 * The loop Manvir specced: OBSERVE (screenshot + DOM) → UNDERSTAND (vision reads the
 * page) → DECIDE (gemma picks ONE next action from the real element list) → ACT (click/
 * fill via the exact selector) → VERIFY → repeat, until the goal's data is on screen.
 *
 * Two hard rules that make this work on a small local model:
 *   1. LOOK with vision, ACT through the DOM. gemma never guesses coordinates — it picks
 *      an index from an enumerated list of real clickable/fillable elements (choose-from-
 *      list is what small models are reliable at). Vision is the eyes; the DOM is the hands.
 *   2. PLAYBOOKS. The first run explores slowly; the winning selector path is saved to
 *      ~/.junior/playbooks.json keyed by the goal. Next time the SAME goal replays that
 *      path in seconds with zero vision/LLM — and only falls back to exploring if the
 *      page changed (a selector went missing).
 *
 * Runs on the same persistent, logged-in browser profile as the order flow, and uses the
 * Keychain vault for logins. Never types OTPs/CVVs — an OTP wall hands off to Manvir.
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import { MODELS, OLLAMA_URL } from '../constants.js'
import { getLogin, hasLogin, domainOf, getPaymentProfile, hasPaymentProfile } from '../tools/keychain.js'
// Layer-1 base primitives (site-agnostic). webPilot supplies orchestration + per-site hints; the
// generic mechanics live in webPrimitives so every new site/vertical reuses them.
import {
  searchOnSite, openBestResult, settleMediaPage, robustClick,
  readPlanCards, selectPlanCard, extractPayableTotal,
  fillCardOnGateway, awaitOtpAndSubmit, verifyOutcome, enterOtpAnywhere, tickConsentControl,
} from './webPrimitives.js'

const JUNIOR_DIR   = path.join(homedir(), '.junior')
let _lastDownload = null   // {path,name,ts} — set by the page download listener
const PROFILE_DIR  = path.join(JUNIOR_DIR, 'browser')
const PLAYBOOKS    = path.join(JUNIOR_DIR, 'playbooks.json')
const MAX_STEPS    = 14
const STEP_BUDGET_MS = 4 * 60 * 1000   // hard ceiling on one exploration

// Sensitive fields Junior must never fill from a model decision.
const NEVER_FILL = /\b(otp|one[\s-]?time|cvv|cvc|card number|pin|security code|upi.?pin)\b/i

// ── Playbook store ───────────────────────────────────────────────────────────
function loadPlaybooks() { try { return JSON.parse(fs.readFileSync(PLAYBOOKS, 'utf8')) } catch { return {} } }
function savePlaybooks(p) {
  try { fs.writeFileSync(PLAYBOOKS + '.tmp', JSON.stringify(p, null, 2)); fs.renameSync(PLAYBOOKS + '.tmp', PLAYBOOKS) } catch {}
}
// Goal → a stable key. "fetch my assignment marks from ums" and "get ums assignment marks"
// should hit the same playbook: keyword set, order-independent.
function goalKey(goal) {
  const STOP = new Set(['my', 'the', 'from', 'get', 'fetch', 'find', 'show', 'me', 'a', 'an', 'on', 'in', 'of', 'for', 'please', 'junior', 'go', 'to', 'and'])
  return String(goal).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w.length > 1 && !STOP.has(w)).sort().join('_')
}

// ── Vision: screenshot the page, ask gemma what's on it ──────────────────────
async function visionRead(page, question, { fullPage = false } = {}) {
  const shot = path.join('/tmp', `junior_pilot_${process.pid}_${Date.now()}.jpg`)
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 60, fullPage }).catch(() => page.screenshot({ type: 'jpeg', quality: 60 }))
    fs.writeFileSync(shot, buf)
    // downscale so the vision encoder is fast (~9s) and cheap
    try { execSync(`sips -Z 1200 "${shot}"`, { timeout: 8000, stdio: 'ignore' }) } catch {}
    const img = fs.readFileSync(shot).toString('base64')
    const r = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      body: JSON.stringify({ model: MODELS.GEMMA, prompt: question, images: [img], stream: false, options: { temperature: 0 } }),
      signal: AbortSignal.timeout(40000),
    })
    return stripThought(((await r.json()).response || '').trim())
  } catch (e) { return `` } finally { try { fs.unlinkSync(shot) } catch {} }
}
// E4B emits <|channel>thought ... <channel|> reasoning blocks — strip to the answer.
function stripThought(s) {
  return String(s).replace(/<\|?channel\|?>thought[\s\S]*?<\/?channel\|?>/gi, '')
    .replace(/```json|```/g, '').trim()
}

// ── Fast understanding via the DOM's text (the ax-tree idea for the browser) ──
// A screenshot+vision read is ~9s; the page's own text is instant and exact. Most
// portals/tables/wikis are text — read that first, keep vision for image/canvas pages.
async function readPageText(page) {
  try {
    return await page.evaluate(() => {
      // prefer the main content region, fall back to body; collapse whitespace
      const root = document.querySelector('main, [role=main], #content, .content') || document.body
      return (root.innerText || '').replace(/\n{2,}/g, '\n').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 4500)
    })
  } catch { return '' }
}

// Extract the goal's answer from page TEXT (fast, no image). Returns the answer or null.
async function extractFromText(goal, pageText) {
  if (!pageText || pageText.length < 40) return null
  const { callLLM } = await import('./callLLM.js')
  const prompt = `From the page text below, extract ONLY the specific information for this goal. If it's a list/table (marks, grades, amounts, dates) put each item on its own line. If the answer is NOT in the text, reply exactly NOT_FOUND. No commentary.

GOAL: ${goal}

PAGE TEXT:
${pageText}`
  try {
    let r = await callLLM([{ role: 'user', content: prompt }], null, MODELS.GEMMA, 0)
    if (typeof r !== 'string') r = r?.content ?? ''
    r = stripThought(r)
    return (!r || /not_found/i.test(r) || r.length < 2) ? null : r
  } catch { return null }
}

// Answer probe: try TEXT first (instant), fall back to VISION only when text is thin.
async function probeAnswer(page, goal) {
  const text = await readPageText(page)
  const fromText = await extractFromText(goal, text)
  if (fromText) return fromText
  if (text.length > 400) return null   // rich text and still not found → genuinely not here; skip the slow vision call
  // image/canvas-thin page → vision, full scrollable page in one shot (sees below the fold)
  return await visionRead(page, `Is the answer to this goal visible anywhere on this page: "${goal}"? If yes, extract it (each row on its own line, just the data). If not, reply exactly NOT_FOUND.`, { fullPage: true })
    .then(v => (v && !/not_found/i.test(v) && v.length > 2) ? v : null)
}

// ── DESTINATION-SEEKING RAIL ─────────────────────────────────────────────────
// Manvir's insight: "number of questions done → that's in the profile, so go to profile and
// explore." Most account stats (repos, followers, solved count, orders, rating, streak) live on
// a conventional page — profile / account / dashboard — reachable by clicking the avatar menu OR
// via a conventional URL. This rail tries those DETERMINISTICALLY before the LLM clicks around,
// so "how many X" works on any site without per-site code. Returns an answer string or null.
const PROFILE_STAT_RE = /\b(how many|number of|count of|total|kitne|kinne|solved|questions?|problems?|repos?|repositories|followers?|following|submissions?|streak|rating|contributions?|orders?|badges?|points?|karma|reputation|stars?|posts?|liked|saved|watch\s?list|subscriptions?)\b/i
// avatar / account-menu controls that open the profile area (the reliable post-login path)
const AVATAR_SEL = 'img[alt*="avatar" i], img[alt*="profile" i], [aria-label*="account" i], [aria-label*="profile" i], [data-testid*="avatar" i], [class*="avatar" i], header img[src*="avatar" i], button[aria-label*="menu" i]'
// conventional destination paths, tried in likelihood order
const DEST_PATHS = ['/profile', '/account', '/dashboard', '/me', '/u/', '/user', '/settings/profile', '/my-account', '/orders', '/submissions', '/progress']

// Structured stat scan: nearly every site renders a count as a "Label Number" or "Number Label"
// pair (GitHub "Repositories 12", LeetCode "Solved 342", Twitter "1.2K Followers"). Scraping that
// DOM pattern is FAR more reliable than asking an LLM to read prose (which read a pinned-repos
// section and answered "4" instead of 12). Pulls the stat keyword from the goal, returns "Label: N".
async function extractStatFromDom(page, goal) {
  const kw = (goal.toLowerCase().match(/\b(repositor(?:y|ies)|repos?|followers?|following|solved|questions?|problems?|submissions?|streak|rating|contributions?|orders?|stars?|badges?|points?|karma|reputation|posts?|subscriptions?|watch\s?list)\b/) || [])[1]
  if (!kw) return null
  const stem = kw.replace(/s$|ies$/,'').slice(0, 5)   // "repositor"→"repos", loose stem match
  return await page.evaluate((stem) => {
    const numRe = /^[\d][\d,\.]*\s*[km]?$/i
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const hits = []
    // scan compact elements holding a label AND a number (nav counters, stat tiles)
    for (const el of document.querySelectorAll('a, li, div, span, td, [role=tab]')) {
      const t = clean(el.innerText)
      if (!t || t.length > 40) continue
      if (!t.toLowerCase().includes(stem)) continue
      // "Repositories 12" | "12 Repositories" | "Solved: 342"
      const m = t.match(/([\d][\d,\.]*\s*[km]?)/i)
      if (m) hits.push({ label: t.replace(m[1], '').replace(/[:•|]/g,' ').trim(), num: m[1].trim() })
    }
    if (!hits.length) return null
    // shortest label = the tightest "Stat N" pair, least likely to be a sentence
    hits.sort((a, b) => a.label.length - b.label.length)
    return `${hits[0].label || stem}: ${hits[0].num}`
  }, stem).catch(() => null)
}

async function seekDestination(page, goal, log) {
  if (!PROFILE_STAT_RE.test(goal)) return null
  const origin = (() => { try { return new URL(page.url()).origin } catch { return null } })()
  if (!origin) return null
  log('destination-seek: looking for where this stat lives (profile/account/dashboard)')
  // maybe the stat is already on THIS page as a structured counter
  const here = await extractStatFromDom(page, goal)
  if (here) { log(`destination-seek: read it from a DOM counter here → ${here}`); return here }

  // 1) Click an avatar / account menu, then follow a profile/dashboard link it reveals. This is
  //    the site-agnostic path — every logged-in site puts the profile behind the avatar.
  try {
    const av = page.locator(AVATAR_SEL).first()
    if (await av.isVisible({ timeout: 800 }).catch(() => false)) {
      await av.click({ timeout: 2500, force: true }).catch(() => {})
      await page.waitForTimeout(1200)
      const link = page.locator('a:has-text("Profile"), a:has-text("My Profile"), a:has-text("Dashboard"), a:has-text("Account"), a:has-text("My Account"), [href*="profile" i], [href*="/u/"], [href*="dashboard" i]').first()
      if (await link.isVisible({ timeout: 800 }).catch(() => false)) {
        await link.click({ timeout: 2500 }).catch(() => {})
        await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {})
        await page.waitForTimeout(1200)
        log(`destination-seek: opened ${page.url()} via avatar/profile menu`)
        const a = await extractStatFromDom(page, goal) || await probeAnswer(page, goal)
        if (a) return a
      }
    }
  } catch (e) { log(`destination-seek avatar step: ${e.message}`) }

  // 2) Conventional destination URLs. Cheap and deterministic — most account stats sit on one.
  for (const p of DEST_PATHS) {
    try {
      // skip stubs that need a username we don't have (/u/, /user) unless the site already put one in the URL
      if (/\/(u|user)\/?$/.test(p)) continue
      await page.goto(origin + p, { waitUntil: 'domcontentloaded', timeout: 12000 })
      await page.waitForTimeout(900)
      // a 404 / redirect back to home isn't a destination — only probe real pages
      const ptext = await readPageText(page)
      if (/\b(404|not found|page (?:doesn'?t|does not) exist)\b/i.test(ptext)) continue
      const a = await extractStatFromDom(page, goal) || await probeAnswer(page, goal)
      if (a) { log(`destination-seek: found the answer on ${p}`); return a }
    } catch { /* path doesn't exist — try the next */ }
  }
  log('destination-seek: no conventional destination held the answer — handing to explore')
  return null
}

// ── DOM: enumerate the real interactive elements with stable selectors ───────
async function enumerate(page) {
  return await page.evaluate(() => {
    const vis = el => {
      const r = el.getBoundingClientRect()
      if (r.width < 3 || r.height < 3) return false
      const s = getComputedStyle(el)
      return !(s.visibility === 'hidden' || s.display === 'none' || parseFloat(s.opacity) < 0.05 ||
               (el.offsetParent === null && s.position !== 'fixed'))
    }
    const sel = el => {
      if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `#${el.id}`
      const nm = el.getAttribute('name'); if (nm) return `${el.tagName.toLowerCase()}[name="${nm}"]`
      const al = el.getAttribute('aria-label'); if (al) return `${el.tagName.toLowerCase()}[aria-label="${al.replace(/"/g, '')}"]`
      const ph = el.getAttribute('placeholder'); if (ph) return `${el.tagName.toLowerCase()}[placeholder="${ph.replace(/"/g, '')}"]`
      // fall back to nth-of-type path (short)
      let p = el, parts = []
      while (p && p.nodeType === 1 && parts.length < 4) {
        let n = p.tagName.toLowerCase()
        if (p.parentNode) {
          const sib = [...p.parentNode.children].filter(c => c.tagName === p.tagName)
          if (sib.length > 1) n += `:nth-of-type(${sib.indexOf(p) + 1})`
        }
        parts.unshift(n); p = p.parentNode
      }
      return parts.join(' > ')
    }
    const out = []
    const seen = new Set()
    // Standard interactive elements + broadened roles. React apps (ZEE5 "who's watching", custom
    // buttons) often use plain <div>s with a click handler and cursor:pointer — those are added in a
    // second pass below so pages like the profile selector aren't invisible to the model.
    const primary = [...document.querySelectorAll('button, a[href], input, textarea, select, [role=button], [role=menuitem], [role=tab], [role=link], [role=option], [onclick], [tabindex]:not([tabindex="-1"])')]
    const clicky = [...document.querySelectorAll('div, span, li, label')].filter(el => {
      try {
        const s = getComputedStyle(el)
        if (s.cursor !== 'pointer') return false
        const r = el.getBoundingClientRect()
        if (r.width < 24 || r.height < 20 || r.width > 900) return false
        const txt = (el.innerText || '').trim()
        return (txt && txt.length < 40) || el.querySelector('img[alt]')      // labelled clickable card
      } catch { return false }
    })
    for (const el of [...primary, ...clicky]) {
      if (!vis(el)) continue
      const tag = el.tagName.toLowerCase()
      const type = el.getAttribute('type') || (tag === 'a' ? 'link' : (tag === 'div' || tag === 'span' || tag === 'li' ? 'button' : tag))
      let label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 60)
      const isField = tag === 'input' && !/^(submit|button|checkbox|radio|hidden|image)$/.test(type) || tag === 'textarea'
      // Poster / thumbnail links (streaming, shopping, galleries) carry NO text — just an image.
      // enumerate() used to skip them, so the model saw "no results" on a search page. Derive a
      // label from a child image's alt, or the href slug, so these become pickable.
      if (!label && !isField) {
        const img = el.querySelector && el.querySelector('img[alt], img[title]')
        const alt = img && (img.getAttribute('alt') || img.getAttribute('title'))
        if (alt && alt.trim()) label = alt.trim().replace(/\s+/g, ' ').slice(0, 60)
        else if (tag === 'a') {
          const href = el.getAttribute('href') || ''
          const seg = href.split(/[?#]/)[0].split('/').filter(Boolean).pop() || ''
          const words = seg.replace(/[-_]+/g, ' ').replace(/\b\d{4,}\b/g, '').replace(/\s+/g, ' ').trim()
          if (words.length >= 3 && /[a-z]/i.test(words)) label = words.slice(0, 60)
        }
      }
      // Unlabeled FIELDS were "(text field)" — useless for picking WHICH input to fill on real
      // forms. Resolve the associated <label for>, wrapping label, nearest preceding text, or
      // the name/autocomplete attribute.
      if (isField && !label) {
        try {
          if (el.id) { const lf = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (lf && lf.innerText) label = lf.innerText.trim().replace(/\s+/g, ' ').slice(0, 60) }
          if (!label) { const wrap = el.closest('label'); if (wrap && wrap.innerText) label = wrap.innerText.trim().replace(/\s+/g, ' ').slice(0, 60) }
          if (!label) { const prev = el.previousElementSibling; if (prev && prev.innerText && prev.innerText.trim().length > 1 && prev.innerText.length < 50) label = prev.innerText.trim().replace(/\s+/g, ' ').slice(0, 60) }
          if (!label) label = (el.getAttribute('name') || el.getAttribute('autocomplete') || '').replace(/[-_]+/g, ' ').trim().slice(0, 60)
        } catch {}
      }
      if (!label && !isField) continue
      const s = sel(el)
      if (seen.has(s)) continue
      seen.add(s)
      out.push({ i: out.length, kind: isField ? 'field' : 'click', type, label: label || `(${type} field)`, selector: s })
      if (out.length >= 80) break
    }
    return out
  })
}

// ── DECIDE: gemma picks the next action from the enumerated list ─────────────
// The small model picks badly from 100+ raw elements (dupes, empty labels, footer noise). Rank by
// goal relevance + kind priority, dedupe labels, cap at 40 — it chooses from SIGNAL, and the
// numbering (e.i) is preserved so execution still hits the real element.
function rankElements(goal, elements) {
  const gw = new Set(String(goal).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2))
  const seen = new Set()
  return elements
    .filter(e => {
      const l = (e.label || '').trim().toLowerCase()
      if (!l || l.length < 2) return false
      const k = `${e.kind}:${l.slice(0, 40)}`
      if (seen.has(k)) return false
      seen.add(k); return true
    })
    .map(e => {
      const l = e.label.toLowerCase()
      let s = 0
      for (const w of gw) if (l.includes(w)) s += 3
      if (e.kind === 'field') s += 2                                   // search boxes move goals
      if (/search|sign in|login|buy|add to cart|play|watch|continue|next|submit/i.test(l)) s += 2
      if (/privacy|terms|cookie|footer|copyright|careers|about us/i.test(l)) s -= 3
      return { e, s }
    })
    .sort((a, b) => b.s - a.s)
    .slice(0, 40)
    .map(x => x.e)
}

async function decideNext(goal, pageSummary, elements, history) {
  const { callLLM } = await import('./callLLM.js')
  const ranked = rankElements(goal, elements)
  const list = (ranked.length ? ranked : elements.slice(0, 40)).map(e => `${e.i}: [${e.kind}${e.kind === 'field' ? '' : '/' + e.type}] "${e.label}"`).join('\n')
  const done = history.length ? `\nAlready did: ${history.slice(-6).join(' → ')}` : ''
  const prompt = `You are operating a web browser to accomplish a goal. Pick the SINGLE best next action from the numbered list.

GOAL: ${goal}
WHAT'S ON THE PAGE (from a screen reader): ${pageSummary}${done}

ELEMENTS (pick by number):
${list}

Reply with ONLY one JSON object, nothing else:
- to click:  {"action":"click","i":<number>}
- to type:   {"action":"type","i":<number>,"text":"<what to type>"}
- if the goal is complete / its answer is visible now: {"action":"done"}
- if truly stuck (nothing in the list helps): {"action":"stuck","why":"<short>"}

Rules: never type into a field labelled OTP, CVV, PIN, or card number. EVERY clickable element on the whole page is already in the list above — including items further down the page — so do NOT try to scroll; just pick the element that best moves toward the goal (a product link, a search box, a menu). Do NOT repeat an action listed under "Already did" — if the last thing you did changed nothing, pick a DIFFERENT element. One step only.`
  try {
    let r = await callLLM([{ role: 'user', content: prompt }], null, MODELS.GEMMA, 0)
    if (typeof r !== 'string') r = r?.content ?? ''
    r = stripThought(r)
    let j = JSON.parse(r.slice(r.indexOf('{'), r.lastIndexOf('}') + 1))
    // E4B sometimes echoes the prompt's format label: {"to click":{"action":...}} or
    // {"click":{...}} — unwrap to the object that actually has an "action" key.
    if (!j.action && typeof j === 'object') {
      const inner = Object.values(j).find(v => v && typeof v === 'object' && v.action)
      if (inner) j = inner
    }
    return j
  } catch { return { action: 'stuck', why: 'could not decide' } }
}

// VISION decide — gemma actually LOOKS at the screen (not just the DOM text). Used as a fallback
// when the text/DOM approach stalls on a novel page (e.g. ZEE5's "Who's watching?" profile picker,
// a canvas UI). It still picks a numbered REAL element (DOM-hands), just with its eyes open.
async function decideNextVision(goal, page, elements, history) {
  const ranked = rankElements(goal, elements)
  const list = (ranked.length ? ranked : elements.slice(0, 40)).map(e => `${e.i}: [${e.kind}] "${e.label}"`).join('\n')
  const done = history.length ? `\nAlready did: ${history.slice(-6).join(' → ')}` : ''
  const prompt = `You are operating a web browser to accomplish a goal. LOOK AT THE SCREENSHOT and the numbered clickable elements below, then pick the SINGLE best next action.
GOAL: ${goal}${done}
ELEMENTS (pick by number):
${list}
Guidance: if this is a "Who's watching / choose a profile" screen, click the FIRST profile. If a Play / Watch / Continue button is visible, click it. Never type into an OTP / CVV / PIN field.
Reply with ONLY one JSON object: {"action":"click","i":<n>} | {"action":"type","i":<n>,"text":"..."} | {"action":"stuck","why":"..."}`
  const shot = path.join('/tmp', `junior_dec_${process.pid}_${Date.now()}.jpg`)
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null)
    if (!buf) return { action: 'stuck', why: 'no screenshot' }
    fs.writeFileSync(shot, buf)
    try { execSync(`sips -Z 1200 "${shot}"`, { timeout: 8000, stdio: 'ignore' }) } catch {}
    const img = fs.readFileSync(shot).toString('base64')
    const r = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      body: JSON.stringify({ model: MODELS.GEMMA, prompt, images: [img], stream: false, options: { temperature: 0 } }),
      signal: AbortSignal.timeout(45000),
    })
    let txt = stripThought(((await r.json()).response || '').trim())
    let j = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1))
    if (!j.action && typeof j === 'object') { const inner = Object.values(j).find(v => v && typeof v === 'object' && v.action); if (inner) j = inner }
    return j
  } catch { return { action: 'stuck', why: 'vision decide failed' } } finally { try { fs.unlinkSync(shot) } catch {} }
}

// ── Login (reuses the Keychain vault; OTP walls hand off) ────────────────────
// A login wall may appear at ENTRY or MID-FLOW (after clicking Buy/Checkout). It also
// isn't always a password field: Amazon/Google/most Indian sites are EMAIL-FIRST (page 1
// = email + Continue, password on page 2) or PHONE-OTP-first. Detect by URL + the
// specific auth selectors these flows use, not just a visible <input type=password>.
const AUTH_URL_RE = /\/(?:ap\/signin|signin|sign-in|login|log-in|auth|sso|account\/(?:login|signin)|customer_authentication)|accounts\.google\.|login\.microsoftonline|appleid\.apple|#mp-login|[?#&]login\b/i
const AUTH_SELECTOR = 'input[type=password], #ap_email, #ap_password, form[name="signIn"], input[name="email"][id^="ap_"], input[autocomplete="username"], input[name="phoneNumber"]'
// Overlay walls (Hotstar's "#mp-login" modal) have a normal URL + no password field — detect by the
// wall's own words. Kept tight so a footer "Sign in" link doesn't false-positive.
const AUTH_TEXT_RE = /\b(login or sign ?up to continue|login to (watch|continue)|sign in to (watch|continue)|enter (your )?mobile number to (login|continue)|scan qr code or enter phone)\b/i
async function isAuthWall(page) {
  try {
    if (AUTH_URL_RE.test(page.url())) return true
    if (await page.locator(AUTH_SELECTOR).first().isVisible({ timeout: 600 }).catch(() => false)) return true
    return await page.evaluate((reSrc) => new RegExp(reSrc, 'i').test((document.body?.innerText || '').slice(0, 3000)), AUTH_TEXT_RE.source).catch(() => false)
  } catch { return false }
}

export async function maybeLogin(page, log = () => {}) {
  if (!(await isAuthWall(page))) return 'no_wall'
  const d = domainOf(page.url())
  if (!(await hasLogin(d))) { log(`login wall on ${d}, no stored creds`); return 'no_creds' }
  const creds = await getLogin(d)
  if (!creds?.password) return 'no_creds'
  try {
    const userSel = 'input[type=email], #ap_email, input[type=text][name*=user i], input[name*=email i], input[id*=user i], input[autocomplete=username], input[type=tel], input[name="phoneNumber"]'
    let pw = await page.$('input[type=password]')
    let user = await page.$(userSel)
    // EMAIL-FIRST flow (Amazon/Google): fill the id, click Continue, THEN the password
    // field loads. Single-page flows already show both, so we skip the Continue click.
    if (user && creds.account && !pw) {
      await user.fill(creds.account)
      log(`filled username on ${d} — advancing to password step`)
      const cont = await page.$('#continue, input#continue, input[type=submit][aria-labelledby*=continue], button:has-text("Continue"), button:has-text("Next"), button[type=submit]')
      if (cont) { await cont.click({ timeout: 4000 }).catch(() => {}) } else { await page.keyboard.press('Enter').catch(() => {}) }
      await page.waitForTimeout(2500)
      pw = await page.$('input[type=password]')
      user = null   // already submitted the id
    } else if (user && creds.account) {
      await user.fill(creds.account)
    }
    if (pw) await pw.fill(creds.password)
    log(`filled credentials for ${d}`)
    // submit
    const btn = await page.$('#signInSubmit, input#signInSubmit, button[type=submit], input[type=submit], button:has-text("Login"), button:has-text("Sign in"), button:has-text("Continue")')
    if (btn) { await btn.click({ timeout: 4000 }).catch(() => {}) } else { await page.keyboard.press('Enter').catch(() => {}) }
    await page.waitForTimeout(2500)
    // OTP after password? Read it from HIS OWN Messages/Gmail and fill it — his authorized
    // assistant finishing his login on his account (card CVV/PIN stay off-limits).
    const otpFilled = await fillOtpIfPresent(page, domainOf(page.url()), log)
    if (otpFilled === 'need_manual') { log('OTP field present but no code found — handing off'); return 'otp' }
    // Still on an auth wall? Check for a CAPTCHA before blaming the password — LeetCode et al
    // run Cloudflare Turnstile and the honest answer is "the site wants a human click", not
    // "likely wrong password" (mis-diagnosed live 2026-07-05).
    if (await isAuthWall(page)) {
      const captcha = await page.evaluate(() =>
        !!document.querySelector('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [class*="cf-turnstile"], #cf-chl-widget, [data-sitekey]')
        || /verify you are human|confirm you are human|are you a robot|security check/i.test((document.body?.innerText || '').slice(0, 3000))
      ).catch(() => false)
      if (captcha) { log(`${d} is showing a human-verification (captcha) — needs one manual click`); return 'captcha' }
      log(`still at ${d} login after filling creds — likely wrong password`); return 'need_manual'
    }
    return 'logged_in'
  } catch (e) { log(`auto-login failed: ${e.message}`); return 'need_manual' }
}

// Locate the OTP input across ALL frames — a single box OR the multi-box (one digit each) layout
// most OTT sites use (ZEE5 = input[name=otp1..otp4]). Returns {frame, loc, multi} | null.
async function findOtpField(page) {
  for (const fr of page.frames()) {
    try {
      const named = fr.locator('input[autocomplete=one-time-code], input[name*=otp i], input[id*=otp i], input[placeholder*=otp i], input[aria-label*=otp i], input[name*=code i]').first()
      if (await named.isVisible({ timeout: 300 }).catch(() => false)) return { frame: fr, loc: named, multi: false }
      const boxes = fr.locator('input[maxlength="1"]')                       // multi-box OTP (≥3 single-char inputs)
      if (await boxes.count().then(c => c >= 3).catch(() => false)) return { frame: fr, loc: boxes.first(), multi: true }
    } catch {}
  }
  return null
}

// Type a KNOWN code (from Messages OR from Manvir in the app) into the OTP field and submit.
async function enterOtpCode(page, code, log) {
  const target = await findOtpField(page)
  if (!target) return 'no_field'
  await target.loc.click({ timeout: 3000 }).catch(() => {})
  // TYPE into the focused box: multi-box inputs auto-advance; a single box just fills.
  await page.keyboard.type(String(code), { delay: 120 })
  if (!target.multi) { try { await target.loc.fill(String(code), { timeout: 800 }) } catch {} }
  log(`entered the ${String(code).length}-digit code`)
  for (const fr of page.frames()) {
    const b = fr.locator('button:has-text("Verify"), button:has-text("Submit"), button:has-text("Continue"), button:has-text("Login"), button[type=submit]').first()
    if (await b.count().catch(() => 0)) {
      await b.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {})
      await b.click({ timeout: 3000, force: true }).catch(() => {})   // ZEE5 buttons report "not visible"
      break
    }
  }
  await page.keyboard.press('Enter').catch(() => {})
  await page.waitForTimeout(3000)
  return 'filled'
}

// If an OTP field is on screen, try to read the code from SMS/Gmail and submit it.
// Returns 'filled' | 'no_otp' | 'need_manual' (found the field but couldn't get the code → ask Manvir).
async function fillOtpIfPresent(page, domainHint, log) {
  if (!(await findOtpField(page))) return 'no_otp'
  log('OTP required — reading it from your Messages/Gmail')
  try {
    const { waitForOTP } = await import('../tools/otpReader.js')
    // Give auto-read a short window; if the code isn't on this Mac, fall back to asking in the app fast.
    const found = await waitForOTP({ waitSec: 22, hint: domainHint })
    if (!found?.code) return 'need_manual'
    const r = await enterOtpCode(page, found.code, log)
    return r === 'filled' ? 'filled' : 'need_manual'
  } catch (e) { log(`OTP fill failed: ${e.message}`); return 'need_manual' }
}

// A login WALL is often just a "Login" call-to-action, not the form itself — so Junior "never
// pressed login" and never got a form to fill. Click the trigger to OPEN the form, then report
// what it asks for: 'phone' (mobile + OTP — the common Indian-OTT / ZEE5 flow), 'password',
// 'email', or 'unknown'. The caller uses this to ask for the RIGHT thing (number vs password).
async function revealLoginForm(page, log) {
  const classify = async () => {
    try {
      if (await page.locator('input[type=password]').first().isVisible({ timeout: 400 }).catch(() => false)) return 'password'
      const phone = page.locator('input[type=tel], input[name*=phone i], input[name*=mobile i], input[placeholder*=mobile i], input[placeholder*=phone i], input[maxlength="10"][type=text], input[maxlength="10"][type=number]').first()
      if (await phone.isVisible({ timeout: 400 }).catch(() => false)) return 'phone'
      const email = page.locator('input[type=email], input[name*=email i], input[placeholder*=email i]').first()
      if (await email.isVisible({ timeout: 400 }).catch(() => false)) return 'email'
      // Custom fields carry no name/type hints (Hotstar's "+91 Enter mobile number" is a bare
      // input) — classify by the WALL'S OWN WORDS.
      const byText = await page.evaluate(() => {
        const t = (document.body?.innerText || '').slice(0, 3000)
        if (/enter (your )?mobile number|\+91\b.{0,40}mobile|mobile number to (login|continue)/i.test(t)) return 'phone'
        if (/enter (your )?e-?mail|continue with email/i.test(t)) return 'email'
        return null
      }).catch(() => null)
      if (byText) return byText
    } catch {}
    return null
  }
  let type = await classify()
  if (type) return type
  const triggers = [
    'button:has-text("Login")', 'a:has-text("Login")', 'button:has-text("Log In")', 'a:has-text("Log In")',
    'button:has-text("Sign In")', 'a:has-text("Sign In")', 'button:has-text("Sign in")', 'a:has-text("Sign in")',
    'button:has-text("Watch Now")', 'button:has-text("Subscribe")',
    '[data-testid*="login" i]', '[aria-label*="login" i]', '[aria-label*="sign in" i]', 'a[href*="login" i]',
  ]
  for (const sel of triggers) {
    try {
      const el = page.locator(sel).first()
      if (await el.isVisible({ timeout: 400 }).catch(() => false)) {
        await el.click({ timeout: 3000 }).catch(() => {})
        log(`pressed login trigger (${sel})`)
        await page.waitForTimeout(2200)
        type = await classify()
        if (type) return type
      }
    } catch {}
  }
  return 'unknown'
}

// Log in on an OTP-first (mobile-number) site: fill the number, trigger "Get OTP", then read the
// code from Manvir's own Messages/Gmail and submit it. Fully autonomous — his assistant finishing
// his login on his account. Returns 'logged_in' | 'otp' | 'need_manual'.
async function loginWithPhone(page, phone, log) {
  try {
    const num = String(phone).replace(/\D/g, '').slice(-10)
    if (num.length !== 10) return 'need_manual'
    // Dismiss a newsletter/subscribe popup that overlays the login (ZEE5: "No thanks / Sign me up!").
    for (const s of ['button:has-text("No thanks")', 'button:has-text("No Thanks")', 'button:has-text("Not now")', 'button:has-text("Maybe later")']) {
      const e = page.locator(s).first()
      if (await e.isVisible({ timeout: 300 }).catch(() => false)) { await e.click({ timeout: 2000 }).catch(() => {}); log('dismissed popup'); break }
    }
    // ZEE5's field is name="userName" ("Enter email or mobile number"); cover the common shapes too.
    const field = await page.$('input[name="userName"], input[type=tel], input[name*=phone i], input[name*=mobile i], input[placeholder*=mobile i], input[placeholder*=phone i], input[maxlength="10"]')
    if (!field) { log('phone login: no number field on page'); return 'need_manual' }
    await field.click().catch(() => {})
    await field.fill('').catch(() => {})
    // TYPE the number (not fill) so the site's React validation fires and enables the submit button.
    await page.keyboard.type(num, { delay: 80 })
    log(`filled mobile number on ${domainOf(page.url())}`)
    // Submit robustly: Enter first (most reliable), then a scrolled/forced click on the login button
    // (ZEE5's <button class="loginBtn"> reports "not visible" to a normal click).
    await page.keyboard.press('Enter').catch(() => {})
    await page.waitForTimeout(1500)
    if (await isAuthWall(page)) {
      const send = page.locator('button.loginBtn, button:has-text("Get OTP"), button:has-text("Send OTP"), button:has-text("Continue"), button:has-text("Login"), button:has-text("Proceed"), button[type=submit]').first()
      if (await send.count().catch(() => 0)) {
        await send.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {})
        await send.click({ timeout: 4000, force: true }).catch(() => {})
      }
    }
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {})   // OTP step loads
    await page.waitForTimeout(2500)
    let otp = await fillOtpIfPresent(page, domainOf(page.url()), log)
    if (otp === 'no_otp') { await page.waitForTimeout(3000); otp = await fillOtpIfPresent(page, domainOf(page.url()), log) }
    if (otp === 'need_manual') return 'otp'
    // After OTP, ZEE5 (for a new/incomplete account) shows a register/profile form (name, email).
    // Fill it from the stored profile so login actually completes instead of stalling there.
    await page.waitForTimeout(1500)
    if (await fillContactForm(page, log)) {
      const submit = page.locator('button:has-text("Continue"), button:has-text("Submit"), button:has-text("Register"), button:has-text("Done"), button:has-text("Save"), button.loginBtn, button[type=submit]').first()
      if (await submit.count().catch(() => 0)) { await submit.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {}); await submit.click({ timeout: 3000, force: true }).catch(() => {}) }
      await page.waitForTimeout(2500)
    }
    if (await isAuthWall(page)) return 'need_manual'
    return 'logged_in'
  } catch (e) { log(`phone login failed: ${e.message}`); return 'need_manual' }
}

// True once a <video> is actually playing — the success signal for a "play the movie" goal.
// minDurSec: a movie/show goal only counts FEATURE-LENGTH playback — title pages autoplay short
// previews (Chaupal served a 180s promo and the loop called it "playing", 2026-07-05).
async function playbackStarted(page, minDurSec = 0) {
  try {
    return await page.evaluate((minDur) => {
      const vids = [...document.querySelectorAll('video')].filter(v => !v.paused && !v.ended && v.currentTime > 0.3 && v.readyState >= 2)
      if (!vids.length) return false
      if (!minDur) return true
      return vids.some(v => isFinite(v.duration) && v.duration >= minDur)
    }, minDurSec)
  } catch { return false }
}

// A PAYWALL: the title needs a paid plan (only the trailer is free). Detect the subscribe/premium
// signals so Junior offers to buy a plan instead of silently playing the trailer and calling it done.
async function detectPaywall(page) {
  try {
    // Only meaningful on a title/player page — the home/search nav always has a generic "Buy Plan".
    if (!/\/(movies|tvshows|watch|details|player|videos)\b/i.test(page.url())) return false
    return await page.evaluate(() => {
      const t = (document.body.innerText || '')
      // Playback-specific paywall phrasing (NOT the header "Buy Plan" link).
      return /(subscribe to (watch|stream)|watch (the )?full (movie|episode|show|video)|premium to watch|get premium to|unlock (this|with premium)|rent (this|from|now)|available (with|on) (premium|zee5 pack)|to watch the full|subscribe to continue|you'?re watching (the )?trailer|now playing:?\s*trailer)/i.test(t)
    })
  } catch { return false }
}

// Contact / registration / profile forms (name, email, phone) — the model can't know these details,
// so it used to stall. Fill them from ~/.junior/contact.json across ALL frames. Only fills EMPTY
// fields (never overwrites), and never touches password/OTP/card fields. Returns count filled.
let _contactProfile
function getContactProfile() {
  if (_contactProfile !== undefined) return _contactProfile
  try { _contactProfile = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'contact.json'), 'utf8')) } catch { _contactProfile = null }
  return _contactProfile
}
async function fillContactForm(page, log) {
  const c = getContactProfile()
  if (!c) return 0
  let filled = 0
  for (const fr of page.frames()) {
    const fillIf = async (selectors, value) => {
      if (!value) return
      for (const sel of selectors) {
        try {
          const loc = fr.locator(sel).first()
          if (await loc.isVisible({ timeout: 150 }).catch(() => false)) {
            if (NEVER_FILL.test(await loc.getAttribute('name').catch(() => '') || '')) return
            const cur = await loc.inputValue().catch(() => 'x')
            if (!cur) { await loc.click().catch(() => {}); await loc.fill(String(value)).catch(() => {}); filled++ }
            return
          }
        } catch {}
      }
    }
    await fillIf(['input[type=email]', 'input[name*=email i]:not([name*=confirm i])', 'input[id*=email i]', 'input[placeholder*=email i]'], c.email)
    await fillIf(['input[name*=fullname i]', 'input[name="name"]', 'input[id*=fullname i]', 'input[placeholder*="full name" i]', 'input[autocomplete=name]'], c.name)
    await fillIf(['input[name*=first i]', 'input[id*=first i]', 'input[placeholder*="first name" i]', 'input[autocomplete="given-name"]'], c.firstName)
    await fillIf(['input[name*=last i]', 'input[id*=last i]', 'input[placeholder*="last name" i]', 'input[autocomplete="family-name"]'], c.lastName)
    await fillIf(['input[type=tel]:not([name*=otp i])', 'input[name*=phone i]', 'input[name*=mobile i]:not([maxlength="1"])', 'input[placeholder*=mobile i]', 'input[placeholder*=phone i]'], c.phone)
  }
  if (filled) log(`autofilled ${filled} contact field(s) from your profile`)
  return filled
}

// robustClick → webPrimitives.js (Layer-1 base).

// ── Replay a saved playbook (fast path, no vision/LLM) ───────────────────────
async function replay(page, steps, log) {
  for (const s of steps) {
    try {
      if (s.action === 'goto') { await page.goto(s.value, { waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(1200); continue }
      // Teach-mode step types: a bare Enter press, and "he signed in here" (never the password
      // itself — replay hands the wall to maybeLogin / the persistent profile's cookies).
      if (s.action === 'press') { await page.keyboard.press(s.value || 'Enter').catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(1000); continue }
      if (s.action === 'auth_wall') { if (await isAuthWall(page)) await maybeLogin(page, log); await page.waitForTimeout(1000); continue }
      if (s.action === 'note' || s.action === 'search' || s.action === 'openTitle') continue
      let el = page.locator(s.selector).first()
      if (!(await el.isVisible({ timeout: 2500 }).catch(() => false))) {
        // FUZZY ANCHOR fallback (taught routes): the exact selector rotted but the control's
        // visible label survives redesigns — find it by text before giving up.
        const alt = s.label && page.locator(`:is(button, a, [role=button], [role=tab], [role=menuitem], li, div, span):has-text("${String(s.label).replace(/"/g, '')}")`).last()
        if (alt && await alt.isVisible({ timeout: 1500 }).catch(() => false)) { log(`replay: selector rotted — matched by label "${s.label}"`); el = alt }
        else { log(`replay: "${s.selector}" gone — re-exploring`); return false }
      }
      if (s.action === 'type') { await el.fill(s.value ?? ''); }
      else { await el.click({ timeout: 5000 }) }
      await page.waitForTimeout(1500)
    } catch (e) { log(`replay step failed (${e.message}) — re-exploring`); return false }
  }
  return true
}

// Only ONE pilot browser may hold the persistent profile at a time. A lingering
// context (left open after a failure for Manvir to take over) is reclaimed here so
// the next task doesn't hit "profile already in use".
let _activeCtx = null
async function reclaimProfile() {
  if (_activeCtx) { try { await _activeCtx.close() } catch {} ; _activeCtx = null }
}

// ── Main: run a web task ─────────────────────────────────────────────────────
// Returns { ok, status, answer?, message, recorded? }
export async function runWebTask(goal, { startUrl = null, onLog = () => {} } = {}) {
  const log = m => { try { onLog(m) } catch {}; console.log(`[pilot] ${m}`) }
  const started = Date.now()
  let pw
  try { pw = await import('playwright') } catch { return { ok: false, status: 'no_playwright', message: "Browser automation isn't installed." } }
  // A live teach session owns the browser profile — don't yank it out from under his hands.
  if (_teach) return { ok: false, status: 'teaching', message: `I'm mid-lesson watching you do "${_teach.goal}" — say "done" to save it (or "cancel learning"), then I'll run this.` }
  await reclaimProfile()   // close any browser left open from a prior task

  const key = goalKey(goal)
  const books = loadPlaybooks()
  const book = books[key]
  // Streaming/purchase (ACTION) flows are dynamic — login state, content rows and player all shift —
  // so a cached playbook is unreliable and (worse) a stale one returns a fake answer. Always explore
  // these fresh; only INFO lookups (marks, weather) get the replay fast-path.
  const isActionGoal = /\b(play|watch|stream|buy|order|purchase|add to (?:cart|bag)|book|checkout|sign ?in|log ?in|press play|resume|download)\b/i.test(goal)

  let ctx, page, usingReal = false
  try {
    // PREFER Manvir's REAL, signed-in Chrome (his session, his tabs, VISIBLE) over the isolated
    // automation profile — his rule: "use real chrome, visible". Attach over CDP into a NEW tab so
    // his other tabs are untouched. relaunch:false = NEVER surprise-quit his Chrome mid-task; we only
    // attach if the debug port is already up (established once, deliberately). Port down → fall through
    // to the automation profile exactly as before (no regression). The proxy ctx below only ever closes
    // the TASK TAB, never his browser (realChrome.js: "Caller must NOT close the browser — it's his").
    try {
      const { ensureDebugChrome, getRealChromePage } = await import('../tools/realChrome.js')
      const dbg = await ensureDebugChrome({ relaunch: false })
      if (dbg.ok) {
        const rc = await getRealChromePage()
        const taskPage = await rc.ctx.newPage()
        page = taskPage
        ctx = {
          _real: true,
          pages: () => { try { return taskPage.isClosed() ? [] : [taskPage] } catch { return [] } },
          newPage: () => rc.ctx.newPage(),
          addCookies: (...a) => rc.ctx.addCookies(...a),
          close: async () => { try { if (!taskPage.isClosed()) await taskPage.close() } catch {} },
        }
        usingReal = true
        log('driving your real Chrome — signed-in profile, visible (new tab)')
      }
    } catch (e) { log(`real-chrome attach unavailable → automation profile (${e?.message || e})`) }

    if (!usingReal) {
      fs.mkdirSync(PROFILE_DIR, { recursive: true })
      ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
        channel: 'chrome',   // Manvir's real Chrome (the app), not bundled chromium
        headless: false, viewport: { width: 1280, height: 900 },
        args: ['--disable-blink-features=AutomationControlled'],
      })
      page = ctx.pages()[0] || await ctx.newPage()
    }
    _activeCtx = ctx
    // Capture file downloads (Overleaf LaTeX, PDFs, CSVs…) → ~/Downloads, remembered so a
    // download-goal can report the real saved path as its success condition.
    page.on('download', async (dl) => {
      try {
        const name = dl.suggestedFilename()
        const dest = path.join(homedir(), 'Downloads', name)
        await dl.saveAs(dest)
        _lastDownload = { path: dest, name, ts: Date.now() }
        console.log(`[pilot] download captured: ${dest}`)
      } catch (e) { console.log('[pilot] download save failed:', e.message) }
    })

    const entryUrl = startUrl || book?.startUrl
    if (!entryUrl) return { ok: false, status: 'no_url', message: `I don't know which site to open for "${goal}". Tell me the URL once and I'll remember.` }
    // REUSE the user's OWN logged-in Chrome session for this site (injected before any navigation): no login
    // form, no OTP, and the real cookies walk past anti-bot that blocks a fresh browser. Silent no-op if the
    // one-time access grant isn't set or they're not signed in there → the flow just falls back to maybeLogin.
    if (!usingReal) try { const { injectChromeSession } = await import('../tools/chromePasswords.js'); await injectChromeSession(ctx, entryUrl, log) } catch {}

    // ── FAST PATH: replay a known playbook (INFO goals; TAUGHT routes always — he showed us
    // the exact hands, so the replay IS the task, action or not) ──
    if ((!isActionGoal || book?.taught) && book?.steps?.length) {
      log(`known route for "${goal}" — replaying${book.taught ? ' (taught by Manvir)' : ''}`)
      await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(1200)
      await maybeLogin(page, log)
      if (await replay(page, book.steps, log)) {
        const answer = await visionRead(page, `Extract the specific information for this goal and present it clearly: "${goal}". If it's a list or table (marks, grades, amounts), give each item on its own line. If not visible, reply NOT_FOUND.`)
        if (answer && !/not_found/i.test(answer)) {
          log('replay succeeded')
          const keepOpen = book.taught && isActionGoal   // he taught an ACTION — leave the result on screen
          return { ok: true, status: 'done', answer, message: answer, recorded: false, viaPlaybook: true, keepOpen }
        }
        // A taught route that REPLAYED CLEAN but has no extractable "answer" (an action: marked
        // attendance, opened a page, submitted a form) is still a success — report it honestly
        // as "ran your steps", leave the window open so he sees the result.
        if (book.taught) {
          log('taught route replayed clean (no text answer to extract) — done')
          books[key] = { ...book, runs: (book.runs || 0) + 1 }
          savePlaybooks(books)
          return { ok: true, status: 'done', keepOpen: true, recorded: false, viaPlaybook: true,
            message: `Done — ran the ${book.steps.length}-step route you taught me for "${book.goal || goal}" ✓ (window's open so you can see it).` }
        }
      }
      log('playbook stale — exploring fresh')
    }

    // ── EXPLORE PATH ──
    log(`exploring: "${goal}"`)
    const recorded = [{ action: 'goto', value: entryUrl }]
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(1500)

    // PER-STATE ESCALATION (reliability is per-step, not per-site): if the page Junior actually landed on
    // is an anti-bot / stripped / challenge STATE that the headless browser can't get past, escalate THIS
    // task to the real screen (anti-bot-proof, real session). Decided fresh from the current state every
    // run — no whole-site pin, because most of a site works headless and only some states don't.
    if (!usingReal) try {
      const probe = await page.evaluate(() => ({ els: document.querySelectorAll('a,button,input,select,textarea,[role=button]').length, txt: (document.body?.innerText || '').slice(0, 800) })).catch(() => null)
      if (probe) {
        const { isBlockedOrStripped } = await import('../tools/screen/executionRouter.js')
        if (isBlockedOrStripped(probe.txt, probe.els)) {
          log(`${domainOf(entryUrl)} served a blocked/stripped page to the headless browser — escalating to your real Chrome`)
          try { await reclaimProfile() } catch {}
          const { runWebTask: screenWebTask } = await import('../tools/screen/computerUse.js')
          const sr = await screenWebTask(goal, { startUrl: entryUrl, onLog: log })
          return { ok: !!sr?.ok, status: sr?.ok ? 'done' : (sr?.status || 'stuck'), message: sr?.message || sr?.answer || `Ran "${goal}" on your real Chrome (the headless one was blocked).`, answer: sr?.answer, keepOpen: true, escalated: 'screen' }
        }
      }
    } catch (e) { log('block-probe skipped: ' + (e?.message || e)) }

    const loginState = await maybeLogin(page, log)
    if (loginState === 'no_creds') {
      // NO stored login → PARK the live browser and ask Manvir in chat for the credentials
      // (instead of a dead-end handoff). His reply resumes this exact session.
      return parkForCredentials({ ctx, page, goal, entryUrl, recorded, started, key, book, log })
    }
    if (loginState === 'otp' || loginState === 'need_manual') {
      return { ok: false, status: 'login_needed', leftBrowserOpen: true,
        message: `${domainOf(page.url())} needs you to sign in once (the window's open). One sign-in and I'll handle this end-to-end next time.` }
    }

    // ── FAST STREAMING PATH ──────────────────────────────────────────────────
    // A known OTT site + a play/watch goal has a KNOWN shape: search → open the top
    // hit → the page AUTO-PLAYS (there is no "Play" button on ZEE5 — it starts a
    // trailer behind a paywall). Drive that deterministically (no gemma in the hot
    // path: ~10× faster and it can't get "stuck hunting a Play button"). Only hand to
    // the generic explore loop if a step is inconclusive.
    const ottSite = isActionGoal && streamingSiteFor(page.url())
    if (ottSite) {
      const r = await streamingFlow(page, { ctx, ottSite, goal, entryUrl, recorded, started, key, book, log })
      if (r !== 'FALLBACK') return r
      // STALENESS ALERT: a known site's rail missed (redesign / new layout / unclassified state).
      // The explore loop still runs the task — but SAY so, so rail-rot is visible and we re-probe
      // the site instead of silently degrading to the slow path forever.
      log(`RAIL MISS on ${ottSite.domain} — falling back to the explore loop`)
      try {
        const { deliver } = await import('../utils/deliver.js')
        deliver(`Heads-up: my fast route for ${ottSite.domain} didn't match the page (site may have changed) — switching to careful mode for this one. If this repeats, tell me and I'll re-learn the site.`, { topic: 'web task', title: '🌐 Junior' }).catch(() => {})
      } catch {}
    }

    // ── ACTION goals → the RELIABLE ENGINE (plan-once-then-walk / groundedStep) ──────────────────
    // buy / order / add-to-cart / checkout / fill-a-form: drive with runPlan — measured 9/9 on cold
    // multi-step flows, self-heals form errors, follows new tabs, handles modals. It's on the real Chrome
    // profile here (already logged in via the injected session), so login/OTP/anti-bot are handled. Payment
    // stays HARD-GATED: stopBeforePay stops one click before any pay/place-order button and hands back.
    // INFO/search goals keep exploreLoop (its answer-extraction is tuned for reads).
    if (isActionGoal) {
      const { runPlan } = await import('./planner.js')
      log('using the reliable engine (plan-once-then-walk) for this action')
      const r = await runPlan(goal, page, { onLog: log, maxStages: 10, stopBeforePay: true })
      if (r.needsApproval) return { ok: false, status: 'awaiting_payment', total: null, leftBrowserOpen: true, keepOpen: true, message: `${r.message} (Everything's filled and on screen — one click to confirm; I don't charge without your OK.)` }
      if (r.ok) return { ok: true, status: 'done', keepOpen: true, recorded: false, message: `Done — ${goal} ✓ (${r.steps} steps, on screen).` }
      return { ok: false, status: 'incomplete', leftBrowserOpen: true, message: r.message || `I got part-way through "${goal}" but couldn't confirm it finished — it's on screen for you.` }
    }

    return await exploreLoop(page, { ctx, goal, entryUrl, recorded, started, key, book, log })
  } catch (e) {
    log(`error: ${e.message}`)
    return { ok: false, status: 'error', message: `Hit a snag: ${e.message}` }
  }
}

// ── Deterministic fast-path for known streaming sites ────────────────────────
// Layer-2 SITE HINTS: ~5 lines per site. searchUrl (results-page template, most deterministic)
// or a search-box selector; result = the title-link pattern. Everything else — settle/classify,
// login shapes, plans, payment — is the generic Layer-1 base in webPrimitives.js.
const STREAMING_SITES = {
  'zee5.com':      { search: 'input[placeholder*="Search" i], input[type=search]', result: 'a[href*="/details"]' },
  'youtube.com':   { searchUrl: 'https://www.youtube.com/results?search_query={q}', result: 'a#video-title, a[href*="/watch?v="]', minPlaySec: 0 },
  'netflix.com':   { searchUrl: 'https://www.netflix.com/search?q={q}', result: 'a[href*="/watch/"], a[href^="/title"], .title-card a' },
  'hotstar.com':   { searchUrl: 'https://www.hotstar.com/in/search?q={q}', result: 'a[href*="/movies/"], a[href*="/shows/"], a[href*="/sports/"]' },
  'primevideo.com':{ searchUrl: 'https://www.primevideo.com/search?phrase={q}', result: 'a[href*="/detail/"]' },
  // chaupal.tv 301s to chaupal.com — keep BOTH keys so the hint survives the redirect.
  'chaupal.tv':    { search: 'input[type=search], input[placeholder*="Search" i]', result: 'a[href*="/movie"], a[href*="/detail"], a[href*="/watch"], a[href*="/show"], a[href*="/series"]' },
  'chaupal.com':   { search: 'input[type=search], input[placeholder*="Search" i]', result: 'a[href*="/movie"], a[href*="/detail"], a[href*="/watch"], a[href*="/show"], a[href*="/series"]' },
  // 2026-07-08 expansion (search-box hints, generic result patterns — a wrong guess degrades
  // safely to the explore loop via FALLBACK, it can't strand the task).
  'sonyliv.com':   { search: 'input[type=search], input[placeholder*="Search" i]', result: 'a[href*="/movies"], a[href*="/shows"], a[href*="/watch"], a[href*="/details"]' },
  'jiocinema.com': { search: 'input[type=search], input[placeholder*="Search" i]', result: 'a[href*="/movies"], a[href*="/tv-shows"], a[href*="/watch"]' },
  'jiohotstar.com':{ search: 'input[type=search], input[placeholder*="Search" i]', result: 'a[href*="/movies/"], a[href*="/shows/"], a[href*="/watch"]' },
  'mxplayer.in':   { search: 'input[type=search], input[placeholder*="Search" i]', result: 'a[href*="/movie"], a[href*="/show"], a[href*="/watch"]' },
  'aha.video':     { search: 'input[type=search], input[placeholder*="Search" i]', result: 'a[href*="/movie"], a[href*="/serial"], a[href*="/show"], a[href*="/watch"]' },
}
function streamingSiteFor(url) {
  try { const d = domainOf(url).replace(/^www\./, ''); const cfg = STREAMING_SITES[d]; return cfg ? { domain: d, ...cfg } : null } catch { return null }
}

// Drive a known OTT site to the point of decision. Returns a normal pilot result, OR the
// sentinel 'FALLBACK' to let the generic explore loop take over (unknown/novel state).
async function streamingFlow(page, { ctx, ottSite, goal, entryUrl, recorded, started, key, book, log }) {
  const title = (goal.match(/"([^"]+)"/) || [])[1]
  if (!title) { log('no quoted title in goal — fallback'); return 'FALLBACK' }
  try {
    // 1. SEARCH → open the best-matching result (unless we already landed on a title/watch page).
    if (!/\/(details|watch|player|title)\b/i.test(page.url())) {
      const searched = await searchOnSite(page, { searchUrl: ottSite.searchUrl, searchSel: ottSite.search, query: title, log })
      if (!searched) { log('no search available — fallback'); return 'FALLBACK' }
      const hit = await openBestResult(page, { resultSel: ottSite.result, title, log })
      if (!hit) { log(`no result for "${title}" — fallback`); return 'FALLBACK' }
      recorded.push({ action: 'search', value: title }, { action: 'openTitle', value: hit.href })
    }

    // 2. A login wall can appear before playback → sign in (auto-OTP) or park for creds.
    if (await isAuthWall(page)) {
      log('login wall on the title — handling')
      const st = await maybeLogin(page, log)
      if (st === 'no_creds' && ctx) { const lt = await revealLoginForm(page, log); return parkForCredentials({ ctx, page, goal, entryUrl, recorded, started, key, book, log, loginType: lt }) }
      if (st === 'captcha') return { ok: false, status: 'captcha', leftBrowserOpen: true, message: `${domainOf(page.url())} wants a human check — I've left the window open: click the "I'm human" box there, then send the command again and I'll continue signed in.` }
      if (st === 'otp' || st === 'need_manual' || st === 'no_creds') {
        return { ok: false, status: 'login_needed', leftBrowserOpen: true, message: `${domainOf(page.url())} needs you to sign in (the window's open). One sign-in and I'll take it from there.` }
      }
    }

    // 3. Let the player / paywall render, then classify.
    log('opened the title — waiting for the player/paywall to settle')
    let s = await settleMediaPage(page)
    log(`state: playing=${!!s.playing} dur=${Math.round(s.maxDur || 0)}s trailer=${!!s.trailer} viewPlans=${!!s.viewPlans} login=${!!s.loginish} watchCta=${!!s.watchCta}`)

    // GENUINE playback vs a title-page PROMO: pages autoplay short previews that look like
    // "playing" (Hotstar's false "Kalki is playing" — the movie was behind /watch + login). For a
    // movie/show goal, the playing video must be feature-length; a short clip doesn't count.
    const minDur = ottSite.minPlaySec ?? (/\b(movie|film|episode|series|show)\b/i.test(goal) ? 900 : 0)
    const genuine = x => x.playing && !x.trailer && (!minDur || (x.maxDur || 0) >= minDur)

    const plansPath = async () => {
      log('premium title behind a paywall — opening plans to ask which')
      let opened = false
      for (const sel of ['a:has-text("View Plans")', 'button:has-text("View Plans")', 'div:has-text("View Plans")', '[data-testid="subscribe-btn"]', 'a:has-text("Buy Plan")', 'button:has-text("Buy Plan")']) {
        const el = page.locator(sel).first()
        if (await el.isVisible({ timeout: 700 }).catch(() => false)) { await el.click({ timeout: 4000, force: true }).catch(() => {}); opened = true; log(`clicked "${sel}"`); break }
      }
      if (!opened) { try { await page.goto(`https://www.${ottSite.domain}/subscribe`, { waitUntil: 'domcontentloaded', timeout: 20000 }) } catch {} }
      await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {})
      await page.waitForTimeout(2500)
      if (/\/(subscribe|subscription|buy-?plans?|plans?|payment)/i.test(page.url()) || (await readPlanCards(page)).length) {
        return await parkForPlanChoice({ ctx, page, goal, entryUrl, recorded, started, key, book, log })
      }
      return parkForSubscription({ ctx, page, goal, entryUrl, recorded, started, key, book, log })
    }

    if (s.trailer || s.viewPlans) return await plansPath()
    if (genuine(s)) { log('playing the title — done'); return { ok: true, status: 'done', message: `▶ ${title} is playing now.`, recorded: false } }

    // Promo autoplaying or idle title page → press the Watch/Play CTA ONCE (rail-level, not gemma),
    // handle the login wall it often triggers, then re-classify.
    if (s.watchCta) {
      const { clickWatchCta } = await import('./webPrimitives.js')
      if (await clickWatchCta(page, { log })) {
        if (await isAuthWall(page)) {
          log('login wall after Watch — handling')
          const st = await maybeLogin(page, log)
          if (st === 'no_creds' && ctx) { const lt = await revealLoginForm(page, log); return parkForCredentials({ ctx, page, goal, entryUrl, recorded, started, key, book, log, loginType: lt }) }
          if (st === 'captcha') return { ok: false, status: 'captcha', leftBrowserOpen: true, message: `${domainOf(page.url())} wants a human check — I've left the window open: click the "I'm human" box there, then send the command again and I'll continue signed in.` }
          if (st === 'otp' || st === 'need_manual') {
            return { ok: false, status: 'login_needed', leftBrowserOpen: true, message: `${domainOf(page.url())} needs you to sign in (the window's open). One sign-in and I'll take it from there.` }
          }
        }
        s = await settleMediaPage(page, { budgetMs: 10000 })
        log(`after Watch: playing=${!!s.playing} dur=${Math.round(s.maxDur || 0)}s trailer=${!!s.trailer} viewPlans=${!!s.viewPlans}`)
        if (s.trailer || s.viewPlans) return await plansPath()
        if (genuine(s)) { log('playing the title — done'); return { ok: true, status: 'done', message: `▶ ${title} is playing now.`, recorded: false } }
      }
    }

    // A login-looking state the auth-wall check missed → let the explore loop / login path try.
    if (s.loginish && !genuine(s)) { log('looks like a login state — fallback'); return 'FALLBACK' }

    // No definitive state (odd layout, custom player) → let the explore loop try.
    log('no clear play/paywall state — handing to the explore loop')
    return 'FALLBACK'
  } catch (e) {
    log(`streaming flow error: ${e.message} — fallback`)
    return 'FALLBACK'
  }
}

// ── The explore loop (shared by fresh runs and credential-resume) ────────────
async function exploreLoop(page, { ctx, goal, entryUrl, recorded, started, key, book, log }) {
  const books = loadPlaybooks()
  const history = []
  const sigCount = {}          // (action:target) → times a SUCCESSFUL no-op repeated — kills spinning
  let consecFail = 0           // consecutive failed/stale actions — page fighting us
  let seekTried = false        // destination-seek (profile/account nav) runs once per info task
  let lastUrl = page.url()
  const urlVisits = {}         // page → times landed on it — catches home↔subs bounce loops
  // ACTION goals (play/watch/buy/book) terminate on a STATE (video playing / cart / login wall),
  // NOT on a readable answer — probeAnswer would otherwise grab stray text ("LOGIN") and falsely
  // declare success. Only INFO goals (marks, weather, a balance) end by extracting an answer.
  const isActionGoal = /\b(play|watch|stream|buy|order|purchase|add to (?:cart|bag)|book|checkout|sign ?in|log ?in|press play|resume|download)\b/i.test(goal)
  for (let step = 0; step < MAX_STEPS; step++) {
    if (Date.now() - started > STEP_BUDGET_MS) { log('time budget reached'); break }
    // Progress check: if the URL changed since last step, we advanced — clear the repeat counters
    // so a legitimately-revisited control isn't mistaken for a loop.
    const nowUrl = page.url()
    if (nowUrl !== lastUrl) { for (const k in sigCount) delete sigCount[k]; lastUrl = nowUrl }
    // NAV-LOOP GUARD: bouncing between the same 2-3 pages (e.g. home ↔ subscription) resets the
    // per-page counters forever, so it'd spin without ever "repeating an element". Count bare-URL
    // visits; if we keep landing back on the same page, stop cleanly instead of looping doing nothing.
    const bareUrl = nowUrl.split(/[?#]/)[0]
    urlVisits[bareUrl] = (urlVisits[bareUrl] || 0) + 1
    if (urlVisits[bareUrl] >= 5) {
      log(`nav loop — landed on ${bareUrl} ${urlVisits[bareUrl]}× — bailing out`)
      return { ok: false, status: 'stuck', leftBrowserOpen: true,
        message: `I kept bouncing between the same pages on "${goal}" without getting through. The window's open if you want to take it from here.` }
    }

    // DOWNLOAD GOAL SUCCESS: the file actually landed on disk — that IS the outcome.
    if (_lastDownload && Date.now() - _lastDownload.ts < 120000 && /\b(download|latex|\.pdf|\.zip|\.csv|\.tex)\b/i.test(goal)) {
      const d = _lastDownload; _lastDownload = null
      log(`download complete: ${d.path}`)
      return { ok: true, status: 'done', message: `⬇️ Downloaded ${d.name} → ${d.path}`, recorded: false }
    }

    // MID-FLOW LOGIN WALL: a login page often appears only AFTER an action (clicking
    // Buy/Checkout/Proceed), not at entry. Detect it every step so we don't just burn
    // steps staring at a sign-in screen. With stored creds → sign in (+auto-OTP) and
    // keep going; without → PARK the live browser and ask for the login in chat.
    if (await isAuthWall(page)) {
      log('login wall appeared mid-task')
      const st = await maybeLogin(page, log)
      if (st === 'no_creds' && ctx) {
        // Press "Login" to actually OPEN the form (Junior used to park without ever clicking it),
        // and find out whether it's mobile+OTP or user/password so we ask for the right thing.
        const loginType = await revealLoginForm(page, log)
        return parkForCredentials({ ctx, page, goal, entryUrl, recorded, started, key, book, log, loginType })
      }
      if (st === 'captcha') return { ok: false, status: 'captcha', leftBrowserOpen: true, message: `${domainOf(page.url())} wants a human check — I've left the window open: click the "I'm human" box there, then send the command again and I'll continue signed in.` }
      if (st === 'otp' || st === 'need_manual' || st === 'no_creds') {
        return { ok: false, status: 'login_needed', leftBrowserOpen: true,
          message: `${domainOf(page.url())} needs you to sign in (the window's open). One sign-in and I'll handle this end-to-end next time.` }
      }
      // logged_in → fall through and continue the task on the authed page
      history.push('(signed in)')
    }

    // CONTACT / REGISTER / PROFILE form (name, email, phone) — the model can't know these, so it
    // used to stall. Autofill from the stored profile (fast no-op when there's no such form).
    if (await fillContactForm(page, log)) { history.push('(autofilled contact details)') }

    // ACTION goal: success = the video is actually PLAYING (or the item's in the cart). Terminate
    // on that state, never on extracted text.
    if (isActionGoal) {
      // Already ON the plans/subscription page → STOP and ask which plan (don't loop trying to pick
      // + buy autonomously). This is where it was spinning: clicking between plan radio buttons.
      if (ctx && /\/(subscribe|subscription|buy-?plans?|plans?|choose-?plan|myaccount\/subscription|payments?\/plan)(\b|\/|\?|$)/i.test(page.url())) {
        log('on the plans page — presenting options + asking which')
        return await parkForPlanChoice({ ctx, page, goal, entryUrl, recorded, started, key, book, log })
      }
      const paywall = ctx && await detectPaywall(page)
      const playing = await playbackStarted(page, /\b(movie|film|episode|series|show)\b/i.test(goal) ? 900 : 0)
      // Genuinely playing the full thing (no paywall) → done. A video playing WITH a paywall is the
      // trailer, so don't call that success — offer a plan instead.
      if (playing && !paywall) {
        log('playback started — done')
        return { ok: true, status: 'done', message: `▶ It's playing now.`, recorded: false }
      }
      if (paywall) {
        log('paywall detected — offering a subscription')
        return parkForSubscription({ ctx, page, goal, entryUrl, recorded, started, key, book, log })
      }
    } else {
      // INFO goal — VERIFY FIRST, every step: is the answer already on this page? Text-first
      // (instant), vision only if the page is image/canvas-thin. Many goals land straight on a
      // results/table page (weather, marks, a balance) — reading beats a needless click.
      let answer = await probeAnswer(page, goal)
      // Not on THIS page, and it's a profile-stat goal → deterministically go where the stat
      // lives (profile/account/dashboard) before letting the LLM click around. Runs ONCE.
      if (!answer && !seekTried && PROFILE_STAT_RE.test(goal)) {
        seekTried = true
        answer = await seekDestination(page, goal, log)
      }
      if (answer) {
        books[key] = { goal, startUrl: entryUrl, steps: recorded.filter(s => s.action !== 'noop'), savedAt: new Date().toISOString(), runs: (book?.runs || 0) + 1 }
        savePlaybooks(books)
        log(`answer found — playbook saved (${recorded.length - 1} steps)`)
        return { ok: true, status: 'done', answer, message: answer, recorded: true }
      }
    }

    const elements = await enumerate(page)
    if (!elements.length) { log('no interactive elements and no answer yet'); break }

    // page summary: cheap DOM text first; vision only when text is thin
    let pageSummary = (await readPageText(page)).slice(0, 500)
    if (pageSummary.length < 60) {
      pageSummary = await visionRead(page, `In 1-2 sentences: what page is this and what can a user do here (menus, search, sections, three-dots/kebab menu)?`)
    }

    let decision = await decideNext(goal, pageSummary, elements, history)
    // When the DOM/text approach stalls on a novel page, give gemma its EYES: look at the screenshot
    // and pick. This is what gets it past pages it's never seen (profile pickers, custom overlays).
    if (decision.action === 'stuck') {
      log('text-decide stuck — looking at the screen (vision)')
      const vd = await decideNextVision(goal, page, elements, history)
      if (vd && vd.action && vd.action !== 'stuck' && elements.some(e => e.i === vd.i)) { decision = vd; log('vision took over') }
    }
    log(`decision: ${JSON.stringify(decision)}`)

    if (decision.action === 'done') { history.push('(said done)'); continue }   // probeAnswer next loop confirms
    // Scroll is removed from the action space (the whole page is enumerated already). If the
    // model still emits it, don't move the page — nudge it to pick an element instead.
    if (decision.action === 'scroll') { history.push('(ignored scroll — pick an element instead)'); continue }
    if (decision.action === 'stuck') {
      return { ok: false, status: 'stuck', leftBrowserOpen: true,
        message: `I got partway through "${goal}" but need you to take over — ${decision.why || "the next step wasn't clear"}. Browser's open.` }
    }

    // LOOP GUARD: only a REPEATED, SUCCESSFUL-but-no-op action counts as spinning. A failed/stale
    // click (SPA re-render) doesn't count — we re-observe and retry instead of bailing. Track
    // consecutive failures separately so a genuinely broken step still ends.
    const sig = `${decision.action}:${decision.i ?? ''}`
    const el = elements.find(e => e.i === decision.i)
    if (!el) { history.push('(bad index)'); continue }

    if (decision.action === 'type') {
      if (NEVER_FILL.test(el.label)) { return { ok: false, status: 'sensitive', leftBrowserOpen: true, message: `That step needs a code/PIN I won't type (${el.label}). Take over in the open window.` } }
      // IDENTITY GUARD: gemma must never INVENT personal data (it typed a fake "1234567890" into
      // Hotstar's login). If the field is a phone/email/username, substitute the REAL value from the
      // contact profile; if we don't have one, treat it as a login wall → park and ask.
      const IDENTITY_FIELD = /\b(phone|mobile|e-?mail|user ?name|user id|login id)\b/i
      if (IDENTITY_FIELD.test(el.label)) {
        const c = getContactProfile() || {}
        const real = /phone|mobile/i.test(el.label) ? c.phone : (/mail/i.test(el.label) ? c.email : (c.email || c.phone))
        const invented = String(decision.text ?? '')
        if (real && invented !== String(real)) { log(`identity guard: replacing model text with the real ${/phone|mobile/i.test(el.label) ? 'number' : 'id'}`); decision.text = String(real) }
        if (!real && ctx) { log('identity field but no profile value — parking for credentials'); const lt = await revealLoginForm(page, log); return parkForCredentials({ ctx, page, goal, entryUrl, recorded, started, key, book, log, loginType: lt }) }
      }
      try {
        await page.locator(el.selector).first().fill(String(decision.text ?? ''), { timeout: 5000 })
        recorded.push({ action: 'type', selector: el.selector, value: String(decision.text ?? '') })
        history.push(`typed "${String(decision.text).slice(0, 20)}" in ${el.label}`)
        sigCount[sig] = (sigCount[sig] || 0) + 1
        await page.keyboard.press('Enter').catch(() => {})
        // A search submit often triggers a SPA fetch — wait for results to settle so the NEXT
        // enumerate actually sees them (fixes "results not present as clickable elements").
        await page.waitForLoadState('networkidle', { timeout: 4500 }).catch(() => {})
        await page.waitForTimeout(1200)
      } catch (e) { log(`type failed: ${e.message}`); history.push('(type failed — reobserving)'); consecFail++ }
    } else {
      const ok = await robustClick(page, el)
      if (ok) {
        recorded.push({ action: 'click', selector: el.selector })
        history.push(`clicked "${el.label}"`)
        sigCount[sig] = (sigCount[sig] || 0) + 1
        consecFail = 0
        await page.waitForTimeout(1800)
      } else {
        log(`click failed on "${el.label}" (stale) — reobserving`)
        history.push(`(couldn't click "${el.label}" — it moved; pick from the refreshed list)`)
        consecFail++
        await page.waitForTimeout(600)
      }
    }

    // A successful action repeated 3× on the same page with no progress = spinning → hand off.
    if (sigCount[sig] >= 3) {
      log(`loop detected on ${sig} — bailing out`)
      return { ok: false, status: 'stuck', leftBrowserOpen: true,
        message: `I kept looping on the same step for "${goal}" and couldn't get past it. The window's open if you want to take it from here — I'll learn the route from a manual finish.` }
    }
    if (sigCount[sig] === 2) history.push('(that did nothing — try a DIFFERENT element)')
    // Too many consecutive failed actions = the page is fighting us → stop cleanly.
    if (consecFail >= 4) {
      log('too many failed actions in a row — bailing out')
      return { ok: false, status: 'stuck', leftBrowserOpen: true,
        message: `I couldn't get a step to land on "${goal}" (the page kept shifting). The window's open if you want to take it from here.` }
    }
  }

  return { ok: false, status: 'incomplete', leftBrowserOpen: true,
    message: `I explored "${goal}" but couldn't nail the final answer in the step budget. The window's open if you want to finish — I'll learn from a manual finish next time.` }
}
// Wraps runWebTask so the browser lifecycle is deterministic: closed immediately on a
// clean answer; kept open (but tracked in _activeCtx, reclaimed by the next task) when we
// hand off for Manvir to finish — with a 5-min safety close so nothing leaks forever.
async function runAndManageBrowser(goal, opts) {
  const r = await runWebTask(goal, opts)
  // awaiting_credentials keeps its OWN browser alive (parked, 15-min expiry) — don't touch it.
  // Any "awaiting_*" state (credentials, OTP, subscription, plan, payment) keeps its OWN parked
  // browser alive — don't reclaim it here.
  if (String(r.status || '').startsWith('awaiting_')) return r
  // A PLAYING video must keep its window — that IS the watching experience (and what player
  // controls act on). Only INFO answers close immediately.
  const playing = r.keepOpen || r.status === 'paid_and_playing' || (r.status === 'done' && /▶|playing/i.test(r.message || ''))
  const handoff = ['login_needed', 'stuck', 'sensitive', 'incomplete'].includes(r.status)
  if (_activeCtx) {
    if (playing) {
      _lastPlaybackCtx = _activeCtx   // player controls target this window
    } else if (handoff) {
      const c = _activeCtx
      setTimeout(() => { if (_activeCtx === c) reclaimProfile() }, 5 * 60 * 1000)
    } else {
      await reclaimProfile()
    }
  }
  return r
}

// The window a title is CURRENTLY playing in — player controls (seek/volume/pause) act here.
let _lastPlaybackCtx = null
export function getPlaybackPage() {
  try {
    const ctx = (_lastPlaybackCtx && _lastPlaybackCtx.pages && _lastPlaybackCtx.pages().length) ? _lastPlaybackCtx : (_activeCtx || null)
    if (!ctx || !ctx.pages || !ctx.pages().length) return null
    // the last page is usually the player
    const pages = ctx.pages()
    return pages[pages.length - 1] || null
  } catch { return null }
}

// ── Real-time credentials: park the live session, ask in chat, resume on reply ─
// One parked task at a time (one browser at a time). Expires after 15 min.
let _parked = null
function parkForCredentials({ ctx, page, goal, entryUrl, recorded, started, key, book, log, loginType = 'unknown' }) {
  const domain = domainOf(page.url())
  if (_parked?.timer) clearTimeout(_parked.timer)
  _parked = {
    ctx, page, goal, entryUrl, recorded, started, key, book, domain, loginType, stage: 'creds',
    at: Date.now(),
    timer: setTimeout(() => { try { ctx.close() } catch {}; if (_parked?.ctx === ctx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000),
  }
  log(`parked for credentials on ${domain} (type=${loginType}) — asking in chat`)
  // Ask for the RIGHT thing: mobile+OTP sites (ZEE5 etc.) need a NUMBER, not a password.
  const ask = loginType === 'phone'
    ? `I'm at ${domain}'s login and it signs in with a mobile number + OTP. Reply with the number registered on ${domain} — I'll enter it, and read the OTP from your Messages myself to finish signing in. (Or "cancel".)`
    : `${domain} needs a login and I don't have it saved. Reply with your username and password (like "user: yourID pass: yourpass") — I'll sign in, read any OTP from your Messages, and finish "${goal}". I'll save it so this is the last time. (Or "cancel".)`
  return { ok: false, status: 'awaiting_credentials', leftBrowserOpen: true, domain, loginType, message: ask }
}

export function hasPendingCredentialRequest() {
  if (_parked && Date.now() - _parked.at > 15 * 60 * 1000) { try { _parked.ctx.close() } catch {}; _parked = null; _activeCtx = null }
  // Only the LOGIN stages (creds / otp) — subscription/plan parks have their own handler.
  return (_parked && (_parked.stage === 'creds' || _parked.stage === 'otp'))
    ? { domain: _parked.domain, goal: _parked.goal, stage: _parked.stage } : null
}

// Parse a bare OTP code (4–8 digits) from a chat reply — used when we're waiting on the code.
export function parseOtpCode(text) {
  const m = String(text || '').match(/\b(\d{4,8})\b/)
  return m ? m[1] : null
}

// Parse "user: X pass: Y" and many natural variants. Returns {account, password} | null.
export function parseCredentials(text) {
  const t = String(text || '')
  let acc = (t.match(/\b(?:user(?:name)?|login|id|email|reg(?:no)?)\s*(?:is|are|=|:|-)?\s*(\S+)/i) || [])[1]
  let pass = (t.match(/\b(?:pass(?:word)?|pwd)\s*(?:is|=|:|-)?\s*(\S+)/i) || [])[1]
  // guard: if the marker was followed by a filler word, the real value is the next token
  if (acc && /^(is|are|the|my)$/i.test(acc)) acc = (t.match(/\b(?:user(?:name)?|login|id|email|reg(?:no)?)\s+(?:is|are)\s+(\S+)/i) || [])[1]
  // fallback: two whitespace/newline/slash-separated tokens ("myID mypass" / "myID / mypass").
  // At least one token must LOOK like a credential (@, digit, _ . -, or mixed case) — two plain
  // English words are conversation, not a login: the HUD's automated "latency report" message got
  // typed into LeetCode as user+password (live 2026-07-05).
  if (!acc || !pass) {
    const parts = t.trim().split(/[\s/|,]+/).filter(Boolean)
    const credish = w => /[@\d_.\-]/.test(w) || (/[a-z]/.test(w) && /[A-Z]/.test(w))
    if (parts.length === 2 && (credish(parts[0]) || credish(parts[1]))) { acc = acc || parts[0]; pass = pass || parts[1] }
  }
  if (acc && pass && acc.length >= 2 && pass.length >= 3) return { account: acc, password: pass }
  // OTP-first sites (ZEE5 etc.): a bare/labelled mobile number IS the whole credential.
  const digitsOnly = t.replace(/[\s()\-]/g, '')                 // "98765 43210" → "9876543210"
  const phoneM = digitsOnly.match(/(?:\+?91|0)?([6-9]\d{9})(?!\d)/)
  const letters = t.replace(/[^a-z]/gi, '')
  const mentionsPhone = /\b(number|mobile|phone|whatsapp)\b/i.test(t)
  if (phoneM && !/\bpass/i.test(t) && (letters.length <= 4 || mentionsPhone)) return { phone: phoneM[1] }
  return null
}

export function cancelCredentialRequest() {
  if (!_parked) return false
  try { _parked.ctx.close() } catch {}
  if (_parked.timer) clearTimeout(_parked.timer)
  _parked = null; _activeCtx = null
  return true
}

// Resume the parked task with the credentials Manvir just gave. Stores them (Keychain),
// signs in, and runs the explore loop — then delivers. Async (may take minutes).
export async function resumeWithCredentials({ account, password, phone }) {
  const p = _parked
  if (!p) return { ok: false, status: 'no_parked', message: 'Nothing was waiting on a login.' }
  const parkedCtx = p.ctx
  _parked = null
  if (p.timer) clearTimeout(p.timer)
  const log = m => console.log(`[pilot] ${m}`)
  const { deliver } = await import('../utils/deliver.js')
  try {
    let state
    if (phone && (p.loginType === 'phone' || !password)) {
      // Mobile + OTP flow (ZEE5 etc.): fill number → Get OTP → auto-read the code → submit.
      log(`signing in to ${p.domain} with mobile + OTP`)
      state = await loginWithPhone(p.page, phone, log)
      // The persistent Chrome profile keeps the session cookie, so next time no login is needed.
    } else {
      const { saveLogin } = await import('../tools/keychain.js')
      await saveLogin(p.domain, account, password)   // encrypted Keychain; never logged
      log(`credentials saved for ${p.domain} — signing in`)
      state = await maybeLogin(p.page, log)
    }
    if (state === 'otp') {
      // Couldn't auto-read the code (SMS not on this Mac) → keep the browser at the OTP screen and
      // ASK for the code in the app. Manvir's reply (the digits) resumes and types it in.
      _parked = {
        ...p, ctx: parkedCtx, stage: 'otp', at: Date.now(),
        timer: setTimeout(() => { try { parkedCtx.close() } catch {}; if (_parked?.ctx === parkedCtx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000),
      }
      await deliver(`${p.domain} sent a code to your phone. Reply here with it (just the digits) and I'll type it in and finish playing. (Or "cancel".)`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: false, status: 'awaiting_otp', domain: p.domain }
    }
    if (state === 'captcha') {
      await deliver(`${p.domain} is asking for a human check (captcha) — automation can't click that. I've left the window open: tick the "I'm human" box there, and once you're in, give me the command again — I'll continue from that signed-in session.`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: false, status: 'captcha', leftBrowserOpen: true }
    }
    if (state === 'no_creds' || state === 'need_manual') {
      await deliver(`Those credentials didn't get me into ${p.domain} — double-check them and tell me again?`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: false, status: 'login_failed' }
    }
    const r = await exploreLoop(p.page, { ctx: parkedCtx, goal: p.goal, entryUrl: p.entryUrl, recorded: p.recorded, started: Date.now(), key: p.key, book: p.book, log })
    // browser lifecycle
    const handoff = ['stuck', 'sensitive', 'incomplete'].includes(r.status)
    if (!handoff) await reclaimProfile()
    if (r.ok) {
      try { const { loadWC, saveWC, recordResult } = await import('./workingContext.js'); const wc = loadWC(); recordResult(wc, { topic: p.goal, action: `web task: ${p.goal}`, summary: r.answer }); saveWC(wc) } catch {}
      await deliver(`Done — ${p.goal}:\n\n${r.answer}${r.recorded ? '\n\n(Signed in, learned the route — next time it\'s instant.)' : ''}`, { topic: 'web task', title: '🌐 Junior' })
    } else {
      await deliver(r.message, { topic: 'web task', title: '🌐 Junior' })
    }
    return r
  } catch (e) {
    log(`resume error: ${e.message}`)
    await deliver(`Hit a snag after signing in to ${p.domain}: ${e.message}`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'error' }
  }
}

// Manvir sent the OTP in the app (when auto-read couldn't get it). Type it into the parked OTP
// screen and continue the task (finish playing). Async — delivers the outcome.
export async function resumeWithOtp(code) {
  const p = _parked
  if (!p || p.stage !== 'otp') return { ok: false, status: 'no_parked', message: 'Nothing was waiting on an OTP.' }
  const parkedCtx = p.ctx
  _parked = null
  if (p.timer) clearTimeout(p.timer)
  const log = m => console.log(`[pilot] ${m}`)
  const { deliver } = await import('../utils/deliver.js')
  try {
    const r0 = await enterOtpCode(p.page, code, log)
    if (r0 === 'no_field') { await deliver(`Couldn't find the code box on ${p.domain} anymore — the window may have moved on. Try "play it" again?`, { topic: 'web task', title: '🌐 Junior' }); return { ok: false, status: 'otp_failed' } }
    if (await isAuthWall(p.page)) { await deliver(`That code didn't get me into ${p.domain} — double-check it and send it again?`, { topic: 'web task', title: '🌐 Junior' }); return { ok: false, status: 'otp_failed' } }
    const r = await exploreLoop(p.page, { ctx: parkedCtx, goal: p.goal, entryUrl: p.entryUrl, recorded: p.recorded, started: Date.now(), key: p.key, book: p.book, log })
    if (!['stuck', 'sensitive', 'incomplete', 'awaiting_credentials', 'awaiting_otp'].includes(r.status)) await reclaimProfile()
    await deliver(r.ok ? (r.answer ? `Done — ${p.goal}:\n\n${r.answer}` : `▶ Signed in and it's playing — enjoy.`) : r.message, { topic: 'web task', title: '🌐 Junior' })
    return r
  } catch (e) {
    log(`otp resume error: ${e.message}`)
    await deliver(`Hit a snag entering the code on ${p.domain}: ${e.message}`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'error' }
  }
}

// ── Paywall → offer to buy a plan, ask which, drive to the payment step for approval ──────────
function parkForSubscription({ ctx, page, goal, entryUrl, recorded, started, key, book, log }) {
  const domain = domainOf(page.url())
  const title = (goal.match(/"([^"]+)"/) || [])[1] || 'this'
  if (_parked?.timer) clearTimeout(_parked.timer)
  _parked = {
    ctx, page, goal, entryUrl, recorded, started, key, book, domain, title, stage: 'subscription',
    at: Date.now(),
    timer: setTimeout(() => { try { ctx.close() } catch {}; if (_parked?.ctx === ctx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000),
  }
  log(`paywall on ${domain} — offering a plan`)
  return { ok: false, status: 'awaiting_subscription', leftBrowserOpen: true, domain,
    message: `"${title}" needs a ${domain} plan — only the trailer plays for free. Want me to get you a plan? Reply "yes" and I'll open the plans, show you the options + prices, and take it to the payment step for your OK. (Or "skip".)` }
}

// Landed straight on the plans/subscription page → read the plans and ask which one (skip the
// "want a plan?" step since we're already here). Reply → resumeWithPlan → payment approval.
async function parkForPlanChoice({ ctx, page, goal, entryUrl, recorded, started, key, book, log }) {
  const domain = domainOf(page.url())
  const title = (goal.match(/"([^"]+)"/) || [])[1] || 'this'
  // The plans grid can render a beat after navigation → read, and retry a couple of times if empty
  // (don't ask "which plan?" with a blank list).
  await page.waitForTimeout(1500)
  let plans = await readPlanCards(page)
  for (let tries = 0; !plans.length && tries < 3; tries++) { await page.waitForTimeout(1500); plans = await readPlanCards(page) }
  if (_parked?.timer) clearTimeout(_parked.timer)
  _parked = {
    ctx, page, goal, entryUrl, recorded, started, key, book, domain, title, plans, stage: 'plan',
    at: Date.now(),
    timer: setTimeout(() => { try { ctx.close() } catch {}; if (_parked?.ctx === ctx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000),
  }
  log(`on plans page — presented ${plans.length} plans`)
  const list = plans.length ? plans.map((x, i) => `${i + 1}. ${x}`).join('\n') : '(couldn\'t read the prices — the window\'s open, tell me which you want)'
  return { ok: false, status: 'awaiting_plan', leftBrowserOpen: true, domain,
    message: `"${title}" needs a ${domain} plan to watch. Here are the options:\n${list}\n\nWhich one? Reply the number (or name) and I'll set it up and take it to the payment step for your OK — I won't pay until you approve. (Or "skip".)` }
}

export function hasPendingSubscription() {
  return (_parked && ['subscription', 'plan', 'payment'].includes(_parked.stage))
    ? { domain: _parked.domain, title: _parked.title, stage: _parked.stage, total: _parked.total } : null
}

// readPlanCards → webPrimitives.js (Layer-1 base).

// "yes"/"skip" to the plan offer. yes → open the plans page, present options, re-park for the choice.
export async function resumeWithSubscription(answer) {
  const p = _parked
  if (!p || p.stage !== 'subscription') return { ok: false, status: 'no_parked' }
  const log = m => console.log(`[pilot] ${m}`)
  const { deliver } = await import('../utils/deliver.js')
  if (/\b(no|skip|cancel|nah|don'?t|leave)\b/i.test(answer)) {
    try { p.ctx.close() } catch {}; if (p.timer) clearTimeout(p.timer); _parked = null; _activeCtx = null
    await deliver(`No problem — left the ${p.domain} plan. Only the trailer plays without one.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'skipped' }
  }
  try {
    // Open the plans: click a Subscribe/Buy Plan CTA, else go to /subscribe.
    let opened = false
    for (const sel of ['a:has-text("Buy Plan")', 'button:has-text("Buy Plan")', 'a:has-text("Subscribe")', 'button:has-text("Subscribe")', 'a[href*="subscribe" i]', 'a[href*="plan" i]']) {
      const el = p.page.locator(sel).first()
      if (await el.isVisible({ timeout: 500 }).catch(() => false)) { await el.click({ timeout: 4000, force: true }).catch(() => {}); opened = true; break }
    }
    if (!opened) { try { await p.page.goto(`https://www.${p.domain}/subscribe`, { waitUntil: 'domcontentloaded', timeout: 20000 }) } catch {} }
    await p.page.waitForTimeout(3500)
    const plans = await readPlanCards(p.page)
    // re-park for the plan choice
    _parked = { ...p, stage: 'plan', plans, at: Date.now(),
      timer: setTimeout(() => { try { p.ctx.close() } catch {}; if (_parked?.ctx === p.ctx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
    if (p.timer) clearTimeout(p.timer)
    const list = plans.length ? plans.map((x, i) => `${i + 1}. ${x}`).join('\n') : '(couldn\'t read the prices — the window\'s open)'
    log(`presented ${plans.length} plans`)
    await deliver(`Here are the ${p.domain} plans:\n${list}\n\nWhich one? Reply with the number (or name) and I'll set it up and take it to the payment step for your OK.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'awaiting_plan' }
  } catch (e) {
    log(`subscription open error: ${e.message}`)
    await deliver(`Opened ${p.domain}'s plans but hit a snag reading them — the window's open if you want to pick one.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'error' }
  }
}

// extractPayableTotal → webPrimitives.js (Layer-1 base).

// selectPlanCard → webPrimitives.js (Layer-1 base).

// Manvir picked a plan → select it and drive to the PAYMENT step. CRITICAL: this NEVER clicks a
// final Pay/Buy button — it selects the plan, reads the total, and PARKS for explicit approval. No
// charge happens without Manvir saying "approve".
export async function resumeWithPlan(choice) {
  const p = _parked
  if (!p || p.stage !== 'plan') return { ok: false, status: 'no_parked' }
  const log = m => console.log(`[pilot] ${m}`)
  const { deliver } = await import('../utils/deliver.js')
  try {
    const n = parseInt(String(choice).match(/\d+/)?.[0] || '', 10)
    const chosen = (n && p.plans?.[n - 1]) || p.plans?.[0]
    const planLabel = String(chosen || 'the plan').replace(/\s*[—–]\s*₹.*/, '').trim()
    const wantPrice = (String(chosen || '').match(/₹\s?[\d,]+/g) || []).pop()?.replace(/\s+/g, '') || null

    // Select the plan's card, then CONFIRM the Pay total reflects it. Verify total == the chosen
    // plan's price; re-select once if it doesn't (React can lag a beat).
    let selected = await selectPlanCard(p.page, chosen)
    await p.page.waitForTimeout(1800)
    // Some sites need a Proceed/Continue to reach the pay screen — click it if present (never Pay/Buy).
    for (const sel of ['button:has-text("Proceed")', 'button:has-text("Continue")', 'button:has-text("Select Plan")', 'a:has-text("Proceed")']) {
      const el = p.page.locator(sel).first()
      if (await el.isVisible({ timeout: 400 }).catch(() => false)) { await el.click({ timeout: 4000, force: true }).catch(() => {}); break }
    }
    await p.page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {})
    await p.page.waitForTimeout(2000)
    let total = await extractPayableTotal(p.page)
    if (wantPrice && total && total !== wantPrice) {
      log(`total ${total} ≠ chosen ${wantPrice} — re-selecting`)
      selected = await selectPlanCard(p.page, chosen)
      await p.page.waitForTimeout(2200)
      total = await extractPayableTotal(p.page)
    }

    // SAFETY: if the on-screen amount STILL disagrees with the chosen plan, do NOT present a wrong
    // number on the money step — the charge follows the page, not our label. Park, but tell the truth.
    if (wantPrice && total && total !== wantPrice) {
      log(`still mismatched (page ${total} vs plan ${wantPrice}) — asking him to confirm on screen`)
      _parked = { ...p, stage: 'payment', chosen, planLabel, total, at: Date.now(),
        timer: setTimeout(() => { try { p.ctx.close() } catch {}; if (_parked?.ctx === p.ctx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
      if (p.timer) clearTimeout(p.timer)
      await deliver(`Heads up — I picked ${planLabel} but the ${p.domain} page still shows ${total}, not ${wantPrice}. The window's open: make sure the right plan is selected, then reply "approve" to pay what's shown (${total}), or "no" to stop.`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: false, status: 'awaiting_payment', total }
    }

    // Prefer the on-page total (what will actually be charged); fall back to the plan's price.
    const payTotal = total || wantPrice
    _parked = { ...p, stage: 'payment', chosen, planLabel, total: payTotal, at: Date.now(),
      timer: setTimeout(() => { try { p.ctx.close() } catch {}; if (_parked?.ctx === p.ctx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
    if (p.timer) clearTimeout(p.timer)
    log(`at payment step for ${planLabel} (${payTotal || 'total unread'})${selected ? '' : ' [select uncertain]'} — awaiting approval`)
    // Heads-up on recurring billing (ZEE5 shows "charged every 30 days until you cancel").
    const recurring = await p.page.evaluate(() => /once every 30 days|until you cancel|auto[- ]?renew/i.test(document.body?.innerText || '')).catch(() => false)
    const haveCard = await hasPaymentProfile()
    const howTo = haveCard
      ? `Reply "approve <cvv>" (like "approve 123") and I'll fill your saved card, pay, and read the bank OTP from your Messages`
      : `I don't have a card saved — say "save card <number> exp <MM/YY>" once (encrypted in your Mac's Keychain, CVV never stored), then "approve <cvv>"`
    await deliver(`Ready to pay${payTotal ? ` ${payTotal}` : ''} for ${planLabel} on ${p.domain}${recurring ? ' (note: it auto-renews monthly until you cancel)' : ''}. ${howTo} — or "no" to stop. I will NOT pay unless you say approve.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'awaiting_payment', total: payTotal }
  } catch (e) {
    log(`plan select error: ${e.message}`)
    await deliver(`Hit a snag setting up the ${p.domain} plan: ${e.message} — the window's open if you want to finish it.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'error' }
  }
}

// ── Payment plumbing (learned from the live ZEE5/Juspay flow, 2026-07-05) ────
// CVV from an approval reply ("approve 123" / "approve cvv 123"). NEVER stored — used once, dropped.
function parseCvv(text) {
  const t = String(text || '')
  const m = t.match(/\bcvv\s*[:\-]?\s*(\d{3,4})\b/i) || t.match(/\b(\d{3,4})\b/)
  return m ? m[1] : null
}

// ZEE5's payment-triggered login modal: #login-input-feild + a terms control that is ACTUALLY
// <input id="termsOfUseCheckBox" type="radio"> (not a checkbox — that cost an hour), then Continue
// → 4 OTP boxes. OTP freshness matters: maxAgeSec must be SMALL or a stale code from a prior
// attempt gets typed. Returns 'logged_in' | 'no_modal' | 'otp_failed'.
async function handleZee5LoginModal(page, log) {
  const box = page.locator('#login-input-feild, input[placeholder*="Email OR Mobile" i]').first()
  if (!(await box.isVisible({ timeout: 2500 }).catch(() => false))) return 'no_modal'
  const phone = getContactProfile()?.phone
  if (!phone) { log('login modal but no phone in contact profile'); return 'otp_failed' }
  log('login modal — signing in with the registered number')
  await box.click().catch(() => {})
  await page.keyboard.type(String(phone), { delay: 60 })
  // terms control (radio-in-label) — click the label, verify, fall back to the input
  const terms = page.locator('#termsOfUseCheckBox').first()
  if (!(await terms.isChecked().catch(() => false))) {
    await page.locator('label[for="termsOfUseCheckBox"]').first().click({ force: true, timeout: 2000 }).catch(() => {})
    await page.waitForTimeout(400)
    if (!(await terms.isChecked().catch(() => false))) await terms.click({ force: true, timeout: 2000 }).catch(() => {})
  }
  await page.waitForTimeout(400)
  await page.locator('button:has-text("Continue")').first().click({ timeout: 3000, force: true }).catch(async () => { await page.keyboard.press('Enter').catch(() => {}) })
  // wait for the OTP boxes to render BEFORE polling Messages (avoids the stale-code race)
  await page.locator('input[maxlength="1"]').first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {})
  const { waitForOTP } = await import('../tools/otpReader.js')
  const res = await waitForOTP({ waitSec: 60, maxAgeSec: 30, hint: 'zee5' })
  const code = res && (res.code || res)
  if (!code || typeof code !== 'string') { log('no fresh OTP read'); return 'otp_failed' }
  log('OTP auto-read ✓ — entering')
  let entered = false
  for (const fr of page.frames()) {
    const boxes = fr.locator('input[maxlength="1"]')
    if ((await boxes.count().catch(() => 0)) >= 3) { await boxes.first().click({ force: true }).catch(() => {}); await page.keyboard.type(String(code), { delay: 120 }); entered = true; break }
    const single = fr.locator('input[name*=otp i], input[autocomplete=one-time-code]').first()
    if (await single.isVisible({ timeout: 300 }).catch(() => false)) { await single.fill(String(code)).catch(() => {}); entered = true; break }
  }
  if (!entered) { log('OTP boxes not found'); return 'otp_failed' }
  await page.locator('button:has-text("Verify"), button:has-text("Continue")').first().click({ timeout: 2500, force: true }).catch(() => {})
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
  await page.waitForTimeout(4000)
  return 'logged_in'
}

// Juspay hosts ZEE5's payment methods in an iframe (payments.juspay.in) with STANDARD field names:
// cc-number / cc-exp (MM/YY) / cc-csc, and a "Pay" button in the same frame. These names are
// Juspay-wide, so this fill generalizes to other Juspay checkouts too.
function juspayFrames(page) { return page.frames().filter(f => /juspay/i.test(f.url())) }

// fillCardOnGateway → webPrimitives.js (Layer-1 base; Juspay/Razorpay/Stripe field maps).

// awaitOtpAndSubmit → webPrimitives.js (Layer-1 base).

// verifyOutcome → webPrimitives.js (Layer-1 base).

// After a VERIFIED payment, finish the actual goal: reopen the title (recorded during the original
// run) and confirm it's genuinely PLAYING (premium can take a few seconds to activate — retry).
// Returns true only when the video is really running (honesty rule: no claim without seeing it).
async function playAfterPay(p, log) {
  try {
    const rec = (p.recorded || []).find(r => r.action === 'openTitle')
    let url = rec?.value || null
    if (url && !/^https?:/i.test(url)) url = `https://www.${p.domain}${url.startsWith('/') ? '' : '/'}${url}`
    if (!url) return false
    for (let attempt = 0; attempt < 3; attempt++) {
      await p.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
      await p.page.waitForTimeout(2500)
      let s = await settleMediaPage(p.page, { budgetMs: 10000 })
      // Post-purchase, some sites still sit on the trailer until you press Watch — press it.
      if (!s.playing || s.trailer) {
        const watch = p.page.locator('button:has-text("Watch Now"), a:has-text("Watch Now"), button:has-text("Play Now"), button:has-text("Watch")').first()
        if (await watch.isVisible({ timeout: 1200 }).catch(() => false)) { await watch.click({ force: true }).catch(() => {}); await p.page.waitForTimeout(3000); s = await settleMediaPage(p.page, { budgetMs: 8000 }) }
      }
      if (s.playing && !s.trailer) { log('post-pay: title is PLAYING ✓'); return true }
      log(`post-pay attempt ${attempt + 1}: not playing yet (trailer=${!!s.trailer}) — waiting for premium to activate`)
      await p.page.waitForTimeout(6000)
    }
  } catch (e) { log(`post-pay play error: ${e.message}`) }
  return false
}

// FINAL step — runs ONLY on an explicit approval. Clicks Pay, then auto-reads the bank OTP (card
// 3DS) from Messages and submits it. Anything that isn't a clear yes → cancel, no charge.
export async function resumeWithPaymentApproval(answer) {
  const p = _parked
  if (!p || p.stage !== 'payment') return { ok: false, status: 'no_parked' }
  const parkedCtx = p.ctx
  const log = m => console.log(`[pilot] ${m}`)
  const { deliver } = await import('../utils/deliver.js')
  // HARD GATE: only a clear approval proceeds. Anything else = do NOT pay.
  if (!/\b(approve|approved|pay( now| it)?|confirm|go ahead|do it|yes,? ?(pay|approve|go)|haan|kar do)\b/i.test(String(answer))) {
    _parked = null; if (p.timer) clearTimeout(p.timer)
    try { parkedCtx.close() } catch {}; _activeCtx = null
    await deliver(`Okay — I did NOT pay. Cancelled the ${p.domain} plan. Nothing was charged.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'payment_cancelled' }
  }
  _parked = null; if (p.timer) clearTimeout(p.timer)
  try {
    log(`approved — paying ${p.total || ''} for ${p.planLabel || p.chosen || 'the plan'}`)
    const cvv = parseCvv(answer)

    // 1. ZEE5-side "Pay ₹N" (if we're still on the plans page — a no-op if already at methods)
    for (const sel of ['button:has-text("Pay ₹")', 'button:has-text("Pay Now")', 'button:has-text("Proceed to Pay")', 'button:has-text("Make Payment")']) {
      const el = p.page.locator(sel).first()
      if (await el.isVisible({ timeout: 600 }).catch(() => false)) { await el.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {}); await el.click({ timeout: 4000, force: true }).catch(() => {}); log(`clicked "${sel}"`); break }
    }
    await p.page.waitForTimeout(3000)

    // 2. Login modal can gate payment (payment needs the account) — sign in with auto-OTP.
    const lg = await handleZee5LoginModal(p.page, log)
    if (lg === 'otp_failed') {
      _parked = { ...p, stage: 'otp', ctx: parkedCtx, at: Date.now(), timer: setTimeout(() => { try { parkedCtx.close() } catch {}; if (_parked?.ctx === parkedCtx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
      await deliver(`${p.domain} wants a login OTP and I couldn't read it — reply with the code it texted you and I'll continue the payment.`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: false, status: 'awaiting_otp' }
    }
    await p.page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
    await p.page.waitForTimeout(2500)

    // 3. Payment methods (Juspay): saved card → fill + CVV from the approval → Pay. No saved
    //    card or no CVV → the honest ask instead of a guess.
    if (juspayFrames(p.page).length || /payment/i.test(p.page.url())) {
      if (!(await hasPaymentProfile())) {
        _parked = { ...p, stage: 'payment', ctx: parkedCtx, at: Date.now(), timer: setTimeout(() => { try { parkedCtx.close() } catch {}; if (_parked?.ctx === parkedCtx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
        await deliver(`I'm at ${p.domain}'s payment page but don't have a card saved. Tell me once — "save card 4111 1111 1111 1111 exp 12/27" (stored encrypted in your Mac's Keychain, CVV never stored) — then reply "approve <cvv>". Or pay by UPI QR in the open window.`, { topic: 'web task', title: '🌐 Junior' })
        return { ok: false, status: 'awaiting_payment' }
      }
      if (!cvv) {
        _parked = { ...p, stage: 'payment', ctx: parkedCtx, at: Date.now(), timer: setTimeout(() => { try { parkedCtx.close() } catch {}; if (_parked?.ctx === parkedCtx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
        await deliver(`Almost there — I need your card's CVV to finish (I never store it). Reply "approve <cvv>", like "approve 123".`, { topic: 'web task', title: '🌐 Junior' })
        return { ok: false, status: 'awaiting_payment' }
      }
      const cardRes = await fillCardOnGateway(p.page, { cvv, log })
      if (cardRes === 'no_fields') {
        _parked = { ...p, stage: 'payment', ctx: parkedCtx, at: Date.now(), timer: setTimeout(() => { try { parkedCtx.close() } catch {}; if (_parked?.ctx === parkedCtx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
        await deliver(`I couldn't get the card form open on ${p.domain} — the window's open if you want to finish there, or say "approve <cvv>" to let me retry. Nothing charged yet.`, { topic: 'web task', title: '🌐 Junior' })
        return { ok: false, status: 'awaiting_payment' }
      }
    }

    // 4. Bank 3DS OTP → auto-read fresh from Messages and submit.
    const otp = await awaitOtpAndSubmit(p.page, { log })
    if (otp === 'need_manual') {
      _parked = { ...p, stage: 'otp', ctx: parkedCtx, at: Date.now(), timer: setTimeout(() => { try { parkedCtx.close() } catch {}; if (_parked?.ctx === parkedCtx) { _parked = null; _activeCtx = null } }, 15 * 60 * 1000) }
      await deliver(`I submitted the payment on ${p.domain} but couldn't catch the bank OTP — reply with the code your bank texted and I'll finish.`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: false, status: 'awaiting_otp' }
    }

    // 5. VERIFY before claiming anything (the old "Paid ✓" was unverified — never again).
    const verdict = await verifyOutcome(p.page, { log })
    if (verdict === 'success') {
      log('payment CONFIRMED on-page ✓')
      // Finish the actual goal: reopen the title and get it PLAYING (that's what he asked for).
      const played = await playAfterPay(p, log)
      if (played) {
        _activeCtx = parkedCtx   // this window is now the playback window — leave it open
        await deliver(`Paid${p.total ? ` ${p.total}` : ''} for ${p.planLabel || 'the plan'} on ${p.domain} ✓ — and ▶ "${p.title || 'the movie'}" is playing now.`, { topic: 'web task', title: '🌐 Junior' })
        return { ok: true, status: 'paid_and_playing' }
      }
      setTimeout(() => { try { parkedCtx.close() } catch {}; if (_activeCtx === parkedCtx) _activeCtx = null }, 5 * 60 * 1000)
      await deliver(`Paid${p.total ? ` ${p.total}` : ''} for ${p.planLabel || 'the plan'} on ${p.domain} — confirmed on-screen ✓. The plan may take a minute to activate; say "play it" and I'll start "${p.title || 'the movie'}".`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: true, status: 'paid' }
    }
    if (verdict === 'failed') {
      log('payment FAILED on-page')
      setTimeout(() => { try { parkedCtx.close() } catch {}; if (_activeCtx === parkedCtx) _activeCtx = null }, 5 * 60 * 1000)
      await deliver(`The ${p.domain} payment FAILED on their side (bank/gateway declined). Nothing to do from me — the window's open if you want to retry another way.`, { topic: 'web task', title: '🌐 Junior' })
      return { ok: false, status: 'payment_failed' }
    }
    // unknown → say exactly that, leave the window open, DON'T claim success.
    log('payment result UNKNOWN — leaving the window open')
    await deliver(`I submitted the payment on ${p.domain} but couldn't confirm the result on-screen — check the open window before retrying so we don't double-charge.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'payment_unverified' }
  } catch (e) {
    log(`payment error: ${e.message}`)
    await deliver(`Hit a snag during payment on ${p.domain}: ${e.message} — check the open window; I can't confirm whether it went through.`, { topic: 'web task', title: '🌐 Junior' })
    return { ok: false, status: 'error' }
  }
}

// ── Async entry: "on it, I'll send it when done" (deep-research pattern) ──────
const _queue = []
let _draining = false
async function drain() {
  if (_draining) return
  _draining = true
  while (_queue.length) { const job = _queue.shift(); try { await job() } catch (e) { console.error('[pilot] job error:', e.message) } }
  _draining = false
}

export async function startWebTask(goal, { startUrl = null } = {}) {
  const { loadWC, saveWC, recordPromise, recordResult } = await import('./workingContext.js')
  const action = `web task: ${goal}`
  try { const wc = loadWC(); recordPromise(wc, { text: `doing: ${goal}`, action, topic: goal, taskId: `pilot_${Date.now()}` }); saveWC(wc) } catch {}

  _queue.push(async () => {
    const r = await runAndManageBrowser(goal, { startUrl, onLog: s => console.log(`[pilot] ${goal}: ${s}`) })
    const { deliver } = await import('../utils/deliver.js')
    if (r.ok) {
      try { const wc = loadWC(); recordResult(wc, { topic: goal, action, summary: r.answer || r.message }); saveWC(wc) } catch {}
      // Taught/action successes carry a full message and no extracted answer — don't print "undefined".
      await deliver(r.answer
        ? `Done — ${goal}:\n\n${r.answer}${r.recorded ? '\n\n(Learned the route — next time this is instant.)' : ''}`
        : (r.message || `Done — ${goal} ✓`), { topic: 'web task', title: '🌐 Junior' })
    } else {
      await deliver(r.message, { topic: 'web task', title: '🌐 Junior' })
    }
  })
  drain()
  return { started: true }
}

// ── LEARN-BY-WATCHING FAST PATH ────────────────────────────────────────────────────────────────────
// Consult the recorded lessons (the SCREEN-CONTROL routes — real Chrome + AX re-grounding) BEFORE any
// reactive reasoning. Manvir: "I'll always give just a command" — so a command Junior was shown once is
// REPLAYED deterministically, parameterized to the values in the words. This is the wiring that was
// missing: the lesson used to sit on disk unconsulted. tryLearnedTask() = cheap match check (regex-first,
// gemma only when a lesson is plausible); startLearnedTask() = run the matched replay async + report.
export async function tryLearnedTask(goal) {
  try {
    const { matchAnyCommand } = await import('../tools/screen/routeRouter.js')
    const hit = await matchAnyCommand(goal)
    if (hit) return hit
    // UNIVERSAL SECTION COMMAND — no lesson, never-seen site: "open <section> on <site>". The reasoned
    // leaf is site-agnostic (read the page → find what MEANS the section → deep-explore → verify), so a
    // one-step ad-hoc route covers any site: resolve the real URL, let the leaf do the rest. This is what
    // makes it "just a command" even where Junior was never taught anything.
    const m = String(goal).match(/^\s*(?:open|show(?:\s+me)?|go\s*to|goto|find)\s+(?:the\s+)?(.{2,40}?)\s*(?:section|tab|page)?\s+(?:on|of|in|from)\s+(?:the\s+)?([a-z0-9][a-z0-9 .&'-]{1,25}?)\s*(?:website|site)?\s*$/i)
    if (!m) return null
    const section = m[1].trim(), siteW = m[2].trim()
    if (!section || !siteW || /^(mac|phone|my|this|it)$/i.test(siteW)) return null
    const { resolveSiteUrl } = await import('../tools/resolveSite.js')
    const startUrl = await resolveSiteUrl(siteW)
    if (!startUrl) return null
    const host = (() => { try { return new URL(startUrl).hostname.replace(/^www\./, '') } catch { return siteW } })()
    const origin = (() => { try { return new URL(startUrl).origin } catch { return startUrl } })()
    // KNOWN DESTINATION → direct URL jump (instant + 100% reliable, the reliability+latency fix). Only when
    // the section maps to a stable url; in-place panels (IG notifications/search) return null → reasoned leaf.
    const { directSectionUrl } = await import('../tools/screen/siteMap.js')
    const direct = directSectionUrl(host, section, origin)
    if (direct && typeof direct === 'string') {
      const route = { host, name: `goto-${section.replace(/\s+/g, '-').toLowerCase()}`, goalTemplate: '', startUrl: direct, endUrl: direct, steps: [], recordedAt: null, version: 2 }
      return { host, route, slots: { section }, subs: {}, newRoute: route, source: 'direct', directUrl: direct }
    }
    if (direct && direct.needHandle) return { host, needHandle: true, section, source: 'need-handle' }
    const route = { host, name: `find-${section.replace(/\s+/g, '-').toLowerCase()}`, goalTemplate: '', startUrl, endUrl: '', steps: [{ action: 'open_section', sectionSlot: 'section', example: section, explore: true }] }
    return { host, route, slots: { section }, subs: {}, newRoute: route, source: 'universal' }
  } catch { return null }
}
// ── ASK-WHEN-STUCK CHANNEL (mirrors the credential-parking pattern above) — a replay that can't ground
// a step no longer dead-ends: Junior SENDS the question to the chat/phone and parks; the user's next
// message answers it (name the control / "skip" / "stop" / describe it better → retarget). Bounded by a
// timeout so an unanswered question degrades to today's honest stuck, never a hang.
const ASK_TIMEOUT_MS = 4 * 60 * 1000
let _pendingAsk = null
export function hasPendingAsk() { return !!_pendingAsk }
// Turn the user's reply into a replay instruction. Exported for tests.
export function parseAskAnswer(text, elements = []) {
  const t = String(text || '').trim()
  if (/^(stop|cancel|abort|leave it|chhod|rehne de)\b/i.test(t)) return { abort: true }
  if (/^(skip|move on|ignore|leave)\b/i.test(t)) return { skip: true }
  // DIRECTIONAL HINT — "idk, explore under Settings" / "look in the account menu" / "it's under the
  // hamburger" / "try the More menu". Not an exact control, a place to GO LOOK. Junior opens that
  // container and deep-explores from inside it (and remembers the opener). This is what makes "I don't
  // know exactly, but check over there" work.
  const hint = t.match(/\b(?:explore|look|search|check|try|find it|it'?s|its|maybe|dekh|dhoond)\b.*?\b(?:under|inside|in|within|below|behind|through|via)\s+(?:the\s+)?["']?([a-z0-9][\w &'-]{1,40}?)["']?\s*(?:menu|drawer|tab|section|panel|dropdown|button)?\s*$/i)
    || t.match(/^\s*(?:under|inside|in|behind|through)\s+(?:the\s+)?["']?([a-z0-9][\w &'-]{1,40}?)["']?\s*(?:menu|drawer|tab|section|panel|dropdown)?\s*$/i)
    || t.match(/\b(?:explore|look|search|check|try|open)\s+(?:at\s+|in\s+)?(?:the\s+)?["']?([a-z0-9][\w &'-]{1,40}?)["']?\s+(?:menu|drawer|panel|dropdown|section|tab)\b/i)
  if (hint && hint[1] && !/^(there|here|it|that|this)$/i.test(hint[1].trim())) return { exploreUnder: hint[1].trim() }
  // A long message or a fresh command is NOT an answer — pass it through to normal handling.
  if (t.length > 60 || /^(play|open|send|what|whats|how|kya|check|search|stop the|pause)\b/i.test(t)) return { passthrough: true }
  const n = t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
  let best = null, bl = Infinity
  for (const e of elements || []) {
    const l = String(e.label || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (!l) continue
    if (l === n || l.includes(n) || n.includes(l)) { if (l.length < bl) { bl = l.length; best = e } }
  }
  if (best) return { el: best }
  return { retarget: t }   // treat the reply as a better description of what to look for
}
export async function answerPendingAsk(text) {
  const p = _pendingAsk
  if (!p) return { ok: false }
  const ans = parseAskAnswer(text, p.elements)
  if (ans.passthrough) return { ok: false, passthrough: true }   // not an answer — leave the question pending
  _pendingAsk = null; clearTimeout(p.timer)
  p.resolve(ans)
  return { ok: true, action: ans.abort ? 'stopping' : ans.skip ? 'skipping that step' : ans.el ? `clicking "${ans.el.label}"` : `looking for "${ans.retarget}"` }
}

export function startLearnedTask(goal, hit) {
  const action = `learned web task: ${goal}`
  ;(async () => { try { const { loadWC, saveWC, recordPromise } = await import('./workingContext.js'); const wc = loadWC(); recordPromise(wc, { text: `replaying: ${hit.route.name}`, action, topic: goal, taskId: `learned_${Date.now()}` }); saveWC(wc) } catch {} })()

  // INTERACTIVE HOOKS through the APP (Manvir: "ask me things via app"). Both the "where is it?" pointer
  // question and the "approve this commit?" gate go through approvalGate — which pushes an APNs Approve/Deny
  // (or text-reply) prompt to the phone + an in-app block, and WAITS. The reply comes back through the MAIN
  // conversation loop (voice or chat "approve"/"skip"/"explore under Settings"), the app buttons, or
  // /screen/approve — all resolve the same pending item. No separate web UI.
  const ask = async (step, elements) => {
    const what = step.action === 'open_section' ? `the "${step.label}" section` : `"${step.label}" to ${step.action}`
    const { requestApproval } = await import('../tools/screen/approvalGate.js')
    const r = await requestApproval({ kind: 'ask', waitSec: 300, prompt: `On ${hit.route.host} for "${goal}" I can't find ${what}. Tell me what to tap, where to look ("explore under Settings"), or say "skip" / "stop".` })
    if (r.timedOut) return null
    if (r.value != null && String(r.value).trim()) return parseAskAnswer(String(r.value), elements)
    return r.approved ? { skip: true } : { abort: true }
  }
  // Commit gate: a "Pay" / "Place order" / "Submit" pauses for an explicit yes from the app or voice.
  const approve = async ({ label, reason }) => {
    const { requestApproval } = await import('../tools/screen/approvalGate.js')
    const r = await requestApproval({ kind: 'commit', waitSec: 300, prompt: `Junior wants to press "${String(label).slice(0, 40)}" — ${reason}. Approve? (reply "approve" or "deny")` })
    return r.approved
  }

  _queue.push(async () => {
    const { replayRoute } = await import('../tools/screen/routeReplay.js')
    const r = await replayRoute(hit.newRoute, { subs: hit.subs, slots: hit.slots, ask, approve, onLog: s => console.log(`[learned] ${goal}: ${s}`) })
    const { deliver } = await import('../utils/deliver.js')
    try { if (r.ok) { const { loadWC, saveWC, recordResult } = await import('./workingContext.js'); const wc = loadWC(); recordResult(wc, { topic: goal, action, summary: r.message }); saveWC(wc) } } catch {}
    await deliver(r.message || (r.ok ? `Done — ${goal} ✓` : `I couldn't finish "${goal}".`), { topic: 'web task', title: '🌐 Junior' })
  })
  drain()
  return { started: true }
}

export function listPlaybooks() {
  const b = loadPlaybooks()
  return Object.values(b).map(p => ({ goal: p.goal, steps: p.steps?.length || 0, runs: p.runs || 0, savedAt: p.savedAt, taught: !!p.taught }))
}
export function forgetPlaybook(goal) {
  const b = loadPlaybooks(); const k = goalKey(goal)
  if (b[k]) { delete b[k]; savePlaybooks(b); return true }
  return false
}

// ═══════════════════════════════════════════════════════════════════════════
// TEACH MODE — Junior learns a route by WATCHING Manvir do it with his own hands.
// "watch me check my attendance on ums" → the pilot browser opens, he drives, every real
// click/typed value/navigation is recorded (capture-phase listeners, isTrusted only — site
// JS can't pollute the trace), "done" distills the trace into a playbook the normal replay
// engine runs. Passwords/OTP/CVV/PINs are NEVER recorded — a sensitive fill becomes an
// auth_wall marker and replay leans on the profile's cookies / maybeLogin instead.
// ═══════════════════════════════════════════════════════════════════════════
let _teach = null   // { ctx, goal, key, events[], startUrl, at, timer }

// In-page recorder. Same selector logic as enumerate()'s sel() so taught steps look exactly
// like explored ones. No template ${} — this string is injected verbatim into every page.
const TEACH_INIT = `(() => {
  if (window.__juniorTeachWired) return; window.__juniorTeachWired = true
  var SENS = /(otp|one[\\s-]?time|cvv|cvc|card.?number|\\bpin\\b|security.?code|password|passcode|upi)/i
  function sel(el) {
    if (el.id && /^[A-Za-z][\\w-]*$/.test(el.id)) return '#' + el.id
    var nm = el.getAttribute && el.getAttribute('name'); if (nm) return el.tagName.toLowerCase() + '[name="' + nm + '"]'
    var al = el.getAttribute && el.getAttribute('aria-label'); if (al) return el.tagName.toLowerCase() + '[aria-label="' + al.replace(/"/g, '') + '"]'
    var ph = el.getAttribute && el.getAttribute('placeholder'); if (ph) return el.tagName.toLowerCase() + '[placeholder="' + ph.replace(/"/g, '') + '"]'
    var p = el, parts = []
    while (p && p.nodeType === 1 && parts.length < 4) {
      var n = p.tagName.toLowerCase()
      if (p.parentNode && p.parentNode.children) {
        var sib = Array.prototype.filter.call(p.parentNode.children, function (c) { return c.tagName === p.tagName })
        if (sib.length > 1) n += ':nth-of-type(' + (Array.prototype.indexOf.call(sib, p) + 1) + ')'
      }
      parts.unshift(n); p = p.parentNode
    }
    return parts.join(' > ')
  }
  function send(ev) { try { window.juniorTeachEvent(ev) } catch (e) {} }
  function fieldMeta(el) {
    return [el.type, el.name, el.id, el.placeholder, el.getAttribute && el.getAttribute('aria-label'), el.autocomplete].join(' ')
  }
  document.addEventListener('click', function (e) {
    if (!e.isTrusted) return
    var el = e.target && e.target.closest && e.target.closest('button, a[href], [role=button], [role=menuitem], [role=tab], [role=link], [role=option], input, textarea, select, label, [onclick], [tabindex]')
    if (!el) {
      // React "div button": no interactive ancestor but the pointer says clickable
      var t = e.target
      try { if (t && getComputedStyle(t).cursor === 'pointer') el = t } catch (er) {}
      if (!el) return
    }
    var tag = el.tagName ? el.tagName.toLowerCase() : ''
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return   // focus click — the fill records itself
    var label = ((el.innerText || el.value || (el.getAttribute && el.getAttribute('aria-label')) || '') + '').trim().replace(/\\s+/g, ' ').slice(0, 60)
    send({ t: 'click', selector: sel(el), label: label, ts: Date.now() })
  }, true)
  document.addEventListener('change', function (e) {
    if (!e.isTrusted) return
    var el = e.target; var tag = el.tagName ? el.tagName.toLowerCase() : ''
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return
    var sensitive = el.type === 'password' || SENS.test(fieldMeta(el))
    send({ t: 'fill', selector: sel(el), value: sensitive ? undefined : ('' + (el.value == null ? '' : el.value)).slice(0, 200), sensitive: sensitive, ts: Date.now() })
  }, true)
  document.addEventListener('keydown', function (e) {
    if (!e.isTrusted || e.key !== 'Enter') return
    var el = e.target; var tag = el.tagName ? el.tagName.toLowerCase() : ''
    if (tag !== 'input' && tag !== 'textarea') return
    // capture the value BEFORE Enter submits — change may never fire on SPA search boxes
    var sensitive = el.type === 'password' || SENS.test(fieldMeta(el))
    send({ t: 'fill', selector: sel(el), value: sensitive ? undefined : ('' + (el.value == null ? '' : el.value)).slice(0, 200), sensitive: sensitive, ts: Date.now() })
    send({ t: 'enter', selector: sel(el), ts: Date.now() })
  }, true)
})()`

// Raw event trace → replayable playbook steps. Rules: navs caused by a click/Enter replay
// themselves (don't goto over them); only DIRECT jumps (typed URL / bookmark, >3.5s after the
// last action) become gotos; consecutive fills on one field collapse to the final value;
// sensitive fills become ONE auth_wall marker; rapid double-clicks dedupe.
function distillTeachEvents(events, startUrl) {
  const steps = []
  let lastActionTs = 0
  const push = s => { if (steps.length < 60) steps.push(s) }
  for (const e of events) {
    if (e.t === 'nav') {
      if (!/^https?:/i.test(e.url || '')) continue
      if (e.ts - lastActionTs > 3500) {
        const last = steps[steps.length - 1]
        if (!(last?.action === 'goto' && last.value === e.url)) push({ action: 'goto', value: e.url })
      }
      continue
    }
    lastActionTs = e.ts
    if (e.t === 'fill') {
      if (e.sensitive) { if (steps[steps.length - 1]?.action !== 'auth_wall') push({ action: 'auth_wall' }); continue }
      const last = steps[steps.length - 1]
      if (last?.action === 'type' && last.selector === e.selector) { last.value = e.value ?? last.value; continue }
      // the Enter-keydown pre-capture + the later blur `change` produce the SAME fill twice with a
      // press in between — drop the echo (identical selector+value within the last few steps);
      // a genuine re-use of the field with a NEW value still records.
      if (steps.slice(-3).some(s => s.action === 'type' && s.selector === e.selector && s.value === e.value)) continue
      push({ action: 'type', selector: e.selector, value: e.value ?? '' })
      continue
    }
    if (e.t === 'enter') {
      if (steps[steps.length - 1]?.action !== 'press') push({ action: 'press', value: 'Enter' })
      continue
    }
    if (e.t === 'click') {
      const last = steps[steps.length - 1]
      if (last?.action === 'click' && last.selector === e.selector && e.ts - (last._ts || 0) < 800) { last._ts = e.ts; continue }
      push({ action: 'click', selector: e.selector, label: e.label, _ts: e.ts })
    }
  }
  if (!steps.length || steps[0].action !== 'goto') steps.unshift({ action: 'goto', value: startUrl })
  for (const s of steps) delete s._ts
  return steps
}

export function teachSessionActive() {
  return _teach ? { goal: _teach.goal, events: _teach.events.length, startedAt: _teach.at } : null
}
// Test/diagnostic access to the live teach page.
export function getTeachPage() { try { return _teach ? (_teach.ctx.pages().slice(-1)[0] || null) : null } catch { return null } }

export async function startTeachSession(goal, { startUrl = null } = {}) {
  if (_teach) return { ok: false, message: `Already watching for "${_teach.goal}" — say "done" to save it, or "cancel learning" to drop it.` }
  let pw
  try { pw = await import('playwright') } catch { return { ok: false, message: "Browser automation isn't installed." } }
  await reclaimProfile()   // a lingering task browser gives way to the lesson
  try {
    fs.mkdirSync(PROFILE_DIR, { recursive: true })
    const ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
      channel: 'chrome', headless: false, viewport: { width: 1280, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'],
    })
    _activeCtx = ctx
    const events = []
    await ctx.exposeBinding('juniorTeachEvent', (_src, ev) => { if (_teach && ev && ev.t) events.push(ev) })
    await ctx.addInitScript(TEACH_INIT)
    const wirePage = (page) => {
      page.on('framenavigated', fr => { try { if (_teach && fr === page.mainFrame()) events.push({ t: 'nav', url: fr.url(), ts: Date.now() }) } catch {} })
    }
    ctx.pages().forEach(wirePage)
    ctx.on('page', wirePage)
    const page = ctx.pages()[0] || await ctx.newPage()
    _teach = {
      ctx, goal, key: goalKey(goal), events, startUrl, at: Date.now(),
      // Safety net: an abandoned lesson still saves what it has after 20 min, then closes.
      timer: setTimeout(async () => {
        try {
          const r = await stopTeachSession({ save: true, expired: true })
          const { deliver } = await import('../utils/deliver.js')
          deliver(r.ok ? `${r.message} (saved it when the lesson timed out)` : `The watch-and-learn session for "${goal}" timed out — ${r.message}`, { topic: 'teach mode', title: '🎓 Junior' }).catch(() => {})
        } catch {}
      }, 20 * 60 * 1000),
    }
    if (startUrl) await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
    console.log(`[teach] watching: "${goal}"${startUrl ? ` from ${startUrl}` : ''}`)
    return { ok: true, message: `Watching 👀 — the browser's open${startUrl ? ` on ${domainOf(startUrl) || startUrl}` : ', go wherever the task starts'}. Do "${goal}" exactly how you normally do it, at your pace. I'm recording every real click and what you type (never passwords, OTPs or card fields). Say "done" when you finish and I'll save the route — after that just ask and I'll do it myself.` }
  } catch (e) {
    _teach = null
    return { ok: false, message: `Couldn't open the browser to watch: ${e.message}` }
  }
}

export async function stopTeachSession({ save = true, expired = false } = {}) {
  const t = _teach
  if (!t) return { ok: false, message: `I wasn't in a watch-and-learn session.` }
  _teach = null
  if (t.timer && !expired) clearTimeout(t.timer)
  const firstNav = t.events.find(e => e.t === 'nav' && /^https?:/i.test(e.url || ''))
  const startUrl = t.startUrl || (firstNav && firstNav.url) || null
  let steps = []
  if (save && startUrl) {
    steps = distillTeachEvents(t.events, startUrl)
    const meaningful = steps.filter(s => s.action !== 'goto' && s.action !== 'auth_wall').length
    if (meaningful < 1 && steps.length <= 1) steps = []   // pure page-open teaches nothing
    if (steps.length) {
      const books = loadPlaybooks()
      books[t.key] = { goal: t.goal, startUrl, steps, savedAt: new Date().toISOString(), runs: 0, taught: true }
      savePlaybooks(books)
      console.log(`[teach] saved "${t.goal}" — ${steps.length} steps (${t.events.length} raw events)`)
    }
  }
  try { await t.ctx.close() } catch {}
  if (_activeCtx === t.ctx) _activeCtx = null
  if (!save) return { ok: false, message: `Dropped the lesson — nothing saved.` }
  if (!steps.length) return { ok: false, message: `I watched but didn't catch any usable steps for "${t.goal}" — nothing saved. If you did do it, tell me and I'll check the recorder; otherwise say "watch me ..." and run through it once more.` }
  const kinds = steps.reduce((a, s) => { a[s.action] = (a[s.action] || 0) + 1; return a }, {})
  const summary = ['click', 'type', 'goto', 'press'].filter(k => kinds[k]).map(k => `${kinds[k]} ${k === 'type' ? 'typed field' : k}${kinds[k] > 1 ? 's' : ''}`).join(', ')
  return { ok: true, message: `Learned it ✓ — "${t.goal}" saved as a ${steps.length}-step route (${summary})${kinds.auth_wall ? '. You signed in during it — I kept the login OUT of the recording; my own login handling covers that part on replay' : ''}. Just ask me next time and I'll run it myself.` }
}

// Match "his words now" against TAUGHT routes: every keyword of the saved route present in the
// message (≥75% coverage) → run that route. Only taught books — explored ones already have gates.
export function findTaughtRoute(text) {
  const books = loadPlaybooks()
  const msgTokens = new Set(goalKey(text).split('_').filter(Boolean))
  if (!msgTokens.size) return null
  let best = null
  for (const [k, b] of Object.entries(books)) {
    if (!b?.taught || !b.steps?.length) continue
    const toks = k.split('_').filter(Boolean)
    if (!toks.length) continue
    const cov = toks.filter(x => msgTokens.has(x)).length / toks.length
    if (cov >= 0.75 && (!best || cov > best.cov)) best = { goal: b.goal, startUrl: b.startUrl, steps: b.steps, cov }
  }
  return best
}
