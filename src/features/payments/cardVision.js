/**
 * cardVision.js — read a payment card from a PHOTO, entirely on-device.
 *
 * Manvir: "typing card details is real work — what if I just send a card photo?"
 * A card is the most sensitive thing there is, so this NEVER touches the cloud vision path — it
 * uses the LOCAL gemma model (Ollama) only. Extract → Luhn-check (catches OCR slips) → save
 * number/expiry/name to the encrypted Keychain → the CALLER deletes the photo. CVV is never read
 * or stored (it's prompted per-pay).
 */

import { MODELS } from '../../constants.js'
import { OLLAMA_URL } from '../../constants.js'

const CARD_HINT = /\b(card|debit|credit|visa|mastercard|rupay|amex)\b/i
export function looksLikeCardRequest(text) {
  const t = String(text || '')
  return /\b(save|store|add|here('?s)?|use|my)\b.*\bcard\b/i.test(t) || /\bcard\b.*\b(photo|pic|image|details|number)\b/i.test(t) || /^\s*(save|add|store)\s+card\s*$/i.test(t)
}

// Luhn checksum — a valid card number passes; a misread digit almost always fails.
function luhnOk(num) {
  const s = String(num).replace(/\D/g, '')
  if (s.length < 12 || s.length > 19) return false
  let sum = 0, alt = false
  for (let i = s.length - 1; i >= 0; i--) {
    let d = +s[i]
    if (alt) { d *= 2; if (d > 9) d -= 9 }
    sum += d; alt = !alt
  }
  return sum % 10 === 0
}

// Ask the LOCAL multimodal model to read the card. Returns { cardNumber, expiry, name } | { error }.
export async function extractCard(base64) {
  const prompt = `You are reading a photo of a payment card. Extract ONLY what is printed on it.
Reply with STRICT JSON, nothing else:
{"number":"<the 12-19 digit card number, digits only>","expiry":"<MM/YY>","name":"<name on card, or empty>"}
If a field isn't visible, use "". Do NOT read or output the CVV/CVC (the 3-digit code). Do not guess.`
  let resp = ''
  try {
    const r = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODELS.GEMMA, prompt, images: [base64], stream: false, options: { temperature: 0 } }),
      signal: AbortSignal.timeout(45000),
    })
    resp = (await r.json())?.response || ''
  } catch (e) { return { error: `vision failed: ${e.message}` } }

  let j
  try { j = JSON.parse(resp.slice(resp.indexOf('{'), resp.lastIndexOf('}') + 1)) } catch { return { error: 'could not read the card clearly' } }
  const cardNumber = String(j.number || '').replace(/\D/g, '')
  if (!cardNumber) return { error: 'no card number found in the photo' }
  if (!luhnOk(cardNumber)) return { error: 'the card number didn\'t read cleanly (checksum failed) — try a sharper, straight-on photo' }
  let expiry = String(j.expiry || '').replace(/[^\d/]/g, '')
  const em = expiry.match(/(\d{1,2})\D+(\d{2,4})/)
  if (em) expiry = `${em[1].padStart(2, '0')}/${em[2].slice(-2)}`
  return { cardNumber, expiry, name: String(j.name || '').trim() }
}

// Full flow: read → save (no CVV) → return a safe confirmation (last-4 only; the number is NEVER
// logged or returned in full). Returns { ok, last4, expiry } | { ok:false, message }.
export async function saveCardFromPhoto(base64) {
  const c = await extractCard(base64)
  if (c.error) return { ok: false, message: c.error }
  const { savePaymentProfile } = await import('../../tools/keychain.js')
  const ok = await savePaymentProfile({ cardNumber: c.cardNumber, expiry: c.expiry, name: c.name || 'Manvir Singh' })
  if (!ok) return { ok: false, message: 'read the card but couldn\'t write it to the Keychain' }
  return { ok: true, last4: c.cardNumber.slice(-4), expiry: c.expiry }
}
