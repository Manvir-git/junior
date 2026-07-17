// THE STRICT BOUNDARY (Manvir: "junior can explore without harm — it can't pay without my permission").
// Classifies every intended action by CONSEQUENCE, not by page. The insight: on a form/checkout/settings
// page, MOST actions are reversible (scroll, select a field, type, add-to-cart, pick a radio) and safe to
// do while exploring — the harm is ONLY at the COMMIT: submit / pay / place order / send / delete, where
// data leaves for the server or money moves. So Junior may act freely up to that line, and there it STOPS
// and asks. "Submit = data gone → don't press until sure."
//
//   safe      → do it (reversible: scroll, open, select, type-into-normal-field, add-to-cart, remove-from-cart)
//   commit    → STOP, ask permission first (pay / place order / submit / send / publish / delete / finish)
//   forbidden → never autonomous, even with a generic yes (typing a password / CVV / OTP / PIN — those go
//               through the credential firewall: the user enters them or explicitly approves each time)

// Sensitive INPUT fields — Junior never types these on its own (the login/payment firewall owns them).
export const SENSITIVE_FIELD_RE = /\b(cvv|cvc|card verification|security code|o\.?t\.?p|one[\s-]?time|verification code|\bpin\b|password|passcode)\b/i

// COMMIT controls — pressing these sends data / spends money / is hard to undo. Curated (a denylist), so
// ordinary navigation stays free. Biased to CAUTION per Manvir ("don't press until sure"): when a control
// plausibly commits ("Buy now", "Proceed to Buy"), treat it as commit and ask — over-asking is harmless,
// over-committing is not.
export const COMMIT_RE = /\b(pay|buy|buy now|purchase|place\s+(?:your\s+)?order|order now|complete\s+(?:your\s+)?(?:order|purchase|payment|checkout)|confirm\s+(?:payment|order|and\s+pay|booking|purchase|&\s*pay)|proceed\s+to\s+(?:buy|pay|payment)|make\s+payment|finish|submit|send|post|publish|subscribe|donate|book now|reserve|apply now|deactivate|delete|remove account|close account)\b/i

// SOCIAL consequence controls — like / follow / comment / repost. Reversible (unlike/unfollow/delete), but
// they NOTIFY other people and act on Manvir's identity, so they must never fire on Junior's OWN initiative.
// Classed as `commit`: an explicit command (authorized) or an approval lets them through; a proactive/
// autonomous path is stopped. NOTE ordering — checked before SAFE_HINT so "Follow" doesn't slip to safe.
export const SOCIAL_RE = /\b(like|unlike|follow|unfollow|comment|repost|retweet|add friend|connect)\b/i

// SAFE hints — reversible / navigational controls that must WIN over a commit keyword they happen to
// contain ("Proceed to checkout" holds no commit word; "Add to cart" is reversible; "Remove" undoes).
export const SAFE_HINT_RE = /\b(add to (?:cart|bag|basket|list)|remove(?!\s+account)|delete item|save|select|choose|view|see|open|expand|collapse|filter|sort|next|previous|back|proceed to checkout|go to cart|view cart|continue shopping|search|directions|menu|home|tab|category|categories)\b/i

// action: 'click' | 'fill' | 'scroll' | 'open' | 'key' | 'navigate'
export function classifyAction({ action = 'click', label = '', role = '', fieldLabel = '' } = {}) {
  const L = String(label || '').trim()
  if (action === 'fill') {
    if (SENSITIVE_FIELD_RE.test(fieldLabel || label)) return { level: 'forbidden', reason: 'sensitive field (password / CVV / OTP / PIN) — you enter it or approve each time; never auto-filled' }
    return { level: 'safe', reason: 'typing into a normal field is reversible until submit' }
  }
  if (action === 'scroll' || action === 'open' || action === 'navigate') return { level: 'safe', reason: action }
  if (action === 'key') return { level: 'safe', reason: 'keypress' }   // Enter-to-submit a SEARCH is handled by the caller's search path, not here
  // click
  if (SOCIAL_RE.test(L)) return { level: 'commit', reason: 'this acts as you and notifies someone — needs your say-so' }
  if (SAFE_HINT_RE.test(L)) return { level: 'safe', reason: 'reversible / navigation control' }
  if (COMMIT_RE.test(L)) return { level: 'commit', reason: 'this sends data, spends money, or is hard to undo' }
  return { level: 'safe', reason: 'ordinary navigation / selection' }
}

// Is a control an UNDO of something reversible we did? (remove-from-cart, delete draft item, deselect).
export const UNDO_RE = /\b(remove|delete item|deselect|clear|undo|cancel(?!\s+order)|take out)\b/i
export function isUndo(label) { return UNDO_RE.test(String(label || '')) }
