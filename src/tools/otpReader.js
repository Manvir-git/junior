/**
 * otpReader.js — read a one-time code from Manvir's OWN accounts to finish a login.
 *
 * Manvir's point: Junior already reads his iMessage/SMS (chat.db) and Gmail, so it can
 * read the OTP those services send HIM and type it — this is his authorized assistant
 * completing HIS login on HIS account, not a bypass of someone else's 2FA.
 *
 * Scope + safety kept tight:
 *   - ONLY reads codes that arrived in the last few minutes (a fresh login in progress).
 *   - Reads SMS/iMessage (chat.db) first — that's where most OTPs land — then Gmail.
 *   - Returns the code to the caller (webPilot/actionLayer) to fill into an OTP field.
 *   - Card CVV / UPI-PIN are NOT OTPs and are never handled here — payment stays gated.
 */

import { execFileSync } from 'child_process'
import path from 'path'
import os from 'os'

const IMESSAGE_DB = path.join(os.homedir(), 'Library/Messages/chat.db')

// A 4–8 digit code sitting in an OTP-ish message. Captures the digits.
const CODE_NEAR_KEYWORD = /(?:otp|code|verification|one[-\s]?time|passcode|pin|is)\D{0,12}(\d{4,8})\b/i
const KEYWORD_AFTER_CODE = /\b(\d{4,8})\D{0,20}(?:otp|code|verification|one[-\s]?time|passcode)/i

// Email bodies are raw HTML — strip tags, decode the common entities, and remove the zero-width /
// soft-hyphen padding senders (Uber especially) stuff into the preheader. Without this, the code
// matcher grabbed "1999" out of `xmlns="http://www.w3.org/1999/xhtml"` — a false OTP. After
// stripping, the real code sits right after "...verification code:" and matches cleanly.
function htmlToText(s) {
  if (!s) return ''
  return String(s)
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&shy;|&zwnj;|&zwsp;|&nbsp;|&#8203;|&#847;|&#xad;/gi, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[­​‌‍͏⁠﻿]/g, '')   // soft hyphen + zero-width chars
    .replace(/\s+/g, ' ').trim()
}

function extractCode(text, hint = '') {
  if (!text) return null
  // If a hint (e.g. "amazon") is given, prefer messages that mention it.
  const t = String(text)
  let m = t.match(CODE_NEAR_KEYWORD) || t.match(KEYWORD_AFTER_CODE)
  if (m) return { code: m[1], text: t.slice(0, 140) }
  return null
}

// Apple stores message.date as nanoseconds since 2001-01-01.
function appleTimeCutoff(maxAgeSec) {
  const nowSec = Date.now() / 1000
  const cutoffUnix = nowSec - maxAgeSec
  return Math.round((cutoffUnix - 978307200) * 1e9)
}

// Modern macOS (Ventura+) stores the message body in `attributedBody` (an NSAttributedString
// typedstream blob) and leaves `text` NULL — so reading `text` alone finds NOTHING. Decode the
// blob: the plain text follows the "NSString" class marker, after a '+' and a length byte.
export function textFromAttributedBody(hex) {
  if (!hex) return ''
  try {
    const buf = Buffer.from(hex, 'hex')
    const marker = buf.indexOf('NSString')
    if (marker < 0) return ''
    let p = marker + 8
    while (p < buf.length && buf[p] !== 0x2b) p++      // '+' starts the string value
    if (p >= buf.length) return ''
    p++
    let len = buf[p++]
    if (len === 0x81) { len = buf[p] | (buf[p + 1] << 8); p += 2 }        // 2-byte length
    else if (len === 0x82) { len = buf.readUInt32LE(p); p += 4 }
    if (len <= 0 || p + len > buf.length) return ''
    return buf.slice(p, p + len).toString('utf8')
  } catch { return '' }
}

// SMS/iMessage OTP (the common case). Returns {code, source, text} | null.
function otpFromMessages(maxAgeSec, hint) {
  try {
    const cutoff = appleTimeCutoff(maxAgeSec)
    // Pull text AND the attributedBody blob (received messages only), WITH the arrival time (unix seconds) so
    // the caller can tell a FRESH code (just arrived for THIS request) from a stale one still in the window.
    const sql = `SELECT COALESCE(text,''), COALESCE(hex(attributedBody),''), CAST(date/1000000000 + 978307200 AS INTEGER) FROM message WHERE date > ${cutoff} AND is_from_me=0 ORDER BY date DESC LIMIT 30`
    const raw = execFileSync('sqlite3', ['-readonly', '-separator', '\x1f', IMESSAGE_DB, sql], { encoding: 'utf8', timeout: 6000 })
    const rows = raw.split('\n').filter(Boolean).map(line => {
      const parts = line.split('\x1f')
      const text = (parts[0] && parts[0].trim()) ? parts[0] : textFromAttributedBody(parts[1] || '')
      return { text, ts: parseInt(parts[2] || '0', 10) }
    }).filter(r => r.text)
    // hinted messages first (stable → keeps newest-first within the hinted set)
    const ranked = hint ? [...rows].sort((a, b) => (b.text.toLowerCase().includes(hint) ? 1 : 0) - (a.text.toLowerCase().includes(hint) ? 1 : 0)) : rows
    for (const r of ranked) {
      const hit = extractCode(r.text, hint)
      if (hit) return { code: hit.code, source: 'sms', text: hit.text, ts: r.ts }
    }
  } catch (e) { /* Full Disk Access or locked — fall through to Gmail */ }
  return null
}

