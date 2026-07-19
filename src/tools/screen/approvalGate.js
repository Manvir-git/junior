// approvalGate — permission for sensitive actions (password / OTP / CVV / captcha) during an
// autonomous task. Junior CAN do them (Manvir's rule) but only with his go-ahead: it pushes a
// request to the phone (with Approve/Deny action buttons once the phone registers the category)
// and PAUSES until he responds — via a notification button, the /screen/approve endpoint, or a
// chat "approve"/"deny" reply. Nothing sensitive happens without that yes.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const PENDING = join(homedir(), '.junior', 'screen_approvals.json')
const load = () => { try { return JSON.parse(fs.readFileSync(PENDING, 'utf8')) } catch { return {} } }
const save = (o) => { try { fs.writeFileSync(PENDING, JSON.stringify(o)) } catch {} }

function newId() { return `apr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` }
function defaultTitle(kind) {
  return ({ password: 'Sign-in needs your OK', otp: 'One-time code needed', card: 'Payment needs your OK',
            pay: 'Payment needs your OK', order: 'Order needs your OK', captcha: 'Captcha — needs you',
            commit: 'Action needs your OK', choice: 'Junior needs you to pick' })[kind] || 'Junior needs your OK'
}
// Plain-language definitions per kind — the Decisions Center renders these so a user who knows
// NOTHING about Junior's internals still understands: what this is, what Junior will do on
// approve, and why it needs a human. Callers can override any field via `explain`.
const KIND_EXPLAIN = {
  password: { what: 'A website is asking Junior to sign in for you.',
              why:  'Passwords are yours — Junior never enters one without your OK.',
              impact: 'Approve: Junior signs in and continues the task. Deny: the task stops, nothing is entered.' },
  otp:      { what: 'A one-time code arrived to verify a sign-in Junior is doing for you.',
              why:  'Codes prove it\'s really you — so you confirm before Junior uses one.',
              impact: 'Approve: Junior enters the code and continues. Deny: the sign-in is abandoned.' },
  card:     { what: 'A payment step needs your card\'s security code (CVV).',
              why:  'Junior never stores or reuses your CVV — you provide it fresh, every time.',
              impact: 'Approve with the code: payment goes through. Deny: nothing is charged.' },
  pay:      { what: 'Junior is about to make a payment on your behalf.',
              why:  'Money never moves without your explicit yes.',
              impact: 'Approve: the payment is made. Deny: nothing is charged, the cart stays as-is.' },
  order:    { what: 'An order is ready to be placed.',
              why:  'Junior fills everything but never buys without your OK.',
              impact: 'Approve: the order is placed. Deny: nothing is ordered, the cart is kept.' },
  captcha:  { what: 'A website is showing a "prove you\'re human" test Junior can\'t (and shouldn\'t) pass alone.',
              why:  'Captchas are meant for you — Junior won\'t fake being you.',
              impact: 'Solve it and the task continues; ignore it and the task waits, then stops.' },
  commit:   { what: 'Junior reached a step that changes something for real (post, send, submit).',
              why:  'Anything that can\'t be undone gets your look first.',
              impact: 'Approve: the action happens. Deny: it\'s skipped, everything before is kept.' },
  choice:   { what: 'Junior hit a fork and both paths are reasonable.',
              why:  'This is a taste call, not a technical one — it\'s yours.',
              impact: 'Pick one and the task continues down that path.' },
  ask:      { what: 'Junior needs one piece of information to keep going.',
              why:  'Only you know this.',
              impact: 'Answer and the task continues; leave it and the task waits.' },
  action:   { what: 'Junior wants to take an action that touches your stuff.',
              why:  'It affects your accounts or data, so it asks first.',
              impact: 'Approve: it happens. Deny: it doesn\'t — nothing else changes.' },
}
// Update-in-place: an already-registered approval's decision (set by the endpoint / voice / chat).
// Lets the queue be answered later without the calling engine losing the record.

