// moneyWatchdog.js — Junior tracks the money (approved feature #2, built 2026-07-20).
//
// Manvir: "how much I spend and receive in account? from iMessage and Gmail?" + "if I get a coupon
// for ₹100 off on Swiggy — note the expiry and remind me when I order from Swiggy" + "you have a
// subscription for X but not using it — recommend cancel, on autopilot but always with permission."
//
// Sources (all local): bank/transaction SMS+iMessage via chat.db (same read path the OTP reader
// proved), Gmail transaction mail as backup. iOS can't expose other apps' notifications (no API —
// honest limit); bank SMS/mail is where Indian transactions actually arrive anyway.
//
//   LEDGER   ~/.junior/money_ledger.jsonl   {ts, amount, dir, merchant, account, ref, source}
//   OFFERS   ~/.junior/offers.json          {merchant, desc, value, code, expiry, seenTs, used}
//   SUBS     ~/.junior/subscriptions.json   {name, amount, cycle, lastCharge, usageDays}
//
// BUTLER RULES: recording/summarising = AUTO (just does it). Cancelling/purchasing = ASK first,
// via a Decisions-Center card in butler language ("Sir — ₹199/mo for X and you haven't opened it
// in 34 days. Shall I cancel it?"). Money NEVER moves without a yes.

import fs from 'fs'
import path from 'path'
import os from 'os'
import crypto from 'crypto'
import { execFileSync } from 'child_process'
import { writeJsonAtomic } from '../../utils/atomicWrite.js'
import { textFromAttributedBody } from '../../tools/otpReader.js'

const J = path.join(os.homedir(), '.junior')
const LEDGER = path.join(J, 'money_ledger.jsonl')
const OFFERS = path.join(J, 'offers.json')
const SUBS   = path.join(J, 'subscriptions.json')
const STATE  = path.join(J, 'money_state.json')
const CHAT_DB = path.join(os.homedir(), 'Library/Messages/chat.db')

const loadJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }
const saveJson = (p, o) => { try { writeJsonAtomic(p, o) } catch {} }
const sha = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12)

