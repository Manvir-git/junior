// Hands-free voice → task engine bridge.
//
// Manvir's ask: just SAY a task ("find me the best apple watch deal", "plan a trip to manali for
// six", "should I buy the new washing machine or wait") and Junior runs the whole deep-research
// engine in the background and SPEAKS the answer back — no tapping, no chat box.
//
// Flow:
//   1. A voice utterance comes in. We decide: is this a real TASK (multi-step research / buy / plan /
//      decide) or just a normal command/chat? Normal stuff falls straight through to agentLoop.
//   2. If it's a task, we reply immediately with a short spoken ack ("On it — give me a bit"), and
//      kick off runTask() in the background.
//   3. If the engine needs clarification, Junior SPEAKS the question. If Manvir answers (by voice)
//      within 3 minutes, we feed it back in. If he stays silent for 3 minutes, Junior AUTOPILOTS —
//      decides for him from his profile — exactly as he asked.
//   4. When the engine finishes, Junior SPEAKS the verdict (the decisive recommendation).
//
// All speech goes out via deliver(), which already routes to phone TTS / Mac voice.

import http from 'http'
import { deliver } from '../utils/deliver.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const MODEL = MODELS.GEMMA
const AUTOPILOT_AFTER_MS = 3 * 60 * 1000   // 3 min silence → decide for him

// The one task currently waiting on a spoken answer (so the next utterance is treated as the answer,
// not a brand-new task). Single-slot is fine: it's a person talking, one thing at a time.
let pending = null   // { id, goal, questions, timer }
// The most recent recommended pick, so "buy it / add it to cart" acts on it.
let lastPick = null  // { productName }

// "Go ahead and act on the last pick" — fires the action layer (drives to the final pay step, then asks).
const CONFIRM_RE = /\b(buy (it|that|this)|order (it|that|this)|add (it|that|this) to (the )?(cart|bag)|go ahead( and (buy|order|get))?|get (it|that|this)|purchase (it|that|this)|yes,? (buy|order|get) it)\b/i
// Explicit permission to PLACE THE ORDER once Junior is paused at the pay step (commits money).
const APPROVE_RE = /\b(approve|place (the |my )?order|pay (it|now|for it)|yes,? pay|go ahead( and)? pay|confirm (the )?(order|payment)|do it)\b/i
const CANCEL_RE  = /\b(cancel|stop|don'?t (buy|order|pay)|no,? (don'?t|cancel)|abort|never ?mind)\b/i

function callGemma(prompt) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, prompt, stream: false, think: false, keep_alive: '10m', format: 'json' })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { reject(new Error('parse')) } }) })
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')) })
    req.on('error', reject); req.write(body); req.end()
  })
}
function parseJSON(raw, fb) { try { const m = raw.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : fb } catch { return fb } }

