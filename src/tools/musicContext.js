import { readFileSync, writeFileSync, renameSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const HOME = homedir()
const REGISTRY_FILE   = join(HOME, '.junior', 'song_registry.json')
const PROFILE_FILE    = join(HOME, '.junior', 'music_profile.json')
const ACTIVITY_FILE   = join(HOME, '.junior', 'current_activity.json')
const MOOD_INDEX_FILE = join(HOME, '.junior', 'mood_index.json')

function loadJSON(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}
function loadRegistry()    { return loadJSON(REGISTRY_FILE, []) }
function loadMusicProfile(){ return loadJSON(PROFILE_FILE, {}) }
function loadActivity()    { return loadJSON(ACTIVITY_FILE, {}) }
function loadMoodIndex()   { return loadJSON(MOOD_INDEX_FILE, {}) }

function saveRegistry(reg) {
  const tmp = REGISTRY_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(reg, null, 2))
  renameSync(tmp, REGISTRY_FILE)
}

function getMusicContext() {
  const h = new Date().getHours()
  const day = new Date().getDay()
  let timeOfDay
  if (h >= 5 && h < 12)       timeOfDay = 'morning'
  else if (h >= 12 && h < 17) timeOfDay = 'afternoon'
  else if (h >= 17 && h < 21) timeOfDay = 'evening'
  else                         timeOfDay = 'late_night'
  return { timeOfDay, hour: h, isWeekend: day === 0 || day === 6 }
}

const norm = s => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

// ── Derive what moods fit right now ─────────────────────────────────────────────

function deriveMoodSignals() {
  const { timeOfDay, isWeekend } = getMusicContext()
  const activity = loadActivity()
  const health   = activity?.context?.health ?? {}

  const activityType = activity?.now?.classification ?? 'unknown'
  const hrv          = health.hrv   ?? 50
  const steps        = health.steps ?? 0
  const heartRate    = health.heartRate ?? 70

  // Signals → energy level
  const isRelaxed    = hrv > 60 || timeOfDay === 'late_night'
  const isActive     = steps > 6000 || heartRate > 85
  const isCoding     = activityType === 'coding' || activityType === 'development'
  const isWeekendDay = isWeekend && (timeOfDay === 'afternoon' || timeOfDay === 'evening')

  // Map context to mood priorities (ordered: most relevant first)
  let primaryMoods, secondaryMoods, contextLabel
  if (timeOfDay === 'morning') {
    primaryMoods   = ['devotional', 'upbeat']
    secondaryMoods = ['chill']
    contextLabel   = 'morning start'
  } else if (isCoding) {
    primaryMoods   = ['upbeat', 'chill']
    secondaryMoods = ['party']
    contextLabel   = 'coding focus'
  } else if (isWeekendDay && isActive) {
    primaryMoods   = ['party', 'upbeat']
    secondaryMoods = ['romantic']
    contextLabel   = 'weekend energy'
  } else if (isRelaxed && timeOfDay === 'late_night') {
    primaryMoods   = ['chill', 'romantic', 'devotional']
    secondaryMoods = ['sad']
    contextLabel   = 'late night chill'
  } else if (isRelaxed) {
    primaryMoods   = ['chill', 'romantic']
    secondaryMoods = ['devotional', 'upbeat']
    contextLabel   = 'relaxed'
  } else if (isActive) {
    primaryMoods   = ['party', 'upbeat']
    secondaryMoods = ['chill']
    contextLabel   = 'active/energetic'
  } else if (timeOfDay === 'evening') {
    primaryMoods   = ['romantic', 'chill', 'upbeat']
    secondaryMoods = ['party']
    contextLabel   = 'evening wind-down'
  } else {
    primaryMoods   = ['upbeat', 'chill']
    secondaryMoods = ['party', 'romantic']
    contextLabel   = 'general'
  }

  return { primaryMoods, secondaryMoods, contextLabel, timeOfDay, activityType, hrv, steps }
}

// ── Build lookup sets from mood index ───────────────────────────────────────────

function buildMoodSets(primaryMoods, secondaryMoods) {
  const moodIdx = loadMoodIndex()
  const primary   = new Set()
  const secondary = new Set()
  for (const mood of primaryMoods) {
    for (const s of (moodIdx[mood] ?? [])) primary.add(norm(s.song) + norm(s.artist))
  }
  for (const mood of secondaryMoods) {
    for (const s of (moodIdx[mood] ?? [])) {
      if (!primary.has(norm(s.song) + norm(s.artist))) secondary.add(norm(s.song) + norm(s.artist))
    }
  }
  return { primary, secondary }
}

// ── Personalized songs with full multi-factor scoring ───────────────────────────