// Ask permission and WAIT (default 90s). Returns { approved, value }.
//   kind: 'password' | 'otp' | 'card' | 'captcha' | 'action'
//   prompt: the human question. value: a value to fill on approve (e.g. a fetched OTP, or a
//   captcha screenshot path). Resolution sets { decision:'approve'|'deny', value?: overrideValue }.
// `park: true` → this gate can HANG for later: the engine waits up to `parkHours` (default 6h) instead
// of timing out in ~90s, so several tasks can queue up and Manvir approves them at his leisure. `title`
// labels the queue row (e.g. "Order: AirPods Pro"). Only detachable/background tasks should park —
// an inline /command that parks would hold the HTTP request open.
export async function requestApproval({ kind = 'action', prompt, value = null, screenshot = null, waitSec = 90, blocks = null, title = null, park = false, parkHours = 6, explain = null, pay = null } = {}) {
  const id = newId()
  const all = load()
  if (park) waitSec = Math.max(waitSec, parkHours * 3600)
  // explain {what,why,impact} + pay {amount,to,reason} feed the Decisions Center — plain language
  // a user with zero Junior knowledge can act on. pay.reason defaults to "on your request" when
  // the action came from an explicit user command (caller sets it; e.g. "you asked me to send this").
  all[id] = { id, kind, prompt, value, screenshot, ts: Date.now(), decision: null, title: title || defaultTitle(kind), park: !!park,
              explain: { ...(KIND_EXPLAIN[kind] || KIND_EXPLAIN.action), ...(explain || {}) },
              ...(pay ? { pay: { amount: pay.amount ?? null, to: pay.to ?? null, reason: pay.reason ?? 'on your request' } } : {}) }
  save(all)

  // Mirror onto an ACTIVE live-task card (e.g. shopping) so its gate shows inline on that task's card.
  // Standalone gates (no active task) surface via the APPROVALS QUEUE card + notification instead —
  // the queue is what lets several hang at once for later (this record is already in it, above).
  try {
    const { currentTask, askApproval } = await import('../../agent/liveTask.js')
    const t = currentTask()
    if (t && !t.endedAt) askApproval(t.id, prompt)
  } catch {}
  // Nudge the app so the approvals-queue card refreshes the instant this gate appears.
  try { const { sendToPhone } = await import('../../api/server.js'); sendToPhone?.('task', { kind: 'approval' }) } catch {}

  // Push to the phone with action buttons (category = the phone-side registered actions).
  try {
    const { sendApnsPush, isApnsConfigured } = await import('../apnsPush.js')
    if (isApnsConfigured()) {
      await sendApnsPush({
        title: 'Junior needs your OK',
        body: prompt,
        category: 'SCREEN_APPROVAL',
        data: { approvalId: id, kind },
      })
    }
  } catch {}
  // Also surface in-app: custom blocks when given, else a DEFAULT Approve/Deny button block —
  // never 'reply "approve" or "deny"' command-speak (users tap; voice still works as a bonus).
  try {
    const { appendMessage } = await import('../../dashboard/chatStore.js')
    const bl = blocks ? blocks.map(b => ({ ...b, id }))
      : [{ id, type: 'question', question: prompt, options: [
          { label: 'Approve', command: 'approve' }, { label: 'Deny', command: 'deny' } ] }]
    appendMessage('proactive', `🔐 ${prompt}`, { topic: 'approval', approvalId: id, blocks: bl })
  } catch {}

  // Poll for a decision.
  const deadline = Date.now() + waitSec * 1000
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500))
    const cur = load()[id]
    if (cur?.decision) {
      const approved = cur.decision === 'approve'
      const out = { approved, value: cur.value ?? value }
      const a = load(); delete a[id]; save(a)   // clear
      return out
    }
  }
  const a = load(); delete a[id]; save(a)
  return { approved: false, value: null, timedOut: true }
}

// Ask the user to CHOOSE one option (e.g. which size/colour) — the conversational variant pick.
// Pushes the question + options to the phone and chat, WAITS for his reply (a number or the option
// text, delivered via resolveApproval's `value`), and returns the matched option. Returns
// { chosen, index } or { cancelled }.
export async function askChoice({ prompt, options = [], kind = 'choice', waitSec = 300 } = {}) {
  const id = newId()
  const all = load()
  all[id] = { id, kind, prompt, options, ts: Date.now(), decision: null, value: null }
  save(all)

  const optText = options.map((o, i) => `${i + 1}. ${o}`).join('\n')
  try {
    const { sendApnsPush, isApnsConfigured } = await import('../apnsPush.js')
    if (isApnsConfigured()) await sendApnsPush({ title: 'Junior needs you to pick', body: `${prompt}\n${optText}`.slice(0, 300), category: 'CHOICE', data: { choiceId: id, options } })
  } catch {}
  try { const { appendMessage } = await import('../../dashboard/chatStore.js'); appendMessage('proactive', `${prompt}\n${optText}\n(reply with the number or the name)`, { topic: 'choice', choiceId: id, options }) } catch {}

  const deadline = Date.now() + waitSec * 1000
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500))
    const cur = load()[id]
    if (cur && (cur.decision || cur.value != null)) {
      const a = load(); delete a[id]; save(a)
      if (cur.decision === 'deny' || cur.decision === 'cancel') return { cancelled: true }
      // Match his reply (number OR name) to an option.
      let chosen = cur.value
      const n = parseInt(String(chosen))
      if (!isNaN(n) && options[n - 1]) chosen = options[n - 1]
      else { const m = options.find(o => String(o).toLowerCase() === String(chosen).toLowerCase()) || options.find(o => String(o).toLowerCase().includes(String(chosen).toLowerCase())); if (m) chosen = m }
      return { chosen, index: options.indexOf(chosen) }
    }
  }
  const a = load(); delete a[id]; save(a)
  return { cancelled: true, timedOut: true }
}

// Resolve a pending approval (called by the endpoint or the chat gate). id omitted → the newest.
export function resolveApproval({ id = null, decision, value = null } = {}) {
  const all = load()
  const target = id || Object.keys(all).sort((a, b) => (all[b].ts || 0) - (all[a].ts || 0))[0]
  if (!target || !all[target]) return { ok: false, error: 'no pending approval' }
  all[target].decision = decision === 'deny' ? 'deny' : 'approve'
  if (value != null) all[target].value = value
  save(all)
  // keep the live task card in sync (the card's own /task/respond also lands here)
  import('../../agent/liveTask.js').then(m => {
    const t = m.currentTask()
    if (t && t.approval && !t.approval.verdict) m.resolveApproval(t.id, all[target].decision)
  }).catch(() => {})
  return { ok: true, id: target, kind: all[target].kind }
}

export function pendingApprovals() {
  return Object.values(load()).filter(a => !a.decision)
}
