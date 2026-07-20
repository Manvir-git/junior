// helpRouter — routes a spoken/typed reply to a WAITING "Junior is stuck" help request.
//
// Manvir's design: after Junior asks for help it keeps the mic open in a FOCUSED frame — only a reply
// that's actually a hint for THIS stuck problem is consumed; unrelated speech / background chatter
// falls through to normal handling (so a mishear doesn't get acted on as a fake hint). "Let me see
// where you're stuck" shares the live screen instead. Junior keeps its help card up the whole time.
//
// The voice/chat routers call tryConsumeHelpUtterance(text) BEFORE handing an utterance to agentLoop;
// if it returns true the utterance was a hint/show for the open help and must NOT run as a command.

import { MODELS, OLLAMA_URL } from '../constants.js'
import http from 'http'

let pending = null   // { cardId, goal, situation, openedAt }

export function openHelpWindow({ cardId, goal, situation }) {
  pending = { cardId, goal, situation, openedAt: Date.now() }
}
export function closeHelpWindow(cardId) { if (!pending || !cardId || pending.cardId === cardId) pending = null }
export function helpPending() { return pending }

function gemmaJSON(prompt) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m', format: 'json', options: { temperature: 0, num_predict: 60 } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(9000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
}

// Is this utterance a hint for the open stuck task? Deterministic "show me" first; then a gemma gate so
// unrelated speech / background noise is IGNORED (falls through to normal handling), per Manvir.
async function classify(text) {
  if (!pending) return { kind: null }
  const t = String(text || '').trim()
  if (!t || t.length < 2) return { kind: null }
  // "Let me see where you're stuck" — recognise MANY natural phrasings → share the live screen.
  const SHOW = /\b(show me|show (me )?(the |your )?screen|let me (see|look|watch|control|drive|take (it|over|control))|lemme (see|control|drive)|where (are|r) (you|u)( at)?|where (you'?re|u ?r|ur) stuck|share (your |the )?screen|share it|screen ?shot|see (the |your )?screen|open (the )?controls?|control panel|control screen|put it on (my )?(phone|screen)|mirror( it)?|cast( it)?|i (wanna|want to|wanna) (see|control|drive)|gimme the screen|screen please|can i (see|control|drive)|take (control|over)|i'?ll (do it|take it|handle))\b/i
  if (SHOW.test(t)) return { kind: 'show' }
  // Obvious other-intent commands are never hints — let them run normally.
  if (/\b(play|pause|next song|volume|weather|time|timer|remind|call|text|message|open (the )?\w+ app)\b/i.test(t)) return { kind: null }
  try {
    const raw = await gemmaJSON(`Junior is stuck doing a task and asked for help.\nTASK: "${pending.goal}"\nSTUCK: ${pending.situation}\nThe user just said: "${t}"\nIs that a HINT/instruction telling Junior what to try next FOR THIS TASK (not an unrelated command, not background chatter)? Reply JSON only: {"hint": true or false}`)
    if (/"hint"\s*:\s*true/i.test(raw)) return { kind: 'hint', text: t }
  } catch {}
  return { kind: null }
}

// Called from the voice/chat routers before agentLoop. true → consumed (a hint or a "show me"), skip agentLoop.
export async function tryConsumeHelpUtterance(text) {
  if (!pending) return false
  const c = await classify(text)
  if (c.kind === 'hint') {
    try { const { resolveApproval } = await import('./liveTask.js'); resolveApproval(pending.cardId, 'hint', c.text) } catch {}
    pending = null
    return true
  }
  if (c.kind === 'show') {
    // Share the live screen so Manvir can SEE where Junior is stuck — open Control on the phone (or
    // notify + auto-open if locked). Keep the help window OPEN so he can still hint after looking.
    try { const { startScreenShare } = await import('../tools/screen/screenShare.js'); await startScreenShare({}) } catch {}
    try { const { sendToPhone } = await import('../api/server.js'); sendToPhone?.('task', { kind: 'takeover' }) } catch {}
    try { const { sendApnsPush, isApnsConfigured } = await import('../tools/apnsPush.js'); if (isApnsConfigured()) await sendApnsPush({ title: 'Junior shared the screen', body: 'Tap to see where it’s stuck', wake: true, data: { open: 'control' } }) } catch {}
    try { const { speak } = await import('../tools/tts.js'); await speak("Here — I put the screen on your phone so you can see where I am.", { force: true }) } catch {}
    return true
  }
  return false
}
