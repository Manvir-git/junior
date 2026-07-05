/**
 * memorySynthesizer.js
 * Nightly job (2am IST) — reads all memory source files and writes one clean
 * ~/.junior/junior_memory.json that systemPrompt + proactive read.
 *
 * Structure written:
 * {
 *   identity:      { name, age, location, education, employer, hometown }
 *   patterns:      { sleepTime, wakeTime, peakFocusHours, avgSessionMins,
 *                    productiveApps, typicalWorkStart, typicalWorkEnd }
 *   preferences:   { music, food, movies, sports, hobbies, tools, interface }
 *   people:        [ { name, relation, strength, lastContactAt, commonTopics, how_addressed, platform } ]
 *   goals:         [ { label, value } ]
 *   openItems:     [ "Manali trip — hotels not booked", "Wants to buy induction cooker" ]
 *   recentSummary: "Last 7 days: ..."
 *   updatedAt:     ISO string
 * }
 */

import fs from 'fs'
import { FILES, MEMORY_FILES, FIELDS, TIMING } from '../constants.js'

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

function writeJson(p, data) {
  const tmp = p + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, p)
}

// Extract a plain value from a memory fact — handles both raw values and {value:...} objects
function val(fact) {
  if (!fact) return null
  if (typeof fact === 'string') return fact
  if (typeof fact === 'object' && 'value' in fact) return fact.value
  return null
}

// ── Identity ──────────────────────────────────────────────────────────────────

function buildIdentity(personal) {
  if (!personal) return {}
  return {
    name:      'Manvir Singh',
    age:       val(personal.age) ?? 22,
    location:  personal.location?.city ?? personal.location?.current ?? null,
    hometown:  personal.location?.home_village ?? null,
    education: personal.education
      ? `${personal.education.field_of_study ?? 'CSE'} at ${personal.education.university ?? 'LPU'}`
      : null,
    employer:  val(personal.employer) ?? null,
    linkedin:  val(personal.linkedin) ?? null,
  }
}

// ── Patterns ──────────────────────────────────────────────────────────────────

function buildPatterns(behaviour, behavModel) {
  const work  = behavModel?.work  ?? {}
  const sleep = behavModel?.sleep ?? {}

  return {
    sleepTime:         behaviour?.sleep_pattern?.sleep_time ?? behaviour?.sleep_pattern?.time ?? null,
    wakeTime:          sleep.typicalWakeTime ?? null,
    peakFocusHours:    work.peakFocusHours ?? [],
    avgSessionMins:    work.avgSessionLengthMinutes ?? null,
    typicalWorkStart:  work.typicalStartTime ?? null,
    typicalWorkEnd:    work.typicalEndTime ?? null,
    productiveApps:    work.productiveApps ?? [],
    currentProject:    work.currentProjectFocus ?? null,
  }
}

// ── Preferences ───────────────────────────────────────────────────────────────

