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

// Ask permission and WAIT (default 90s). Returns { approved, value }.
//   kind: 'password' | 'otp' | 'card' | 'captcha' | 'action'
//   prompt: the human question. value: a value to fill on approve (e.g. a fetched OTP, or a
//   captcha screenshot path). Resolution sets { decision:'approve'|'deny', value?: overrideValue }.
export async function requestApproval({ kind = 'action', prompt, value = null, screenshot = null, waitSec = 90 } = {}) {
  const id = newId()
  const all = load()
  all[id] = { id, kind, prompt, value, screenshot, ts: Date.now(), decision: null }
  save(all)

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
  // Also surface in-app so he can reply "approve"/"deny" in chat.
  try { const { appendMessage } = await import('../../dashboard/chatStore.js'); appendMessage('proactive', `🔐 ${prompt} — reply "approve" or "deny".`, { topic: 'approval', approvalId: id }) } catch {}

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

// Resolve a pending approval (called by the endpoint or the chat gate). id omitted → the newest.
export function resolveApproval({ id = null, decision, value = null } = {}) {
  const all = load()
  const target = id || Object.keys(all).sort((a, b) => (all[b].ts || 0) - (all[a].ts || 0))[0]
  if (!target || !all[target]) return { ok: false, error: 'no pending approval' }
  all[target].decision = decision === 'deny' ? 'deny' : 'approve'
  if (value != null) all[target].value = value
  save(all)
  return { ok: true, id: target, kind: all[target].kind }
}

export function pendingApprovals() {
  return Object.values(load()).filter(a => !a.decision)
}
