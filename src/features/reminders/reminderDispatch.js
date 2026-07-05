// Deterministic reminder bypass — "remind me to X at TIME" is the canonical simple command, so
// parse it in code (0ms, no LLM, no tool-selection roulette) instead of hoping a 4B model picks
// createReminder from an embedding shortlist. We only fire when BOTH an action and a concrete time
// are present; anything vague returns null and falls through to the LLM path.

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

// → { time: "HH:MM", consumed: regex-string-removed } or null
function parseTime(msg) {
  let m
  // 12-hour: "6pm", "6:30 pm", "6.30pm"
  if ((m = msg.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i))) {
    let h = +m[1] % 12; if (/pm/i.test(m[3])) h += 12
    return { time: `${String(h).padStart(2, '0')}:${m[2] || '00'}`, consumed: m[0] }
  }
  // 24-hour: "18:00", "9:05"
  if ((m = msg.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/))) {
    return { time: `${String(+m[1]).padStart(2, '0')}:${m[2]}`, consumed: m[0] }
  }
  // Hindi/Punjabi "<N> baje/vaje" (at N o'clock). AM/PM is ambiguous: honour an explicit
  // subah/shaam/raat marker; else 1–7 → evening (PM), 8–12 → as-is (morning/noon) — common usage.
  if ((m = msg.match(/\b(\d{1,2})\s*(?:baje|vaje|vaj|baj)\b/i))) {
    let h = +m[1] % 12
    if (/\b(shaam|sham|evening|raat|night|pm|dopahar)\b/i.test(msg)) h += 12
    else if (!/\b(subah|savere|svere|morning|am)\b/i.test(msg) && +m[1] >= 1 && +m[1] <= 7) h += 12
    return { time: `${String(h).padStart(2, '0')}:00`, consumed: m[0] }
  }
  // relative: "in 20 minutes", "in 2 hours"
  if ((m = msg.match(/\bin\s+(\d{1,3})\s*(min|mins|minute|minutes|hour|hours|hr|hrs)\b/i))) {
    const d = new Date(); const n = +m[1]
    if (/hour|hr/i.test(m[2])) d.setHours(d.getHours() + n); else d.setMinutes(d.getMinutes() + n)
    return { time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, consumed: m[0], relDate: ymd(d) }
  }
  if (/\bnoon\b/i.test(msg)) return { time: '12:00', consumed: 'noon' }
  if (/\bmidnight\b/i.test(msg)) return { time: '00:00', consumed: 'midnight' }
  return null
}

// → { date: "YYYY-MM-DD", consumed } — defaults to today (or tomorrow if the time already passed)
function parseDate(msg, time) {
  const now = new Date()
  let m
  if ((m = msg.match(/\b(\d{4})-(\d{2})-(\d{2})\b/))) return { date: m[0], consumed: m[0] }
  if (/\b(tomorrow|kal)\b/i.test(msg)) { const d = new Date(now); d.setDate(d.getDate() + 1); return { date: ymd(d), consumed: (msg.match(/\b(tomorrow|kal)\b/i) || [])[0] } }
  if (/\b(today|aaj|tonight)\b/i.test(msg)) return { date: ymd(now), consumed: (msg.match(/\b(today|aaj|tonight)\b/i) || [])[0] }
  if ((m = msg.match(new RegExp(`\\b(${DAYS.join('|')})\\b`, 'i')))) {
    const target = DAYS.indexOf(m[1].toLowerCase())
    const d = new Date(now); let add = (target - d.getDay() + 7) % 7; if (add === 0) add = 7
    d.setDate(d.getDate() + add); return { date: ymd(d), consumed: m[0] }
  }
  // no date given: today, unless the time already passed → tomorrow
  const d = new Date(now)
  if (time) { const [h, mi] = time.split(':').map(Number); if (h < now.getHours() || (h === now.getHours() && mi <= now.getMinutes())) d.setDate(d.getDate() + 1) }
  return { date: ymd(d), consumed: '' }
}

export function resolveReminders(userMessage, _lastTool = null, _ctx = {}) {
  const msg = String(userMessage || '').trim()
  if (!/\b(remind|reminder)\b|yaad\s*dila|remind\s*kar/i.test(msg)) return null
  // Calendar-style requests ("schedule a meeting", "add to calendar") are not reminders.
  if (/\b(meeting|calendar|event|schedule a)\b/i.test(msg)) return null

  const t = parseTime(msg)
  if (!t) return null   // no concrete time → let the LLM handle the fuzzy case

  const dt = parseDate(msg, t.time)
  const date = t.relDate || dt.date

  // Title = message minus the trigger phrase, time, and date tokens.
  let title = msg
    .replace(/\b(set|add|create|please|pls)\b/gi, '')
    .replace(/\bremind(er)?\s*(me|us)?\s*(to|that|about)?\b/gi, '')
    .replace(/\byaad\s*dila\s*(na|o|de|do|deo|dena)?\b/gi, '')
    .replace(/\bremind\s*kar(na|o|do)?\b/gi, '')
    .replace(/\b(mainu|mujhe|menu)\b/gi, '')
    .replace(/\b(di|de|ki|nu|ko)\s*$/i, '')   // trailing connective particle left by the strip
    .replace(t.consumed, '')
    .replace(dt.consumed, '')
    .replace(/\b(at|by|on|for|in|the)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(to|that|about)\s+/i, '')   // strip a leading connective the trigger-strip missed
  if (!title || title.length < 2) return null   // couldn't isolate what to be reminded of

  return { tool: 'createReminder', args: { title, date, time: t.time } }
}
