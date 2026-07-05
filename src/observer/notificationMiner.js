/**
 * notificationMiner.js — turns captured notifications into signals Junior acts on.
 *
 * phoneChannels captures notifications into ~/.junior/notifications.jsonl; this mines
 * each new one, in CODE first (regex — deterministic, instant, no hallucination):
 *
 *   money      — debit/credit amounts (₹/Rs/INR) → ~/.junior/money_log.jsonl
 *   delivery   — order placed / shipped / out for delivery / delivered
 *   commitment — message-shaped notifications with a plan smell → commitmentTracker (LLM,
 *                throttled, quote-validated there)
 *
 * Signals worth telling land in the proactive candidate queue — the ONE BRAIN decides
 * if/when to speak ("your order is out for delivery" carries substance → passes the
 * value bar on its own merits).
 *
 * PRIVACY RULE, non-negotiable: OTP / verification-code notifications are never stored,
 * never mined, never logged — the entry is dropped wholesale before anything reads it.
 */

import fs from 'fs'
import path from 'path'
import os from 'os'

const JUNIOR_DIR = path.join(os.homedir(), '.junior')
const MONEY_FILE = path.join(JUNIOR_DIR, 'money_log.jsonl')

const OTP_RE = /\b(otp|one[\s-]?time|verification code|security code|do not share)\b/i

const AMOUNT_RE = /(?:₹|rs\.?\s?|inr\s?)([\d,]+(?:\.\d{1,2})?)/i
const DEBIT_RE  = /\b(debited|spent|paid|payment of|purchase of|withdrawn|sent)\b/i
const CREDIT_RE = /\b(credited|received|refund(?:ed)?|cashback)\b/i

const DELIVERY_RE = /\b(out for delivery|delivered|shipped|dispatched|arriving (?:today|tomorrow)|order (?:placed|confirmed|packed)|on the way)\b/i
const DELIVERY_APPS = /amazon|flipkart|myntra|zomato|swiggy|blinkit|zepto|bigbasket|delhivery|bluedart|ekart|meesho|dominos|instamart/i

const MESSAGE_APPS = /whatsapp|messages|telegram|instagram|sms|mobilesms/i
const PLAN_SMELL_RE = /\b(meet|milde|milna|call me|aaja|aa ja|kal|tomorrow|tonight|baje|\d{1,2}\s?(?:am|pm))\b/i

// Returns true when the entry should not even be persisted (caller drops it).
export function isSensitiveNotification(entry) {
  return OTP_RE.test(`${entry.title || ''} ${entry.body || ''}`)
}

export async function mineNotification(entry) {
  const app = String(entry.app || '').toLowerCase()
  const text = `${entry.title || ''} — ${entry.body || ''}`.trim()
  if (!text || text === '—') return

  // ── Money ──────────────────────────────────────────────────────────────────
  const amt = text.match(AMOUNT_RE)
  if (amt && (DEBIT_RE.test(text) || CREDIT_RE.test(text))) {
    try { const { getControl } = await import('../config/controls.js'); if (!getControl('mining.money')) return } catch {}
    const amount = parseFloat(amt[1].replace(/,/g, ''))
    const direction = CREDIT_RE.test(text) && !DEBIT_RE.test(text) ? 'in' : 'out'
    const rec = { ts: entry.ts, amount, direction, app: entry.app, text: text.slice(0, 160) }
    try { fs.appendFileSync(MONEY_FILE, JSON.stringify(rec) + '\n') } catch {}
    console.log(`[notif-mine] money: ₹${amount} ${direction} (${entry.app})`)
    // big movements are worth a word; ₹20 recharges are not
    if (amount >= 500) {
      enqueue({
        type: 'money',
        subject: `₹${amount} ${direction === 'out' ? 'spent' : 'received'}`,
        text: `Noticed on the phone: ${text.slice(0, 200)}`,
        salience: amount >= 5000 ? 0.85 : 0.6,
      })
    }
    return
  }

  // ── Deliveries / orders ────────────────────────────────────────────────────
  if (DELIVERY_RE.test(text) || (DELIVERY_APPS.test(app) && /order/i.test(text))) {
    try { const { getControl } = await import('../config/controls.js'); if (!getControl('mining.deliveries')) return } catch {}
    const hot = /out for delivery|arriving today|delivered/i.test(text)
    console.log(`[notif-mine] delivery: ${text.slice(0, 80)}`)
    enqueue({
      type: 'delivery',
      subject: entry.title || 'Order update',
      text: text.slice(0, 250),
      salience: hot ? 0.75 : 0.45,
    })
    return
  }

  // ── Plan-shaped messages from channels the WhatsApp pipeline doesn't cover ──
  // (SMS, Telegram, Instagram DMs — WhatsApp itself is already fully mined upstream.)
  if (MESSAGE_APPS.test(app) && !/whatsapp/.test(app) && PLAN_SMELL_RE.test(text)) {
    try {
      const { extractCommitments } = await import('../memory/commitmentTracker.js')
      const person = (entry.title || 'someone').slice(0, 40)
      await extractCommitments(person.toLowerCase().replace(/[^a-z0-9]/g, '_'), [
        { senderName: person, text: entry.body || '', isFromMe: false, timestamp: entry.ts },
      ])
    } catch {}
  }
}

function enqueue(c) {
  import('../recommendations/proactiveQueue.js')
    .then(m => m.enqueueCandidate({ ...c, source: 'notification' }))
    .catch(() => {})
}
