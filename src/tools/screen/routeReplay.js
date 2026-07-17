// LEARN-BY-WATCHING — replay. Runs a recorded route DETERMINISTICALLY (same steps, same order) but
// re-grounds every step through the eyes at run time, so it survives UI change (the button moved? the
// eyes find it by WHAT IT IS). When a step's target genuinely can't be found, Junior ASKS instead of
// guessing — and the answer can be saved back into the route so it never asks again.
import { omniEnum } from './opEyes.js'
import { mac } from './macControl.js'
import { recallSection, rememberSection } from './sectionMemory.js'
import { classifyAction } from './actionSafety.js'
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
const pexec = promisify(execFile)

// GEMMA-ASSIST match — the middle rung between deterministic matching and asking the user. When a
// recorded label doesn't string-match any live element (caption drift: recorded "Search or jump to…"
// vs the eyes' "Search function." for the SAME box), the multimodal 4B LOOKS at the marked screenshot
// and picks the element that MEANS the same thing. This is "the model tells where the buttons are".
// Meaningful words in a label (≥3 chars, so "or/to/a" don't count). Used to sanity-check a match.
const words = (s) => new Set(norm(s).split(' ').filter(w => w.length >= 3))
const sharesWord = (a, b) => { const A = words(a), B = words(b); for (const w of A) if (B.has(w)) return true; return false }

async function gemmaMatch(step, elements, somPath) {
  try {
    if (!somPath) return null
    const { MODELS, OLLAMA_URL } = await import('../../constants.js')
    const cand = elements.filter(e => e.interactive !== false)
    const list = cand.map(e => `${e.i}: [${e.role}] "${e.label}"`).join('\n')
    const b64 = fs.readFileSync(somPath).toString('base64')
    const what = step.action === 'fill' ? `the input field for typing (it was labelled "${step.label}")` : `the control that was labelled "${step.label}"`
    // STRICT — gemma-assist is ONLY for caption drift (SAME control, worded differently), never for
    // finding a DIFFERENT thing. Over-eager matching clicked the wrong repo ("pytorch/pytorch" →
    // "Wildfire-prediction-model"). Bias hard toward -1 (none) so a real miss → ask, not wrong-click.
    const prompt = `The screenshot has a numbered box on every control (numbers match the list). I need to ${step.action} ${what}. It may be worded DIFFERENTLY now than when recorded — but it must be THE SAME control (same purpose). A control with a DIFFERENT name (a different repository, a different person, a different item) is NOT a match. If you are not sure it is the same one, answer -1. It is far better to say none than to pick the wrong one.\nControls:\n${list}\nReply ONLY JSON: {"i":<number>} for the SAME control, or {"i":-1} if none is clearly it.`
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, images: [b64], stream: false, think: false, keep_alive: '10m' })
    const res = await fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body })
    const t = (await res.json()).response || ''
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    if (!j || j.i == null || j.i < 0) return null
    const pick = cand.find(e => e.i === j.i)
    if (!pick) return null
    // SANITY FLOOR — reject a confidently-wrong pick. Accept only if the pick shares a real word with
    // the recorded label (caption drift keeps SOME overlap: "Search or jump to"↔"Search function"),
    // OR the step is a FILL and the pick is a genuine input field (fields are often re-captioned wholesale).
    const ok = sharesWord(step.label, pick.label) || (step.action === 'fill' && (pick.field || /field|search|input|text|combo/i.test(pick.role)))
    if (!ok) return { rejected: pick.label }   // signal: gemma guessed, but it's not credibly the same
    return pick
  } catch { return null }
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
// host + parent path of a URL ("github.com/pytorch/pytorch" for …/pytorch/pytorch/issues) — the page's
// CONTEXT, used to keep a section click inside the backbone's destination (repo tab, not the global nav).
const urlShape = (u) => { try { const x = new URL(u); const s = x.pathname.split('/').filter(Boolean); s.pop(); return x.host.replace(/^www\./, '') + '/' + s.join('/') } catch { return u || '' } }

const roleKind = (r) => /text|combo|search|field/i.test(r || '') ? 'input' : /button|link|menu|radio|check|tab|pop/i.test(r || '') ? 'clickable' : (r || '')
// Match a recorded step to a live element. Order of trust: STRUCTURAL PATH (survives text changes) →
// exact label → contains → token overlap. Path is the strongest but is sanity-checked against role so
// a shifted structure can't click the wrong kind of thing. Deterministic; gemma assists only if null.
export function matchStep(step, elements) {
  let cand = elements.filter(e => e.interactive !== false)
  // For a FILL, restrict to actual INPUT fields first — else a search ICON/button labelled the same as
  // the box ("Search Wikipedia") gets clicked and the typed text goes nowhere (→ empty submit).
  const wantInput = step.action === 'fill' || roleKind(step.role) === 'input'
  if (wantInput) { const fields = cand.filter(e => e.field || roleKind(e.role) === 'input'); if (fields.length) cand = fields }
  // 1. STRUCTURAL PATH — same position in the tree = same element, even if its text changed. Require a
  //    compatible role so a stale path (page restructured) can't fire on the wrong kind of control.
  if (step.path) {
    const byPath = cand.find(e => e.path && e.path === step.path && (!step.role || roleKind(e.role) === roleKind(step.role)))
    if (byPath) return { el: byPath, score: 1, via: 'path' }
  }
  // 2. LABEL — exact → contains → token overlap.
  const want = norm(step.label)
  if (!want) return null
  let hit = cand.find(e => norm(e.label) === want)
  if (hit) return { el: hit, score: 1, via: 'label' }
  hit = cand.find(e => { const l = norm(e.label); return l && (l.includes(want) || want.includes(l)) })
  if (hit) return { el: hit, score: 0.8, via: 'contains' }
  // token overlap (Jaccard) — best over a threshold
  const wt = new Set(want.split(' ').filter(Boolean))
  let best = null, bestScore = 0
  for (const e of cand) {
    const et = new Set(norm(e.label).split(' ').filter(Boolean))
    if (!et.size) continue
    const inter = [...wt].filter(t => et.has(t)).length
    const jac = inter / (wt.size + et.size - inter)
    if (jac > bestScore) { bestScore = jac; best = e }
  }
  return bestScore >= 0.6 ? { el: best, score: bestScore } : null   // tightened: 0.5 let a wrong box slip
}

const osaGet = async (s) => { try { return (await pexec('osascript', ['-e', s], { timeout: 8000 })).stdout.trim() } catch { return '' } }

const isFieldEl = (e) => !!e && (e.field || /text|search|combo|field/i.test(e.role || ''))
// What's focused RIGHT NOW (via mac_control) — so we never type into the page body.
async function focusedIsTextField() {
  try {
    const { join } = await import('path')
    const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
    const { stdout } = await pexec(BIN, ['focusedrole'], { timeout: 5000 })
    const j = JSON.parse(stdout.trim().split('\n').pop())
    return /text|combo|search|field/i.test(j.role || '') || /text|search/i.test(j.subrole || '')
  } catch { return false }
}
// AX enumerate — the SAME source recording used (labels + structural paths match exactly = no caption
// drift). This is the PRIMARY grounding source at replay; OmniParser vision is the fallback for the few
// elements AX can't see (canvas, some custom widgets).
async function axEnum() {
  try {
    const { join } = await import('path')
    const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
    // cap 240 (vs the default 120): replay grounds by matching a KNOWN label, so more elements = strictly
    // better recall on huge pages (Amazon's "Customer Service" sat past 120); no model prompt grows here.
    const { stdout } = await pexec(BIN, ['enumerate', '240'], { timeout: 20000 })
    const j = JSON.parse(stdout.trim().split('\n').pop())
    const isBrowser = /chrome|safari|firefox|edge|brave|arc|chromium/i.test(j.app || '')
    if (isBrowser && j.web === false) return { notIsolated: true, elements: [] }
    // Drop the browser's address bar (enumerateSmart injects it; it's pathless chrome) — a page route
    // never targets it, and it once poisoned matching ("Address and search bar" ~ "search").
    const els = (j.elements || []).filter(e => !/^address and search bar$/i.test((e.label || '').trim()))
    return { elements: els.map(e => ({ ...e, interactive: true })), waFrame: j.waFrame }
  } catch { return { elements: [] } }
}
async function focusedFieldValue() {
  try {
    const { join } = await import('path')
    const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
    const { stdout } = await pexec(BIN, ['focusedrole'], { timeout: 5000 })
    return JSON.parse(stdout.trim().split('\n').pop()).value || ''
  } catch { return '' }
}
// Find the most likely visible input on the page (for two-stage widgets where the real input appears
// after a click, and its caption may differ from the opener's).
function findVisibleInput(elements, wantLabel) {
  const fields = (elements || []).filter(e => e.interactive !== false && isFieldEl(e))
  if (!fields.length) return null
  const w = norm(wantLabel)
  return fields.find(e => w && norm(e.label).includes(w)) ||
         fields.find(e => /search|jump|find|query|filter/i.test(e.label || '')) ||
         fields.sort((a, b) => (a.y || 0) - (b.y || 0))[0]   // topmost field as a last resort
}