// ── Parsers (tuned on real Indian bank formats) ──────────────────────────────
// A TRANSACTION message must look like a bank message — a/c, card, UPI, ref — never a promo.
const BANKISH_RX = /\b(a\/c|acct|account|card|upi|imps|neft|rtgs|ref(?:\s?no)?|avl\s?bal|vpa|txn)\b/i
const AMOUNT = String.raw`(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)`
const DEBIT_RX  = new RegExp(String.raw`(?:debited(?:\s+for)?(?:\s+by)?|spent|paid|sent|purchase\s+of|withdrawn)\D{0,25}${AMOUNT}|${AMOUNT}\s*(?:has\s+been\s+|is\s+|was\s+)?(?:debited|spent|paid|deducted|withdrawn)`, 'i')
const CREDIT_RX = new RegExp(String.raw`(?:credited(?:\s+with)?|received|deposited|refund(?:ed)?\s+of?)\D{0,25}${AMOUNT}|${AMOUNT}\s*(?:has\s+been\s+|is\s+|was\s+)?(?:credited|received|deposited|refunded)`, 'i')
const MERCHANT_RX = /(?:to\s+VPA\s+([a-z0-9._-]+)@|at\s+([A-Z][A-Za-z0-9 &._'-]{2,28}?)(?:\s+on|\s+ref|\.|,)|to\s+([A-Z][A-Za-z0-9 &._'-]{2,28}?)(?:\s+on|\s+ref|\.|,)|for\s+([A-Z][A-Za-z][A-Za-z0-9 &._'-]{1,28}?)(?:\s+on|\s+ref|\.|,))/
const REF_RX = /(?:ref(?:\s?no)?\.?\s*:?\s*|utr\s*:?\s*|txn\s?id\s*:?\s*)([A-Za-z0-9]{6,22})/i
const ACCT_RX = /(?:a\/c|acct|account|card)\s*(?:no\.?\s*)?[Xx*]*(\d{3,6})/i

// SBI/UPI style omits the currency marker entirely: "A/C X9124 debited by 85.0 … trf to X".
const BARE_DEBIT_RX  = /\bdebited\s+by\s+([\d,]+(?:\.\d{1,2})?)\b/i
const BARE_CREDIT_RX = /\bcredited\s+by\s+([\d,]+(?:\.\d{1,2})?)\b/i

export function parseTransaction(text, ts = Date.now()) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t || !BANKISH_RX.test(t)) return null
  const num = m => m ? parseFloat((m[1] || m[2]).replace(/,/g, '')) : null
  const d = num(t.match(DEBIT_RX)) ?? num(t.match(BARE_DEBIT_RX))
  const c = num(t.match(CREDIT_RX)) ?? num(t.match(BARE_CREDIT_RX))
  if (d == null && c == null) return null
  const dir = d != null ? 'debit' : 'credit'
  const amount = d != null ? d : c
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return null
  const mm = t.match(MERCHANT_RX)
  const merchant = (mm ? (mm[1] || mm[2] || mm[3] || mm[4]) : '').trim().replace(/\s{2,}/g, ' ') || null
  const ref = t.match(REF_RX)?.[1] || null
  return { ts, amount, dir, merchant, account: t.match(ACCT_RX)?.[1] || null, ref, text: t.slice(0, 200) }
}

// Offers/coupons — value + code + expiry + merchant. These come from promos (NOT bank-shaped).
const OFFER_VALUE_RX = /(?:₹|Rs\.?|INR)\s*(\d{2,5})\s*(?:off|cashback|discount)|(\d{1,2})\s*%\s*(?:off|discount|cashback)|(flat\s*(?:₹|Rs\.?)\s*\d{2,5})/i
// Codes are UPPERCASE with (usually) digits — the capture is case-SENSITIVE so "Use code TASTY100"
// grabs TASTY100, never the literal word "code" (the /i version did exactly that).
const OFFER_CODE_RX = /\b(?:[Cc]ode|CODE|[Cc]oupon|COUPON)\s*:?\s*([A-Z0-9]{4,14})\b/
const OFFER_EXP_RX = /(?:valid\s+(?:till|until|upto|up\s+to)|expires?\s+(?:on\s+)?|till|by)\s*:?\s*(\d{1,2}(?:st|nd|rd|th)?[-\/\s]?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-\/\s]?\d{0,4}|\d{1,2}[-\/]\d{1,2}[-\/]\d{2,4})/i
const KNOWN_MERCHANTS = ['swiggy', 'zomato', 'amazon', 'flipkart', 'myntra', 'uber', 'ola', 'bigbasket', 'blinkit', 'zepto', 'dominos', 'mcdonalds', 'kfc', 'ajio', 'nykaa', 'bookmyshow', 'makemytrip', 'rapido', 'jiomart', 'meesho', 'croma']

export function parseOffer(text, ts = Date.now()) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t || BANKISH_RX.test(t)) return null                      // bank txns are never offers
  const val = t.match(OFFER_VALUE_RX)
  if (!val) return null
  const merchant = KNOWN_MERCHANTS.find(m => t.toLowerCase().includes(m)) || null
  if (!merchant) return null                                     // unattributable promo = noise
  let expiry = null
  const em = t.match(OFFER_EXP_RX)
  if (em) {
    let raw = em[1].replace(/(\d)(st|nd|rd|th)/, '$1')
    // Indian dates are DD/MM/YYYY — JS parses slashes as MM/DD, so swap when day-first is obvious.
    const dm = raw.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2,4})$/)
    if (dm) raw = `${dm[3].length === 2 ? '20' + dm[3] : dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`
    const parsed = new Date(raw)
    if (!isNaN(parsed)) {
      if (parsed.getFullYear() < 2020) parsed.setFullYear(new Date().getFullYear())
      // LOCAL components, not toISOString — UTC shift moved "24 Jul" back a day (IST, again).
      expiry = `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`
    }
  }
  return { merchant, value: val[0].trim(), code: t.match(OFFER_CODE_RX)?.[1] || null,
           desc: t.slice(0, 160), expiry, seenTs: ts, used: false }
}

// ── Ingestion — new messages since the last scan (chat.db, the proven OTP read path) ─────────
function appleTime(unixSec) { return Math.round((unixSec - 978307200) * 1e9) }

