// executionRouter — decide HOW to run a web/desktop task. The method choice is the biggest reliability
// lever for normal sites, and the right unit is PER STEP / PER STATE, not per site.
//
// ── TWO LEVELS OF DECISION ────────────────────────────────────────────────────────────────────────
// 1. STACK (chosen once, when a task starts — you can't swap browsers mid-page):
//    • BACKEND = headless Playwright (DOM). Fastest, invisible, runs while he's away. The DEFAULT.
//    • SCREEN  = real cursor on his real Chrome / native apps (AX + vision). Anti-bot-proof, real
//                session; the only stack that reaches native apps, DRM players, and hard-blockers.
//    chooseMode() picks the DEFAULT stack from what the task inherently needs — NOT from a per-site
//    label. (A site isn't uniformly hostile; pinning a whole site to one stack is the wrong unit.)
//
// 2. METHOD (chosen PER STEP, from the CURRENT state — this is where reliability lives):
//    • DOM  (backend)  — element is in the DOM & clickable → target it directly. ms.
//    • AX   (screen)   — accessibility element with exact coordinates. ms.
//    • VISION (either) — ONLY when DOM/AX is too thin for THIS step (canvas, image-only, captcha) or to
//                        IDENTIFY which element (then AX gives the pixels). Seconds — never the default.
//    This ladder already lives inside the engines (ground.js: DOM→Set-of-Mark vision; computerUse.js:
//    AX→vision; macControl.smartClick: vision↔AX cross-check). A HARD state (captcha / stripped / DRM)
//    escalates the whole task to SCREEN — decided from the state at that moment (isBlockedOrStripped),
//    re-evaluated every run, never cached against the site.

import { isMacActive } from '../../observer/presence.js'

// Does the CURRENT page/state look like a bot-block / stripped / challenge the headless stack can't pass?
// This is the per-state escalation trigger (headless → real screen). State-driven, not site-cached.
const BLOCK_RE = /(access denied|are you a (robot|human)|verify you are (a )?human|unusual traffic|enable javascript to continue|checking your browser|cloudflare|captcha|px-captcha|please verify|request unsuccessful|bot detection|forbidden|not a robot)/i
export function isBlockedOrStripped(bodyTextOrLen, elementCount) {
  const txt = typeof bodyTextOrLen === 'string' ? bodyTextOrLen : ''
  if (BLOCK_RE.test(txt)) return true
  const len = typeof bodyTextOrLen === 'number' ? bodyTextOrLen : txt.length
  if (typeof elementCount === 'number' && elementCount <= 2 && len < 200) return true   // near-empty page
  return false
}

const WEB_HINT = /\b(book|order|buy|search (for|the web|google|youtube)|browse|website|\.com\b|\.in\b|amazon|flipkart|zomato|swiggy|uber|ola|netflix|hotstar|leetcode|github|gmail|maps|wikipedia|reddit|track|price of)\b/i
const NATIVE_HINT = /\b(instagram|whatsapp|imessage|messages app|notes app|finder|facetime|photos app|calendar app|reminders|system settings|xcode|terminal|spotlight|desktop|native app|this app|the app (in front|open))\b/i
const WATCH_HINT = /\b(on (my )?screen|show me|let me watch|watch you|on my mac\b)\b/i
const NEEDS_SCREEN_CAP = /\b(captcha|screenshot|what('?s| is) on|read (my )?screen|this image|the image on|what i('?m| am) (looking at|seeing))\b/i
// Tasks that inherently need the REAL logged-in Chrome (DRM playback, logged-in socials) — a task-level
// property, not a "this site is always hostile" cache.
const NEEDS_REAL_SESSION = /\b(hotstar|jiohotstar|netflix|prime ?video|primevideo|sonyliv|zee5|jiocinema|disney)\b/i

// Returns { mode:'backend'|'screen', grounding:'dom'|'ax', reason, atMac, wantsWatch } — the DEFAULT
// stack for a task. The engine still escalates per-state at run time (isBlockedOrStripped).
export function chooseMode(goal, { siteUrl = null, forceScreen = false, forceBackend = false } = {}) {
  const g = String(goal || '')
  const atMac = isMacActive()
  const wantsWatch = WATCH_HINT.test(g)
  const screen = (reason) => ({ mode: 'screen', grounding: 'ax', reason, atMac, wantsWatch })
  const backend = (reason) => ({ mode: 'backend', grounding: 'dom', reason, atMac, wantsWatch })

  if (forceScreen) return screen('forced')
  if (forceBackend) return backend('forced')
  // LOGIN / CHECKOUT / PAYMENT → always the VISIBLE real browser: you should SEE Junior sign into your
  // accounts or reach a pay screen, and it uses your real session (so login is often already done). This
  // is a HINT fast-path; the robust catch-all is state-based (an auth-wall / pay page detected mid-run
  // escalates to the real browser regardless of how the command was phrased).
  if (/\b(log ?in|sign ?in|sign ?up|log ?into|check ?out|place (?:the )?order|\bpay\b|payment|enter (?:my )?(?:card|cvv|password)|billing|proceed to (?:buy|pay|checkout))\b/i.test(g)) return screen('login/checkout — on your real browser so you see it')
  if (NATIVE_HINT.test(g)) return screen('native app')
  if (wantsWatch) return screen('you asked to watch')
  if (NEEDS_SCREEN_CAP.test(g)) return screen('needs the actual screen (vision/captcha)')
  if (NEEDS_REAL_SESSION.test(g) || (siteUrl && NEEDS_REAL_SESSION.test(siteUrl))) return screen('needs your real signed-in session (DRM/logged-in)')
  if (WEB_HINT.test(g)) return backend('web task — headless for speed (escalates per-state if a step is blocked)')
  return atMac ? screen("you're at the Mac") : backend("you're away — headless")
}
