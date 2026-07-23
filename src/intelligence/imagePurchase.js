// Image → purchase: "here's a photo, I want to buy this / a skin for this".
//
// Flow (Manvir's spec, 2026-07-12): photo + purchase caption → vision identifies the EXACT
// product (brand, model, color — "MacBook Air M2 13-inch, midnight") → purchase research starts
// with that identity baked into the goal → Junior's smart follow-ups (printed or plain? budget?)
// arrive in chat → his next chat message binds as the answers → the full brief lands in chat.
//
// The clarify→answer handshake lives in a pending file with a HARD escape hatch (draft-loop-trap
// lesson: a pending state that swallows every next message must always yield to a new command).

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const PENDING = join(homedir(), '.junior', 'purchase_clarify_pending.json')
const PENDING_TTL_H = 3

// Purchase intent in an image caption: buy verbs, or accessory-for-this phrasing.
export function isImagePurchase(text) {
  const t = String(text || '')
  return /\b(buy|purchase|order|shop|kharid\w*|lena hai)\b/i.test(t)
    || /\b(skin|case|cover|stand|strap|band|accessor\w+|something)\b.*\b(for (this|it|my))\b/i.test(t)
}

// Vision prompt for precise product identification (fed to the CLI/vision tier).
export function identifyPrompt(imagePath, userText) {
  return `Read the image file at ${imagePath}. The user says: "${userText}".
Identify the product in the photo as PRECISELY as possible. Output STRICT JSON only, nothing else:
{"product":"full precise name e.g. 'Apple MacBook Air M2 13-inch'","brand":"...","model":"...","color":"color/finish as seen","category":"laptop|phone|watch|tv|appliance|bike|other","confidence":"high|medium|low"}
If you cannot tell the exact model, give your best specific guess and set confidence accordingly.`
}

export function parseIdentity(raw) {
  try {
    const m = String(raw || '').match(/\{[\s\S]*\}/)
    if (!m) return null
    const j = JSON.parse(m[0])
    return j && j.product ? j : null
  } catch { return null }
}

// Compose the research goal from the caption + what vision saw.
export function buildGoal(userText, ident) {
  if (!ident?.product) return userText
  const color = ident.color && !/unknown|n\/a/i.test(ident.color) ? `, ${ident.color}` : ''
  return `${userText} — the item in the photo is a ${ident.product}${color}`
}

// ── Pending clarify state (chat answer binding) ───────────────────────────────
export function setPending({ taskId, goal, product, questions }) {
  try { fs.writeFileSync(PENDING, JSON.stringify({ taskId, goal, product, questions, ts: Date.now() })) } catch {}
}
export function getPending() {
  try {
    const p = JSON.parse(fs.readFileSync(PENDING, 'utf8'))
    if (Date.now() - p.ts > PENDING_TTL_H * 3600e3) { clearPending(); return null }
    return p
  } catch { return null }
}
export function clearPending() { try { fs.unlinkSync(PENDING) } catch {} }

// Escape hatch: a pending question must NEVER swallow a new command. Commands start with verbs /
// question words; answers are short noun-ish fragments ("printed one, matte black, under 2000").
const NEW_COMMAND_RE = /^(play|open|stop|pause|resume|skip|next|search|find|show|send|call|message|text|what|who|when|where|why|how|weather|news|remind|set|turn|switch|check|read|tell|order|book|hey|ok junior|junior)\b/i
export function looksLikeAnswer(msg) {
  const m = String(msg || '').trim()
  return m.length > 0 && m.length < 220 && !NEW_COMMAND_RE.test(m)
}