// ── REASONED LEAF: the "backbone + reasoned-leaf" model. A lesson teaches the shared BACKBONE (reach the
// authenticated page — find the repo, log into the portal, land on the dashboard) as fixed steps; the
// divergent LEAF is an `open_section` step that finds the item MEANING what was asked ("attendance",
// "pull requests") by READING the page, not by a recorded label. So ONE lesson serves a whole family of
// "same site, different section" tasks. Manvir: "learn the basic thing — Junior sees the text, knows what
// it means, clicks it; when it's nested/hidden, explore or ask." Order: direct label → gemma semantic →
// explore (scroll / open a menu) → ask. Nothing here ever goes to a cloud model — gemma is LOCAL.

// Direct: a nav item whose label CONTAINS all the target's words (prefer links/tabs). "pull requests" →
// "Pull requests"; "issues" → "Issues  (5k+)". This alone handles most dashboards (sections named plainly).
function directSection(target, elements, exclude = null) {
  const tt = [...new Set(norm(target).split(' ').filter(Boolean))]
  if (!tt.length) return null
  const cand = (elements || []).filter(e => e.interactive !== false && e.label && e.label.length > 1 && !(exclude && exclude.has(norm(e.label))))
  const hasAll = (e) => { const et = new Set(norm(e.label).split(' ').filter(Boolean)); return tt.every(w => et.has(w)) }
  const navScore = (e) => (/(link|tab|menuitem)/i.test(e.role || '') ? 2 : /button/i.test(e.role || '') ? 1 : 0)
  const hits = cand.filter(hasAll)
  if (!hits.length) return null
  // shortest label that contains all target words + is nav-like = the tightest match ("Issues" over "Issues comment")
  hits.sort((a, b) => navScore(b) - navScore(a) || norm(a.label).length - norm(b.label).length)
  return hits[0]
}
// SECTION-VERIFY — did we actually land on the asked-for section? verify-done's shape() pops the final
// URL segment, but for a reasoned leaf that segment IS the answer (…/pulls vs …/activity; /sport vs
// /news) — popping it made a wrong section falsely "verified". So section replays get their own check:
// some path segment (or the query) must correspond to the target or the clicked label. Squashed-substring
// both ways covers slug variants (pull requests→pulls, marks→marksheet.aspx); ≥4-char tokens only.
// Web-wide section EQUIVALENCES — deterministic, curated. "Customer service" lives at /contact-us or
// /help on most sites; a college portal's "marks" is a /marksheet or /results page. Without these the
// verifier rejected the RIGHT page (Amazon's contact-us hub for "customer service") for lacking the
// literal words. Tokens only — they widen the URL check, they never pick elements.
const SECTION_SYNONYMS = {
  'customer service': ['help', 'support', 'contact', 'contactus'],
  'help': ['support', 'contact', 'faq', 'customer'],
  'support': ['help', 'contact', 'customer'],
  'marks': ['marksheet', 'grades', 'grade', 'results', 'result', 'scorecard', 'gradebook'],
  'grades': ['marks', 'marksheet', 'results', 'result', 'gradebook'],
  'orders': ['order', 'purchases', 'orderhistory'],
  'settings': ['preferences', 'account'],
  'profile': ['account', 'user'],
  'sign in': ['login', 'signin'],
  'directions': ['dir', 'route', 'routes'],
}
// SPA acceptance — some apps change the CONTENT but not the URL. The tab TITLE is the reliable signal
// there (it updates on real section changes, but NOT when a dropdown merely opens). Same token+synonym
// logic as the URL check. Exported for tests.
export function titleHasSection(target, title) {
  const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '')
  const T = squash(title || '')
  if (!T) return false
  const toks = norm(target).split(' ').filter(w => w.length >= 4).map(squash).filter(Boolean)
  for (const syn of SECTION_SYNONYMS[norm(target)] || []) toks.push(squash(syn))
  return toks.some(t => T.includes(t))
}
export function leafMatchesSection(target, clickedLabel, endUrl, { trustLabel = true } = {}) {
  let segs = [], search = ''
  try { const u = new URL(String(endUrl)); segs = u.pathname.split('/').filter(Boolean).map(s => decodeURIComponent(s)); search = u.search || '' } catch { return false }
  const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '')
  // The clicked label vouches for the URL only when the pick was a LITERAL label match (it then contains
  // the target's words). For a semantic GUESS the label trivially matches its own destination ("Activity"
  // → /activity — circular), so a guess is verified against the TARGET alone.
  const toks = (norm(target) + ' ' + (trustLabel ? norm(clickedLabel || '') : '')).split(' ').filter(w => w.length >= 4).map(squash).filter(Boolean)
  for (const syn of SECTION_SYNONYMS[norm(target)] || []) toks.push(squash(syn))
  if (!toks.length) return false
  const hay = segs.map(squash).concat(squash(search)).filter(Boolean)
  for (const t of toks) for (const h of hay) {
    if (h.includes(t)) return true                       // "marksheet" ⊇ "marks"; "pulls" ⊇ "pull"
    if (h.length >= 4 && t.includes(h)) return true      // "marksheet"(label) ⊇ "marks"(seg); short segs can't fire this
  }
  return false
}

// Gemma semantic: the label may not literally contain the word (target "grades" vs a "Marksheet" link).
// The LOCAL 4B reads the visible nav labels and picks the one that MEANS the target. Strict, none-biased.
// Candidates are NAV-LIKE controls only (link/tab/menu/button) — a semantic guess must never land on a
// random widget; and callers treat a gemma pick as a GUESS (explore runs first, section-verify checks it).
async function gemmaSection(target, elements, somPath, exclude = null) {
  try {
    const { MODELS, OLLAMA_URL } = await import('../../constants.js')
    const cand = (elements || []).filter(e => e.interactive !== false && e.label && e.label.length > 1 && /(link|tab|menu|button)/i.test(e.role || '') && !(exclude && exclude.has(norm(e.label))))
    if (!cand.length) return null
    const list = cand.map(e => `${e.i}: [${e.role}] "${e.label}"`).join('\n')
    const imgPart = somPath ? { images: [fs.readFileSync(somPath).toString('base64')] } : {}
    const prompt = `On this page, which control opens the "${target}" section? It may be worded differently but must MEAN "${target}" (e.g. "Grades"≈"Marks", "Attendance record"≈"attendance"). A control for a DIFFERENT section is NOT a match. If none clearly opens "${target}", answer -1 (better none than wrong).\nControls:\n${list}\nReply ONLY JSON: {"i":<number or -1>}`
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m', ...imgPart })
    const res = await fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body })
    const t = (await res.json()).response || ''
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    if (!j || j.i == null || j.i < 0) return null
    return cand.find(e => e.i === j.i) || null
  } catch { return null }
}
// ── RECOVERY BRAIN (Manvir: "can Junior think intelligently on web tasks?") — YES, but CAGED. When the
// mechanical rungs run dry, the LOCAL gemma looks at the situation (goal, page, what was tried) and
// CHOOSES the next move — from a fixed menu of SAFE actions only. It can't invent clicks; it can only
// pick a recovery strategy, once, and its reasoning is logged so the thinking is visible. Wrong thought →
// the same verify/ask net below catches it. This is intelligence at the decision point, not free-form.
async function gemmaRecover({ goal, url, tried, visible }) {
  try {
    const { MODELS, OLLAMA_URL } = await import('../../constants.js')
    const prompt = `You are helping a browser assistant that is STUCK on a task.
Task: ${goal}
Current page: ${url}
Already tried (didn't work): ${tried.length ? tried.join(', ') : 'nothing yet'}
Some visible controls: ${(visible || []).slice(0, 25).map(e => `"${String(e.label).slice(0, 28)}"`).join(', ')}
Pick ONE recovery move:
- "refresh"   the page looks broken/half-loaded
- "wait"      the page is probably still loading
- "scroll"    the thing is probably further down
- "open_menu" the thing is probably inside a menu/drawer
- "go_back"   this looks like the wrong page entirely
- "ask"       a human should point at it (default when unsure)
Reply ONLY JSON: {"move":"<one>","why":"<short reason>"}`
    const res = await fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body: JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m' }) })
    const t = (await res.json()).response || ''
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    if (!j || !/^(refresh|wait|scroll|open_menu|go_back|ask)$/.test(j.move || '')) return null
    return { move: j.move, why: String(j.why || '').slice(0, 90) }
  } catch { return null }
}

