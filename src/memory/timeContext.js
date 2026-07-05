// Pure, side-effect-free time utilities. All human-readable output in Asia/Kolkata (IST).
// Unit-testable: no imports, no file I/O, no randomness.

const TZ = 'Asia/Kolkata'

export function now() { return new Date() }

// Strip trailing location/disambiguation suffixes from display names.
// Keeps honorifics (Ji, Bhaji, Mama, Paji, Bhai, Didi, Mam).
// "Karam Chd" → "Karam"  |  "Bebe Ji" → "Bebe Ji"  |  "Amit K" → "Amit"
const HONORIFICS = new Set(['ji', 'bhaji', 'mama', 'paji', 'mam', 'bhai', 'didi', 'bhaiya', 'paaji', 'maasi', 'chacha', 'chachi'])
const LOCATION_CODES = new Set(['chd', 'nsr', 'ldh', 'phg', 'dlh', 'del', 'mum', 'blr', 'hyd', 'pun', 'kol', 'chn', 'ahm'])

function titleCase(s) {
  return s.replace(/\b\w/g, c => c.toUpperCase())
}

export function cleanName(raw) {
  if (!raw || typeof raw !== 'string') return raw
  const parts = raw.trim().split(/\s+/)
  if (parts.length <= 1) return titleCase(raw)
  const last = parts[parts.length - 1]
  const lastLow = last.toLowerCase()
  if (HONORIFICS.has(lastLow)) return titleCase(parts.join(' '))  // keep: "bebe ji" → "Bebe Ji"
  if (LOCATION_CODES.has(lastLow)) return titleCase(parts.slice(0, -1).join(' '))  // drop: "karam chd" → "Karam"
  if (last.length <= 2 && /^[A-Za-z]+$/.test(last)) return titleCase(parts.slice(0, -1).join(' '))  // drop: "amit k" → "Amit"
  return titleCase(parts.join(' '))
}

function toISTDateStr(d) {
  // 'YYYY-MM-DD' in IST, using en-CA which gives ISO date format
  return d.toLocaleDateString('en-CA', { timeZone: TZ })
}

function parseTimeHint(timeStr) {
  if (!timeStr || timeStr === 'none' || timeStr === 'null') return null
  const s = timeStr.trim().toLowerCase()
  if (/\bevening\b|\bshaam\b|\bsham\b/.test(s)) return '18:00'
  if (/\bmorning\b|\bsubah\b/.test(s)) return '09:00'
  if (/\bnight\b|\braat\b/.test(s)) return '21:00'
  // HH:MM (24h)
  let m = s.match(/^(\d{1,2}):(\d{2})$/)
  if (m) {
    const h = parseInt(m[1], 10), mn = parseInt(m[2], 10)
    if (h < 24 && mn < 60) return `${String(h).padStart(2, '0')}:${String(mn).padStart(2, '0')}`
  }
  // Npm / Nam
  m = s.match(/^(\d{1,2})\s*(pm|am)$/)
  if (m) {
    let h = parseInt(m[1], 10)
    if (m[2] === 'pm' && h !== 12) h += 12
    if (m[2] === 'am' && h === 12) h = 0
    return `${String(h).padStart(2, '0')}:00`
  }
  return null
}

// Resolve a spoken due-hint to absolute date, relative to when it was said.
// Returns { dueDate: 'YYYY-MM-DD'|null, dueTime: 'HH:MM'|null, precision: 'time'|'day'|'week'|'none' }
export function resolveDue(dueHint, saidAtISO, timeStr = null) {
  const saidDate = saidAtISO ? new Date(saidAtISO) : new Date()
  const saidDateStr = toISTDateStr(saidDate)
  const dueTime = parseTimeHint(timeStr)

  let dueDate = null
  let precision = 'none'

  const hint = (dueHint || '').toLowerCase().trim()
  switch (hint) {
    case 'today':
    case 'aaj':
      dueDate = saidDateStr
      precision = dueTime ? 'time' : 'day'
      break
    case 'tomorrow':
    case 'kal':
    case 'kal_tak': {
      // Add 1 day in IST — use noon to avoid DST edge cases (IST has none, but still)
      const d = new Date(`${saidDateStr}T12:00:00+05:30`)
      d.setDate(d.getDate() + 1)
      dueDate = toISTDateStr(d)
      precision = dueTime ? 'time' : 'day'
      break
    }
    case 'this_week': {
      const d = new Date(`${saidDateStr}T12:00:00+05:30`)
      d.setDate(d.getDate() + 5)  // soft 5-day window from said date
      dueDate = toISTDateStr(d)
      precision = 'week'
      break
    }
    default:
      dueDate = null
      precision = 'none'
  }

  return { dueDate, dueTime, precision }
}