// Gmail OTP (fallback — codes emailed instead of texted). GitHub, Google, Overleaf et al put the
// code in the BODY, not the subject ("[GitHub] Please verify your device" → code is inside). So
// subject-only reads found nothing (the "Junior isn't reading my GitHub email" bug, 2026-07-05).
// Now: search recent code-mail → read Gmail's `snippet` (holds the first ~100 chars, usually the
// code) → and if still nothing, fetch the FULL body of the top hits.
const mailTs = m => { const d = (m && (m.internalDate || m.date || m.timestamp)); if (!d) return 0; const n = typeof d === 'number' ? d : Date.parse(d); return Number.isFinite(n) ? Math.floor(n > 1e12 ? n / 1000 : n) : 0 }
async function otpFromGmail(maxAgeSec, hint) {
  try {
    const email = await import('./email.js').catch(() => ({}))
    if (typeof email.searchEmails !== 'function') return null
    const ageMin = Math.max(2, Math.ceil(maxAgeSec / 60))
    const q = `newer_than:${ageMin}m (otp OR code OR verification OR "one-time" OR verify OR "sign in")${hint ? ` ${hint}` : ''}`
    const mails = (await email.searchEmails({ query: q, maxResults: 6 })) || []

    // 1) subject + snippet first (instant — snippet usually already contains the code)
    for (const mail of mails) {
      const hit = extractCode(`${mail.subject || ''} ${mail.snippet || ''}`, hint)
      if (hit) return { code: hit.code, source: 'gmail', text: (mail.subject || mail.snippet || '').slice(0, 120), ts: mailTs(mail) }
    }
    // 2) fetch the FULL body of the top few — GitHub/Overleaf/Uber put the code in the BODY, not the
    // subject. Strip HTML first (raw email body is markup) so the matcher reads the visible text, not
    // digits hiding in tag attributes.
    if (typeof email.fetchEmail === 'function') {
      for (const mail of mails.slice(0, 3)) {
        try {
          const full = await email.fetchEmail({ messageId: mail.id })
          const hit = extractCode(`${full.subject || ''} ${htmlToText(full.body || full.snippet || '')}`, hint)
          if (hit) return { code: hit.code, source: 'gmail', text: (full.subject || '').slice(0, 120), ts: mailTs(full) || mailTs(mail) }
        } catch { /* next */ }
      }
    }
  } catch { /* Gmail not available */ }
  return null
}

// WhatsApp OTP (third sense). Uber & co. deliver codes over WhatsApp too ("a code by text or
// Whatsapp"). Junior's WhatsApp client (its own process) exposes /otp; we just ask it. Kept behind a
// short timeout so a slow/asleep client never stalls the login.
async function otpFromWhatsapp(maxAgeSec, hint) {
  try {
    const url = `http://localhost:3850/otp?maxAge=${Math.max(60, maxAgeSec)}&hint=${encodeURIComponent(hint || '')}`
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000)
    const r = await fetch(url, { signal: ctl.signal }).catch(() => null)
    clearTimeout(t)
    if (!r?.ok) return null
    const j = await r.json().catch(() => ({}))
    if (j?.code) return { code: String(j.code), source: 'whatsapp', text: j.text || '', ts: j.ts ? Math.floor(j.ts > 1e12 ? j.ts / 1000 : j.ts) : 0 }
  } catch { /* WhatsApp process down or not connected — fall through */ }
  return null
}

// Poll for a fresh OTP across ALL of Junior's senses — SMS/iMessage, Gmail, AND WhatsApp — retrying
// for up to `waitSec` (codes take a few seconds to arrive). hint (e.g. "uber") biases toward the
// right message. Whichever channel the code lands on, the login completes.
export async function waitForOTP({ waitSec = 40, maxAgeSec = 180, hint = '', notBeforeTs = 0 } = {}) {
  const h = String(hint || '').toLowerCase().split(/\s+/)[0] || ''
  // When anchored (notBeforeTs set), ONLY accept a code that ARRIVED at/after the request — this is what stops
  // Junior grabbing a stale code already sitting in the inbox, entering it, failing, and bailing right before
  // the real one lands. A source with no timestamp is treated as NOT fresh while anchored (so a fresh SMS wins).
  const fresh = r => r && r.code && (!notBeforeTs || (r.ts && r.ts >= notBeforeTs))
  const deadline = Date.now() + waitSec * 1000
  while (Date.now() < deadline) {
    const sms = otpFromMessages(maxAgeSec, h); if (fresh(sms)) return sms
    const wa = await otpFromWhatsapp(maxAgeSec, h); if (fresh(wa)) return wa
    const mail = await otpFromGmail(maxAgeSec, h); if (fresh(mail)) return mail
    await new Promise(r => setTimeout(r, 3000))
  }
  return null
}
