import '../utils/processGuard.js'
import fs from 'fs'
import path from 'path'
import os from 'os'

const JUNIOR_DIR   = path.join(os.homedir(), '.junior')
const REGISTRY_FILE = path.join(JUNIOR_DIR, 'song_registry.json')
const PROFILE_FILE  = path.join(JUNIOR_DIR, 'music_profile.json')

async function summarize() {
  console.log('[summarizer] starting weekly music summary...')

  let registry
  try {
    registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'))
  } catch {
    console.log('[summarizer] registry not found — skipping')
    return
  }

  if (!registry.length) {
    console.log('[summarizer] no data yet — skipping')
    return
  }

  // Layer 1 — per-song summary
  for (const entry of registry) {
    if (!entry.plays?.length) continue

    const totalPlays = entry.plays.filter(p => p.action !== 'skipped').length
    const totalSkips = entry.plays.filter(p => p.action === 'skipped').length
    const avgCompletion = Math.round(
      entry.plays.reduce((sum, p) => sum + p.completion_percent, 0) / entry.plays.length
    )

    const timeOfDays = {}
    const activities = {}
    for (const p of entry.plays) {
      timeOfDays[p.time_of_day] = (timeOfDays[p.time_of_day] || 0) + 1
      activities[p.activity]   = (activities[p.activity]   || 0) + 1
    }
    const bestTime     = Object.entries(timeOfDays).sort((a, b) => b[1] - a[1])[0]?.[0]
    const bestActivity = Object.entries(activities).sort((a, b) => b[1] - a[1])[0]?.[0]

    let relation
    if (avgCompletion >= 85 && totalSkips === 0) relation = 'loved'
    else if (avgCompletion >= 70)                relation = 'liked'
    else if (totalSkips > totalPlays)            relation = 'disliked_currently'
    else                                         relation = 'neutral'

    entry.summary = {
      relation,
      avg_completion: avgCompletion,
      total_plays:    totalPlays,
      total_skips:    totalSkips,
      best_time:      bestTime,
      best_activity:  bestActivity,
      last_summarized: new Date().toISOString().split('T')[0],
    }

    entry.plays = []  // raw plays distilled into summary
  }

  const tmp1 = REGISTRY_FILE + '.tmp'
  fs.writeFileSync(tmp1, JSON.stringify(registry, null, 2))
  fs.renameSync(tmp1, REGISTRY_FILE)
  console.log('[summarizer] Layer 1 complete —', registry.length, 'songs summarized')

  // Layer 2 — big-picture profile
  const loved = registry.filter(e => e.summary?.relation === 'loved')
  const liked = registry.filter(e => e.summary?.relation === 'liked')

  const artistCounts = {}
  for (const e of [...loved, ...liked]) {
    artistCounts[e.artist] = (artistCounts[e.artist] || 0) + 1
  }
  const topArtists = Object.entries(artistCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([artist]) => artist)

  const timeCounts = {}
  for (const e of registry) {
    if (!e.summary?.best_time) continue
    timeCounts[e.summary.best_time] = (timeCounts[e.summary.best_time] || 0) + 1
  }
  const mostActiveTime = Object.entries(timeCounts).sort((a, b) => b[1] - a[1])[0]?.[0]

  const profile = {
    top_artists:          topArtists,
    loved_songs:          loved.map(e => ({ song: e.song, artist: e.artist })),
    most_active_time:     mostActiveTime,
    total_songs_tracked:  registry.length,
    last_summarized:      new Date().toISOString().split('T')[0],
  }

  const tmp2 = PROFILE_FILE + '.tmp'
  fs.writeFileSync(tmp2, JSON.stringify(profile, null, 2))
  fs.renameSync(tmp2, PROFILE_FILE)
  console.log('[summarizer] Layer 2 complete — profile updated')
}

summarize().catch(console.error)