function getPersonalizedSongs(timeOfDay, limit = 60, explicitMoodKeys = null) {
  const registry = loadRegistry()
  const profile  = loadMusicProfile()

  const { primaryMoods, secondaryMoods } = deriveMoodSignals()
  const { primary: primaryMoodSet, secondary: secondaryMoodSet } =
    buildMoodSets(primaryMoods, secondaryMoods)

  // Loved songs from music_profile → strong signal
  const lovedSet = new Set(
    (profile.loved_songs ?? []).map(s => norm(s.song) + norm(s.artist))
  )
  // Top artists from music_profile
  const topArtistSet = new Set(
    (profile.top_artists ?? []).map(a => norm(a.split(/[,&]/)[0].trim()))
  )

  const scored = registry
    .filter(e => e.song && e.artist)
    .map(e => {
      const pref   = e.preference ?? {}
      const key    = norm(e.song) + norm(e.artist)
      const artist = norm(e.artist.split(/[,&]/)[0].trim())

      const baseScore = (pref.preferenceScore ?? 0)
        + (pref.totalPlays ?? 0) * 2
        - (pref.totalSkips ?? 0)

      // No play history at all → still eligible but low baseline
      const eligible = baseScore > 0 || lovedSet.has(key) || topArtistSet.has(artist)
      if (!eligible) return null

      // Mood match
      const moodBoost = explicitMoodKeys?.has(key) ? 4
        : primaryMoodSet.has(key)   ? 2.5
        : secondaryMoodSet.has(key) ? 1.5
        : 1

      // Artist familiarity
      const artistBoost = topArtistSet.has(artist) ? 1.4 : 1

      // Loved songs
      const lovedBoost = lovedSet.has(key) ? 3 : 1

      // Recent week signal (currently in rotation = slightly boost; heavy skips = suppress)
      const weekPlays = pref.mood?.playsThisWeek ?? e.mood?.playsThisWeek ?? 0
      const weekSkips = pref.mood?.skipsThisWeek ?? e.mood?.skipsThisWeek ?? 0
      const recentBoost = weekPlays > 0 ? 1.2 : weekSkips > 2 ? 0.6 : 1

      // Tier boost
      const tier = pref.tier ?? 'neutral'
      const tierBoost = tier === 'loved' ? 2 : tier === 'liked' ? 1.3 : 1

      const finalScore = Math.max(baseScore, 1) * moodBoost * artistBoost * lovedBoost * recentBoost * tierBoost
      return { song: e.song, artist: e.artist, score: finalScore }
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)

  return scored
}

// ── Top artists — for fallback only (when mood-matched songs not found) ──────────

function getTopArtists(timeOfDay = null, limit = 5) {
  const registry = loadRegistry()
  const profile  = loadMusicProfile()

  const scores = {}
  for (const e of registry) {
    if (!e.artist || !e.song) continue
    const pref    = e.preference ?? {}
    const primary = e.artist.split(/[,&]/)[0].trim()
    const base    = (pref.preferenceScore ?? 0) + (pref.totalPlays ?? 0) * 2 - (pref.totalSkips ?? 0)
    if (base <= 0) continue
    scores[primary] = (scores[primary] || 0) + base
  }
  for (const artist of (profile.top_artists ?? [])) {
    const primary = artist.split(/[,&]/)[0].trim()
    scores[primary] = (scores[primary] || 0) + 30
  }
  return Object.entries(scores)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([a]) => a)
}

// ── Mood-matched songs for the queue — the primary personalization function ──────
// Returns {song, artist} tuples that are:
//   1. In the target mood categories for this context
//   2. Ranked by preference score from registry (or loved/top-artist signals)

