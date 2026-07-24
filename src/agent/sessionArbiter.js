// sessionArbiter.js — the ONE decision every stateful session gate consults before it swallows a message.
//
// THE UNIVERSAL FIX (Manvir: "dont patch things - actually fix em universally"). Junior had ~40 racing
// front-door gates; a stateful one (shop, purchase-clarify, credential, ride…) would greedily grab the
// NEXT message as its own — so "what's the weather in delhi" got answered inside a stale shopping session,
// and a misheard "call baby g" swallowed "ignore Amit's chat on WhatsApp" as a product answer. Each gate
// had its OWN brittle verb-regex escape hatch that missed most phrasings differently.
//
// Instead of a regex patch per gate, ONE mechanism: ask the semantic intent router (constrained pick from
// the 25-capability menu, proven accurate) "what is this message REALLY about?". If it's a distinct intent
// the session doesn't own, RELEASE it — let it flow to the normal router. Only genuine continuations of the
// session stay bound. Fixing the class, not the instances.

import { classifyIntent } from './intentRouter.js'

// Router-down cheap fallback: obvious new-command markers, or a long instruction sentence. Only consulted
// when the semantic router is unavailable/times out — the router is the real decision.
const CHEAP_UNRELATED = /\b(whatsapp|instagram|won'?t look|don'?t look|do not look|stop looking|ignore .*\bchat\b|from now on|no longer|remind me|show me|pull up|open \w|turn (on|off)|call \w|text \w|message \w|play \w|weather|news|what'?s (?:the|my|on))\b/i

// Decide whether an active session should RELEASE this message (let it route normally) or keep it.
//   keep         — capability ids that ARE this session's own continuation (e.g. ['shop'] for a shop loop).
//   minConfidence — how sure the router must be that it's a distinct intent before we release (default 0.6).
// Returns { release, capability, confidence, reason }.
export async function shouldReleaseSession(message, { keep = [], minConfidence = 0.6 } = {}) {
  const msg = String(message || '').trim()
  if (!msg) return { release: false, capability: null, confidence: 0, reason: 'empty' }
  const keepSet = new Set(keep)

  let r = null
  try { r = await classifyIntent(msg) } catch {}

  if (r && r.capability && r.capability !== 'error') {
    const conf = r.confidence ?? 0
    const isContinuation = keepSet.has(r.capability)
    let release = false
    let reason = 'continuation'
    if (!isContinuation) {
      if (r.capability === 'general_chat') {
        // Chit-chat is ambiguous — a vague "hmm ok" might be a session aside. Only release general_chat
        // when the cheap markers show it's clearly an instruction ("ignore amit's chat", "from now on…").
        release = CHEAP_UNRELATED.test(msg) && conf >= 0.5
        reason = release ? 'general_chat + instruction-marker' : 'general_chat, no marker'
      } else {
        release = conf >= minConfidence
        reason = release ? `distinct:${r.capability}@${conf}` : `distinct but low-conf:${r.capability}@${conf}`
      }
    }
    return { release, capability: r.capability, confidence: conf, reason }
  }

  // Router unavailable → cheap heuristic: obvious instruction markers or a long sentence.
  const words = msg.split(/\s+/).length
  const release = CHEAP_UNRELATED.test(msg) || words > 8
  return { release, capability: 'heuristic', confidence: 0, reason: release ? 'router-down: marker/long' : 'router-down: looks like an answer' }
}
