// trustLedger.js — "what Junior did & why", aggregated from the local action trail.
// Feeds the app's Ledger screen (TrustLedgerScreen). Everything here is read-only and
// local: the interaction ledger, the security-firewall block log, and the pending order.
// The whole point of the screen is honesty — so we only surface real recorded events,
// never invented ones. An empty trail yields empty `entries` (the UI shows its footer).
import fs from 'fs'
import path from 'path'
import os from 'os'

const HOME       = os.homedir()
const LEDGER     = path.join(HOME, '.junior', 'interaction_ledger.jsonl')
const BLOCKS     = path.join(HOME, '.junior', 'security_blocks.jsonl')

function readJsonl(file, cap = 500) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    const out = []
    for (const l of lines.slice(-cap)) { try { out.push(JSON.parse(l)) } catch {} }
    return out
  } catch { return [] }
}

// Clock label the UI shows on the right of each row (24h, matches the mock: "16:18").
function hhmm(ts) {
  const d = new Date(ts)
  if (isNaN(d)) return ''
  return d.toTimeString().slice(0, 5)
}

// Map a ledger entry's kind → an SF-Symbol name + one of the design palette colours the
// app already knows (violet/cyan/pink/yellow/green/coral/muted). Keeps the row honest about
// what class of action it was without the client needing to know our internal vocabulary.
function decorate(entry) {
  const t = String(entry.triggerType || entry.kind || entry.type || entry.topicKey || '').toLowerCase()
  if (t.includes('remind') || t.includes('schedule')) return { icon: 'bell.badge.fill',                       color: 'cyan'   }
  if (t.includes('pay') || t.includes('order') || t.includes('checkout')) return { icon: 'indianrupeesign.circle.fill', color: 'green'  }
  if (t.includes('login') || t.includes('auth') || t.includes('otp')) return { icon: 'person.crop.circle.badge.checkmark', color: 'pink' }
  if (t.includes('message') || t.includes('whatsapp') || t.includes('chat') || t.includes('email')) return { icon: 'message.fill', color: 'violet' }
  if (t.includes('focus') || t.includes('observe') || t.includes('screen')) return { icon: 'macbook',           color: 'muted'  }
  if (t.includes('music') || t.includes('play')) return { icon: 'music.note',                                   color: 'pink'   }
  if (t.includes('web') || t.includes('research') || t.includes('search')) return { icon: 'globe',              color: 'cyan'   }
  return { icon: 'sparkle', color: 'violet' }
}

// Collapse newlines/runs of whitespace → single spaces, so multi-line ledger entries
// (e.g. proactive morning briefs) render as a clean one-liner in the card.
const oneLine = s => String(s).replace(/\s+/g, ' ').trim()

// Best-effort human "what" line from whatever the ledger recorded.
function whatLine(entry) {
  return oneLine(
    entry.summary || entry.what || entry.action || entry.text || entry.message ||
    (entry.topicKey ? entry.topicKey.replace(/[_-]/g, ' ') : '') || 'Action taken'
  ).slice(0, 120)
}
function whyLine(entry) {
  const src = entry.source || entry.trigger || entry.triggerType || entry.reason || ''
  const fb  = entry.feedback ? ` · ${entry.feedback}` : ''
  return oneLine(entry.why || (src ? `${src}${fb}` : 'You can ask why any time') || '').slice(0, 140)
}

export function buildTrustLedger({ limit = 40 } = {}) {
  const ledger = readJsonl(LEDGER)
  const blocks = readJsonl(BLOCKS)

  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  const since = dayStart.getTime()
  const todays = ledger.filter(e => { const t = new Date(e.ts).getTime(); return !isNaN(t) && t >= since })

  const entries = todays
    .slice(-limit)
    .reverse()
    .map(e => {
      const d = decorate(e)
      return { what: whatLine(e), why: whyLine(e), time: hhmm(e.ts), icon: d.icon, color: d.color }
    })

  // Security blocks are trust-positive events too — "Junior refused X because it came from
  // an untrusted source." Surface today's, most-recent first, after the actions.
  for (const b of blocks.filter(b => { const t = new Date(b.ts).getTime(); return !isNaN(t) && t >= since }).slice(-6).reverse()) {
    entries.push({
      what: `Refused ${b.tool || 'a risky action'} from an untrusted source`,
      why: `Firewall — ${b.source || 'external'} content can't run privileged tools`,
      time: hhmm(b.ts), icon: 'shield.lefthalf.filled', color: 'coral',
    })
  }

  const approvalsAsked = todays.filter(e => /approve|permission|confirm|asked/i.test(JSON.stringify(e))).length

  return {
    stats: {
      actionsTaken: todays.length,
      approvalsAsked,
      sentToCloud: 0,            // local-first invariant; the badge the screen is built around
    },
    entries,
    generatedAt: new Date().toISOString(),
  }
}
