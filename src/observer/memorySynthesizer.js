import { writeJsonAtomic } from '../utils/atomicWrite.js'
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
import { ownerName } from '../profile.js'
import { fmtDuration } from '../utils/duration.js'

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

function writeJson(p, data) {
  writeJsonAtomic(p, JSON.stringify(data, null, 2))
}

// Extract a plain value from a memory fact — handles both raw values and {value:...} objects
function val(fact) {
  if (!fact) return null
  if (typeof fact === 'string') return fact
  if (typeof fact === 'object' && 'value' in fact) return fact.value
  return null
}

// ── Identity ──────────────────────────────────────────────────────────────────

// Identity comes from the profile config + stated facts ONLY — no hardcoded person, no
// invented defaults (a wrong "age 22" for a new user is worse than no age at all).
function buildIdentity(personal) {
  if (!personal) return { name: ownerName() }
  const eduBits = [personal.education?.field_of_study, personal.education?.university].filter(Boolean)
  return {
    name:      ownerName(),
    age:       val(personal.age) ?? null,
    location:  personal.location?.city ?? personal.location?.current ?? null,
    hometown:  personal.location?.home_village ?? null,
    education: eduBits.length ? eduBits.join(' at ') : null,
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

  // Observed watching (Netflix/Hotstar/Prime/YouTube sessions captured on the Mac).
  // Keeps platform + time-of-day, not just titles — "which platform does he watch on / have"
  // is answerable ONLY from here. Sessions are recency-weighted (half-life 21d) so last month's
  // binge doesn't outrank what he watches now. Dedup: the watcher often flushes a session twice
  // (same title + same start) — count once.
  let observedWatching = null
  try {
    const lines = fs.readFileSync(FILES.WATCH_HISTORY, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const seen = new Set()
    const byTitle = {}, byPlatform = {}, hourCounts = {}, lastSeen = {}
    const nowMs = Date.now()
    // Non-titles the watcher logs when it only saw the platform's homepage/banner
    const JUNK_TITLE = /watch tv shows|^(netflix|prime video|jiohotstar|hotstar|youtube)\b.*(home|browse)?$/i
    // Series-normalize: "Asur S1 Episode 4 on JioHotstar" and "…Episode 5…" are ONE show.
    // Without this, per-episode titles split a binge across keys and the show he's watching
    // RIGHT NOW never ranks (Asur, 3-4 days running, was invisible under FROM's one-key total).
    const seriesOf = t => t
      .replace(/\s+on\s+(JioHotstar|Hotstar|Netflix|Prime Video|SonyLIV|Zee5)\s*$/i, '')
      .replace(/[\s:—-]*(S\d+\s*)?(Episode|Ep\.?|E)\s*\d+.*$/i, '')
      .replace(/[\s:—-]*Season\s*\d+.*$/i, '')
      .replace(/^(Prime Video|Netflix|JioHotstar|Hotstar):\s*/i, '')
      .trim()
    for (const w of lines) {
      if (!w.title || JUNK_TITLE.test(w.title)) continue
      const series = seriesOf(w.title) || w.title
      const k = `${series}::${w.startedAt ?? w.ts ?? ''}`
      if (seen.has(k)) continue
      seen.add(k)
      const ts = new Date(w.endedAt ?? w.startedAt ?? w.ts ?? 0).getTime()
      const ageDays = ts ? Math.max(0, (nowMs - ts) / 86400000) : 60
      const wgt = Math.pow(0.5, ageDays / 21) * (w.minutes || 10)
      byTitle[series] = (byTitle[series] || 0) + wgt
      if (ts && (!lastSeen[series] || ts > lastSeen[series])) lastSeen[series] = ts
      const plat = (w.platform === 'Anime/Series' ? 'Anime sites' : w.platform) || 'unknown'
      byPlatform[plat] = (byPlatform[plat] || 0) + (w.minutes || 10)
      if (ts) {
        const h = Number(new Date(ts).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }))
        hourCounts[h] = (hourCounts[h] ?? 0) + 1
      }
    }
    const top = Object.entries(byTitle).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t)
    // "Watching these days" = shows he touched in the last 10 days, newest first — a 4-day
    // Asur binge must beat FROM's months-old 2000-minute total when he asks what he's watching.
    const current = Object.entries(lastSeen)
      .filter(([, ts]) => nowMs - ts < 10 * 86400000)
      .sort((a, b) => b[1] - a[1]).slice(0, 4).map(([t]) => t)
    const platforms = Object.entries(byPlatform).filter(([p]) => p !== 'unknown')
      .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p]) => p)
    const peakHours = Object.entries(hourCounts).sort((a, b) => b[1] - a[1]).slice(0, 2)
      .map(([h]) => `${((+h % 12) || 12)}${+h < 12 ? 'am' : 'pm'}`)
    if (top.length || current.length) observedWatching = { currentlyWatching: current, recentTitles: top, platforms, peakHours, sessions: seen.size }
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
      lines.push(`Last week: ${fmtDuration(latest.totalDeepWorkMinutes ?? 0)} of deep work`)
      if (latest.topApps?.length) lines.push(`top apps: ${latest.topApps.join(', ')}`)
      // mainProjects comes from raw window titles — drop system-window noise
      // (loginwindow, about:blank, truncated fragments) before presenting as "projects"
      const projects = (latest.mainProjects ?? []).filter(p =>
        p && p.length > 2 && !/^(loginwindow|about:blank|untitled|new tab|window)$/i.test(p) && !/['’]s$/.test(p))
      if (projects.length) lines.push(`projects: ${projects.join(', ')}`)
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
    lines.push(`avg session ${fmtDuration(work.avgSessionLengthMinutes)}`)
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

  // Mirror observed watching into the facts store so the MEMORY answer path (loadContext →
  // facts/preferences.json) can answer "what shows do I watch / on which platform" — that path
  // previously had only hobbies:['watching movies'] while the real answer sat here unread.
  try {
    const w = memory.preferences?.watching
    if (w?.recentTitles?.length) {
      const { writeFact } = await import('../memory/factMemory.js')
      writeFact('preferences', 'watching_lately',
        `${w.recentTitles.slice(0, 5).join(', ')}${w.platforms?.length ? ` — watches on ${w.platforms.join(', ')}` : ''}`,
        { source: 'observed', confidence: 0.9, ttl_days: 21 })
    }
  } catch {}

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
