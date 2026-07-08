// speakNumbers.js — verbalize numbers by TYPE before they hit the TTS engine.
//
// The problem: a TTS engine reads "9056662843" as "nine billion, fifty-six million…" and "₹100000"
// wrong. Junior must say a PHONE number digit-by-digit ("nine oh five six six six…"), MONEY as a
// cardinal amount ("one hundred thousand rupees"), an OTP as digits, a YEAR as "twenty twenty-six",
// a PERCENT as "seventy-two percent", and a plain count as a cardinal. We pre-verbalize the text to
// WORDS so the TTS engine just reads words and can't guess wrong. Universal to every persona.
//
// Applied in the spoken (TTS) path only — chat text keeps its digits.

const ONES = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen']
const TENS = ['','','twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety']
const SCALES = ['','thousand','million','billion','trillion']

function under1000(n) {
  let w = ''
  if (n >= 100) { w += ONES[Math.floor(n / 100)] + ' hundred'; n %= 100; if (n) w += ' and ' }
  if (n >= 20) { w += TENS[Math.floor(n / 10)]; if (n % 10) w += '-' + ONES[n % 10] }
  else if (n > 0) w += ONES[n]
  return w.trim()
}

// Cardinal: 100950 → "one hundred thousand nine hundred and fifty" (Western scale).
export function numberToWords(num) {
  num = Math.trunc(Math.abs(num))
  if (num === 0) return 'zero'
  const groups = []
  while (num > 0) { groups.push(num % 1000); num = Math.floor(num / 1000) }
  const parts = []
  for (let i = groups.length - 1; i >= 0; i--) {
    if (!groups[i]) continue
    parts.push(under1000(groups[i]) + (SCALES[i] ? ' ' + SCALES[i] : ''))
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

// Digit-by-digit: "9056" → "nine oh five six" (0 → "oh" for phone/OTP-style reads).
function digitsToWords(str, zero = 'oh') {
  return String(str).replace(/\D/g, '').split('').map(d => d === '0' ? zero : ONES[+d]).join(' ')
}

function decimalToWords(str) {
  const [intPart, frac] = String(str).split('.')
  const head = numberToWords(parseInt(intPart, 10) || 0)
  if (frac == null) return head
  return `${head} point ${frac.split('').map(d => ONES[+d]).join(' ')}`
}

function yearToWords(y) {
  y = parseInt(y, 10)
  if (y >= 2000 && y <= 2009) return 'two thousand' + (y % 10 ? ' ' + ONES[y % 10] : '')
  const hi = Math.floor(y / 100), lo = y % 100
  const loWords = lo === 0 ? 'hundred' : (lo < 10 ? 'oh ' + ONES[lo] : under1000(lo))
  return `${under1000(hi)} ${loWords}`.trim()
}

const CURRENCY = { '₹': 'rupees', 'rs': 'rupees', 'inr': 'rupees', '$': 'dollars', 'usd': 'dollars', '€': 'euros', '£': 'pounds' }

// Main: scan text, classify each number by context, replace with words. Order matters — the most
// specific patterns run first and consume their digits, so the generic cardinal pass can't re-grab
// them.
export function speakNumbers(text) {
  if (!text) return text
  let s = String(text)

  // 1. MONEY — symbol/word currency → cardinal + currency. Indian grouping (1,00,000) or Western.
  s = s.replace(/(₹|\$|€|£)\s?([\d,]+(?:\.\d+)?)/g, (_, sym, num) => {
    const n = parseFloat(num.replace(/,/g, ''))
    return `${decimalToWords(String(n))} ${CURRENCY[sym] || ''}`.trim()
  })
  s = s.replace(/\b(?:rs\.?|inr|usd)\s?([\d,]+(?:\.\d+)?)/gi, (_, num) => {
    const n = parseFloat(num.replace(/,/g, ''))
    return `${decimalToWords(String(n))} rupees`
  })
  s = s.replace(/([\d,]+(?:\.\d+)?)\s?(rupees|rs|dollars|euros|pounds)\b/gi, (_, num, cur) => {
    const n = parseFloat(num.replace(/,/g, ''))
    return `${decimalToWords(String(n))} ${/^rs$/i.test(cur) ? 'rupees' : cur.toLowerCase()}`
  })

  // 2. PERCENT
  s = s.replace(/([\d,]+(?:\.\d+)?)\s?%/g, (_, num) => `${decimalToWords(num.replace(/,/g, ''))} percent`)

  // 3. TIME — 5:30 → "five thirty", 5:00 → "five o'clock"
  s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => {
    const hw = under1000(parseInt(h, 10))
    if (m === '00') return `${hw} o'clock`
    const mm = parseInt(m, 10)
    return `${hw} ${mm < 10 ? 'oh ' + ONES[mm] : under1000(mm)}`
  })

  // 4. PHONE — 10-digit (optionally +91/0 prefixed, spaced/dashed), or after a phone-ish word →
  //    digit-by-digit. Covers 9056662843, +91 90566 62843, "number is 98765-43210".
  s = s.replace(/(?:\+?91[\s-]?|0)?(\d[\d\s-]{8,}\d)/g, (m) => {
    const digits = m.replace(/\D/g, '')
    return (digits.length === 10 || digits.length === 12) ? digitsToWords(digits) : m
  })
  s = s.replace(/\b(phone|mobile|number|cell|whatsapp|call(?:\s+me)?(?:\s+at|\s+on)?|contact)\b([^\d]{0,8})(\d[\d\s-]{4,}\d)/gi,
    (_, w, sep, num) => `${w}${sep}${digitsToWords(num)}`)

  // 5. OTP / PIN / CODE — digits near these words → digit-by-digit
  s = s.replace(/\b(otp|o\.t\.p|code|pin|password|passcode|verification(?:\s+code)?)\b([^\d]{0,12})(\d{3,8})/gi,
    (_, w, sep, num) => `${w}${sep}${digitsToWords(num)}`)

  // 6. YEAR — a standalone 1900-2099, especially in year context
  s = s.replace(/\b(19|20)(\d{2})\b/g, (m) => {
    const y = parseInt(m, 10)
    return (y >= 1900 && y <= 2099) ? yearToWords(m) : m
  })

  // 7. Remaining plain numbers → cardinal (with decimals + comma grouping)
  s = s.replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g, (m) => decimalToWords(m.replace(/,/g, '')))  // 1,234,567
  s = s.replace(/\b\d+\.\d+\b/g, (m) => decimalToWords(m))                                          // 3.14
  s = s.replace(/\b\d+\b/g, (m) => m.length >= 7 ? digitsToWords(m, 'zero') : numberToWords(parseInt(m, 10)))  // long leftover = read as digits

  return s.replace(/\s{2,}/g, ' ').trim()
}
