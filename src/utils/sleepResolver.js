// sleepResolver.js — THE canonical, nap-aware sleep reader. Every surface that shows "when did Manvir
// sleep/wake" must go through this so they all agree and none picks a nap.
//
// The problem (Manvir: "check the actual data"): HealthKit records multiple sleep SESSIONS per day — a
// night PLUS any daytime naps — but the collapsed sleepStart/sleepEnd sometimes picked the NAP, so Junior
// asserted "slept ~4:05 PM, woke ~7:21 PM". And the raw sleepEnd is sometimes broken (an 18h in-bed span
// while asleepMinutes says 7h). This resolves both: the MAIN sleep is the LONGEST session, and the end is
// sanity-checked against the measured duration (the saneEnd logic, previously stranded in cards.js).
//
// Accepts a health_snapshot.sleep object (with .sessions) OR a health_history day entry (with
// sleepSessions / sleepStart / sleepEnd / sleepMinutes). Returns {start, end, minutes, source} | null.

function saneEnd(start, end, minutes) {
  if (!start || minutes == null) return end || null
  const s = new Date(start).getTime()
  if (Number.isNaN(s)) return end || null
  const consistent = new Date(s + minutes * 60000).toISOString()
  if (!end) return consistent
  const e = new Date(end).getTime()
  if (Number.isNaN(e)) return consistent
  const spanMin = (e - s) / 60000
  // implausible if the in-bed span is negative or far larger than the measured asleep time
  if (spanMin < 0 || spanMin > minutes * 1.5 + 60) return consistent
  return end
}

// Clock-time is a stronger night/nap signal than duration alone: a real overnight sleep ENDS in the
// morning (IST ~3am–12pm). A session ending at 4 PM is a nap no matter how long it ran.
function istHour(iso) {
  try { return parseInt(new Date(iso).toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }), 10) } catch { return null }
}
function isNightSession(s) {
  const h = istHour(s?.end)
  return h != null && h >= 3 && h < 12
}

export function resolveSleep(sleepish) {
  if (!sleepish) return null
  let sessions = sleepish.sessions || sleepish.sleepSessions || null
  if (!Array.isArray(sessions) || !sessions.length) {
    const s0 = sleepish.startTime || sleepish.sleepStart || null
    const e0 = sleepish.endTime || sleepish.sleepEnd || null
    const m0 = sleepish.asleepMinutes ?? sleepish.sleepMinutes ?? sleepish.minutes ?? null
    sessions = (s0 || e0) ? [{ start: s0, end: e0, minutes: m0, source: sleepish.sleepSource }] : []
  }
  if (!sessions.length) return null
  // Prefer NIGHT sessions (end in the morning); pick the longest. Only if none end in the morning is it
  // a nap-only day — pick the longest session but flag isNap so consumers can say "napped" not "slept".
  const nights = sessions.filter(isNightSession)
  const pool = nights.length ? nights : sessions
  const main = pool.slice().sort((a, b) => (b.minutes || 0) - (a.minutes || 0))[0]
  const isNap = nights.length === 0
  const source = main.source || sleepish.source || sleepish.sleepSource || 'watch'
  const minutes = main.minutes ?? sleepish.asleepMinutes ?? sleepish.sleepMinutes ?? null
  if (!main.start && minutes == null) return null
  return { start: main.start || null, end: saneEnd(main.start, main.end, minutes), minutes: minutes != null ? Math.round(minutes) : null, source, isNap }
}
