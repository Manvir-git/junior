import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { resolveMood } from './moodResolver.js'

const JUNIOR_DIR        = path.join(homedir(), '.junior')
const CORRELATIONS_FILE = path.join(JUNIOR_DIR, 'music_correlations.json')

function now() { return new Date().toISOString() }

function readCorrelations() {
  try {
    const data = JSON.parse(fs.readFileSync(CORRELATIONS_FILE, 'utf8'))
    if (!data.inferred_moods) data.inferred_moods = {}
    return data
  } catch {
    return {
      _meta: { version: 1, created: now(), last_updated: now(), total_observations: 0, schema: 'music_correlations_v1' },
      correlations: {}, artist_mood_map: {}, inferred_moods: {}, pending_genre_lookup: [],
    }
  }
}

function writeCorrelations(data) {
  const tmp = CORRELATIONS_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, CORRELATIONS_FILE)
}

export async function recordOutcome(trackEvent, outcome, contextSnapshot) {
  if (outcome === 'pause' || outcome === 'ambiguous' || outcome === 'unknown') return

  const { primary, all } = await resolveMood(
    trackEvent.title,
    trackEvent.artist,
    contextSnapshot
  )
  if (!primary) return

  const corr = readCorrelations()
  const app         = contextSnapshot?.activeApp    ?? 'unknown'
  const timeOfDay   = contextSnapshot?.timeOfDay    ?? 'unknown'
  const activityLvl = contextSnapshot?.activityLevel ?? 'unknown'

  for (const mood of (all.length ? all : [primary])) {
    const keys = [
      `${mood}__${app}__${timeOfDay}__${activityLvl}`,
      `${mood}__${app}__${timeOfDay}`,
      `${mood}__${app}`,
      `${mood}`,
    ]

    for (const key of keys) {
      if (!corr.correlations[key]) {
        corr.correlations[key] = { fit: 0, skip: 0, total: 0, last_seen: null }
      }
      const c = corr.correlations[key]
      if (outcome === 'natural_end') {
        c.fit++
      } else if (outcome.startsWith('skip')) {
        c.skip++
      }
      c.total++
      c.last_seen = now()
    }
  }

  corr._meta.total_observations++
  corr._meta.last_updated = now()
  writeCorrelations(corr)
}

export function classifyOutcome(prevEvent, currentEvent) {
  if (!prevEvent) return 'unknown'

  if (!prevEvent.elapsed || prevEvent.elapsed < 0.001) return 'ambiguous'

  if (prevEvent.elapsed >= prevEvent.duration) return 'natural_end'

  const ratio = prevEvent.elapsed / prevEvent.duration

  if (!currentEvent) {
    if (ratio > 0.85)  return 'natural_end'
    if (ratio < 0.40)  return 'skip_early'
    return 'ambiguous'
  }

  if (currentEvent.title === prevEvent.title && currentEvent.isPlaying) return 'pause'

  if (ratio < 0.40)  return 'skip_early'
  if (ratio < 0.85)  return 'skip_late'
  return 'natural_end'
}

function normKey(song, artist) {
  return `${(song ?? '').toLowerCase().trim()}__${(artist ?? '').toLowerCase().trim()}`
}

export function inferMoodFromCoPlay(song, artist, sessionTracks) {
  const surrounding = sessionTracks.filter(t =>
    !(t.title === song && t.artist === artist) && t.mood != null
  )
  if (surrounding.length < 3) return null

  const counts = {}
  for (const t of surrounding) counts[t.mood] = (counts[t.mood] ?? 0) + 1

  const total   = surrounding.length
  const topEntry = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  if (!topEntry) return null

  const [topMood, topCount] = topEntry
  if (topCount / total < 0.70) return null

  return { mood: topMood, confidence: 0.40, source: 'co_play_inferred' }
}

export async function saveInferredMood(song, artist, inference, sessionEvidence) {
  const key  = normKey(song, artist)
  const corr = readCorrelations()

  const existing = corr.inferred_moods[key]
  if (existing) {
    existing.observations++
    existing.last_seen = now()
    if (!Array.isArray(existing.session_evidence)) existing.session_evidence = []
    existing.session_evidence.push(sessionEvidence)
    if (existing.session_evidence.length > 20) existing.session_evidence.shift()

    const newConf = Math.min(0.95, existing.confidence + 0.05)
    existing.confidence = newConf

    if (newConf >= 0.75 && !existing.promoted) {
      existing.promoted    = true
      existing.promoted_at = now()
      console.log(`[moodInference] ${song} by ${artist} → ${existing.mood} (confidence ${newConf.toFixed(2)}) — promoted`)
    }
  } else {
    corr.inferred_moods[key] = {
      song, artist,
      mood:             inference.mood,
      confidence:       inference.confidence,
      source:           inference.source,
      observations:     1,
      promoted:         false,
      first_seen:       now(),
      last_seen:        now(),
      session_evidence: [sessionEvidence],
    }
  }

  corr._meta.last_updated = now()
  writeCorrelations(corr)
}