// ── DEEP EXPLORE (Manvir: "don't just explore level 1 — explore everything it can, but intelligent
// decisions, not random clicks"). A guided search over the page's CONTAINERS: Junior may only click
// OPENERS — controls that reveal more UI (menus, drawers, "see all", expanders), never actions/forms.
// Each move: scan → target visible? done : list openers → gemma picks the most PROMISING one (reason
// logged) → open it → scan inside + SCROLL WITHIN the revealed content → repeat. A click that navigated
// gets one look then an undo. Visited-set so nothing is tried twice; new openers revealed inside a drawer
// join the frontier naturally (that's depth 2, 3, …). Hard-budgeted: max moves + deadline, then ask.
const OPENER_RE = /^(?:open\s+)?(?:main\s+)?(?:menu|guide|more\b|all\b|browse|categor|navigation|hamburger|see all|show (?:all|more)|expand|help|settings?|account|departments?|sections?|☰|≡)/i
function openerCandidates(els, visited) {
  const cands = (els || []).filter(e => e.interactive !== false && e.label && e.label.length > 1 && !visited.has(norm(e.label)) &&
    (OPENER_RE.test(String(e.label).trim()) || /\b(menu|expand|more)\b/i.test(String(e.label))) &&
    norm(e.label).split(' ').length <= 5)
  // Prior: the BIG page-wide menus first (hamburger / all-categories / departments), then explicit
  // openers, then the rest — so even the no-model fallback starts at the most promising drawer.
  const prior = (e) => /hamburger|all categor|main menu|departments|^menu$|☰|≡/i.test(String(e.label).trim()) ? 3
    : /^(?:open\s|browse|navigation|guide|see all|show )/i.test(String(e.label).trim()) ? 2 : 1
  return cands.sort((a, b) => prior(b) - prior(a))
}
async function gemmaPickOpener(target, cands) {
  try {
    const { MODELS, OLLAMA_URL } = await import('../../constants.js')
    const list = cands.map((e, k) => `${k}: "${String(e.label).slice(0, 40)}"`).join('\n')
    const prompt = `I'm looking for the "${target}" section of a website; it isn't visible right now. Below are menus/areas I can OPEN to look inside. Which ONE most likely contains "${target}"? Think about what kind of menu would hold it. Reply ONLY JSON: {"k":<number>,"why":"<short reason>"} or {"k":-1} if none look promising.\n${list}`
    const res = await fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body: JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m' }) })
    const t = (await res.json()).response || ''
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    if (!j || j.k == null || j.k < 0 || j.k >= cands.length) return null
    return { el: cands[j.k], why: String(j.why || '').slice(0, 80) }
  } catch { return null }
}
async function deepExplore(target, { axEnum, log, currentUrl, nav, visited, avoid = null, maxMoves = 5, deadlineMs = 70000, hintOpener = null }) {
  const t0 = Date.now()
  let lastOpener = null   // which menu the target was eventually found inside → remembered for next time
  for (let move = 0; move < maxMoves && (Date.now() - t0) < deadlineMs; move++) {
    const scan = await axEnum(); const els = scan.elements || []
    const hit = directSection(target, els, avoid)
    if (hit) return { el: hit, via: 'label/explored', opener: lastOpener }
    const cands = openerCandidates(els, visited)
    if (!cands.length) return null
    // MEMORY-FIRST: the opener that contained this target last time gets tried before any reasoning.
    let pick = null
    if (hintOpener && !visited.has(norm(hintOpener))) {
      const h = els.find(e => e.interactive !== false && norm(e.label) === norm(hintOpener))
      if (h) pick = { el: h, why: 'it worked last time' }
    }
    if (!pick) pick = (await gemmaPickOpener(target, cands.slice(0, 12))) || { el: cands[0], why: 'most menu-like thing left' }
    if (!pick.el) return null
    visited.add(norm(pick.el.label))
    lastOpener = pick.el.label
    log(`🧭 exploring "${String(pick.el.label).slice(0, 28)}" — ${pick.why}`)
    const preUrl = currentUrl ? await currentUrl() : ''
    const preLabels = new Set(els.map(e => norm(e.label)))
    // AX PRESS by label first (coordinate-free — a coordinate click on Amazon's dense header hit the
    // LOGO instead of the hamburger, run-to-run flaky); coordinates only as the fallback.
    let pressed = false
    try { const pr = await mac.findClick(pick.el.label); pressed = !!(pr && pr.ok) } catch {}
    if (!pressed) await mac.click(pick.el.x, pick.el.y)
    await sleep(1500)
    const nowUrl = currentUrl ? await currentUrl() : ''
    // REAL navigation = the page itself changed. A drawer that only tweaks query/hash/ref (Amazon's
    // hamburger adds ?ref_=…, its logo /ref=nav_logo) is NOT a navigation — treating it as one closed
    // the drawer we just opened.
    const strip = (u) => String(u || '').split('#')[0].split('?')[0].replace(/\/ref=[^/]*/g, '').replace(/\/$/, '')
    if (preUrl && nowUrl && strip(nowUrl) !== strip(preUrl)) {
      // it NAVIGATED (a link, not a drawer). Maybe the destination PAGE ITSELF is the section (Help →
      // the contact-us hub IS "customer service") — synonym-aware URL check. Else one look for the
      // target on the new page, else undo and keep exploring.
      if (leafMatchesSection(target, '', nowUrl, { trustLabel: false })) { log(`  ↳ this page IS the "${target}" section (${String(nowUrl).slice(-40)})`); return { pageIs: true, via: 'explored-page', url: nowUrl, opener: lastOpener } }
      const s2 = await axEnum(); const h2 = directSection(target, s2.elements || [], avoid)
      if (h2) return { el: h2, via: 'label/explored-page', opener: lastOpener }
      log(`  ↳ not on that page ("${String(preUrl).slice(-38)}" → "${String(nowUrl).slice(-38)}") — going back`)
      if (nav) { await nav(preUrl); await sleep(1700) }
      continue
    }
    // a drawer/menu OPENED: scan inside, then scroll WITHIN it (cursor over the fresh content, wheel).
    // 6 rounds × 420px ≈ 2.5k px — long drawers (Amazon's) keep their bottom sections that deep.
    let sawFreshOpeners = false
    for (let s = 0; s < 6; s++) {
      const s3 = await axEnum(); const els3 = s3.elements || []
      let h3 = directSection(target, els3, avoid)
      if (h3) {
        // scroll MOMENTUM: coords scanned mid-glide go stale and the click misses. Let it settle, then
        // re-scan and return FRESH coordinates for the same label.
        await sleep(700)
        const s4 = await axEnum(); const h4 = directSection(target, s4.elements || [], avoid)
        return { el: h4 || h3, via: 'label/explored-menu', opener: lastOpener }
      }
      const fresh = els3.filter(e => !preLabels.has(norm(e.label)))
      if (openerCandidates(fresh, visited).length) sawFreshOpeners = true
      const cx = fresh.length ? Math.round(fresh.reduce((a, e) => a + (e.x || 0), 0) / fresh.length) : 640
      const cy = fresh.length ? Math.round(fresh.reduce((a, e) => a + (e.y || 0), 0) / fresh.length) : 440
      try { await mac.move(cx, cy) } catch {}
      await mac.scroll(0, -420); await sleep(750)
    }
    // The drawer revealed sub-openers we haven't looked in ("See all", section expanders) → LEAVE it
    // open; the next move's scan sees them and goes DEEPER. Only a dead-end drawer gets closed.
    if (!sawFreshOpeners) { try { await mac.key('escape') } catch {}; await sleep(500) }
  }
  return null
}

