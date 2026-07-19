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
export async function requestApproval({ kind = 'action', prompt, value = null, screenshot = null, waitSec = 90, blocks = null, title = null, park = false, parkHours = 6 } = {}) {
  const id = newId()
  const all = load()
  if (park) waitSec = Math.max(waitSec, parkHours * 3600)
  all[id] = { id, kind, prompt, value, screenshot, ts: Date.now(), decision: null, title: title || defaultTitle(kind), park: !!park }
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
  // Also surface in-app: a tap-to-approve block (e.g. a masked CVV form) when given, else reply in chat.
  try { const { appendMessage } = await import('../../dashboard/chatStore.js'); const bl = blocks ? blocks.map(b => ({ ...b, id })) : null; appendMessage('proactive', `🔐 ${prompt}${bl ? '' : ' — reply "approve" or "deny".'}`, bl ? { topic: 'approval', approvalId: id, blocks: bl } : { topic: 'approval', approvalId: id }) } catch {}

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
