// habitAdherence.js — the habits Manvir DECLARED (habitGoals) checked against his REAL data. This is what
// makes "I wanna fix my sleep" more than a reminder: Junior actually reads his sleep and tells him how
// he's really doing ("in bed ~1:10 vs your 12:30 target — 40 min late, but earlier than yesterday"), so
// coaching is grounded in truth, not nagging. Runs nightly; logs a progress note per goal it can measure.
//
// Sensor-backed domains auto-track (sleep, fitness); the rest (food, room, study, social) have no reliable
// sensor, so they wait for him to report — and Junior asks, rather than pretending to know.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { getActiveHabitGoals, noteHabitProgress } from '../memory/habitGoals.js'
import { resolveSleep } from '../utils/sleepResolver.js'

const J = path.join(homedir(), '.junior')
function readJson(f) { try { return JSON.parse(fs.readFileSync(path.join(J, f), 'utf8')) } catch { return null } }
function istHM(iso) { try { return new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }) } catch { return null } }
function parseTargetTime(t) { const m = String(t || '').match(/(\d{1,2})[:.](\d{2})/); return m ? { h: +m[1], min: +m[2] } : null }
// minutes-from-noon so post-midnight bedtimes (00:00–05:00) sort AFTER late-evening ones
const nightMin = (h, m) => (h < 12 ? h + 24 : h) * 60 + m

function checkAdherence(g) {
  const dom = g.domain
  if (dom === 'sleep') {
    const hist = readJson('health_history.json'); if (!hist) return null
    const days = Object.entries(hist).map(([date, v]) => ({ date, ...v })).sort((a, b) => b.date.localeCompare(a.date))
    for (const d of days) {
      const sl = resolveSleep(d)
      if (!sl || sl.isNap || !sl.start) continue
      const bedHM = istHM(sl.start)                     // "HH:MM"
      const hrs = sl.minutes != null ? Math.round(sl.minutes / 60 * 10) / 10 : null
      const tgt = parseTargetTime(g.target)
      if (tgt && bedHM) {
        // Sleep-target 12-hour sense: bedtimes are evening/night, so "12(:30)" = 00:30 (past midnight),
        // 6–11 = PM (18:00–23:59), 1–5 = AM (post-midnight). Without this, 12:30 read as noon.
        let th = tgt.h
        if (th === 12) th = 0
        else if (th >= 6 && th <= 11) th += 12
        const [bh, bm] = bedHM.split(':').map(Number)
        const diff = nightMin(bh, bm) - nightMin(th, tgt.min)
        const verdict = diff <= 10 ? 'HIT the target' : `${diff >= 90 ? `${Math.round(diff / 60 * 10) / 10}h` : `${diff} min`} late`
        return `${d.date}: in bed ~${bedHM} vs target ${String(th).padStart(2, '0')}:${String(tgt.min).padStart(2, '0')} — ${verdict}${hrs ? ` (slept ${hrs}h)` : ''}`
      }
      return bedHM ? `${d.date}: slept ~${bedHM}${hrs ? `, ${hrs}h` : ''}` : null
    }
    return null
  }
  if (dom === 'fitness') {
    const snap = readJson('health_snapshot.json')
    const steps = snap?.steps != null ? Math.round(snap.steps) : null
    if (steps == null) return null
    return `today: ${steps.toLocaleString('en-IN')} steps`
  }
  return null   // food/room/study/screen/social — no reliable sensor; Junior asks him instead
}

export async function runHabitAdherence() {
  const goals = getActiveHabitGoals()
  let noted = 0
  for (const g of goals) {
    try {
      const note = checkAdherence(g)
      // Don't log the identical note twice (nightly re-runs on the same day's data).
      const last = g.progress?.[g.progress.length - 1]?.note
      if (note && note !== last) { noteHabitProgress(g.domain || g.goal, note); noted++ }
    } catch {}
  }
  if (noted) console.log(`[adherence] logged progress on ${noted} habit goal(s)`)
  return { checked: goals.length, noted }
}
