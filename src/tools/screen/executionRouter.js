// executionRouter — the brain that decides HOW to run a "do X" task, for max speed.
//
// Manvir's rule: use the fastest engine that fits.
//   • BACKEND (headless Playwright) — web tasks he doesn't need to watch. Fastest, invisible.
//     Runs even when he's away. Escalates to SCREEN only if it hits a captcha/vision wall.
//   • SCREEN (mac_control, real cursor) — native apps, or web tasks he wants to WATCH, or when a
//     rail must touch a native app. Works whether he's at the Mac or away (it's his Mac); the only
//     difference is whether he sees it.
//
// Vision is NOT a mode — it's a within-engine fallback used ONLY when the fast path (AX tree / DOM)
// is too thin to act. Perceiving via accessibility/DOM is milliseconds; a vision call is seconds,
// so we avoid it unless forced (canvas UIs, image-only screens, captchas).

import { isMacActive } from '../../observer/presence.js'

const WEB_HINT = /\b(book|order|buy|search (for|the web|google|youtube)|browse|website|\.com\b|\.in\b|amazon|flipkart|zomato|swiggy|uber|ola|netflix|hotstar|leetcode|github|gmail|maps|wikipedia|reddit|track|price of)\b/i
const NATIVE_HINT = /\b(instagram|whatsapp|imessage|messages app|notes app|finder|facetime|photos app|calendar app|reminders|system settings|xcode|terminal|spotlight|desktop|native app|this app|the app (in front|open))\b/i
const WATCH_HINT = /\b(on (my )?screen|show me|let me watch|watch you|on my mac\b)\b/i
const NEEDS_SCREEN_CAP = /\b(captcha|screenshot|what('?s| is) on|read (my )?screen|this image|the image on|what i('?m| am) (looking at|seeing))\b/i

// Returns { mode: 'backend'|'screen', reason, atMac, wantsWatch }.
export function chooseMode(goal, { forceScreen = false, forceBackend = false } = {}) {
  const g = String(goal || '')
  const atMac = isMacActive()
  const wantsWatch = WATCH_HINT.test(g)
  if (forceScreen) return { mode: 'screen', reason: 'forced', atMac, wantsWatch }
  if (forceBackend) return { mode: 'backend', reason: 'forced', atMac, wantsWatch }

  // Native app or an explicit "watch me" → real screen (the only engine that reaches native UIs).
  if (NATIVE_HINT.test(g)) return { mode: 'screen', reason: 'native app', atMac, wantsWatch }
  if (wantsWatch) return { mode: 'screen', reason: 'you asked to watch', atMac, wantsWatch }
  if (NEEDS_SCREEN_CAP.test(g)) return { mode: 'screen', reason: 'needs the actual screen (vision/captcha)', atMac, wantsWatch }

  // Pure web task he doesn't need to see → headless backend (fastest, works away).
  if (WEB_HINT.test(g)) return { mode: 'backend', reason: 'web task — running headless for speed', atMac, wantsWatch }

  // Ambiguous: if he's actively at the Mac, do it on-screen (he'll see it and it covers native);
  // if he's away, prefer backend (headless, faster) and let it escalate to screen if it must.
  return atMac
    ? { mode: 'screen', reason: 'you\'re at the Mac', atMac, wantsWatch }
    : { mode: 'backend', reason: 'you\'re away — running headless', atMac, wantsWatch }
}
