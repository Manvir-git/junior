// Mail observer — the inbox as an OBSERVATION SOURCE, not just an on-demand tool.
//
// The audit found mail was Junior's blindest spot: live Gmail access existed but nothing ever
// PERSISTED what the inbox reveals — subscriptions, orders, income/office signals. This runs
// on the junior-events schedule, reads recent message METADATA (senders/subjects only — bodies
// stay unread; signals don't need them), and distills durable signals:
//
//   ~/.junior/mail_signals.json      { subscriptions, recentOrders, incomeSignals, counts }
//   facts/personal.employment_signal — the connect-dots Manvir asked for: "no office mails,
//                                      no income signals → consistent with unemployed"
//   facts/preferences.subscriptions  — which services actually bill him
//
// Everything stays local. Classification is regex-on-metadata — deterministic, no LLM.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const OUT = path.join(homedir(), '.junior', 'mail_signals.json')

const SIGNALS = [
  { key: 'subscriptions', re: /netflix|hotstar|jiocinema|prime video|amazonprime|spotify|youtube premium|apple\.com.*(subscription|receipt)|google (one|play).*(payment|subscription)|renewal|subscription (renewed|payment|confirm)/i },
  { key: 'recentOrders', re: /amazon\.in|flipkart|myntra|ajio|meesho|blinkit|zepto|swiggy|zomato/i, subjRe: /order|shipped|delivered|out for delivery|invoice|refund/i },
  { key: 'incomeSignals', re: /payroll|salary|payslip|offer letter|joining|appointment letter|stipend|ctc|compensation/i },
  { key: 'finance', re: /statement|credit(ed)?|debit(ed)?|upi|neft|imps|account balance/i },
  { key: 'jobSearch', re: /naukri|linkedin.*(job|application)|indeed|internshala|application (received|status)|interview/i },
]

// Promotional mail masquerading as money: "Earn stipend up to ₹50,000!" (job-portal marketing)
// is NOT an income signal — real payroll never says "earn up to" or "apply now".
const PROMO_RE = /\bearn\b|up ?to|apply (now|today)|opportunit|hiring|job alert|register|webinar|last chance|don't miss|offer(s)? (inside|end)|%\s?off|discount/i

function classify(m) {
  const hay = `${m.sender} ${m.subject}`
  for (const s of SIGNALS) {
    if (s.subjRe) { if (s.re.test(m.sender) && s.subjRe.test(m.subject)) return s.key; continue }
    if (s.re.test(hay)) {
      if (s.key === 'incomeSignals' && PROMO_RE.test(m.subject)) return 'jobSearch'
      return s.key
    }
  }
  return null
}

export async function runMailObservation() {
  let searchEmails
  try { ({ searchEmails } = await import('../features/email/emailTools.js')) } catch (e) {
    console.warn('[mailObs] email tools unavailable:', e.message); return null
  }

  // Recent window for signals + a 90d probe SPECIFICALLY for employment corroboration
  let recent = [], officeProbe = []
  try {
    recent = await searchEmails({ query: 'newer_than:14d -category:social', maxResults: 40 })
    officeProbe = await searchEmails({ query: 'newer_than:90d (payslip OR salary OR payroll OR "offer letter" OR stipend)', maxResults: 5 })
  } catch (e) { console.warn('[mailObs] fetch failed:', e.message); return null }

  const out = { updatedAt: new Date().toISOString(), scanned: recent.length,
    subscriptions: [], recentOrders: [], incomeSignals: [], finance: 0, jobSearch: 0 }
  for (const m of recent) {
    const k = classify(m)
    if (!k) continue
    if (k === 'finance' || k === 'jobSearch') { out[k]++; continue }
    const senderName = (m.sender.match(/^"?([^"<]+)"?\s*</)?.[1] ?? m.sender).trim()
    out[k].push({ from: senderName, subject: m.subject.slice(0, 80), date: m.date })
  }
  // dedupe subscriptions by sender
  const seen = new Set()
  out.subscriptions = out.subscriptions.filter(s => !seen.has(s.from) && seen.add(s.from))

  try { fs.writeFileSync(OUT, JSON.stringify(out, null, 2)) } catch {}

  // Durable facts + the connect-dots
  try {
    const { writeFact } = await import('../memory/factMemory.js')
    if (out.subscriptions.length) {
      writeFact('preferences', 'paid_subscriptions',
        `Active/billing services seen in mail (14d): ${out.subscriptions.map(s => s.from).join(', ')}`,
        { source: 'observed', confidence: 0.85, ttl_days: 30 })
    }
    const realOffice = officeProbe.filter(m => !PROMO_RE.test(m.subject))
    const employed = realOffice.length > 0 || out.incomeSignals.length > 0
    writeFact('personal', 'employment_signal',
      employed
        ? `Mail shows possible income/office signals from: ${[...new Set([...realOffice, ...out.incomeSignals].map(m => String(m.from || m.sender || '').replace(/^.*@/, '') || 'unknown-sender'))].slice(0, 3).join(', ')} (${realOffice.length + out.incomeSignals.length} mails) — ask the user, this may contradict "unemployed".`
        : `Mail corroborates unemployed: no payroll/salary/offer-letter mails in 90 days, no income signals in the recent inbox (checked ${new Date().toISOString().slice(0, 10)}).`,
      { source: 'observed', confidence: 0.8, ttl_days: 30 })
    console.log(`[mailObs] ${recent.length} scanned — subs:${out.subscriptions.length} orders:${out.recentOrders.length} income:${out.incomeSignals.length + officeProbe.length} jobSearch:${out.jobSearch}`)
  } catch (e) { console.warn('[mailObs] fact write failed:', e.message) }

  return out
}