function buildPreferences(prefs, behaviour, technology, workEnv) {
  const musicHabits = behaviour?.music_habits
    ? Object.entries(behaviour.music_habits)
        .filter(([k]) => k !== 'last_updated')
        .reduce((acc, [slot, genre]) => { acc[slot] = genre; return acc }, {})
    : null

  // Live listening model — the hand-written prefs said only "punjabi/romantic" while
  // ~1300 observed plays sat unread in music_profile.json. Top artists + real mood-by-time
  // beat a stale one-liner, so they ride along here for systemPrompt/proactive.
  let observedMusic = null
  try {
    const prof = JSON.parse(fs.readFileSync(FILES.MUSIC_PROFILE, 'utf8'))
    const topArtists = Object.entries(prof.artistAffinity || {})
      .filter(([, v]) => v.plays >= 3)
      .sort((a, b) => (b[1].plays * (1 - (b[1].skipRate || 0))) - (a[1].plays * (1 - (a[1].skipRate || 0))))
      .slice(0, 6).map(([a]) => a)
    const dom = o => Object.entries(o || {}).filter(([k]) => k !== '_untagged')
      .sort((a, b) => b[1] - a[1])[0]?.[0]
    const moodByTime = Object.fromEntries(
      Object.entries(prof.moodSignals || {}).map(([t, o]) => [t, dom(o)]).filter(([, m]) => m))
    if (topArtists.length) observedMusic = {
      topArtists,
      moodByTime,
      songsPerDay: prof.avgSongsPerDay ?? null,
      basedOn: `${prof.dataQuality?.totalEvents ?? '?'} observed plays`,
    }
  } catch {}

  // Observed watching (Netflix/YouTube sessions captured on the Mac)
  let observedWatching = null
  try {
    const lines = fs.readFileSync(FILES.WATCH_HISTORY, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const byTitle = {}
    for (const w of lines) if (w.title) byTitle[w.title] = (byTitle[w.title] || 0) + (w.minutes || 0)
    const top = Object.entries(byTitle).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t)
    if (top.length) observedWatching = { recentTitles: top, sessions: lines.length }
  } catch {}

  return {
    music: {
      genre:        prefs?.music?.genre ?? null,
      playlistType: prefs?.music?.playlist_type ?? null,
      habits:       musicHabits,
      observed:     observedMusic,
    },
    food:       val(prefs?.food) ?? null,
    movies:     val(prefs?.movie) ?? null,
    watching:   observedWatching,
    sports:     prefs?.hobbies?.sports ?? (val(prefs?.sport) ? [val(prefs.sport)] : []),
    hobbies:    prefs?.hobbies?.leisure ?? [],
    interface:  prefs?.interface_preference?.mode ?? 'dark',
    tools:      technology?.primary_tools ?? workEnv?.tools ?? null,
  }
}

// ── People ────────────────────────────────────────────────────────────────────

function buildPeople(people) {
  if (!people) return []

  return Object.entries(people)
    .filter(([key]) => !key.startsWith('_'))
    .map(([key, p]) => ({
      key,
      name:          p.display_name ?? key.replace(/_/g, ' '),
      relation:      p.relation ?? p.tags?.[0] ?? null,
      strength:      p.relationship_strength ?? null,
      lastContactAt: p[FIELDS.LAST_CONTACT_AT] ?? p.last_seen ?? p.last_updated ?? null,
      commonTopics:  (p.common_topics ?? []).filter(t => typeof t === 'string' && t.length < 50),
      howAddressed:  p.how_addressed ?? null,
      platform:      p.platform ?? p.chat_sources?.[0] ?? null,
      pinned:        p.pinned === 'true' || p.pinned === true,
    }))
    .sort((a, b) => {
      // Pinned first, then by most recent contact
      if (a.pinned && !b.pinned) return -1
      if (!a.pinned && b.pinned) return 1
      const ta = a.lastContactAt ? new Date(a.lastContactAt).getTime() : 0
      const tb = b.lastContactAt ? new Date(b.lastContactAt).getTime() : 0
      return tb - ta
    })
}

// ── Goals ─────────────────────────────────────────────────────────────────────

function buildGoals(goals) {
  if (!goals) return []
  return Object.entries(goals)
    .filter(([key]) => !key.startsWith('_'))
    .map(([key, g]) => {
      // Extract the most meaningful value from the goal object
      const v = val(g) ?? g?.target_salary ?? g?.target ?? g?.deadline ?? g?.description ?? null
      return { label: key.replace(/_/g, ' '), value: v ?? '(set)' }
    })
    .filter(g => g.value)
}

// ── Open items from life_log ───────────────────────────────────────────────────
// Recent things Manvir mentioned wanting / planning / buying

function buildOpenItems() {
  try {
    const cutoff   = Date.now() - 14 * 24 * 3600000   // last 14 days
    const lines    = fs.readFileSync(FILES.LIFE_LOG, 'utf8').trim().split('\n').filter(Boolean)
    const entries  = lines
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)

    const OPEN_CATEGORIES = new Set([
      'purchase_interest', 'trip_plan', 'personal_commitment',
      'entertainment_interest', 'career_interest', 'social_commitment',
    ])

    // Exclude passive extractions (full chat summaries accidentally matching regexes).
    // Only keep action-tagged items from handleChatAction — these have clean "Wants to buy: X",
    // "Plans to: X", "Trip planned: X" text, not raw summaries.
    const seen  = new Set()
    const items = []
    for (const e of entries) {
      if (!OPEN_CATEGORIES.has(e.category)) continue
      if (e.source === 'chat_summary') continue  // raw passive extraction — too noisy
      const text = e.text.trim()
      if (text.length > 120) continue  // still too long → likely a summary
      const key  = text.slice(0, 50).toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      items.push(text)
    }
    return items.slice(-15)
  } catch { return [] }
}