// Find the section that MEANS `target`, exploring if it's not directly visible, asking if truly stuck.
// The backbone JUST navigated here, so the page may still be rendering — WAIT for AX isolation and retry
// the cheap direct scan a few times before spending vision/gemma or concluding "not visible" (that missing
// wait was the bug: it scanned an unrendered page, saw nothing, and wandered).
const coreLabel = (s) => norm(s).replace(/\b\d+(?:\.\d+)?k?\+?\b/g, '').trim()   // "pull requests 2 9k" → "pull requests"
// A TIGHT match: the label essentially IS the target (counts/noise stripped), NOT merely a substring of a
// longer label. On a dense SPA "notifications" must not match "Messages - 2 new notifications" (a Messages
// item), and "your profile" must not match "Instagram avatar profile picture". Guards panel-acceptance so
// the reasoned leaf can't falsely claim a wrong in-place panel as the section (the Instagram false-claims).
const tightMatch = (target, label) => {
  const tt = norm(target).split(' ').filter(Boolean)
  const lt = coreLabel(label).split(' ').filter(Boolean)
  if (!tt.length || !lt.length) return false
  if (coreLabel(label) === norm(target)) return true            // exact (counts stripped)
  return tt.every(w => lt.includes(w)) && lt.length <= tt.length + 1   // target's words present, label not much longer
}

// LOGIN WALL — many sites (Instagram, LinkedIn, X) hide everything behind sign-in, so "couldn't find the
// section" is really "you need to log in first". Detect it so Junior says THAT (honest + actionable),
// never flails looking for a section that's gated. Signal: a login-wall URL, OR both a sign-in AND a
// sign-up affordance on a sparse page (the classic gate).
function looksLikeLoginWall(elements, url = '') {
  if (/\/(login|signin|sign-in|accounts\/login|auth\/login|\?next=)/i.test(url)) return true
  const labels = (elements || []).filter(e => e.interactive !== false).map(e => norm(e.label)).filter(Boolean)
  const hasLogin = labels.some(l => /^(log ?in|sign ?in|log ?in with|continue with|sign ?in with)\b/.test(l))
  const hasSignup = labels.some(l => /(sign ?up|create.*account|create new account|register|join now)/.test(l))
  return hasLogin && hasSignup
}
async function findSection(target, { axEnum, log, ask, exclude = null, currentUrl = null, nav = null, explored = null, prefer = null, hintOpener = null }) {
  const directScan = async () => {
    let ax = await axEnum()
    for (let k = 0; k < 5 && ax.notIsolated; k++) { await sleep(900); ax = await axEnum() }   // let the page settle
    const els = ax.elements || []
    // MEMORY-FIRST: the control that VERIFIED for this host+target before beats any fresh matching
    // (counts in labels vary — "Issues (5k+)" — so compare with counts stripped too).
    if (prefer) {
      const p = els.find(e => !(exclude && exclude.has(norm(e.label))) && e.interactive !== false &&
        (norm(e.label) === norm(prefer) || (coreLabel(e.label) && coreLabel(e.label) === coreLabel(prefer))))
      if (p) return { el: p, els, remembered: true }
    }
    return { el: directSection(target, els, exclude), els }
  }
  // 1) DIRECT (AX) — retried while the nav renders. Cheap; this alone handles plainly-named sections.
  let lastEls = []
  for (let a = 0; a < 3; a++) { const d = await directScan(); if (d.els.length) lastEls = d.els; if (d.el) return { el: d.el, via: d.remembered ? 'remembered' : 'label' }; await sleep(1000) }
  // 2) EXPLORE — below the fold or behind a nav toggle. Scroll + try a menu, re-scan. Bounded (no
  //    wandering). Runs BEFORE any semantic guess: a literal match found by looking is always safer
  //    than a meaning-match ("Activity" must never beat a real "Actions" tab that was just off-screen).
  log(`"${target}" not directly visible — exploring (scroll, menus)`)
  await mac.scroll(0, -500); await sleep(800); { const d = await directScan(); if (d.el) return { el: d.el, via: 'label/scroll' }; if (d.els.length) lastEls = d.els }
  await mac.scroll(0, 900); await sleep(400)   // back to top before going deep
  // DEEP EXPLORE — every container it can reach, chosen intelligently, budgeted. Replaces the old
  // one-level menu peek: drawers get scrolled INSIDE, sub-menus join the frontier, wrong turns undo.
  {
    const d = await deepExplore(target, { axEnum, log, currentUrl, nav, visited: explored || new Set(), avoid: exclude, hintOpener })
    if (d) return d
  }
  // 3) VISION direct — the eyes see nav AX hides (canvas/custom widgets); still a LITERAL label match.
  const per = await omniEnum(); const vels = (per.elements && per.elements.length) ? per.elements : lastEls
  { const el = directSection(target, vels, exclude); if (el) return { el, via: 'label/vision' } }
  // 4) MEANING — local gemma, LAST resort before asking, and explicitly a GUESS: nav-constrained, logged
  //    as a guess, and the section-verify at the end of the replay catches it if it opened the wrong page.
  { const el = await gemmaSection(target, vels, per.som, exclude); if (el) { log(`  ↳ semantic guess: "${String(el.label).slice(0, 26)}" might be the "${target}" section (will verify)`); return { el, via: 'meaning(guess)' } } }
  // 5) ASK — honest. Show what IS visible so the user can point (never silently fail).
  if (ask) {
    const ans = await ask({ action: 'open_section', label: target }, lastEls || [], per.som)
    if (ans?.el) return { el: ans.el, via: 'you pointed' }
    if (ans?.abort) return { abort: true }
    if (ans?.skip) return { skip: true }
    if (ans?.retarget) return { retarget: ans.retarget }
    // DIRECTIONAL HINT — you said "look under <container>". Open THAT, then deep-explore from inside it.
    if (ans?.exploreUnder) {
      const where = ans.exploreUnder
      log(`👉 you said to look under "${where}" — opening it and searching inside`)
      const els2 = (await axEnum()).elements || lastEls || []
      const door = els2.find(e => e.interactive !== false && norm(e.label) === norm(where)) ||
                   els2.find(e => e.interactive !== false && norm(e.label).includes(norm(where)))
      if (door) { const preU = currentUrl ? await currentUrl() : ''; try { const r = await mac.findClick(door.label); if (!(r && r.ok)) await mac.click(door.x, door.y) } catch { await mac.click(door.x, door.y) }; await sleep(1200); const postU = currentUrl ? await currentUrl() : ''; if (currentUrl && nav && preU && postU && preU !== postU && !directSection(target, (await axEnum()).elements || []) ) { /* it navigated away — stay and explore there */ } }
      else log(`  (couldn't see "${where}" to open — exploring from here anyway)`)
      const d = await deepExplore(target, { axEnum, log, currentUrl, nav, visited: explored || new Set([norm(where)]), avoid: exclude, hintOpener: door ? door.label : where })
      if (d) return d
      return { el: null, hintedUnder: where }
    }
  }
  return { el: null }
}

