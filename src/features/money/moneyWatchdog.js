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

// ── UNIVERSAL transaction parser ─────────────────────────────────────────────
// Not a regex per bank (whack-a-mole) — a FORMAT-AGNOSTIC pairing: find every direction word
// (debited/spent/credited/…) and every amount in the message, pair each direction word with its
// NEAREST amount, and take the tightest pair. Amounts that belong to balances/limits ("Avl Bal
// Rs 15,000", "Avl Lmt") are excluded, so "debited Rs 500 … Avl Bal Rs 15,000" reads ₹500.
// Works for currency-marked (Rs/INR/₹) and bare ("debited by 85.0") amounts alike.
// UNIVERSAL by design (Manvir: "diff language, currency, rules — anything can be diff"):
// bank-words, direction verbs and currencies cover the world's common forms — and anything the
// deterministic layer still can't read falls through to the LOCAL MODEL extractor (below), so an
// unanticipated origin degrades to "parsed a few minutes later", never "lost".
// NOTE: JS \b is ASCII-only — it silently NEVER matches Devanagari/Gurmukhi, so non-Latin
// scripts get their own boundary-free patterns (tested: \b(डेबिट)\b matches nothing, ever).
const BANKISH_RX = /\b(a\/c|acct|account|card|upi|imps|neft|rtgs|ref(?:\s?no)?|avl\s?bal|vpa|txn|atm|autopay|e-?mandate|iban|swift|cuenta|compte|konto|conta)\b/i
const BANKISH_NOLATIN = /(खाता|खाते|ਖਾਤਾ|ਖਾਤੇ|बैंक|ਬੈਂਕ)/
const DEBIT_WORDS  = /\b(debited|spent|paid|sent|deducted|withdrawn|charged|purchase(?:\s+of)?|payment\s+of|txn\s+of|transferred|debitado|pagado|enviado|débité|payé|retiré|abgebucht|gezahlt|addebitato|kata|kaate|bheja|debit\s+(?:kiya|hua|hue))\b/gi
const CREDIT_WORDS = /\b(credited|received|deposited|refund(?:ed)?|cashback\s+of|reversed|acreditado|recibido|reçu|crédité|gutgeschrieben|erhalten|accreditato|jama|prapt|credit\s+(?:kiya|hua|hue))\b/gi
const DEBIT_NOLATIN  = /(कट(?:े|ा)?\s*(?:गए|गया)?|काटे|भेजे|डेबिट|भुगतान|निकाले|ਕੱਟੇ|ਭੇਜੇ|ਡੈਬਿਟ)/g
const CREDIT_NOLATIN = /(जमा|प्राप्त|क्रेडिट|मिले|ਜਮਾ|ਮਿਲੇ|ਕ੍ਰੈਡਿਟ)/g
// Currency-aware: symbol/code before OR after the number; European decimal-comma normalized.
const CUR_MAP = { '₹': 'INR', 'rs': 'INR', 'rs.': 'INR', 'inr': 'INR', '$': 'USD', 'usd': 'USD', 'us$': 'USD', '€': 'EUR', 'eur': 'EUR', '£': 'GBP', 'gbp': 'GBP', 'aed': 'AED', 'sar': 'SAR', 'sgd': 'SGD', 'aud': 'AUD', 'cad': 'CAD', '¥': 'JPY', 'jpy': 'JPY', 'pkr': 'PKR', 'npr': 'NPR', 'bdt': 'BDT', 'cny': 'CNY' }
const CUR_TOKEN = '(?:INR|Rs\\.?|₹|USD|US\\$|\\$|EUR|€|GBP|£|AED|SAR|SGD|AUD|CAD|JPY|¥|PKR|NPR|BDT|CNY)'
const AMOUNT_ANY = new RegExp(
  `(?:(${CUR_TOKEN})\\s*([\\d.,]+))|(?:([\\d.,]+)\\s*(${CUR_TOKEN}))|\\b(?:by|of|for)\\s+([\\d,]+\\.\\d{1,2})\\b`, 'gi')
