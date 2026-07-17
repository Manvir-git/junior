// Night recap — the evening mirror of the morning brief (approved 2026-07-17). One compact
// message at ~9:45pm IST: what TODAY actually was (building/watching/music/calls from the day
// ledger), money out, who he talked to most today, and tomorrow's first calendar event.
// Honest and short; sections vanish when empty. Topic 'evening_recap' → BRIEF feed tag.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const J = path.join(homedir(), '.junior')
const STATE = path.join(J, 'night_recap_state.json')
const todayIST = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
const hm = m => m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}` : `${m}m`

export async function runNightRecap(deliver) {
  let state = {}
  try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch {}
  const today = todayIST()
  if (state.lastDay === today) return null

  const lines = []

  // Today from the day ledger
  try {
    const { readDayLedger } = await import('../observer/dayLedger.js')
    const led = readDayLedger(today)
    const t = led?.totals ?? {}
    const bits = []
    if ((t.coding || 0) + (t.ai_work || 0) >= 30) bits.push(`${hm((t.coding || 0) + (t.ai_work || 0))} building`)
    if (t.watching >= 30) {
      // Prefer a real SHOW title — the ledger's top entry is often the platform's homepage
      // banner ("JioHotstar - Watch TV Shows…"), which tells him nothing.
      const JUNK = /watch tv shows|^(netflix|prime video|jiohotstar|hotstar|youtube)\b/i
      const showTitle = (led.watching ?? []).map(w => w.title).find(x => x && x !== '?' && !JUNK.test(x))
      bits.push(`${hm(t.watching)} watching${showTitle ? ` (${showTitle.replace(/\s+on\s+\w+$/i, '')})` : ''}`)
    }
    if (led?.music?.plays >= 10) bits.push(`${led.music.plays} songs`)
    if (led?.calls?.total >= 2) bits.push(`${led.calls.total} calls`)
    if (bits.length) lines.push(`Today: ${bits.join(' · ')}`)
  } catch {}

  // Money out today
  try {
    const cutoff = new Date(`${today}T00:00:00+05:30`).getTime()
    const rows = fs.readFileSync(path.join(J, 'money_log.jsonl'), 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && e.direction === 'out' && new Date(e.ts).getTime() > cutoff)
    const out = Math.round(rows.reduce((s, r) => s + (r.amount || 0), 0))
    if (out > 0) lines.push(`Money: ₹${out} out today`)
  } catch {}

  // Who he talked to most today (calls + messages, today only)
  try {
    const { getTopContacts } = await import('../observer/contactRecency.js')
    const top = getTopContacts(1, 1)[0]
    if (top && top.interactions >= 3) lines.push(`Talked most with ${top.name} today`)
  } catch {}

  // Tomorrow's first event
  try {
    const { getUpcomingEvents } = await import('../observer/batteryWatcher.js')
    const evs = getUpcomingEvents(30)
    const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    const first = evs.find(e => {
      const d = new Date(e.date)
      return !isNaN(d) && d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) === tomorrow
    })
    if (first) lines.push(`Tomorrow: "${first.title}"`)
  } catch {}

  if (lines.length < 2) return null   // a one-line recap isn't worth a ping

  state.lastDay = today
  try { fs.writeFileSync(STATE, JSON.stringify(state)) } catch {}
  const msg = `Day's wrap — ${lines.join('. ')}.`
  await deliver(msg, { topic: 'evening_recap', title: 'Junior · tonight' })
  console.log(`[nightRecap] ${msg}`)
  return msg
}
