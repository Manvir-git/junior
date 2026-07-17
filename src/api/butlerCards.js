// Butler page data — one endpoint, one JSON of cards, every number computed fresh from the
// same sources the rest of Junior trusts. The app renders whatever cards arrive (a card with
// no data simply isn't sent), so new cards ship server-side without an app build.
//
// Cards: sleep · money · family · watching · people · commitments · system

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fmtDuration } from '../utils/duration.js'

const J = path.join(homedir(), '.junior')
const read = f => { try { return JSON.parse(fs.readFileSync(path.join(J, f), 'utf8')) } catch { return null } }
const jsonl = f => { try {
  return fs.readFileSync(path.join(J, f), 'utf8').trim().split('\n')
    .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
} catch { return [] } }
const istClock = ts => new Date(ts).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })

export async function buildButlerCards() {
  const cards = []

  // ── Sleep (watch) ────────────────────────────────────────────────────────────
  try {
    const hist = read('health_history.json') ?? {}
    const nights = Object.values(hist).filter(d => d?.sleepEnd)
      .sort((a, b) => new Date(b.sleepEnd) - new Date(a.sleepEnd))
    const n = nights[0]
    if (n && Date.now() - new Date(n.sleepEnd).getTime() < 26 * 3600000) {
      cards.push({
        id: 'sleep', icon: 'moon.zzz', title: 'Sleep',
        headline: `${Math.round((n.sleepMinutes ?? 0) / 6) / 10}h`,
        line: `${n.sleepStart ? istClock(n.sleepStart) : '?'} → ${istClock(n.sleepEnd)} (from the watch)`,
      })
    }
  } catch {}

  // ── Money ────────────────────────────────────────────────────────────────────
  try {
    const cutoff = Date.now() - 7 * 86400000
    const rows = jsonl('money_log.jsonl').filter(e => new Date(e.ts).getTime() > cutoff)
    const out = Math.round(rows.filter(r => r.direction === 'out').reduce((s, r) => s + (r.amount || 0), 0))
    const lines = []
    if (out > 0) lines.push(`₹${out} out this week`)
    for (const e of jsonl('notifications.jsonl')) {
      const text = `${e.title ?? ''} ${e.body ?? ''}`
      const m = text.match(/(?:E-Mandate|mandate|auto[- ]?debit).*?Rs\.?\s?([\d,.]+).*?(?:on|dated)\s+(\d{2}\/\d{2}\/\d{2,4})/is)
      if (m) lines.push(`₹${m[1]} auto-debit on ${m[2]}${/apple/i.test(text) ? ' (Apple)' : ''}`)
    }
    if (lines.length) {
      cards.push({ id: 'money', icon: 'indianrupeesign.circle', title: 'Money',
        headline: lines[0], line: lines.slice(1, 3).join(' · ') })
    }
  } catch {}

  // ── Family ───────────────────────────────────────────────────────────────────
  try {
    const rels = read('memory/facts/relationships.json') ?? {}
    const fam = Object.values(rels).filter(r => r?.family && r?.confirmed_by_user && r?.displayName && !r?.alias_of)
    if (fam.length) {
      const home = fam.filter(r => r.lives_with_user === true).map(r => r.displayName.split(' ')[0])
      const baby = fam.find(r => r.dob)
      const months = baby ? Math.max(0, (new Date().getFullYear() - new Date(baby.dob).getFullYear()) * 12 + new Date().getMonth() - new Date(baby.dob).getMonth()) : null
      cards.push({
        id: 'family', icon: 'house', title: 'Family',
        headline: home.length ? `At home: ${home.join(', ')}` : `${fam.length} confirmed`,
        line: baby ? `${baby.displayName} is ${months} months old` : '',
      })
    }
  } catch {}

  // ── Watching ─────────────────────────────────────────────────────────────────
  try {
    const jm = read('junior_memory.json')
    const w = jm?.preferences?.watching
    if (w?.currentlyWatching?.length) {
      cards.push({ id: 'watching', icon: 'play.tv', title: 'Watching',
        headline: w.currentlyWatching[0],
        line: [w.currentlyWatching[1], w.platforms?.[0]].filter(Boolean).join(' · ') })
    }
  } catch {}

  // ── People ───────────────────────────────────────────────────────────────────
  try {
    const { getTopContacts } = await import('../observer/contactRecency.js')
    const top = getTopContacts(30, 3)
    if (top.length) {
      const t = top[0]
      cards.push({ id: 'people', icon: 'person.2', title: 'People',
        headline: `Most talked: ${t.name}`,
        line: `${t.talkMins ? fmtDuration(t.talkMins) + ' on calls, ' : ''}${top.slice(1).map(c => c.name).join(', ')}` })
    }
  } catch {}

  // ── Commitments ──────────────────────────────────────────────────────────────
  try {
    const { getOpenCommitments } = await import('../memory/commitmentTracker.js')
    // drop junk extractions ("to speak/respond") — a card headline must be a real task
    const open = getOpenCommitments(14).filter(c => String(c.what || '').length >= 10 && !/^to (speak|respond|reply)/i.test(c.what))
    const theirs = open.filter(c => c.direction === 'them')
    const mine = open.filter(c => c.direction === 'me')
    if (open.length) {
      cards.push({ id: 'commitments', icon: 'checklist', title: 'Open loops',
        headline: mine.length ? `You owe: ${mine[0].what}`.slice(0, 60) : `Waiting on ${theirs[0]?.person?.replace(/_/g, ' ') ?? ''}`,
        line: theirs.length && mine.length ? `Waiting on ${theirs.length} thing${theirs.length > 1 ? 's' : ''} from others` : '' })
    }
  } catch {}

  // ── System (one honest line, only when something's wrong) ───────────────────
  try {
    const hr = read('data_health.json')
    const crit = (hr?.stale ?? []).filter(s => s.critical)
    const truthCrit = (hr?.truth ?? []).filter(f => f.severity === 'critical')
    if (crit.length || truthCrit.length) {
      cards.push({ id: 'system', icon: 'wrench.and.screwdriver', title: 'System',
        headline: crit.length ? `${crit[0].name} stale (${Math.round(crit[0].ageH)}h)` : truthCrit[0].what.slice(0, 60),
        line: crit.length + truthCrit.length > 1 ? `${crit.length + truthCrit.length} issues total` : '' })
    }
  } catch {}

  return cards
}