// ── Recent summary ────────────────────────────────────────────────────────────
// Compress the last 7 days of focus + life events into a short paragraph

function buildRecentSummary(weeklyFocus, behavModel) {
  const lines = []

  // Focus data from weekly summary
  if (weeklyFocus?.weeks?.length) {
    const latest = weeklyFocus.weeks[weeklyFocus.weeks.length - 1]
    if (latest) {
      lines.push(`Last week: ${latest.totalDeepWorkMinutes ?? 0}min deep work`)
      if (latest.topApps?.length) lines.push(`top apps: ${latest.topApps.join(', ')}`)
      if (latest.mainProjects?.length) lines.push(`projects: ${latest.mainProjects.join(', ')}`)
    }
  }

  // Behavioral model data quality
  const dq = behavModel?.dataQuality
  if (dq) {
    if (dq.daysOfFocusData)  lines.push(`${dq.daysOfFocusData} days of focus data available`)
    if (dq.daysOfHealthData) lines.push(`${dq.daysOfHealthData} days of health data`)
  }

  // Work patterns
  const work = behavModel?.work
  if (work?.avgSessionLengthMinutes) {
    lines.push(`avg session ${work.avgSessionLengthMinutes}min`)
  }
  if (work?.productiveApps?.length) {
    lines.push(`most productive in: ${work.productiveApps.slice(0, 3).join(', ')}`)
  }

  return lines.length ? lines.join(', ') : 'No recent summary available.'
}

// ── Main synthesizer ──────────────────────────────────────────────────────────

export async function synthesizeMemory() {
  console.log('[memorySynthesizer] building junior_memory.json...')

  const personal    = readJson(MEMORY_FILES.PERSONAL)
  const people      = readJson(MEMORY_FILES.PEOPLE)
  const prefs       = readJson(MEMORY_FILES.PREFERENCES)
  const behaviour   = readJson(MEMORY_FILES.BEHAVIOUR)
  const goals       = readJson(MEMORY_FILES.GOALS)
  const technology  = readJson(MEMORY_FILES.TECHNOLOGY)
  const workEnv     = readJson(MEMORY_FILES.WORK_ENV)
  const behavModel  = readJson(FILES.BEHAVIORAL_MODEL)
  const weeklyFocus = readJson(FILES.WEEKLY_FOCUS)

  const memory = {
    [FIELDS.UPDATED_AT]: new Date().toISOString(),
    identity:      buildIdentity(personal),
    patterns:      buildPatterns(behaviour, behavModel),
    preferences:   buildPreferences(prefs, behaviour, technology, workEnv),
    people:        buildPeople(people),
    goals:         buildGoals(goals),
    openItems:     buildOpenItems(),
    recentSummary: buildRecentSummary(weeklyFocus, behavModel),
  }

  writeJson(FILES.JUNIOR_MEMORY, memory)
  console.log(`[memorySynthesizer] done — ${memory.people.length} people, ${memory.goals.length} goals, ${memory.openItems.length} open items`)
  return memory
}

// ── Nightly scheduler — runs at 2am IST ──────────────────────────────────────

let _lastRanDate = null

export function startMemorySynthesizer() {
  // Run once on startup to ensure the file exists
  synthesizeMemory().catch(e => console.error('[memorySynthesizer] startup error:', e.message))

  // Check every 30 min — run if it's 2am and hasn't run today
  setInterval(() => {
    const now  = new Date()
    const ist  = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }))
    const hour = ist.getHours()
    const date = ist.toDateString()

    if (hour === TIMING.MEMORY_REBUILD_HOUR && _lastRanDate !== date) {
      _lastRanDate = date
      synthesizeMemory().catch(e => console.error('[memorySynthesizer] nightly error:', e.message))
    }
  }, 30 * 60 * 1000)

  console.log('[memorySynthesizer] started — nightly rebuild at 2am IST')
}