// Compute status fresh every call — never cache this.
// Returns { state, daysDelta, hoursToDeadline, phrase }
export function dueStatus(dueDate, dueTime) {
  if (!dueDate) {
    return { state: 'no_date', daysDelta: null, hoursToDeadline: null, phrase: 'no due date' }
  }

  const todayStr  = toISTDateStr(new Date())
  const todayMs   = new Date(`${todayStr}T00:00:00+05:30`).getTime()
  const dueDateMs = new Date(`${dueDate}T00:00:00+05:30`).getTime()
  // positive = future (days remaining), negative = past (days overdue)
  const daysDelta = Math.round((dueDateMs - todayMs) / 86400000)

  let hoursToDeadline = null
  if (dueTime) {
    const deadline = new Date(`${dueDate}T${dueTime}:00+05:30`)
    hoursToDeadline = (deadline.getTime() - Date.now()) / 3600000
  }

  // State machine
  let state
  if (daysDelta < 0) {
    state = 'overdue'
  } else if (daysDelta === 0 && hoursToDeadline !== null && hoursToDeadline < 0) {
    state = 'overdue'
  } else if (daysDelta === 0 && hoursToDeadline !== null && hoursToDeadline <= 1) {
    state = 'due_now'
  } else if (daysDelta === 0) {
    state = 'due_today'
  } else {
    state = 'upcoming'
  }

  // Natural phrase — code decides every word, no model involved
  const overdueDays = Math.abs(daysDelta)
  let phrase
  if (state === 'overdue') {
    if (hoursToDeadline !== null && daysDelta === 0) {
      // Same calendar day, but past the deadline time
      const minAgo = Math.round(Math.abs(hoursToDeadline) * 60)
      if (minAgo < 60) phrase = `was due at ${dueTime} — ${minAgo} min ago`
      else phrase = `was due ${dueTime} — ${Math.round(Math.abs(hoursToDeadline))} hours ago`
    } else if (dueTime) {
      phrase = `${overdueDays} day${overdueDays > 1 ? 's' : ''} overdue (was due ${dueTime})`
    } else {
      if (overdueDays === 1) phrase = 'was due yesterday'
      else phrase = `${overdueDays} days overdue`
    }
  } else if (state === 'due_now') {
    const minsLeft = Math.round(hoursToDeadline * 60)
    phrase = minsLeft <= 0
      ? `due by ${dueTime} today — right now`
      : `due by ${dueTime} today (in ${minsLeft} min)`
  } else if (state === 'due_today') {
    if (dueTime) {
      const hrs = hoursToDeadline
      const hrText = hrs < 1 ? 'less than 1 hour' : `${Math.round(hrs)} hour${Math.round(hrs) > 1 ? 's' : ''}`
      phrase = `due by ${dueTime} today (in ${hrText})`
    } else {
      phrase = 'due today'
    }
  } else {
    // upcoming
    if (daysDelta === 1) phrase = dueTime ? `due tomorrow at ${dueTime}` : 'due tomorrow'
    else phrase = dueTime ? `in ${daysDelta} days at ${dueTime}` : `in ${daysDelta} days`
  }

  return { state, daysDelta, hoursToDeadline, phrase }
}

// How long ago was a timestamp — for "you committed 3 days ago" style phrasing
export function since(tsISO) {
  const ms    = Date.now() - new Date(tsISO).getTime()
  const mins  = Math.round(ms / 60000)
  const hours = Math.round(ms / 3600000)
  const days  = Math.round(ms / 86400000)
  let phrase
  if (mins < 2)         phrase = 'just now'
  else if (mins < 60)   phrase = `${mins} minutes ago`
  else if (hours === 1) phrase = '1 hour ago'
  else if (hours < 24)  phrase = `${hours} hours ago`
  else if (days === 1)  phrase = 'yesterday'
  else                  phrase = `${days} days ago`
  return { mins, hours, days, phrase }
}