// ── Orchestration ─────────────────────────────────────────────────────────────
// Start research in the background; questions (if any) get delivered to chat; the final brief
// gets delivered to chat. `product` is the vision identity (for message wording).
export async function startImagePurchase({ goal, product }) {
  const { runTask } = await import('../agent/taskRunner.js')
  const { deliver } = await import('../utils/deliver.js')
  const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  ;(async () => {
    try {
      const r = await runTask(goal, { id })
      if (r.needsClarification && r.questions?.length) {
        setPending({ taskId: id, goal, product, questions: r.questions })
        await deliver(
          `About the ${product}: ${r.questions.join(' ')} (just reply here)`,
          { topic: 'task purchase', title: 'Junior · shopping' })
      } else if (r.ok && r.deliverable) {
        await deliver(r.deliverable, { topic: 'task purchase', title: 'Junior · shopping' })
      }
    } catch (e) { console.warn('[imagePurchase] task error:', e.message) }
  })()
  return id
}

// Bind the user's chat reply as the clarification answers → finish the research → deliver brief.
// Returns an ack string when it bound, null when the message should flow on as a normal command.
export async function maybeBindAnswer(msg) {
  const p = getPending()
  if (!p || !looksLikeAnswer(msg)) return null
  // ARBITER (fixes the hijack: a stale purchase-clarify swallowing an unrelated command — "ignore Amrit's
  // chat on WhatsApp" got bound to a Baby-G research). The brittle NEW_COMMAND_RE misses most phrasings, so
  // ask the semantic router: if this is a DISTINCT actionable command (a different capability, confidently),
  // RELEASE the pending and let it route normally. A genuine clarification (a fragment / vague) stays bound.
  try {
    const words = msg.trim().split(/\s+/).length
    // Cheap fallback (used when the router is unavailable/times out): a real clarification is a SHORT spec/
    // budget fragment ("for gaming", "under 5000"). An obvious instruction/command — strong markers, or a
    // long sentence — is NOT a purchase answer.
    const CHEAP_UNRELATED = /\b(whatsapp|instagram|won'?t look|don'?t look|do not look|stop looking|ignore .*\bchat\b|from now on|no longer|remind me|show me|pull up|open \w|turn (on|off)|call \w|text \w|message \w|play \w)\b/i.test(msg) || words > 8
    let r = null
    try { const { classifyIntent } = await import('../agent/intentRouter.js'); r = await classifyIntent(msg) } catch {}
    let release = false
    if (r && r.capability && r.capability !== 'error') {
      const DISTINCT = new Set(['ott_play', 'music_play', 'media_control', 'in_page_action', 'screen_read', 'screen_control', 'device_control', 'device_query', 'reminder_set', 'calendar_query', 'email', 'message_send', 'web_display', 'web_action', 'people_query', 'memory_recall', 'health_query', 'money_query', 'habit_capture', 'news', 'reasoning_advice'])
      const longInstruction = r.capability === 'general_chat' && CHEAP_UNRELATED
      release = (r.confidence ?? 0) >= 0.6 && (DISTINCT.has(r.capability) || longInstruction)
    } else {
      release = CHEAP_UNRELATED   // router down → obvious-instruction heuristic
    }
    if (release) {
      clearPending()
      console.log(`[imagePurchase] released pending — "${msg.slice(0, 40)}" is a distinct command (${r?.capability || 'heuristic'}), not a purchase answer`)
      return null
    }
  } catch {}
  clearPending()
  const { runTask } = await import('../agent/taskRunner.js')
  const { deliver } = await import('../utils/deliver.js')
  ;(async () => {
    try {
      const r = await runTask(p.goal, { id: p.taskId, answers: msg })
      if (r.ok && r.deliverable) await deliver(r.deliverable, { topic: 'task purchase', title: 'Junior · shopping' })
      else await deliver(`Couldn't finish the ${p.product} research — ${r.error || 'something broke'}. Say it again and I'll retry.`, { topic: 'task purchase', title: 'Junior · shopping' })
    } catch (e) { console.warn('[imagePurchase] bind error:', e.message) }
  })()
  return `Got it — researching the ${p.product} with that in mind. Brief coming up.`
}