export function scanMessages() {
  const state = loadJson(STATE, { lastMsgTs: Math.floor(Date.now() / 1000) - 86400, seen: [] })
  const seen = new Set(state.seen || [])
  const out = { txns: 0, offers: 0 }
  let rows = []
  try {
    const sql = `SELECT COALESCE(text,''), COALESCE(hex(attributedBody),''), CAST(date/1000000000 + 978307200 AS INTEGER) FROM message WHERE date > ${appleTime(state.lastMsgTs)} AND is_from_me=0 ORDER BY date ASC LIMIT 400`
    const raw = execFileSync('sqlite3', ['-readonly', '-separator', '\x1f', CHAT_DB, sql], { encoding: 'utf8', timeout: 8000 })
    rows = raw.split('\n').filter(Boolean).map(l => {
      const p = l.split('\x1f')
      return { text: (p[0] && p[0].trim()) ? p[0] : textFromAttributedBody(p[1] || ''), ts: parseInt(p[2] || '0', 10) }
    }).filter(r => r.text)
  } catch { return out }                                          // no Full Disk Access / locked

  const offers = loadJson(OFFERS, [])
  for (const r of rows) {
    state.lastMsgTs = Math.max(state.lastMsgTs, r.ts)
    const txn = parseTransaction(r.text, r.ts * 1000)
    if (txn) {
      const key = txn.ref || sha(`${txn.amount}|${txn.dir}|${r.text.slice(0, 80)}`)
      if (seen.has(key)) continue
      seen.add(key)
      try { fs.appendFileSync(LEDGER, JSON.stringify({ ...txn, source: 'sms', key }) + '\n') } catch {}
      out.txns++
      recordSubCharge(txn)
      continue
    }
    const offer = parseOffer(r.text, r.ts * 1000)
    if (offer) {
      const key = sha(`${offer.merchant}|${offer.value}|${offer.code || offer.desc.slice(0, 40)}`)
      if (seen.has(key)) continue
      seen.add(key)
      offers.push({ ...offer, key })
      out.offers++
    }
  }
  // keep offers fresh: drop expired >7d ago and used ones >30d old
  const now = Date.now()
  const kept = offers.filter(o => !(o.expiry && new Date(o.expiry).getTime() < now - 7 * 86400_000)
                              && !(o.used && now - o.seenTs > 30 * 86400_000))
  saveJson(OFFERS, kept)
  state.seen = [...seen].slice(-3000)
  saveJson(STATE, state)
  return out
}

// ── Ledger queries — "how much did I spend this month / on swiggy?" ──────────────────────────
export function ledgerEntries({ days = 30, merchant = null, dir = null } = {}) {
  const cutoff = Date.now() - days * 86400_000
  let rows = []
  try {
    rows = fs.readFileSync(LEDGER, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && e.ts >= cutoff)
  } catch {}
  if (merchant) rows = rows.filter(e => (e.merchant || '').toLowerCase().includes(merchant.toLowerCase()) || (e.text || '').toLowerCase().includes(merchant.toLowerCase()))
  if (dir) rows = rows.filter(e => e.dir === dir)
  return rows
}
export function spendSummary({ days = 30, merchant = null } = {}) {
  const rows = ledgerEntries({ days, merchant })
  const spent = rows.filter(e => e.dir === 'debit').reduce((s, e) => s + e.amount, 0)
  const received = rows.filter(e => e.dir === 'credit').reduce((s, e) => s + e.amount, 0)
  const byMerchant = {}
  for (const e of rows.filter(e => e.dir === 'debit' && e.merchant)) byMerchant[e.merchant] = (byMerchant[e.merchant] || 0) + e.amount
  const top = Object.entries(byMerchant).sort((a, b) => b[1] - a[1]).slice(0, 5)
  return { days, spent: Math.round(spent), received: Math.round(received), count: rows.length, top }
}

// ── Offers — contextual surfacing ────────────────────────────────────────────────────────────
export function offersFor(merchantOrText) {
  const t = String(merchantOrText || '').toLowerCase()
  const now = Date.now()
  return loadJson(OFFERS, []).filter(o => !o.used
    && (!o.expiry || new Date(o.expiry).getTime() >= now - 86400_000)
    && t.includes(o.merchant))
}
export function listOffers() {
  const now = Date.now()
  return loadJson(OFFERS, []).filter(o => !o.used && (!o.expiry || new Date(o.expiry).getTime() >= now - 86400_000))
    .sort((a, b) => (a.expiry || '9999') < (b.expiry || '9999') ? -1 : 1)
}
export function expiringOffers(withinDays = 2) {
  const now = Date.now()
  return listOffers().filter(o => o.expiry && new Date(o.expiry).getTime() - now < withinDays * 86400_000 && new Date(o.expiry).getTime() >= now - 86400_000)
}

