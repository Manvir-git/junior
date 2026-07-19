// claimVerifier.js — Junior checks its OWN answer before speaking (Manvir: "when junior answers,
// make it check if it's true — junior just needs to check if he actually HAS the link").
//
// The idea is attributed-answer verification (à la Google's RARR/attribution work on RAG), but done
// DETERMINISTICALLY: every verifiable claim in the reply must be grounded in this turn's actual tool
// results. No LLM call — a 4B model can't be its own judge reliably, and regex+fs checks are ~1ms,
// so this runs on every reply with no real latency cost.
//
// Checks:
//   1. URLs in the reply       → must literally appear in some tool result this turn (no invented links)
//   2. "sent ✓" claims         → some tool result must actually report a successful send
//   3. Local file paths shown  → must exist on disk
//   4. "verified on screen"    → must come from a tool result, never from the model's own prose
//
// On violation we do NOT silently rewrite facts — we strip/correct the specific false claim and say so.

import fs from 'fs'

const URL_RE = /https?:\/\/[^\s"')\]]+/g

export function verifyReplyClaims(reply, toolResults = []) {
  let r = String(reply || '')
  if (!r.trim()) return { reply: r, corrections: [] }
  const evidence = toolResults.map(t => String(t || '')).join('\n')
  const corrections = []

  // 1. Invented links — a URL in the reply that no tool actually returned.
  for (const url of r.match(URL_RE) || []) {
    const clean = url.replace(/[.,)]+$/, '')
    // our OWN /media capability links are system-generated (built in the reply, not a tool result)
    if (/\/media\/[A-Za-z0-9_-]{16,}/.test(clean)) continue
    if (!evidence.includes(clean)) {
      // tolerate well-known homepage mentions the model may cite conversationally
      if (/^https?:\/\/(www\.)?(google|youtube|wikipedia)\.[a-z]+\/?$/.test(clean)) continue
      corrections.push(`unverified link removed: ${clean.slice(0, 60)}`)
      r = r.replace(url, '[link not verified — I could not confirm this URL from what I actually retrieved]')
    }
  }

  // 2. "Sent" claims — reply says a message went out, but no tool result confirms a send. The first
  // version only fired on "✅…" phrasing, so "I just messaged Bebe Ji" (a FABRICATED send to the wrong
  // person, no tool ever ran) slipped straight through. Any past-tense send verb now needs evidence.
  if (/\b(?:i (?:just )?)?(sent|delivered|messaged|texted|whatsapped|forwarded)\b/i.test(r)) {
    const sendProof = /✅|DRY-RUN|message sent|email sent|sent to|delivered|compose box verified/i.test(evidence)
    if (!sendProof) {
      corrections.push('claimed a send with no send result')
      r = r.replace(/✅\s*/g, '')
        .replace(/\b(i (?:just )?)(sent|messaged|texted|whatsapped|forwarded)\b/gi, '$1tried to send')
        .replace(/\b(has been|was|is)\s+(sent|delivered)\b/gi, 'could not be confirmed as sent')
      r += `\n⚠️ Correction: I can't actually confirm any message went out — no send completed this turn.`
    }
  }

  // 3. File paths presented as existing — check the disk.
  for (const m of r.matchAll(/(?:^|[\s`("'])((?:~|\/Users)\/[\w./ -]+\.\w{1,5})/g)) {
    const p = m[1].replace(/^~/, process.env.HOME || '')
    try { fs.statSync(p) } catch {
      // Only flag when the reply asserts creation/existence of THIS path
      if (new RegExp(`(created|saved|written|wrote|made)[^.]{0,60}${m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(r)) {
        corrections.push(`claimed file missing on disk: ${m[1]}`)
        r += `\n⚠️ Note: I said ${m[1]} was created but I can't find it on disk — that step may not have worked.`
      }
    }
  }

  // 4. "verified on screen" is a TOOL stamp — the model must not award it to itself.
  if (/verified on screen/i.test(r) && !/verified on screen/i.test(evidence)) {
    corrections.push('model self-awarded "verified on screen"')
    r = r.replace(/\s*[—-]?\s*verified on screen[^.]*\.?/gi, '.')
  }

  if (corrections.length) console.log(`[claims] corrected: ${corrections.join(' | ')}`)
  return { reply: r, corrections }
}