// Replay a route. subs = { "recorded text": "new value" } for parameterized fills. slots = { section:
// "pull requests" } for a reasoned-leaf `open_section` step (target resolved live by MEANING, not a
// recorded label). ask(step,elements) → Promise<{ el } | { skip } | { abort }> is the "ask when stuck"
// hook (caller wires it to the phone/chat). fillSecret(step) → the vault value for a secret.
// SMART-SKIP (Manvir: "map out till where the path matches, skip the non-required steps"): if the window
// is already inside the route's destination context, don't redo the backbone from scratch — jump straight
// to the deepest step that applies (usually the reasoned leaf: ONE button press instead of the whole
// walk). If the skip-ahead ends stuck/unverified, the full route replays once from the start as recovery.
export async function replayRoute(route, opts = {}) {
  const out = {}
  const r = await runRoute(route, opts, { allowSkip: true, out })
  if (r.status === 'needs_approval') return r   // don't "recover" a deliberate stop-before-commit
  if (out.skipped && !r.ok && (r.status === 'stuck' || r.status === 'unverified')) {
    try { opts.onLog && opts.onLog('⏪ the shortcut didn’t pan out — replaying the full route from the start') } catch {}
    return runRoute(route, opts, { allowSkip: false, out: {} })
  }
  return r
}
async function runRoute(route, { subs = {}, slots = {}, onLog = () => {}, ask = null, fillSecret = null, windowId = null, approve = null } = {}, { allowSkip = true, out = {} } = {}) {
  const log = (s) => onLog(s)
  // LOCK onto ONE window — the given id, else the current front window. The AX helper + screenshot read
  // the FOCUSED window, but AppleScript "front window" can be a DIFFERENT (stale) window; operating on
  // and reading a single, explicitly-fronted window keeps grounding, nav, and URL checks consistent.
  let winId = windowId
  if (!winId) winId = await osaGet('tell application "Google Chrome" to get id of front window')
  const winClause = winId ? `(first window whose id is ${winId})` : 'front window'
  const chromeNav = async (url) => { await osaGet(`tell application "Google Chrome" to set URL of active tab of ${winClause} to "${url}"`) }
  const currentUrl = async () => osaGet(`tell application "Google Chrome" to get URL of active tab of ${winClause}`)
  const frontIt = async () => { if (winId) await osaGet(`tell application "Google Chrome" to set index of ${winClause} to 1`); await mac.activate('Google Chrome') }

  // ── THE STRICT BOUNDARY at the point of action. Every element press goes through here: a SAFE control
  // (navigation/selection/add-to-cart) fires; a COMMIT control (pay/place-order/submit/delete) STOPS and
  // asks `approve` — no approve hook, or a "no" → it does NOT press. So Junior can explore/fill/select
  // freely, but nothing that spends money or sends data happens without Manvir's yes. Returns
  // { pressed } | { blocked, commit }. AX-press-by-label first (coordinate click = fallback).
  const guardedPress = async (el, action = 'click') => {
    const cls = classifyAction({ action, label: el.label, role: el.role })
    if (cls.level === 'commit' || cls.level === 'forbidden') {
      log(`🛑 "${String(el.label).slice(0, 34)}" ${cls.reason} — NOT pressing without your OK`)
      if (approve) {
        const ok = await approve({ label: el.label, reason: cls.reason, level: cls.level })
        if (!ok) return { blocked: true, commit: true, declined: true }
        log(`✅ you approved — pressing "${String(el.label).slice(0, 30)}"`)
      } else return { blocked: true, commit: true }
    }
    let pressed = false
    try { const pr = await mac.findClick(el.label); pressed = !!(pr && pr.ok) } catch {}
    if (!pressed) await mac.click(el.x, el.y)
    return { pressed: true }
  }

  // ── ANTI-BOT / BLOCK HANDLING (Manvir: "when web apps block — try refreshing with the cursor").
  // Challenge pages (Cloudflare "Just a moment…", Amazon Robot Check) watch for a REAL browser with REAL
  // mouse activity — which Junior is. So: glide the actual cursor around, wait like a person, refresh,
  // let the challenge complete. Bounded; still blocked after retries → honest "blocked", never wander.
  const pageBlocked = async () => {
    const u = await currentUrl()
    if (/js_challenge|cf_chl|captcha|robot.?check|access.?denied|\/challenge\b|\/blocked\b/i.test(u || '')) return true
    const title = await osaGet(`tell application "Google Chrome" to get title of active tab of ${winClause}`)
    return /just a moment|checking your browser|verify you are human|are you a robot|robot check|attention required|access denied|unusual traffic/i.test(title || '')
  }
  const humanRefresh = async (why = '') => {
    onLog(`🛡 ${why || 'page looks blocked (anti-bot check)'} — moving the cursor + refreshing like a person`)
    await frontIt(); await sleep(600)
    try { await mac.move(400, 300); await sleep(250); await mac.move(820, 520); await sleep(250); await mac.move(600, 380) } catch {}
    await sleep(3200)                       // many JS challenges pass on their own given a moment
    await mac.key('cmd+r'); await sleep(4500)
  }
  const unblock = async () => {
    for (let b = 0; b < 2; b++) { if (!(await pageBlocked())) return true; await humanRefresh() }
    return !(await pageBlocked())
  }

  // ── SMART-SKIP: where does the path already match? Walk the steps from the END; the first (deepest)
  // step whose page-context contains the CURRENT URL is where we resume. An open_section step's context
  // is the route's destination parent (…/pytorch/pytorch); a recorded step's is the page it acted on.
  // "Issues → now open Actions" becomes one click, not search-from-scratch. Guarded by the recovery
  // wrapper above, so a wrong shortcut costs one retry, never a failure.
  let startIndex = 0
  if (allowSkip && (route.steps || []).length > 1) {
    const cur = await currentUrl()
    if (cur) {
      for (let k = route.steps.length - 1; k > 0; k--) {
        const st = route.steps[k]
        const ctx = st.action === 'open_section' ? (route.endUrl || '') : (st.url || '')
        if (ctx && urlShape(cur).startsWith(urlShape(ctx))) { startIndex = k; break }
      }
      if (startIndex > 0) { out.skipped = true; log(`⏩ already at ${cur.slice(0, 60)} — path matches up to step ${startIndex}, skipping the first ${startIndex} step(s)`) }
    }
  }
  if (startIndex === 0) {
    if (route.startUrl) { log(`↦ opening ${route.startUrl}${winId ? ' [win ' + winId + ']' : ''}`); await chromeNav(route.startUrl); await sleep(3000) }
  }
  await frontIt(); await sleep(400)
  if (await pageBlocked()) {
    if (!(await unblock())) return { ok: false, status: 'blocked', message: `The site is showing an anti-bot check I couldn't get past (even after refreshing like a person). Open it once yourself and I'll take it from there.`, endUrl: await currentUrl() }
    log('🛡 got past the check — continuing')
  }

  const sectionChecks = []   // reasoned-leaf outcomes → the section-verify at the end checks the LAST one
  for (let i = startIndex; i < route.steps.length; i++) {
    const step = route.steps[i]
    await frontIt()   // keep the target window frontmost so AX/screen + clicks land on IT
    if (step.action === 'key') { await mac.key(step.key === 'return' ? 'return' : step.key); await sleep(700); continue }

    // ── REASONED LEAF — the backbone got us here; now open the section that MEANS what was asked. Target
    // comes from the command (slots[sectionSlot]); the recorded `example` is the fallback (what was shown).
    // An EMPTY extracted slot ('' from gemma) must fall through to the example too — ?? alone doesn't.
    if (step.action === 'open_section') {
      const rawSlot = slots[step.sectionSlot]
      let target = ((rawSlot != null && String(rawSlot).trim()) ? String(rawSlot) : (step.example ?? step.label ?? '')).toString().trim()
      // Let the previous step's NAVIGATION settle before reading the page — a scan mid-transition sees
      // the OLD page's links (it once clicked the search page's "Pull requests results" instead of the
      // repo's tab). Settled = the URL reads the same twice in a row; bounded (~6s max).
      const settle = async () => { let prev = '', cur = await currentUrl(); for (let w = 0; w < 8 && (!cur || cur !== prev); w++) { prev = cur; await sleep(800); cur = await currentUrl() }; return cur }
      const here = await settle()
      if (await pageBlocked()) { if (!(await unblock())) return { ok: false, status: 'blocked', message: `The site threw an anti-bot check I couldn't get past. Open it once yourself and I'll continue.`, endUrl: await currentUrl() }; log('🛡 got past the check — continuing') }
      // Already ON the asked-for section (smart-skip can land mid-target)? Then there's nothing to click.
      if (here && leafMatchesSection(target, '', here, { trustLabel: false }) && (!route.endUrl || urlShape(here).startsWith(urlShape(route.endUrl)))) {
        log(`✓ already on the "${target}" section (${here.slice(-40)}) — nothing to do`)
        sectionChecks.push({ target, label: '(already open)', via: 'already-there' })
        continue
      }
      log(`🧭 finding the "${target}" section (reading the page, not a recorded label)`)
      // ACT → CHECK → CORRECT: click a candidate, confirm the landing page IS that section AND still in
      // the backbone's context (…/pytorch/pytorch, not the global nav's /pulls/inbox — same-named
      // controls exist). Wrong one → go BACK, exclude it, try the next. A page with two "Pull requests"
      // is ambiguous to any matcher; checking the OUTCOME is what disambiguates. Bounded: 3 attempts.
      const tried = new Set()      // target candidates that proved WRONG (clicked, checked, rejected)
      const explored = new Set()   // openers already looked inside — deep explore never repeats one
      // MEMORY — what this host+target taught us before: known-wrong labels are PRE-EXCLUDED (never pay
      // for the same wrong click twice), the label that VERIFIED is preferred, its opener is hinted.
      const mem = recallSection(route.host, target)
      if (mem?.wrong?.length) for (const w of mem.wrong) tried.add(norm(w))
      if (mem?.good || mem?.opener) log(`🧠 memory: ${mem.good ? `"${mem.good}" worked here before` : ''}${mem.good && mem.opener ? '; ' : ''}${mem.opener ? `it was inside "${mem.opener}"` : ''}`)
      let opened = null, skipped = false
      for (let round = 0; round < 2 && !opened && !skipped; round++) {
      for (let attempt = 0; attempt < 3 && !opened && !skipped; attempt++) {
        const found = await findSection(target, { axEnum, log, ask, exclude: tried, currentUrl, nav: chromeNav, explored, prefer: mem?.good || null, hintOpener: mem?.opener || null })
        if (found.abort) return { ok: false, status: 'stopped', message: `Stopped looking for the "${target}" section.`, step: i + 1 }
        if (found.skip) { log(`(skipping the "${target}" section on your say-so)`); skipped = true; break }
        if (found.pageIs) { opened = { target, label: '(the page itself)', via: found.via, opener: found.opener || null }; break }   // exploration LANDED on the section
        if (found.retarget) { log(`↺ you said to look for "${found.retarget}" instead`); target = String(found.retarget).trim(); continue }   // user redescribed it
        if (!found.el) break
        const preUrl = await currentUrl()
        const preTitle = await osaGet(`tell application "Google Chrome" to get title of active tab of ${winClause}`)
        // For a LITERAL pick, remember what was visible pre-click — a burst of NEW content afterwards is
        // the "panel opened" signal (Maps' Saved/Recents move neither URL nor title).
        let preScanLabels = null
        if (!/guess/.test(found.via)) { const ps = await axEnum(); preScanLabels = new Set((ps.elements || []).map(e => norm(e.label))) }
        log(`🖱 open "${String(found.el.label).slice(0, 30)}" (${found.via}${attempt ? `, attempt ${attempt + 1}` : ''})`)
        const gp = await guardedPress(found.el, 'click')   // strict boundary — a commit section (a "Pay"/"Submit") stops here
        if (gp.blocked) return { ok: false, status: 'needs_approval', message: `I found "${found.el.label}" but stopped — that ${classifyAction({ action: 'click', label: found.el.label }).reason}. Say "approve" and I'll press it.`, step: i + 1, awaiting: { label: found.el.label } }
        await sleep(1400)
        let nowUrl = await settle()
        let usedLabel = found.el.label, usedVia = found.via
        // DROPDOWN TWO-STAGE — the click didn't navigate: it may have OPENED a submenu that reveals the
        // real link (MDN's "Learn" toggle → "Learn web development"). ONLY when the clicked control was an
        // OPENER (its own label doesn't match the target). If the clicked label ALREADY matches the target
        // (e.g. "Notifications"), the panel it opened IS the target — don't re-scan (that once clicked
        // "Messages - 2 new notifications", a substring trap). And the revealed item must TIGHTLY match.
        if (nowUrl === preUrl && !tightMatch(target, found.el.label)) {
          const d2 = await axEnum()
          const revealed = directSection(target, d2.elements || [], new Set([...tried, norm(found.el.label)]))
          if (revealed && tightMatch(target, revealed.label)) {
            log(`  ↳ that opened a submenu — clicking "${String(revealed.label).slice(0, 30)}" inside it`)
            await mac.click(revealed.x, revealed.y); await sleep(1400)
            nowUrl = await settle(); usedLabel = revealed.label; usedVia = 'label/revealed'
          }
        }
        // PAGE IDENTITY — junk query params (Maps' g_ep=…) and PATH-embedded state segments (Google's
        // "@lat,lng,zoom" and "data=!…", Amazon's "/ref=…") are NOT a navigation; comparing raw URLs
        // once mis-branded a correct "Saved" click as a wrong navigation and POISONED it in memory.
        const pageIdent = (u) => { try { const x = new URL(String(u)); return x.host + '/' + x.pathname.split('/').filter(s => s && !s.startsWith('@') && !s.startsWith('data=') && !s.startsWith('ref=')).join('/') } catch { return String(u || '').split('#')[0].split('?')[0] } }
        const pageChanged = !!(nowUrl && pageIdent(nowUrl) !== pageIdent(preUrl))
        const inContext = !route.endUrl || urlShape(nowUrl).startsWith(urlShape(route.endUrl))
        const isSection = leafMatchesSection(target, usedLabel, nowUrl, { trustLabel: !/guess/.test(usedVia) })
        if (pageChanged && inContext && isSection) { opened = { target, label: usedLabel, via: usedVia, opener: found.opener || null }; break }
        // PROFILE is special (universal, not IG-only): "your/my profile" lands on the user's OWN page — a
        // USERNAME url with no "profile" word — so the generic URL check rejects the correct destination
        // (Junior reached the profile then went back). Clicking a profile/avatar control that navigates
        // in-context IS the profile; accept it.
        if (pageChanged && inContext && /\b(profile|my account)\b/.test(norm(target)) && /\b(profile|avatar)\b/.test(norm(usedLabel))) {
          log(`  ↳ that's the profile page (${String(nowUrl).slice(-30)})`)
          opened = { target, label: usedLabel, via: usedVia + '/profile', opener: found.opener || null }; break
        }
        // SAME PAGE — the section may have opened IN PLACE. Two signals, strongest first: the tab TITLE
        // moved to the target's words (SPA route change — dropdown-opens don't change titles); or a
        // PANEL burst — a LITERAL-label click revealed a load of new content (Maps' Saved/Recents move
        // neither URL nor title). Guesses never qualify for the panel signal.
        if (!pageChanged) {
          const nowTitle = await osaGet(`tell application "Google Chrome" to get title of active tab of ${winClause}`)
          if (nowTitle && nowTitle !== preTitle && titleHasSection(target, nowTitle)) {
            log(`  ↳ page content switched (title: "${String(nowTitle).slice(0, 40)}") — that's the section (SPA)`)
            opened = { target, label: usedLabel, via: usedVia + '/spa', opener: found.opener || null }; break
          }
          // PANEL burst — accept ONLY when the clicked control TIGHTLY matches the target. A dense SPA
          // (Instagram) opens SOME panel on almost any click, so "≥4 new controls" alone falsely accepted
          // an avatar menu as "profile" and a Messages item as "notifications". The tight-match gate means
          // a wrong-panel click now falls through to honest-stuck instead of a false success.
          if (preScanLabels && !/guess/.test(usedVia) && tightMatch(target, usedLabel)) {
            const d3 = await axEnum()
            const fresh = (d3.elements || []).filter(e => e.label && e.label.length > 1 && !preScanLabels.has(norm(e.label)))
            if (fresh.length >= 4) {
              log(`  ↳ a panel opened (${fresh.length} new controls) — that's the "${target}" section (in-place)`)
              opened = { target, label: usedLabel, via: usedVia + '/panel', opener: found.opener || null }; break
            }
          }
        }
        // Exclude a candidate ONLY when clicking it actually WENT somewhere wrong. A click that landed
        // nowhere (URL unchanged — stale coords, missed hit) proves nothing about the label; excluding
        // it once poisoned the CORRECT "Customer Service" link after a mid-scroll miss.
        if (pageChanged) {
          tried.add(norm(found.el.label)); if (usedLabel !== found.el.label) tried.add(norm(usedLabel))
          try { rememberSection(route.host, target, { wrong: usedLabel, dropGood: !!(mem?.good && norm(mem.good) === norm(usedLabel)) }) } catch {}
          log(`  ↳ that opened ${String(nowUrl).slice(-42)} — not the "${target}" section here; going back to try another`)
          await chromeNav(preUrl); await sleep(1800); await settle()
        } else {
          log(`  ↳ the click didn't land (page unchanged) — will re-find it with fresh coordinates`)
        }
      }
      // Mechanical rungs dry → the RECOVERY BRAIN thinks once: pick a safe strategy, run it, one more
      // round. It can't invent clicks (menu of moves only); "ask"/"open_menu" add nothing new → stop.
      if (!opened && !skipped && round === 0) {
        const think = await gemmaRecover({ goal: `open the "${target}" section on ${route.host || 'this site'}`, url: await currentUrl(), tried: [...tried], visible: (await axEnum()).elements || [] })
        if (!think || think.move === 'ask' || think.move === 'open_menu') { if (think) log(`🤔 thought: ${think.move}${think.why ? ' — ' + think.why : ''} — nothing new to try mechanically`); break }
        log(`🤔 recovery: ${think.move} — ${think.why}`)
        if (think.move === 'refresh') { await mac.key('cmd+r'); await sleep(4200); await settle() }
        else if (think.move === 'wait') { await sleep(4500) }
        else if (think.move === 'scroll') { await mac.scroll(0, -700); await sleep(800) }
        else if (think.move === 'go_back') { if (route.startUrl) { await chromeNav(route.startUrl); await sleep(2500); await settle() } }
      }
      }
      if (skipped) continue
      if (!opened) {
        // A login wall means the section is GATED, not missing — say so honestly instead of "can't find it".
        const scan = await axEnum()
        if (looksLikeLoginWall(scan.elements || [], await currentUrl())) {
          const site = route.host || 'this site'
          return { ok: false, status: 'needs_login', message: `${site} wants you to log in before I can open ${target}. Log in once (your credentials, never shared) and I'll take it from there.`, step: i + 1, needsLogin: { host: route.host } }
        }
        return { ok: false, status: 'stuck', message: `I got to the right page but couldn't open a "${target}" section${tried.size ? ` (tried: ${[...tried].join(', ')})` : ''} — it may be nested or named differently. Show me where it is and I'll remember.`, step: i + 1, needsHelp: { step: { ...step, label: target } } }
      }
      // Remember a 'good' label ONLY when it's TRUSTWORTHY — a clean tight match, not a guess and not a
      // garbage multi-word avatar label. A wrong guess must never poison memory (it did on Instagram:
      // "Instagram avatar profile picture … Liked your m" got remembered and then misled every later run).
      try {
        const g = (opened.label && !/^\(/.test(opened.label) && !/guess|profile/.test(opened.via || '') && opened.label.length < 45 && tightMatch(target, opened.label)) ? opened.label : undefined
        if (g || opened.opener) rememberSection(route.host, target, { good: g, opener: opened.opener || undefined })
      } catch {}
      sectionChecks.push(opened)
      continue
    }

    // ── GROUND (AX-FIRST) — same source recording used, so labels + paths match exactly. ──
    let som = null, seenEls = []
    let ax = await axEnum()
    if (ax.notIsolated) { log('page not isolated — waiting'); await sleep(1600); ax = await axEnum() }
    seenEls = ax.elements || []
    let m = matchStep(step, ax.elements || [])
    if (m) log(`· found "${String(step.label).slice(0, 26)}" via ${m.via} (AX)`)

    // FALLBACK: OmniParser vision — for elements AX can't see, or if the AX match failed.
    if (!m) {
      const per = await omniEnum(); som = per.som; seenEls = per.elements || seenEls
      m = matchStep(step, per.elements || [])
      if (m) log(`· found "${String(step.label).slice(0, 26)}" via ${m.via} (vision)`)
      if (!m) {
        const g = await gemmaMatch(step, per.elements || [], per.som)
        if (g && !g.rejected) { m = { el: g, score: 0.7, gemma: true }; log(`👁 gemma matched "${String(step.label).slice(0, 26)}" → "${String(g.label).slice(0, 26)}"`) }
        else if (g && g.rejected) { log(`🚫 rejected gemma's guess "${String(g.rejected).slice(0, 30)}" — not credibly the same as "${String(step.label).slice(0, 24)}"`) }
      }
    }

    // Still not found → maybe BELOW THE FOLD. Scroll and retry (AX then vision) once before asking.
    if (!m) {
      log(`"${String(step.label).slice(0, 30)}" not visible — scrolling to look`)
      await mac.scroll(0, -400); await sleep(900)
      ax = await axEnum(); seenEls = ax.elements || seenEls; m = matchStep(step, ax.elements || [])
      if (!m) { const per = await omniEnum(); som = per.som; seenEls = per.elements || seenEls; m = matchStep(step, per.elements || []); if (!m) { const g = await gemmaMatch(step, per.elements || [], per.som); if (g && !g.rejected) { m = { el: g, score: 0.7, gemma: true }; log(`👁 gemma matched (after scroll) → "${String(g.label).slice(0, 24)}"`) } } }
    }

    // Still not found → ASK (Junior's honest "which one?"), else stop honestly.
    if (!m) {
      log(`✋ can't find "${String(step.label).slice(0, 40)}" for step ${i + 1}`)
      if (ask) {
        const ans = await ask(step, seenEls, som)
        if (ans?.abort) return { ok: false, status: 'stopped', message: `Stopped at step ${i + 1} ("${step.label}") — you ended it.`, step: i + 1 }
        if (ans?.skip) { log(`(skipping step ${i + 1} on your say-so)`); continue }
        if (ans?.el) { m = { el: ans.el, score: 1, taught: true } }
      }
      if (!m) return { ok: false, status: 'stuck', message: `I couldn't find "${step.label}" to ${step.action} for this route — the page may have changed. Show me where it is and I'll remember.`, step: i + 1, needsHelp: { step, elements: seenEls, som } }
    }

    let el = m.el
    if (step.action === 'fill') {
      const value = step.secret ? (fillSecret ? await fillSecret(step) : null) : (subs[step.text] ?? step.text)
      if (step.secret && value == null) return { ok: false, status: 'awaiting_you', message: `Route needs a secret for "${step.label}" — approve/fill it, then continue.`, step: i + 1 }
      log(`⌨ fill "${String(el.label).slice(0, 30)}" ← ${step.secret ? '<secret>' : JSON.stringify(String(value).slice(0, 30))}${m.taught ? ' (you pointed)' : ''}`)
      const before = await currentUrl()   // capture ONCE up front (not between type & Enter → no timing gap)
      const isField = isFieldEl(el)
      // Sensitive-field firewall at the point of typing: a password/CVV/OTP/PIN field is NEVER auto-filled
      // (the value comes from the vault-with-approval or the user, per the credential firewall).
      if (!step.secret && /\b(password|cvv|cvc|security code|o\.?t\.?p|one[\s-]?time|verification code|\bpin\b|passcode)\b/i.test(String(el.label || ''))) {
        return { ok: false, status: 'needs_secret', message: `That's a ${el.label} field — I won't type into it on my own. Fill it yourself, or approve it, and I'll continue.`, step: i + 1, awaiting: { field: el.label } }
      }
      await mac.click(el.x, el.y); await sleep(350)

      // TWO-STAGE / FOCUS RESCUE — only when we did NOT ground a real input (e.g. a button that opens a
      // modal search). For a confirmed field this is skipped entirely, so the simple click→type→Enter
      // path (which is PROVEN to work) isn't disturbed by extra focus checks.
      if (!isField) {
        if (!(await focusedIsTextField())) {
          await sleep(700)
          const per2 = await omniEnum()
          const input = findVisibleInput(per2.elements || [], step.label)
          if (input) { log(`  ↳ two-stage: focusing the revealed input "${String(input.label).slice(0, 24)}"`); await mac.click(input.x, input.y); await sleep(300); el = input }
        }
        if (!(await focusedIsTextField())) {
          if (ask) { const ans = await ask(step, (await axEnum()).elements || [], null); if (ans?.el) { await mac.click(ans.el.x, ans.el.y); await sleep(250) } else if (ans?.abort) return { ok: false, status: 'stopped', message: `Stopped — couldn't focus a field to type "${step.label}".`, step: i + 1 } }
          if (!(await focusedIsTextField())) return { ok: false, status: 'stuck', message: `Couldn't focus a text field to type "${step.label}". Show me the field and I'll remember.`, step: i + 1 }
        }
      }
      // Clear the field ONLY if it already holds text (cmd+a on some empty combo-boxes breaks the
      // selection so the typed text lands nowhere → empty submit). Fresh fields: just type.
      const cur = await focusedFieldValue()
      if (cur && cur.length) { await mac.key('cmd+a'); await sleep(40); await mac.key('delete'); await sleep(40) }
      await mac.type(String(value)); await sleep(350)
      // AUTOCOMPLETE: the user typed a partial and picked a dropdown suggestion. The suggestion is a
      // menu item whose hit-test the combo-box swallows, so we can't reliably click it — instead SELECT
      // it by keyboard (Down to highlight the first suggestion, Enter to accept). Robust + universal.
      if (step.viaSuggestion) {
        await sleep(1100)   // let the suggestions render
        log('  ↳ autocomplete: selecting the top suggestion (↓ + Enter)')
        await mac.key('down'); await sleep(300); await mac.key('return'); await sleep(1600)
      }
      else if (step.submit) {
        await mac.key('return'); await sleep(1700)
        const after = await currentUrl()
        // UNIVERSAL SUBMIT: some sites submit on Enter, some need the search/go button. If Enter didn't
        // change the page (and no autocomplete dropdown to pick), find and click a submit button.
        if (after === before) {
          const ax2 = await axEnum()
          const btn = (ax2.elements || []).find(e => !e.field && /^(search|go|submit|find)$/i.test((e.label || '').trim())) ||
                      (ax2.elements || []).find(e => !e.field && /\b(search|submit|go)\b/i.test(e.label || ''))
          log(`  ↳ Enter didn't navigate (${before.slice(-24)}); submit button: ${btn ? '"' + String(btn.label).slice(0, 20) + '"' : 'none found'}`)
          if (btn) { await mac.click(btn.x, btn.y); await sleep(1600) }
        } else { log(`  ↳ submitted → ${after.slice(-30)}`) }
      }
    } else { // click
      log(`🖱 click "${String(el.label).slice(0, 34)}"${m.taught ? ' (you pointed)' : ''}`)
      const gp = await guardedPress(el, 'click')
      if (gp.blocked) return { ok: false, status: 'needs_approval', message: `I stopped before pressing "${el.label}" — that ${classifyAction({ action: 'click', label: el.label }).reason}. Say "approve" (or "yes") and I'll do it; "stop" to cancel.`, step: i + 1, awaiting: { label: el.label } }
      await sleep(1200)
    }
  }

  // ── VERIFY-DONE — so Junior KNOWS it actually worked, not just that it ran the steps (Manvir: "it's
  // done but junior doesn't know it's done"). Compare where we ended up to the recorded outcome's SHAPE
  // (host + path minus the leaf slug, which varies by parameter). Reached that shape + moved off start
  // = confirmed done. Otherwise the steps ran but the goal wasn't achieved (like the empty-search).
  const endUrl = await currentUrl()
  // ── DIRECT NAV (a known-destination jump — no steps, just navigate to the exact url). Success = we
  // landed on the expected PATH (start===end here, so the "moved" test below wouldn't fire). Instant +
  // reliable: this is the reliability+latency win for known sections (IG explore/reels/messages/profile).
  if (!route.steps.length && route.endUrl) {
    const pth = (u) => { try { return new URL(u).pathname.replace(/\/+$/, '').toLowerCase() } catch { return String(u || '') } }
    const want = pth(route.endUrl), got = pth(endUrl)
    if (got && want && (got === want || got.startsWith(want))) return { ok: true, status: 'done', verified: true, endUrl, message: `Done — opened ${endUrl}.`, steps: 0 }
    return { ok: false, status: 'unverified', verified: false, endUrl, message: `I tried to open ${route.endUrl} but landed on ${endUrl || 'nowhere'} — take a look.`, steps: 0 }
  }
  // ── SECTION-VERIFY (reasoned leaf) — decides INSTEAD of the shape match below, because shape() pops
  // the final URL segment and for a section task that segment IS the answer (…/activity vs …/pulls both
  // collapsed to the same shape → a wrong section was falsely "verified"). Here the landed URL must
  // actually correspond to the asked-for section, else Junior says so honestly — this is also what makes
  // a gemma "meaning(guess)" safe: a wrong guess is CAUGHT, not reported as done.
  if (sectionChecks.length) {
    const c = sectionChecks[sectionChecks.length - 1]
    // SPA acceptance carries its own verification signal — the TITLE (the URL never moved, so the URL
    // checks below would wrongly reject a genuinely-opened section).
    if (/\/panel$/.test(c.via || '')) {
      log(`✓ done — the "${c.target}" panel opened in place (evidence captured at click time)`)
      return { ok: true, status: 'done', verified: true, endUrl, message: `Done — opened the ${c.target} section (it opens as a side panel on this site).`, steps: route.steps.length }
    }
    if (/\/profile$/.test(c.via || '')) {
      // The profile lands on the user's own username page — the click evidence (a profile/avatar control
      // that navigated) is the proof; the URL legitimately won't contain "profile".
      const moved = endUrl && endUrl !== route.startUrl
      if (moved) { log(`✓ done — on the profile page (${endUrl})`); return { ok: true, status: 'done', verified: true, endUrl, message: `Done — opened your profile (${endUrl}).`, steps: route.steps.length } }
      return { ok: false, status: 'unverified', verified: false, endUrl, message: `I tried to open your profile but didn't land on a profile page — take a look.`, steps: route.steps.length }
    }
    if (/\/spa$/.test(c.via || '')) {
      const t = await osaGet(`tell application "Google Chrome" to get title of active tab of ${winClause}`)
      if (titleHasSection(c.target, t)) {
        log(`✓ done — the page now shows "${c.target}" (title: "${String(t).slice(0, 40)}")`)
        return { ok: true, status: 'done', verified: true, endUrl, message: `Done — opened the ${c.target} section (the page switched to it).`, steps: route.steps.length }
      }
      return { ok: false, status: 'unverified', verified: false, endUrl, message: `I clicked "${c.label}" for the ${c.target} section but the page doesn't show it anymore — take a look.`, steps: route.steps.length }
    }
    const moved = endUrl && endUrl !== route.startUrl
    const inCtx = !route.endUrl || urlShape(endUrl).startsWith(urlShape(route.endUrl))
    if (moved && inCtx && leafMatchesSection(c.target, c.label, endUrl, { trustLabel: !/guess/.test(c.via || '') })) {
      log(`✓ done — landed on a "${c.target}" page (${endUrl})`)
      return { ok: true, status: 'done', verified: true, endUrl, message: `Done — opened the ${c.target} section (${endUrl}).`, steps: route.steps.length }
    }
    log(`⚠ clicked "${c.label}" for "${c.target}" but landed on ${endUrl || '(unknown)'} — doesn't look like that section.`)
    return { ok: false, status: 'unverified', verified: false, endUrl, message: `I clicked "${c.label}" looking for the ${c.target} section, but the page I ended on (${endUrl || 'unknown'}) doesn't look like it. Take a look — and show me the right one if I got it wrong.`, steps: route.steps.length }
  }
  if (route.endUrl) {
    const norm2 = (u) => (u || '').split('#')[0].split('?')[0].replace(/\/$/, '')
    const shape = (u) => { try { const x = new URL(u); const s = x.pathname.split('/').filter(Boolean); s.pop(); return x.host.replace(/^www\./, '') + '/' + s.join('/') } catch { return u || '' } }
    const moved = endUrl && endUrl !== route.startUrl
    // A PARAMETERIZED replay (subs given) legitimately lands on a different leaf → SHAPE match is right.
    // An un-parameterized replay should reach the SAME page → require an exact match, so a wrong click
    // that lands on a different /wiki/* article is caught, not falsely verified.
    const parameterized = Object.keys(subs).length > 0 || Object.keys(slots).length > 0
    const matches = parameterized ? shape(endUrl) === shape(route.endUrl) : norm2(endUrl) === norm2(route.endUrl)
    if (moved && matches) {
      log(`✓ done — reached ${endUrl} (matches the recorded outcome)`)
      return { ok: true, status: 'done', verified: true, endUrl, message: `Done — I replayed "${route.name}" and reached ${endUrl}.`, steps: route.steps.length }
    }
    log(`⚠ replayed the steps but ended at ${endUrl || '(unknown)'} — expected a page like ${route.endUrl}. May not have worked.`)
    return { ok: false, status: 'unverified', verified: false, endUrl, message: `I replayed the steps for "${route.name}" but the result doesn't match — I ended at ${endUrl || '(unknown)'}, expected something like ${route.endUrl}. Take a look.`, steps: route.steps.length }
  }
  return { ok: true, status: 'done', endUrl, message: `Replayed the route (${route.steps.length} steps).`, steps: route.steps.length }
}