// Fast obvious-NO filter so we never spin up the engine for plain commands/chat.
const NOT_TASK_RE = /^(play|pause|stop|skip|next|previous|resume|open|close|quit|kill|launch|lock|screenshot|volume|mute|unmute|turn (on|off)|set (a )?(reminder|alarm|timer)|remind me|what('?s| is) (the )?(time|battery|wifi|ram|weather|date)|hi|hey|hello|thanks|thank you|yes|no|ok(ay)?|good morning|good night)\b/i

// Strong task signals — a verb of "go do deep work" plus an object/decision.
const TASK_HINT_RE = /\b(plan|research|find me|look into|figure out|compare|should i (buy|get|go|book)|best (deal|price|option|place)|book(\s|$)|buy(\s|$)|shop for|itinerary|trip to|deal on|which .* should i|help me (choose|decide|pick))\b/i

// Decide if an utterance is a deep task. Heuristics first (instant), LLM only on the fence.
export async function looksLikeTask(text) {
  const t = (text || '').trim()
  if (t.length < 8) return false
  if (NOT_TASK_RE.test(t)) return false
  if (TASK_HINT_RE.test(t)) return true
  // Ambiguous → one cheap classify call.
  const prompt = `Decide if this is a TASK Manvir wants Junior to go research/plan/buy/decide end-to-end (needs web research and a recommendation), versus a simple command, question, or chat that can be answered directly.

Utterance: "${t}"

A TASK: "plan a trip to manali for six", "find me the best laptop under 80k", "should I buy the new iphone or wait", "research good gyms near me and pick one".
NOT a task: "what's the capital of France", "play some music", "how are you", "what's on my calendar", "summarise my emails".

Output JSON: {"isTask": true/false}`
  try {
    const out = parseJSON(await callGemma(prompt), { isTask: false })
    return !!out.isTask
  } catch { return false }
}

// Speak a concise version of the verdict (voice should be short, not a wall of text).
function spokenVerdict(result) {
  const text = (result.decisions || result.deliverable || '').replace(/[*_`#~]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return 'I finished looking into that — open the Do tab to see what I found.'
  // Take the decisive opening (verdict line + a sentence or two), cap length for speech.
  const sentences = text.split(/(?<=[.!?])\s+/)
  let out = ''
  for (const s of sentences) { if ((out + ' ' + s).length > 420) break; out += (out ? ' ' : '') + s }
  return out || text.slice(0, 420)
}

// Run the engine in the background and speak the outcome. Shared by first-shot and autopilot.
function runAndSpeak(goal, id, opts = {}) {
  import('./taskRunner.js').then(async ({ runTask }) => {
    let result
    try {
      result = await runTask(goal, { id, ...opts })
    } catch (e) {
      await deliver(`I hit a snag working on "${goal}" — ${e.message}.`, { topic: 'task', title: 'Junior' })
      pending = null
      return
    }

    if (result?.needsClarification && result.questions?.length) {
      // Ask out loud, then wait. Silence for 3 min → autopilot.
      const q = result.questions.join(' ')
      await deliver(`Quick thing before I dig in — ${q}`, { topic: 'task-question', title: 'Junior' })
      if (pending?.timer) clearTimeout(pending.timer)
      pending = {
        id, goal, questions: result.questions,
        timer: setTimeout(async () => {
          pending = null
          await deliver(`No worries — I'll decide the best option for you and get on it.`, { topic: 'task', title: 'Junior' })
          runAndSpeak(goal, id, { skipClarify: true })
        }, AUTOPILOT_AFTER_MS),
      }
      return
    }

    pending = null
    if (result?.ok) {
      // Remember the pick so a spoken "buy it" can act on it (action layer stops at payment).
      if (result.recommended) lastPick = { productName: result.recommended }
      await deliver(spokenVerdict(result), { topic: 'task-done', title: 'Junior' })
    } else {
      await deliver(`I couldn't get a solid answer on "${goal}" this time.`, { topic: 'task', title: 'Junior' })
    }
  })
}

// Main entry from the /voice handler. Returns:
//   { handled: true, reply }  → we took it as a task (or as the answer to a pending task);
//                               `reply` is the immediate spoken ack for this call.
//   { handled: false }        → not a task; let agentLoop handle it as before.
export async function handleVoiceUtterance(text) {
  const t = (text || '').trim()
  if (!t) return { handled: false }

  // If an order is paused waiting for permission, this utterance decides it: approve places the
  // order (the only path that commits money), cancel abandons it.
  try {
    const { getPendingPayment } = await import('./actionLayer.js')
    const pendingPay = getPendingPayment()
    if (pendingPay) {
      if (APPROVE_RE.test(t)) {
        import('./actionLayer.js').then(({ approvePayment }) =>
          approvePayment(pendingPay.id).catch(async e => {
            // AUDIT FIX: the spoken ack said "placing the order now" and a failure vanished —
            // the user believed an order existed. Failures must be SAID.
            try { const { deliver } = await import('../utils/deliver.js')
              await deliver(`That order did NOT go through — ${String(e.message).slice(0, 80)}. Want me to retry?`, { topic: 'task-order', title: 'Junior · order' }) } catch {}
          }))
        return { handled: true, reply: `Approved — placing the order now. If your bank asks for an OTP or PIN, that part's yours.` }
      }
      if (CANCEL_RE.test(t)) {
        import('./actionLayer.js').then(({ cancelPayment }) => cancelPayment().catch(() => {}))
        return { handled: true, reply: `Cancelled — I won't place that order.` }
      }
    }
  } catch {}

  // "Buy it / add it to cart" → act on the last recommended pick. The action layer drives to the
  // final pay step and PAUSES for your approval — Junior never pays without your OK.
  if (lastPick && CONFIRM_RE.test(t)) {
    const pick = lastPick.productName
    import('./actionLayer.js').then(({ confirmAndPrepare }) => confirmAndPrepare({ productName: pick }).catch(() => {}))
    return { handled: true, reply: `On it — setting up the order for ${pick}. I'll get to the pay step and check the total with you before anything's charged.` }
  }

  // If a task is waiting on a spoken answer, this utterance IS the answer.
  if (pending) {
    const { id, goal, timer } = pending
    if (timer) clearTimeout(timer)
    pending = null
    runAndSpeak(goal, id, { answers: t })
    return { handled: true, reply: `Got it — working on it now.` }
  }

  if (!(await looksLikeTask(t))) return { handled: false }

  const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  runAndSpeak(t, id, {})
  return { handled: true, reply: `On it — I'll dig into that and tell you what I find.` }
}
