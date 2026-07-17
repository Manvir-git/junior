// Money watchdog — Junior watching where the money goes. (Approved 2026-07-17.)
//
// Sources (all already flowing — zero new sensors):
//   • money_log.jsonl      — transactions mined from captured bank notifications
//   • notifications.jsonl  — e-mandate/auto-debit notices (amount + due date)
//   • mail_signals.json    — subscription senders seen in mail
//
// Outputs (topic 'money' → MONEY feed tag):
//   • Due-date warning  — an auto-debit lands TOMORROW → heads-up today (once per debit)
//   • Weekly summary    — Sunday evening: in/out totals + biggest movements
//   • Subscription audit — 1st of the month: every recurring charge Junior knows about

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fmtDuration } from '../utils/duration.js'

const J = path.join(homedir(), '.junior')
const STATE = path.join(J, 'money_watchdog_state.json')

const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} } }
const saveState = s => { try { fs.writeFileSync(STATE, JSON.stringify(s, null, 1)) } catch {} }
const jsonl = f => { try {
  return fs.readFileSync(path.join(J, f), 'utf8').trim().split('\n')
    .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
} catch { return [] } }
const todayIST = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

// E-mandate/auto-debit notices from captured notifications → [{amount, dueDate, label}]
function upcomingDebits(days = 7) {
  const out = []
  for (const e of jsonl('notifications.jsonl')) {
    const text = `${e.title ?? ''} ${e.body ?? ''}`
    const m = text.match(/(?:E-Mandate|mandate|auto[- ]?debit).*?Rs\.?\s?([\d,.]+).*?(?:on|dated)\s+(\d{2})\/(\d{2})\/(\d{2,4})/is)
    if (!m) continue
    const [, amt, dd, mm, yy] = m
    const year = yy.length === 2 ? '20' + yy : yy
    const due = new Date(`${year}-${mm}-${dd}T00:00:00+05:30`)
    if (isNaN(due) || due.getTime() - Date.now() > days * 86400000 || due.getTime() < Date.now() - 86400000) continue
    const label = /apple/i.test(text) ? 'Apple subscription'
      : /netflix/i.test(text) ? 'Netflix' : /hotstar/i.test(text) ? 'Hotstar'
      : /spotify/i.test(text) ? 'Spotify' : (e.title ?? 'auto-debit')
    out.push({ amount: amt, due: due.toLocaleDateString('en-CA'), dueMs: due.getTime(), label })
  }
  return out
}

// Due-tomorrow warnings — run daily
export async function checkUpcomingDebits(deliver) {
  const state = loadState()
  const debits = upcomingDebits(3)
  for (const d of debits) {
    const daysAway = Math.round((d.dueMs - Date.now()) / 86400000)
    if (daysAway > 1) continue
    const key = `debit:${d.label}:${d.due}`
    if (state[key]) continue
    state[key] = todayIST()
    saveState(state)
    const when = daysAway <= 0 ? 'today' : 'tomorrow'
    const msg = `₹${d.amount} auto-debit for ${d.label} hits ${when} (${d.due}).`
    await deliver(msg, { topic: 'money', title: 'Junior · money' })
    console.log(`[money] ${msg}`)
    return msg
  }
  return null
}

// Weekly in/out summary — call on Sunday evenings
export async function weeklySpendSummary(deliver) {
  const state = loadState()
  const weekKey = `week:${todayIST().slice(0, 7)}:${Math.ceil(new Date().getDate() / 7)}`
  if (state[weekKey]) return null

  const cutoff = Date.now() - 7 * 86400000
  const rows = jsonl('money_log.jsonl').filter(e => new Date(e.ts).getTime() > cutoff)
  if (!rows.length) return null

  const out = rows.filter(r => r.direction === 'out')
  const inn = rows.filter(r => r.direction === 'in')
  const sum = a => Math.round(a.reduce((s, r) => s + (r.amount || 0), 0))
  const biggest = out.sort((a, b) => (b.amount || 0) - (a.amount || 0))[0]

  const bits = []
  if (out.length) bits.push(`₹${sum(out)} went out across ${out.length} transaction${out.length > 1 ? 's' : ''}`)
  if (inn.length) bits.push(`₹${sum(inn)} came in`)
  if (biggest && biggest.amount >= 500) bits.push(`biggest: ₹${Math.round(biggest.amount)} (${String(biggest.text || '').slice(0, 40)})`)
  if (!bits.length) return null

  state[weekKey] = todayIST()
  saveState(state)
  const msg = `This week's money: ${bits.join(' · ')}.`
  await deliver(msg, { topic: 'money', title: 'Junior · money' })
  console.log(`[money] ${msg}`)
  return msg
}

// Subscription audit — call on the 1st of the month
export async function monthlySubscriptionAudit(deliver) {
  const state = loadState()
  const monthKey = `audit:${todayIST().slice(0, 7)}`
  if (state[monthKey]) return null

  const subs = new Map()
  // from mail metadata
  try {
    const ms = JSON.parse(fs.readFileSync(path.join(J, 'mail_signals.json'), 'utf8'))
    for (const s of ms.subscriptions ?? []) subs.set(s.from, null)
  } catch {}
  // from mandate notices (amounts known)
  for (const d of upcomingDebits(35)) subs.set(d.label, d.amount)

  if (!subs.size) return null
  const lines = [...subs.entries()].map(([name, amt]) => amt ? `${name} ₹${amt}/mo` : name)
  state[monthKey] = todayIST()
  saveState(state)
  const msg = `Monthly subscription check — you're paying for: ${lines.join(', ')}. Say the word if any should go.`
  await deliver(msg, { topic: 'money', title: 'Junior · money' })
  console.log(`[money] ${msg}`)
  return msg
}