function normAmount(s) {
  let t = String(s)
  if (/^\d{1,3}(\.\d{3})*,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.')   // 1.234,56 → 1234.56
  else if (/^\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.')                                // 12,50 → 12.50
  else t = t.replace(/,/g, '')                                                             // 12,499 → 12499
  return parseFloat(t)
}
const BAL_NEAR_RX  = /\b(avl|available|bal(?:ance)?|lmt|limit|o\/?s)\b/i
// Case-tolerant on the little words (At/On/To — banks capitalize freely: "At ANTHROPIC* CLAUDE SUB
// On 2026-07-05"), strict uppercase-start on the merchant capture itself.
const MERCHANT_RX = /(?:to\s+VPA\s+([a-z0-9._-]+)@|[Aa]t\s+([A-Z][A-Za-z0-9 &.*_'-]{2,30}?)(?:\s+[Oo]n|\s+[Rr]ef|\s+[Aa]vl|\s+[Bb]al|\.|,)|(?:trf\s+)?[Tt]o\s+([A-Z][A-Za-z0-9 &._'-]{2,28}?)(?:\s+[Oo]n|\s+[Rr]ef|\s+[Aa]vl|\.|,)|[Ff]or\s+([A-Z][A-Za-z][A-Za-z0-9 &._'-]{1,28}?)(?:\s+[Oo]n|\s+[Rr]ef|\.|,)|[Ii]nfo:?\s*[A-Z]+[\s\/][A-Z0-9]+[\s\/]([A-Za-z0-9 ._-]{3,24})|(?:ME\s+DC|SI|ECOM|POS)\s+\S+\s+([A-Z][A-Z .]{3,24}))/
const REF_RX = /(?:ref(?:\s?no)?\.?\s*:?\s*|utr\s*:?\s*|txn\s?id\s*:?\s*)([A-Za-z0-9]{6,22})/i
const ACCT_RX = /(?:a\/c|acct|account|card)\s*(?:no\.?\s*)?[Xx*]*(\d{3,6})/i

function findAll(rx, t) {
  const out = []
  rx.lastIndex = 0
  let m
  while ((m = rx.exec(t)) !== null) out.push({ index: m.index, raw: m[0], groups: m.slice(1) })
  return out
}

export function parseTransaction(text, ts = Date.now()) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t || !(BANKISH_RX.test(t) || BANKISH_NOLATIN.test(t))) return null
  if (/\b(otp|one[-\s]?time|do\s+not\s+share|verification\s+code)\b/i.test(t)) return null   // OTP mentions amounts — never a txn record

  // Candidate amounts + their currency (excluding balance/limit figures nearby).
  const amounts = findAll(AMOUNT_ANY, t)
    .map(a => {
      const [curBefore, numAfterCur, numBeforeCur, curAfter, bareNum] = a.groups
      const num = numAfterCur ?? numBeforeCur ?? bareNum
      const curRaw = (curBefore || curAfter || '').toLowerCase().replace(/\s/g, '')
      return { ...a, val: normAmount(num), currency: CUR_MAP[curRaw] || (curRaw ? curRaw.toUpperCase() : 'INR') }
    })
    .filter(a => Number.isFinite(a.val) && a.val > 0 && a.val <= 10_000_000)
    .filter(a => !BAL_NEAR_RX.test(t.slice(Math.max(0, a.index - 14), a.index)))
  if (!amounts.length) return null

  // Direction words with positions; pair each with its nearest surviving amount.
  const dirs = [...findAll(DEBIT_WORDS, t).map(d => ({ ...d, dir: 'debit' })),
                ...findAll(CREDIT_WORDS, t).map(d => ({ ...d, dir: 'credit' })),
                ...findAll(DEBIT_NOLATIN, t).map(d => ({ ...d, dir: 'debit' })),
                ...findAll(CREDIT_NOLATIN, t).map(d => ({ ...d, dir: 'credit' }))]
  if (!dirs.length) return null
  let best = null
  for (const d of dirs) for (const a of amounts) {
    const dist = Math.abs(a.index - d.index)
    if (dist <= 60 && (!best || dist < best.dist)) best = { dist, dir: d.dir, amount: a.val, currency: a.currency }
  }
  if (!best) return null

  const mm = t.match(MERCHANT_RX)
  const merchant = (mm ? (mm[1] || mm[2] || mm[3] || mm[4] || mm[5] || mm[6]) : '').trim().replace(/\s{2,}/g, ' ') || null
  // The bank often DECLARES recurrence in the SMS itself: SI (standing instruction), e-mandate,
  // AutoPay, NACH. That's the universal subscription signal — no merchant name list needed.
  const mandate = /\bSI\b/.test(t) || /\b(e-?mandate|auto-?pay|nach|standing\s+instruction|recurring)\b/i.test(t)
  return { ts, amount: best.amount, currency: best.currency, dir: best.dir, merchant, mandate,
           account: t.match(ACCT_RX)?.[1] || null, ref: t.match(REF_RX)?.[1] || null, text: t.slice(0, 200) }
}

// ── The universality guarantee: model-extraction fallback ────────────────────
// A bank-shaped message the deterministic layer can't read (new country, new language, new
// format) is queued, and the LOCAL model extracts {amount, currency, dir, merchant} within
// minutes. Deterministic first (fast, exact), model second (universal) — origin never matters.
const UNPARSED = path.join(J, 'money_unparsed.jsonl')
export async function extractWithModel(max = 3) {
  let rows = []
  try { rows = fs.readFileSync(UNPARSED, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return 0 }
  if (!rows.length) return 0
  const batch = rows.slice(0, max)
  let done = 0
  for (const r of batch) {
    try {
      const { callLLM } = await import('../../agent/callLLM.js')
      const res = await callLLM([
        { role: 'system', content: 'Extract the bank transaction from the message, ANY language/currency. Reply ONLY JSON: {"amount":<number>,"currency":"<ISO code>","dir":"debit"|"credit","merchant":"<name or null>"} or {"none":true} if it is not a completed transaction (OTP/promo/balance-only).' },
        { role: 'user', content: r.text.slice(0, 300) },
      ], null, undefined, 0, null, { maxTokens: 90, think: false })
      const j = JSON.parse(String(res?.content ?? res).match(/\{[\s\S]*\}/)?.[0] || '{}')
      if (!j.none && Number.isFinite(j.amount) && j.amount > 0 && (j.dir === 'debit' || j.dir === 'credit')) {
        const txn = { ts: r.ts, amount: j.amount, currency: String(j.currency || 'INR').toUpperCase().slice(0, 3),
                      dir: j.dir, merchant: j.merchant || null, mandate: false, account: null, ref: null, text: r.text.slice(0, 200) }
        const recent = ledgerEntries({ since: txn.ts - 37 * 3600_000, until: txn.ts + 37 * 3600_000 })
        if (!isDuplicateTxn(recent, txn)) {
          fs.appendFileSync(LEDGER, JSON.stringify({ ...txn, source: 'sms-model', key: sha(r.text.slice(0, 80)) }) + '\n')
          recordSubCharge(txn)
        }
      }
      done++
    } catch { break }                                    // model busy — retry next cycle, keep queue
  }
  const rest = rows.slice(done)
  try { fs.writeFileSync(UNPARSED, rest.length ? rest.map(x => JSON.stringify(x)).join('\n') + '\n' : '') } catch {}
  return done
}

// One real debit often triggers TWO bank alerts (card SMS + account SMS, different wording, no
// shared ref) — seen live: Manvir's ₹20,907.95 Anthropic charge landed twice. Same direction +
// same amount within 6h = the same money moving once.
export function isDuplicateTxn(existingRows, txn) {
  // Exact-amount twins: big amounts get a wide window (consolidated account alerts arrive hours
  // later); small ones stay tight (two ₹59 chai payments in one day are both real).
  const windowMs = (txn.amount >= 500 ? 36 : 6) * 3600_000
  return existingRows.some(e => e.dir === txn.dir && Math.abs(e.amount - txn.amount) < 0.01
    && Math.abs(e.ts - txn.ts) < windowMs)
}
// The double-alert twin sometimes carries the merchant the first alert lacked — upgrade in place.
function upgradeMerchant(txn) {
  try {
    const rows = fs.readFileSync(LEDGER, 'utf8').trim().split('\n')
    let changed = false
    const out = rows.map(l => {
      try {
        const e = JSON.parse(l)
        if (!changed && e.dir === txn.dir && Math.abs(e.amount - txn.amount) < 0.01
            && Math.abs(e.ts - txn.ts) < 37 * 3600_000 && (!e.merchant || (txn.mandate && !e.mandate))) {
          if (!e.merchant && txn.merchant) e.merchant = txn.merchant
          if (txn.mandate) e.mandate = true
          changed = true
          return JSON.stringify(e)
        }
        return l
      } catch { return l }
    })
    if (changed) fs.writeFileSync(LEDGER, out.join('\n') + '\n')
  } catch {}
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

export function scanMessages({ backfillDays = null } = {}) {
  const state = loadJson(STATE, { lastMsgTs: Math.floor(Date.now() / 1000) - 86400, seen: [] })
  if (backfillDays) state.lastMsgTs = Math.floor(Date.now() / 1000) - backfillDays * 86400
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
      // double-alert guard: the same debit arriving as two differently-worded SMS
      const recent = ledgerEntries({ since: txn.ts - 37 * 3600_000, until: txn.ts + 37 * 3600_000 })
      if (isDuplicateTxn(recent, txn)) {
        // keep the richer record: the twin often carries what the first alert lacked — the
        // merchant, and crucially the SI/mandate flag (the bank's own "this is recurring").
        if (txn.merchant || txn.mandate) upgradeMerchant(txn)
        if (txn.mandate) recordSubCharge(txn)              // bank-declared recurring must register
        continue
      }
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
      continue
    }
    // Bank-shaped but unreadable by the deterministic layer (new language/format/currency) →
    // model-extraction queue. Origin never matters; worst case it's parsed minutes later.
    if (BANKISH_RX.test(r.text) && /\d/.test(r.text)
        && !/\b(otp|one[-\s]?time|do\s+not\s+share|verification)\b/i.test(r.text)) {
      const key = sha('unp|' + r.text.slice(0, 80))
      if (!seen.has(key)) {
        seen.add(key)
        try { fs.appendFileSync(UNPARSED, JSON.stringify({ ts: r.ts * 1000, text: r.text.slice(0, 320) }) + '\n') } catch {}
        out.queued = (out.queued || 0) + 1
      }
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
// since/until (ms) beat days — "this month" means the CALENDAR month, not "last 31 days"
// (Manvir: "my last payment doesn't mean it's from this month — take care of the timestamp").
export function ledgerEntries({ days = 30, since = null, until = null, merchant = null, dir = null } = {}) {
  const lo = since ?? (Date.now() - days * 86400_000)
  const hi = until ?? Infinity
  let rows = []
  try {
    rows = fs.readFileSync(LEDGER, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && e.ts >= lo && e.ts < hi)
  } catch {}
  if (merchant) rows = rows.filter(e => (e.merchant || '').toLowerCase().includes(merchant.toLowerCase()) || (e.text || '').toLowerCase().includes(merchant.toLowerCase()))
  if (dir) rows = rows.filter(e => e.dir === dir)
  return rows
}
// Human date for a ledger ts — always names the real day so "last payment" can't masquerade as recent.
export function whenLabel(ts) {
  const d = new Date(ts)
  const days = Math.floor((Date.now() - ts) / 86400_000)
  const date = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  return days === 0 ? `today (${date})` : days === 1 ? `yesterday (${date})` : `on ${date} — ${days} days ago`
}
// Currency-aware: totals NEVER mix currencies — the primary (most-used) currency headlines,
// others are reported alongside ("₹34,517 + $14.99"), each in its own unit.
const CUR_SYM = { INR: '₹', USD: '$', EUR: '€', GBP: '£', JPY: '¥' }
export const curFmt = (amt, cur = 'INR') => `${CUR_SYM[cur] || cur + ' '}${Math.round(amt).toLocaleString('en-IN')}`
export function spendSummary({ days = 30, since = null, until = null, merchant = null } = {}) {
  const rows = ledgerEntries({ days, since, until, merchant })
  const byCur = {}
  for (const e of rows) {
    const c = e.currency || 'INR'
    byCur[c] = byCur[c] || { spent: 0, received: 0 }
    byCur[c][e.dir === 'debit' ? 'spent' : 'received'] += e.amount
  }
  const primary = Object.entries(byCur).sort((a, b) => (b[1].spent + b[1].received) - (a[1].spent + a[1].received))[0]?.[0] || 'INR'
  const others = Object.entries(byCur).filter(([c]) => c !== primary)
    .map(([c, v]) => ({ currency: c, spent: Math.round(v.spent), received: Math.round(v.received) }))
  const byMerchant = {}
  for (const e of rows.filter(e => e.dir === 'debit' && e.merchant && (e.currency || 'INR') === primary)) byMerchant[e.merchant] = (byMerchant[e.merchant] || 0) + e.amount
  const top = Object.entries(byMerchant).sort((a, b) => b[1] - a[1]).slice(0, 5)
  return { days, currency: primary, spent: Math.round(byCur[primary]?.spent || 0), received: Math.round(byCur[primary]?.received || 0),
           others, count: rows.length, top }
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

// ── Subscriptions — UNIVERSAL detection: behavior + bank mandate flags, never name lists ─────
// Manvir: "a person can have any kind of membership — find another method." A subscription is
// defined by its PATTERN, not its merchant: (a) the bank marks the charge SI/e-mandate/AutoPay
// (declared recurring — one charge is enough), or (b) similar amounts from the same merchant at a
// regular interval (weekly/monthly/quarterly/yearly). Works for a gym, a milkman, or Anthropic.
const CYCLES = [['weekly', 6, 8.5], ['monthly', 25, 35], ['quarterly', 83, 97], ['yearly', 345, 385]]
function recordSubCharge(txn) {
  if (txn.dir !== 'debit' || !txn.merchant) return
  const subs = loadJson(SUBS, {})
  const key = txn.merchant.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)
  const s = subs[key] || { name: txn.merchant, charges: [] }
  s.charges = [...(s.charges || []), { ts: txn.ts, amount: txn.amount }].slice(-12)
  if (txn.mandate) { s.mandate = true; s.recurring = true; s.amount = txn.amount }   // bank said so
  if (s.charges.length >= 2) {
    const [a, b] = s.charges.slice(-2)
    const gapD = Math.abs(a.ts - b.ts) / 86400_000
    const similar = Math.abs(a.amount - b.amount) <= Math.max(20, a.amount * 0.15)
    const cyc = CYCLES.find(([, lo, hi]) => gapD >= lo && gapD <= hi)
    if (similar && cyc) { s.recurring = true; s.cycle = cyc[0]; s.amount = b.amount }
  }
  if (s.recurring && !s.cycle && s.charges.length < 2) s.cycle = 'unknown yet'
  s.lastCharge = txn.ts
  subs[key] = s
  saveJson(SUBS, subs)
}

// ── Merchant intelligence — every payment "known for what it is", universally ────────────────
// Deterministic hints seed the obvious; the LOCAL model classifies anything unknown ONCE and the
// answer is cached in merchants.json — so coverage grows to any company on earth, no lists.
const MERCHANTS_FILE = path.join(J, 'merchants.json')
const CATEGORY_HINTS = [
  [/swiggy|zomato|dominos|pizza|kfc|mcdonald|eatclub|box8/i, 'food delivery'],
  [/blinkit|zepto|bigbasket|jiomart|grofers|dmart|instamart/i, 'groceries'],
  [/uber|ola|rapido|redbus|irctc|makemytrip|goibibo|indigo|vistara/i, 'transport & travel'],
  [/amazon|flipkart|myntra|ajio|meesho|nykaa|croma|reliance/i, 'shopping'],
  [/netflix|hotstar|prime\s?video|spotify|youtube|zee5|sonyliv|bookmyshow/i, 'entertainment'],
  [/anthropic|claude|openai|chatgpt|github|google\s?one|icloud|notion|canva|adobe|microsoft/i, 'software & AI'],
  [/jio|airtel|vi\b|bsnl|recharge|electricity|water|gas|broadband|dth/i, 'utilities & recharge'],
  [/atm|cash/i, 'cash withdrawal'],
  [/tea|stall|store|kirana|mart\b/i, 'local shops'],
]
export function merchantInfo(name) {
  if (!name) return null
  const db = loadJson(MERCHANTS_FILE, {})
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)
  if (db[key]) return db[key]
  const hint = CATEGORY_HINTS.find(([rx]) => rx.test(name))
  if (hint) { db[key] = { name, category: hint[1], by: 'rule' }; saveJson(MERCHANTS_FILE, db); return db[key] }
  return null                                           // unknown → enrichMerchants() classifies it
}
// Classify unknown merchants with the local model (batched, cached forever). Called after scans.
export async function enrichMerchants(max = 5) {
  const db = loadJson(MERCHANTS_FILE, {})
  const names = new Set()
  for (const e of ledgerEntries({ days: 120 })) {
    if (!e.merchant) continue
    const key = e.merchant.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)
    if (!db[key] && !merchantInfo(e.merchant)) names.add(e.merchant)
    if (names.size >= max) break
  }
  if (!names.size) return 0
  let n = 0
  for (const name of names) {
    try {
      const { callLLM } = await import('../../agent/callLLM.js')
      const r = await callLLM([
        { role: 'system', content: 'You classify Indian payment merchants. Reply ONLY JSON: {"category":"<2-4 words>","what":"<one short line what this merchant is>"}' },
        { role: 'user', content: `Merchant string from a bank SMS: "${name}"` },
      ], null, undefined, 0, null, { maxTokens: 90, think: false })
      const j = JSON.parse(String(r?.content ?? r).match(/\{[\s\S]*\}/)?.[0] || '{}')
      if (j.category) {
        const key = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)
        db[key] = { name, category: String(j.category).slice(0, 40), what: String(j.what || '').slice(0, 90), by: 'model' }
        n++
      }
    } catch {}
  }
  if (n) saveJson(MERCHANTS_FILE, db)
  return n
}
export function listSubscriptions() {
  return Object.entries(loadJson(SUBS, {})).map(([key, s]) => ({ key, ...s }))
}
// Days since a usage signal for a subscription name — cross-refs what Junior already observes:
// screen text (30d recall), watch platforms, now-playing sources. -1 = no signal found at all.
export async function daysSinceUsed(name) {
  // Universal: try EVERY meaningful word of the merchant string. "ANTHROPIC* CLAUDE SUB" must
  // match usage of "claude" — first-word-only would call his most-used tool unused and offer to
  // cancel it. Generic filler words (sub, subscription, payment...) never count as usage.
  const SKIP = new Set(['sub', 'subs', 'subscription', 'payment', 'payments', 'india', 'pvt', 'ltd', 'the', 'com', 'renewal'])
  const words = String(name).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w.length >= 4 && !SKIP.has(w))
  if (!words.length) return -1
  let latest = 0
  try {
    const { searchScreenMemory } = await import('../../observer/screenMemory.js')
    for (const n of words) {
      for (const hit of (searchScreenMemory(n, { max: 3, days: 45 }) || [])) {
        const t = new Date(hit.ts).getTime(); if (t > latest) latest = t
      }
    }
  } catch {}
  try {
    const wf = path.join(J, 'watch_history.jsonl')
    const rows = fs.readFileSync(wf, 'utf8').trim().split('\n').slice(-300)
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    for (const w of rows) if (words.some(n => (w.platform || '').toLowerCase().includes(n))) {
      const t = new Date(w.endedAt || w.startedAt).getTime(); if (t > latest) latest = t
    }
  } catch {}
  try {
    const nf = path.join(J, 'nowplaying_events.jsonl')
    const rows = fs.readFileSync(nf, 'utf8').trim().split('\n').slice(-500)
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    for (const e of rows) if (words.some(n => (e.source || '').toLowerCase().includes(n))) {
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
      const cyc = s.cycle === 'monthly' ? 'month' : s.cycle === 'yearly' ? 'year' : s.cycle || 'cycle'
      const wasted = s.cycle === 'monthly' ? s.amount : Math.round((s.amount / 12))
      const info = merchantInfo(s.name)
      try {
        const { recordDecision } = await import('../../utils/decisions.js')
        recordDecision({
          title: `Cancel ${s.name}?`,
          question: `Sir — you're paying ₹${(s.amount || 0).toLocaleString('en-IN')}/${cyc} for ${s.name}${info?.what ? ` (${info.what})` : info?.category ? ` (${info.category})` : ''}${idle > 0 ? ` and haven't used it in ${idle} days` : ` and I can't find any recent use of it`}. That's ~₹${wasted.toLocaleString('en-IN')} a month going out for nothing. Shall I take care of cancelling it?`,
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
