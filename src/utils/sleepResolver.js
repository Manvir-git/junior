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

export function resolveSleep(sleepish) {
  if (!sleepish) return null
  const sessions = sleepish.sessions || sleepish.sleepSessions || null
  let start, end, minutes
  let source = sleepish.source || sleepish.sleepSource || 'watch'
  if (Array.isArray(sessions) && sessions.length) {
    // main sleep = the LONGEST session; a nap is by definition shorter than the night
    const main = sessions.slice().sort((a, b) => (b.minutes || 0) - (a.minutes || 0))[0]
    start = main.start; end = main.end; minutes = main.minutes; source = main.source || source
  } else {
    start = sleepish.startTime || sleepish.sleepStart || null
    end = sleepish.endTime || sleepish.sleepEnd || null
    minutes = sleepish.asleepMinutes ?? sleepish.sleepMinutes ?? sleepish.minutes ?? null
  }
  if (!start && minutes == null) return null
  end = saneEnd(start, end, minutes)
  return { start: start || null, end: end || null, minutes: minutes != null ? Math.round(minutes) : null, source }
}