// ── Subscriptions — recurring charges + usage cross-reference ────────────────────────────────
const SUB_MERCHANTS_RX = /netflix|spotify|prime|hotstar|disney|youtube\s?premium|apple|icloud|google\s?one|zee5|sonyliv|jiocinema|crunchyroll|audible|linkedin|canva|notion|chatgpt|openai|claude|github|adobe|office|microsoft/i
function recordSubCharge(txn) {
  if (txn.dir !== 'debit' || !txn.merchant) return
  if (!SUB_MERCHANTS_RX.test(txn.merchant) && txn.amount > 3000) return   // big one-offs aren't subs
  const subs = loadJson(SUBS, {})
  const key = txn.merchant.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)
  const s = subs[key] || { name: txn.merchant, charges: [] }
  s.charges = [...(s.charges || []), { ts: txn.ts, amount: txn.amount }].slice(-12)
  // recurring = 2+ charges of similar amount ~monthly/annually apart
  if (s.charges.length >= 2) {
    const [a, b] = s.charges.slice(-2)
    const gapD = Math.abs(a.ts - b.ts) / 86400_000
    const similar = Math.abs(a.amount - b.amount) <= Math.max(20, a.amount * 0.15)
    if (similar && ((gapD > 25 && gapD < 35) || (gapD > 350 && gapD < 380))) {
      s.recurring = true
      s.cycle = gapD < 40 ? 'monthly' : 'yearly'
      s.amount = b.amount
    }
  }
  s.lastCharge = txn.ts
  subs[key] = s
  saveJson(SUBS, subs)
}
export function listSubscriptions() {
  return Object.entries(loadJson(SUBS, {})).map(([key, s]) => ({ key, ...s }))
}
// Days since a usage signal for a subscription name — cross-refs what Junior already observes:
// screen text (30d recall), watch platforms, now-playing sources. -1 = no signal found at all.
export async function daysSinceUsed(name) {
  const n = String(name).toLowerCase().split(/\s/)[0]
  let latest = 0
  try {
    const { searchScreenMemory } = await import('../../observer/screenMemory.js')
    for (const hit of (searchScreenMemory(n, { max: 3, days: 45 }) || [])) {
      const t = new Date(hit.ts).getTime(); if (t > latest) latest = t
    }
  } catch {}
  try {
    const wf = path.join(J, 'watch_history.jsonl')
    const rows = fs.readFileSync(wf, 'utf8').trim().split('\n').slice(-300)
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    for (const w of rows) if ((w.platform || '').toLowerCase().includes(n)) {
      const t = new Date(w.endedAt || w.startedAt).getTime(); if (t > latest) latest = t
    }
  } catch {}
  try {
    const nf = path.join(J, 'nowplaying_events.jsonl')
    const rows = fs.readFileSync(nf, 'utf8').trim().split('\n').slice(-500)
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    for (const e of rows) if ((e.source || '').toLowerCase().includes(n)) {
      const t = new Date(e.ts).getTime(); if (t > latest) latest = t
    }
  } catch {}
  return latest ? Math.floor((Date.now() - latest) / 86400_000) : -1
}

// Weekly review: unused recurring subs → ONE butler card each (Decisions Center; never auto-cancel).
export async function subscriptionReview() {
  const cards = []
  for (const s of listSubscriptions().filter(s => s.recurring)) {
    const idle = await daysSinceUsed(s.name)
    if (idle >= 30 || idle === -1) {
      const wasted = s.cycle === 'monthly' ? s.amount : Math.round((s.amount / 12))
      try {
        const { recordDecision } = await import('../../utils/decisions.js')
        recordDecision({
          title: `Cancel ${s.name}?`,
          question: `Sir — you're paying ₹${s.amount}/${s.cycle === 'monthly' ? 'month' : 'year'} for ${s.name}${idle > 0 ? ` and haven't used it in ${idle} days` : ` and I can't find any recent use of it`}. That's ~₹${wasted} going out for nothing. Shall I take care of cancelling it?`,
          text: `If you approve, I'll open the cancellation flow and walk it through — nothing is cancelled without this yes.`,
          options: [
            { label: 'Yes — cancel it', command: `cancel my ${s.name} subscription` },
            { label: 'Keep it', command: null },
          ],
        })
        cards.push(s.name)
      } catch {}
    }
  }
  return cards
}
