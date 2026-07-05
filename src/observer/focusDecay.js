/**
 * focusDecay.js
 * Builds weekly_focus_summary.json from mac_activity.json, trims focus_events.jsonl > 7 days.
 * Run on startup + every Sunday at midnight IST.
 */

import fs from 'fs'
import { FILES, TIMING } from '../constants.js'

const DEEP_WORK_APPS  = /Code|cursor|Xcode|Terminal|iTerm|Warp|vim|nvim|WebStorm|IntelliJ/i
const EXCLUDE_APPS    = /^(loginwindow|SystemUIServer|Dock|Finder)$/i
const KEEP_DAYS       = TIMING.FOCUS_LOG_KEEP_DAYS ?? 7

// ── ISO week helper (YYYY-WXX, Monday-based) ──────────────────────────────────

function getISOWeek(dateStr) {
  const d = new Date(dateStr)
  if (isNaN(d)) return null
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

// ── Project name extractor ────────────────────────────────────────────────────
// Handles patterns like "foo — projectName" or "word — ..."

function extractProject(title) {
  if (!title) return null
  // "something — projectName" → take the part after the last em dash
  const emDash = title.match(/—\s*(.+?)(?:\s*[—–].*)?$/)
  if (emDash) {
    const candidate = emDash[1].trim().slice(0, 40)
    if (candidate) return candidate
  }
  // Fallback: first word before any separator
  const firstWord = title.match(/^([^\s\-–—]+)/)
  return firstWord ? firstWord[1].trim().slice(0, 40) : null
}

// ── Build weekly summaries from mac_activity.json ────────────────────────────

export function buildWeeklySummaries() {
  let sessions
  try {
    sessions = JSON.parse(fs.readFileSync(FILES.MAC_ACTIVITY, 'utf8'))
  } catch {
    return []
  }
  if (!Array.isArray(sessions) || !sessions.length) return []

  const weeks = {}

  for (const s of sessions) {
    const week = getISOWeek(s.start)
    if (!week) continue

    if (!weeks[week]) weeks[week] = { week, appTimes: {}, projects: new Set() }
    const w = weeks[week]

    const app     = s.app ?? ''
    const durMin  = (s.duration_sec ?? 0) / 60

    if (!EXCLUDE_APPS.test(app)) {
      w.appTimes[app] = (w.appTimes[app] ?? 0) + durMin
    }

    const title = s.title ?? null
    const proj  = extractProject(title)
    if (proj) w.projects.add(proj)
  }

  return Object.entries(weeks)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, w]) => {
      const appList = Object.entries(w.appTimes).sort((a, b) => b[1] - a[1])

      const totalDeepWorkMinutes = Math.round(
        appList
          .filter(([a]) => DEEP_WORK_APPS.test(a))
          .reduce((sum, [, mins]) => sum + mins, 0)
      )

      const topApps = appList.slice(0, 5).map(([a]) => a)

      const mainProjects = [...w.projects].slice(0, 5)

      return { week, totalDeepWorkMinutes, topApps, mainProjects }
    })
}

// ── Trim focus_events.jsonl older than KEEP_DAYS ─────────────────────────────

function trimFocusEvents() {
  let lines
  try {
    lines = fs.readFileSync(FILES.FOCUS_EVENTS, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return 0
  }
  if (!lines.length) return 0

  const cutoff  = Date.now() - KEEP_DAYS * 24 * 3600000
  const events  = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const kept    = events.filter(e => new Date(e.ts).getTime() > cutoff)
  const trimmed = events.length - kept.length

  if (trimmed > 0) {
    const ftmp = FILES.FOCUS_EVENTS + '.tmp'
    fs.writeFileSync(ftmp, kept.map(e => JSON.stringify(e)).join('\n') + '\n')
    fs.renameSync(ftmp, FILES.FOCUS_EVENTS)
  }

  return trimmed
}

// ── Main entry point ──────────────────────────────────────────────────────────

export function runFocusDecay() {
  const weeklySummaries = buildWeeklySummaries()

  // Merge with existing file: keep old weeks not covered by new data
  const existing = (() => {
    try { return JSON.parse(fs.readFileSync(FILES.WEEKLY_FOCUS, 'utf8')) } catch { return { weeks: [] } }
  })()

  const newWeekKeys = new Set(weeklySummaries.map(w => w.week))
  const merged = [
    ...(existing.weeks ?? []).filter(w => !newWeekKeys.has(w.week)),
    ...weeklySummaries,
  ].sort((a, b) => a.week.localeCompare(b.week)).slice(-52)  // keep 1 year

  const tmp = FILES.WEEKLY_FOCUS + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify({ weeks: merged, updatedAt: new Date().toISOString() }, null, 2))
  fs.renameSync(tmp, FILES.WEEKLY_FOCUS)

  const trimmed = trimFocusEvents()

  console.log(`[focusDecay] ${weeklySummaries.length} weeks summarized, ${trimmed} old events trimmed`)
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

let _lastDecayDate = null

export function startFocusDecay() {
  // Run on startup
  try { runFocusDecay() } catch (e) { console.error('[focusDecay] startup error:', e.message) }

  // Run every Sunday at midnight IST (check every hour)
  setInterval(() => {
    const ist  = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }))
    const date = ist.toDateString()
    if (ist.getDay() === 0 && ist.getHours() === 0 && _lastDecayDate !== date) {
      _lastDecayDate = date
      try { runFocusDecay() } catch (e) { console.error('[focusDecay] weekly error:', e.message) }
    }
  }, 60 * 60 * 1000)

  console.log('[focusDecay] started — weekly decay every Sunday midnight IST')
}
