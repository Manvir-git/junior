// SCORE / VALUE-BAR stage of the proactive pipeline.
//
// Enforces in CODE what a prompt can't reliably hold on a small model: NO bare observations, NO
// valueless nags. Manvir's rule (2026-07-01): every proactive message must carry NEW INFO or an
// ACTION Junior is taking/offering — never "you should take a break / stretch / rest". A smart guide
// acts or informs; it never narrates a problem he already feels and hands him a chore.
//
// Two jobs:
//  1. themeOf()  — classify a message's theme (generalizes the old wellbeing-only fatigue to ALL
//                  themes, so the one anti-fixation ledger covers everything).
//  2. substance()/passesValueBar() — judge whether a message actually HELPS, so low-value ones die
//                  before they ever reach him.

const THEMES = {
  hydration: /\b(hydrat|dehydrat|water|thirst|a glass|a sip)\b/i,
  wellbeing: /\b(hrv|recover(y|ed|ing)?|rest(ed|ing)?|\bbreak\b|fatigue|burn ?out|overwork|overload|downtime|wind ?down|strain|screaming|fumes|stretch|movement|steps)\b/i,
  sleep:     /\b(sleep|bed ?time|\bnap\b|slept|rest tonight)\b/i,
  social:    /\b(repl(y|ied)|messaged?|texted?|ping(ed)?|follow ?up|owes? you|get back to|drafted a reply)\b/i,
  deal:      /(deal|discount|₹|rs\.?\s?\d|\bsale\b|price drop|dropped to|cheaper|\boffer\b)/i,
  world:     /\b(news|announced|released|launched|report(ed)?|market|stock|election|govern|policy|budget)\b/i,
  work:      /\b(project|deploy|commit|goal|deadline|30 ?lpa|interview|\bjob\b|resume|junior)\b/i,
}

export function themeOf(message) {
  const m = String(message || '')
  for (const [name, re] of Object.entries(THEMES)) if (re.test(m)) return name
  return 'other'
}

// Junior is DOING or OFFERING something (not just telling HIM to do a chore). Widened 2026-07-12:
// the old list missed common offer phrasings — "I pulled the key points… want the rundown?" and
// "Found an issue I'm working on" are Junior WORKING, and the bar was eating them ("the assistant
// sleeps all day"). Leading-verb clause starts (Found/Pulled/Drafted…) count as action too.
const ACTION_RE = /\b(i(?:'ve| have| ?'?ll| am)?\s*(drafted|found|ordered|booked|set up|scheduled|prepared|pulled( up)?|lined up|dug up|checked|queued|got a|have a)|i pulled|i'?m working on|working on:|want me to|want (the|a) (rundown|summary|details?|breakdown|list)|shall i|should i|i can (get|order|draft|book|find|set|pull|check|handle|sort|grab)|here'?s (what|the|how)|say (send it|the word)|i(?:'ve| have) (a|the) (draft|reply|order|option))\b|(?:^|[.!?—]\s*)(found|pulled|drafted|queued|checked|prepared|lined up)\b/i
// Concrete substance — numbers / currency / % / url / time / comparison / novelty markers = real info.
const DATA_RE = /(₹|rs\.?\s?\d|\$\d|\d+\s?%|https?:\/\/|\b\d{1,2}:\d{2}\b|\b\d+\s?(mins?|hours?|hrs?|days?|km|kg|lpa)\b|\bversus\b|\bvs\.?\b|\bcheaper\b|\bannounced\b|\breleased\b|\bdropped\b|\bturns out\b)/i
// The valueless-nag pattern: an imperative/advice aimed at HIM with no action from Junior.
const BARE_NAG_RE = /\b(take a (break|breather|walk|moment|min|rest)|stretch|step away|go for a walk|get (some )?(rest|sleep|air|fresh air)|you should|you (really )?need to|try to|you might want to|consider (taking|a)|make sure (to|you)|don'?t forget|remember to)\b/i

// Score a message's substance 0..1 with the reasons, so callers can log WHY something was dropped.
export function substance(message) {
  const m = String(message || '')
  const hasAction = ACTION_RE.test(m)
  const hasData   = DATA_RE.test(m)
  const isBareNag = BARE_NAG_RE.test(m)
  let score = 0
  if (hasAction) score += 0.6
  if (hasData)   score += 0.4
  // A chore aimed at him with NO action from Junior is valueless — incidental numbers don't redeem it
  // ("you've worked 3 hours, take a break" is still a nag). Only Junior actually DOING something does.
  if (isBareNag && !hasAction) score = 0
  return { score: Math.min(1, score), hasAction, hasData, isBareNag }
}

// THE VALUE BAR. true = has real substance (info or action) → worth saying. false = bare/low-value.
export function passesValueBar(message) {
  return substance(message).score > 0
}