function getMoodMatchedSongs(limit = 20, overridePrimaryMoods = null) {
  const { primaryMoods: derived, secondaryMoods: derivedSecondary, contextLabel } = deriveMoodSignals()
  // Explicit mood(s) → SINGLE lane: honor exactly what was asked, with no auto secondary-mood
  // mixing. Only the context-derived default fans out into secondary moods.
  const primaryMoods   = overridePrimaryMoods ?? derived
  const secondaryMoods = overridePrimaryMoods ? [] : derivedSecondary
  const moodIdx  = loadMoodIndex()
  const registry = loadRegistry()
  const profile  = loadMusicProfile()

  // Build preference lookup from registry: normKey → score
  const prefMap = {}
  const lovedSet = new Set((profile.loved_songs ?? []).map(s => norm(s.song) + norm(s.artist)))
  const topArtistSet = new Set((profile.top_artists ?? []).map(a => norm(a.split(/[,&]/)[0].trim())))

  for (const e of registry) {
    if (!e.song || !e.artist) continue
    const pref = e.preference ?? {}
    const key  = norm(e.song) + norm(e.artist)
    prefMap[key] = (pref.preferenceScore ?? 0) + (pref.totalPlays ?? 0) * 2 - (pref.totalSkips ?? 0)
  }

  const seen = new Set()
  const candidates = []

  // Add primary mood songs first, then secondary
  for (const [priority, moods] of [[2, primaryMoods], [1, secondaryMoods]]) {
    for (const mood of moods) {
      for (const s of (moodIdx[mood] ?? [])) {
        const key = norm(s.song) + norm(s.artist)
        if (seen.has(key)) continue

        const prefScore  = prefMap[key] ?? 0
        const lovedBoost = lovedSet.has(key) ? 3 : 1
        const artistPrimary = norm(s.artist.split(/[,&]/)[0].trim())
        const artistBoost = topArtistSet.has(artistPrimary) ? 1.4 : 1

        const hasSignal = prefScore > 0 || lovedSet.has(key) || topArtistSet.has(artistPrimary)
        if (!hasSignal) continue  // don't mark seen — exploration can still pick these up

        seen.add(key)
        const finalScore = Math.max(prefScore, 1) * priority * lovedBoost * artistBoost
        candidates.push({ song: s.song, artist: s.artist, score: finalScore })
      }
    }
  }

  // Scored = songs with preference data (personalised)
  const scored = candidates.filter(s => s.score > 1).sort((a, b) => b.score - a.score)

  // Exploration = mood-matched songs with no preference data yet (discovery)
  const scoredKeys = new Set(scored.map(s => norm(s.song) + norm(s.artist)))
  const exploration = []
  for (const mood of [...primaryMoods, ...secondaryMoods]) {
    for (const s of (moodIdx[mood] ?? [])) {
      const key = norm(s.song) + norm(s.artist)
      if (scoredKeys.has(key) || seen.has(key)) continue
      exploration.push({ song: s.song, artist: s.artist, score: 0, isExploration: true })
      seen.add(key)
    }
  }

  // Mix: 85% personalised + 15% exploration (at least 2 discovery slots)
  const explorationCount = Math.max(2, Math.floor(limit * 0.15))
  const personalisedCount = limit - explorationCount
  const mixed = [
    ...scored.slice(0, personalisedCount),
    ...exploration.slice(0, explorationCount),
  ]

  return { songs: mixed, contextLabel, primaryMoods }
}

// Returns human-readable context label for logging/responses
function getContextLabel() {
  return deriveMoodSignals().contextLabel
}

// ── summarizeRegistry (unchanged) ────────────────────────────────────────────────

function summarizeRegistry() {
  const registry = loadRegistry()
  const now = Date.now()
  let updated = 0

  for (const entry of registry) {
    const plays = entry.plays || []
    if (plays.length === 0) continue
    const avgCompletion = Math.round(
      plays.reduce((sum, p) => sum + (p.completion_percent || 0), 0) / plays.length
    )
    const byTime = {}
    for (const p of plays) {
      if (!p.time_of_day) continue
      if (!byTime[p.time_of_day]) byTime[p.time_of_day] = []
      byTime[p.time_of_day].push(p.completion_percent || 0)
    }
    let bestTime = null, bestAvg = -1
    for (const [tod, comps] of Object.entries(byTime)) {
      if (comps.length < 2) continue
      const avg = comps.reduce((a, b) => a + b, 0) / comps.length
      if (avg > bestAvg) { bestAvg = avg; bestTime = tod }
    }
    const recent = plays.filter(p => (now - new Date(p.date).getTime()) < 30 * 86400000)
    const older  = plays.filter(p => (now - new Date(p.date).getTime()) >= 30 * 86400000)
    let trend = 'stable'
    if (plays.length < 3) trend = 'new'
    else if (recent.length >= 2 && older.length >= 2) {
      const recentAvg = recent.reduce((s, p) => s + (p.completion_percent || 0), 0) / recent.length
      const olderAvg  = older.reduce((s, p)  => s + (p.completion_percent || 0), 0) / older.length
      if (recentAvg > olderAvg + 10)      trend = 'increasing'
      else if (recentAvg < olderAvg - 10) trend = 'fading'
    }
    entry.summary = { avg_completion: avgCompletion, best_time: bestTime, trend }
    updated++
  }
  if (updated > 0) {
    saveRegistry(registry)
    console.log(`[musicContext] summarized ${updated} registry entries`)
  }
  return updated
}

export { getMusicContext, getTopArtists, getPersonalizedSongs, summarizeRegistry, getContextLabel, getMoodMatchedSongs }
