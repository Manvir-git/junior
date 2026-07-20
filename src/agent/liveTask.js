// Live task tracker — the in-app "what is Junior doing RIGHT NOW" card (approved 2026-07-17,
// the world-class audit's top trust item). Multi-step engines report progress here; the app
// polls /task/current (and rides SSE nudges) to render a live card with step-by-step progress
// and an Approve/Deny prompt when a task pauses on a gate.
//
// API for engines:
//   startTask(id, title, steps?)      → begins a task (steps may grow later)
//   stepTask(id, label, {done})       → append/update a step
//   askApproval(id, question)         → pause on a human gate (approve/deny via /task/respond)
//   resolveApproval(id, verdict)      → gate answered (also called by /task/respond)
//   endTask(id, {ok, note})           → finish (card lingers ~60s then clears)
//
// State lives in ~/.junior/live_task.json — one ACTIVE task at a time (butler model: one pair
// of hands); a new startTask replaces a finished/stale one, never a live one (returns false).

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'live_task.json')

function read() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return null } }
function write(t) { try { fs.writeFileSync(FILE, JSON.stringify(t, null, 1)) } catch {} }

function notifyPhone(kind) {
  // SSE nudge so the app refreshes the card instantly (best-effort; polling still covers it)
  import('../api/server.js').then(m => m.sendToPhone?.('task', { kind })).catch(() => {})
}

export function startTask(id, title, steps = []) {
  const cur = read()
  if (cur && !cur.endedAt && Date.now() - new Date(cur.updatedAt).getTime() < 10 * 60000) {
    return false   // a live task already runs — one pair of hands
  }
  write({ id, title, steps: steps.map(s => ({ label: s, done: false })), approval: null,
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), endedAt: null, ok: null })
  notifyPhone('start')
  console.log(`[liveTask] ▶ ${title}`)
  return true
}

export function stepTask(id, label, { done = false } = {}) {
  const t = read()
  if (!t || t.id !== id || t.endedAt) return
  const existing = t.steps.find(s => s.label === label)
  if (existing) existing.done = done
  else t.steps.push({ label, done })
  t.updatedAt = new Date().toISOString()
  write(t)
  notifyPhone('step')
}

// opts: { options?: [{label, verdict}], screenshot?: '/media/...', kind?: 'approval'|'help', hintable?: bool }
// A binary Approve/Deny still works with no opts; `options` renders N buttons (for the "stuck → help"
// card: Take control / Later), `screenshot` shows where Junior is, `kind:'help'` styles it, and
// `hintable` tells the phone a typed/spoken hint is also accepted (resolves with verdict:'hint', value).
export function askApproval(id, question, opts = {}) {
  const t = read()
  if (!t || t.id !== id || t.endedAt) return
  t.approval = { question, verdict: null, value: null, askedAt: new Date().toISOString(),
    options: opts.options || null, screenshot: opts.screenshot || null,
    kind: opts.kind || 'approval', hintable: !!opts.hintable }
  t.updatedAt = new Date().toISOString()
  write(t)
  notifyPhone('approval')
  console.log(`[liveTask] ⏸ ${opts.kind === 'help' ? 'help' : 'approval'}: ${question}`)
}

export function resolveApproval(id, verdict, value = null) {
  const t = read()
  if (!t || t.id !== id || !t.approval) return null
  t.approval.verdict = verdict
  if (value != null) t.approval.value = value
  t.approval.answeredAt = new Date().toISOString()
  t.updatedAt = new Date().toISOString()
  write(t)
  notifyPhone('resolved')
  return verdict
}

// Engines await this after askApproval — resolves when the app answers (or times out → null).
export async function waitForApproval(id, timeoutMs = 5 * 60000) {
  const r = await waitForResponse(id, timeoutMs)
  return r ? r.verdict : null
}
// Like waitForApproval but returns { verdict, value } — for the help card, where the answer can carry
// a text hint. Returns null on timeout or if the task vanished.
export async function waitForResponse(id, timeoutMs = 10 * 60000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const t = read()
    if (!t || t.id !== id) return null
    if (t.approval?.verdict) return { verdict: t.approval.verdict, value: t.approval.value || null }
    await new Promise(r => setTimeout(r, 700))
  }
  return null
}
// Re-arm the SAME task's gate for another round (e.g. after a hint, if still stuck; or to await
// "continue" during a takeover) without ending the card.
export function reArm(id) {
  const t = read()
  if (!t || t.id !== id) return
  t.approval = null; t.updatedAt = new Date().toISOString(); write(t)
}
export function currentApproval() { const t = read(); return t?.approval || null }

export function endTask(id, { ok = true, note = '' } = {}) {
  const t = read()
  if (!t || t.id !== id) return
  t.endedAt = new Date().toISOString()
  t.updatedAt = t.endedAt
  t.ok = ok
  if (note) t.note = note
  write(t)
  notifyPhone('end')
  console.log(`[liveTask] ${ok ? '✓' : '✗'} ${t.title}${note ? ' — ' + note : ''}`)
}

// The app's view: null when idle (finished cards clear after 60s)
export function currentTask() {
  const t = read()
  if (!t) return null
  if (t.endedAt && Date.now() - new Date(t.endedAt).getTime() > 60000) return null
  return t
}
