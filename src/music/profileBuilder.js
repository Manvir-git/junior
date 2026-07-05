/**
 * Music Profile Builder
 *
 * Synthesizes Junior's full data (nowplaying history, behavioral model, mood index,
 * current activity) into a portable music_profile.json that the phone can use
 * offline for intelligent autofill — without needing Mac to be online.
 *
 * Data sources:
 *   - nowplaying_events.jsonl  → listen durations, skip inference, time patterns
 *   - behavioral_model.json    → mood-by-slot, peak hour, avg songs/day
 *   - mood_index.json          → song→mood tags
 *   - current_activity.json    → right-now context (work session, steps, etc.)
 *
 * Rebuilt: on demand (GET /music/profile) + on API startup.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs'
import { FILES } from '../constants.js'

// ── Helpers ────────────────────────────────────────────────────────────────────

function load(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}

function loadLines(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
}

function timeSlot(hour) {
  if (hour >= 6  && hour < 12) return 'morning'
  if (hour >= 12 && hour < 18) return 'afternoon'
  if (hour >= 18 && hour < 22) return 'evening'
  return 'night'
}

// ── Mood lists (moodSongs) ──────────────────────────────────────────────────────
// The LLM bulk-tagger gave most Punjabi pop BOTH "romantic" and "upbeat" (574 of the
// 973 romantic tags are also upbeat) — that's why "romantic" queues played bangers.
// Two corrections, applied here so the phone receives already-clean lists:
//   1. TAG EXCLUSIVITY — calm lanes (romantic/sad/chill/devotional) drop songs that are
//      also tagged energetic (upbeat/party/bhangra), and energetic lanes drop songs
//      also tagged sad/devotional. Same-family overlap (romantic∩chill) is fine.
//   2. BEHAVIOR OVERRIDES TAGS — per-mood keep/skip evidence from the phone's
//      context-rich play reports (song_registry plays[] carry the mood lane):
//      completions in a lane earn the song back into it even if dual-tagged;
//      ≥2 skips with zero keeps in a lane veto it from that lane outright.
//      Evidence is thin today but grows with every listen.

const CALM_MOODS      = ['romantic', 'sad', 'chill', 'devotional']
const ENERGETIC_MOODS = ['upbeat', 'party', 'bhangra']

// song key ("title::artist" lowercased) → mood → {keep, skip} from real plays
function moodEvidenceFromRegistry() {
  const registry = load(FILES.SONG_REGISTRY, [])
  const evid = {}
  for (const s of (Array.isArray(registry) ? registry : [])) {
    if (!s?.song || !s?.artist) continue
    const key = `${s.song}::${s.artist}`.toLowerCase()
    for (const p of (s.plays || [])) {
      if (!p.mood) continue
      const e = ((evid[key] ||= {})[p.mood] ||= { keep: 0, skip: 0 })
      if (p.action === 'completed' || (p.action === 'partial' && (p.completion_percent ?? 0) >= 40)) e.keep++
      else if (p.action === 'skipped') e.skip++
    }
  }
  return evid
}

function buildMoodSongs(moodIndex, evid) {
  const MOODS = [...CALM_MOODS, ...ENERGETIC_MOODS]
  const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] } return a }

  // song key → set of tagged moods (for the exclusivity check)
  const tagsOf = {}
  for (const mood of MOODS) {
    for (const s of (Array.isArray(moodIndex[mood]) ? moodIndex[mood] : [])) {
      (tagsOf[`${s.song}::${s.artist}`.toLowerCase()] ||= new Set()).add(mood)
    }
  }

  const conflictsWith = mood =>
    CALM_MOODS.includes(mood) ? ENERGETIC_MOODS : ['sad', 'devotional']

  const out = {}
  const pruneStats = {}
  for (const mood of MOODS) {
    const arr = Array.isArray(moodIndex[mood]) ? moodIndex[mood] : []
    const conflicts = conflictsWith(mood)
    let vetoed = 0, excluded = 0

    const eligible = arr.filter(s => {
      const key = `${s.song}::${s.artist}`.toLowerCase()
      const e = evid[key]?.[mood]
      // behavioral veto: repeatedly skipped in THIS lane, never kept
      if (e && e.skip >= 2 && e.keep === 0) { vetoed++; return false }
      // behavioral proof: kept in this lane → in, regardless of tags
      if (e && e.keep >= 1 && e.keep >= e.skip) return true
      // tag exclusivity: dual-tagged with a conflicting lane and no proof → out
      if (conflicts.some(c => tagsOf[key]?.has(c))) { excluded++; return false }
      return true
    })
    pruneStats[mood] = { tagged: arr.length, eligible: eligible.length, excluded, vetoed }

    // Diverse pick: round-robin across artists (up to 2 top songs each), ranked by
    // tag score + behavioral lift so proven keepers surface first within an artist.
    const rank = s => {
      const e = evid[`${s.song}::${s.artist}`.toLowerCase()]?.[mood]
      return (s.score || 0) + (e ? e.keep * 3 - e.skip * 2 : 0)
    }
    const byArtist = {}
    for (const s of eligible) { const a = (s.artist || 'Unknown').trim(); (byArtist[a] ||= []).push(s) }
    const artists = shuffle(Object.keys(byArtist))
    const picked = []
    for (const a of artists) {
      const top = byArtist[a].sort((x, y) => rank(y) - rank(x)).slice(0, 2)
      for (const s of top) picked.push({ song: s.song, artist: s.artist })
      if (picked.length >= 150) break
    }
    out[mood] = picked
  }
  console.log('[musicProfile] moodSongs pruning:',
    Object.entries(pruneStats).map(([m, s]) => `${m} ${s.tagged}→${s.eligible}${s.vetoed ? ` (−${s.vetoed} skip-veto)` : ''}`).join(' | '))
  return out
}

// ── Core analysis ──────────────────────────────────────────────────────────────

function analyseEvents(events) {
  const now        = Date.now()
  const cut48h     = now - 48 * 3600 * 1000
  const cut7d      = now - 7  * 24 * 3600 * 1000
  const cut30d     = now - 30 * 24 * 3600 * 1000

  // artist → { plays, completions, skips, songs:{}, hours:{}, slotCounts:{} }
  const artistStats = {}
  // slot → artist → count
  const slotMap = { morning: {}, afternoon: {}, evening: {}, night: {} }
  // artist → nextArtist → count (transition graph)
  const graph = {}
  // song key → count
  const songCounts = {}

  const recentPlays = new Set()
  const recentSkips = new Set()

  for (let i = 0; i < events.length; i++) {
    const ev   = events[i]
    const next = events[i + 1]
    if (!ev.artist || !ev.title) continue

    const artist  = ev.artist.trim()
    const title   = ev.title.trim()
    const key     = `${title}::${artist}`
    const tsMs    = new Date(ev.ts).getTime()
    const hour    = new Date(ev.ts).getHours()
    const slot    = timeSlot(hour)
    const durSec  = ev.duration || 180

    // Infer how long this song was actually listened to
    const listenedSec = next
      ? Math.max(0, (new Date(next.ts) - new Date(ev.ts)) / 1000)
      : durSec  // last event — assume completed

    const skipped   = listenedSec < Math.min(30, durSec * 0.25)
    const completed = listenedSec >= durSec * 0.65

    // Artist stats
    if (!artistStats[artist]) {
      artistStats[artist] = { plays: 0, completions: 0, skips: 0, songs: {}, hours: {}, slotCounts: {} }
    }
    const a = artistStats[artist]
    a.plays++
    if (completed) a.completions++
    if (skipped)   a.skips++
    a.songs[title]            = (a.songs[title]            || 0) + 1
    a.hours[hour]             = (a.hours[hour]             || 0) + 1
    a.slotCounts[slot]        = (a.slotCounts[slot]        || 0) + 1

    // Slot map
    slotMap[slot][artist] = (slotMap[slot][artist] || 0) + 1

    // Transition graph
    if (next?.artist && next.artist !== artist) {
      if (!graph[artist]) graph[artist] = {}
      graph[artist][next.artist] = (graph[artist][next.artist] || 0) + 1
    }

    // Song play counts
    songCounts[key] = (songCounts[key] || 0) + 1

    // Recency sets
    if (tsMs > cut48h) recentPlays.add(key)
    if (skipped && tsMs > cut7d) recentSkips.add(key)
  }

  // ── Build artistAffinity ───────────────────────────────────────────────────
  // Score = completion-rate bonus + log(plays) bonus - skip penalty
  // Artists with < 3 plays excluded (not enough signal)
  const artistAffinity = {}
  for (const [artist, s] of Object.entries(artistStats)) {
    if (s.plays < 3) continue
    const skipRate       = s.skips       / s.plays
    const completionRate = s.completions / s.plays
    const score = (completionRate * 10) - (skipRate * 4) + Math.log(s.plays + 1) * 0.8
    const topSongs = Object.entries(s.songs)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([t]) => t)
    const peakHours = Object.entries(s.hours)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([h]) => parseInt(h))
    artistAffinity[artist] = {
      plays:          s.plays,
      completions:    s.completions,
      skips:          s.skips,
      skipRate:       +skipRate.toFixed(2),
      completionRate: +completionRate.toFixed(2),
      score:          +score.toFixed(2),
      topSongs,
      peakHours,
    }
  }

  // ── Time slots: top artists per slot ranked by affinity×slot-frequency ─────
  const timeSlots = {}
  for (const [slot, artistCounts] of Object.entries(slotMap)) {
    const top = Object.entries(artistCounts)
      .filter(([a]) => artistAffinity[a])
      .map(([a, freq]) => ({
        artist: a,
        // blend slot frequency with global affinity score
        rank: (artistAffinity[a].score + 2) * Math.log(freq + 1),
      }))
      .sort((a, b) => b.rank - a.rank)
      .slice(0, 10)
      .map(r => r.artist)
    timeSlots[slot] = { topArtists: top }
  }

  // ── Session graph: top 4 follow-up artists per artist ─────────────────────
  const sessionGraph = {}
  for (const [artist, follows] of Object.entries(graph)) {
    sessionGraph[artist] = Object.entries(follows)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([a]) => a)
  }

  // ── Co-occurrence: artists that appear in the same 45-min listening session ─
  // Unlike session graph (direct A→B transitions), co-occurrence captures genre
  // clusters — artists the user listens to in the same mood/context window.
  // Used when graph is empty (e.g. "Satinder Sartaaj" has no recorded transitions
  // but co-occurs with "Amrinder Gill", "Diljit Dosanjh" etc.)
  const coOccurrence = {}  // artist → {otherArtist → sessionCount}
  {
    const SESSION_GAP_MS = 45 * 60 * 1000
    let sessionStart = 0
    let sessionArtists = new Set()

    const flushSession = () => {
      const artistArr = [...sessionArtists]
      for (const a of artistArr) {
        for (const b of artistArr) {
          if (a === b) continue
          if (!coOccurrence[a]) coOccurrence[a] = {}
          coOccurrence[a][b] = (coOccurrence[a][b] || 0) + 1
        }
      }
    }

    for (const ev of events) {
      if (!ev.artist) continue
      const ts = new Date(ev.ts).getTime()
      if (sessionArtists.size > 0 && ts - sessionStart > SESSION_GAP_MS) {
        flushSession()
        sessionArtists = new Set()
      }
      if (sessionArtists.size === 0) sessionStart = ts
      sessionArtists.add(ev.artist.trim())
    }
    if (sessionArtists.size > 0) flushSession()
  }

  const artistCoOccurrence = {}
  for (const [artist, coMap] of Object.entries(coOccurrence)) {
    artistCoOccurrence[artist] = Object.entries(coMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([a]) => a)
  }

  // ── Top songs globally ─────────────────────────────────────────────────────
  const topSongs = Object.entries(songCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([k, plays]) => {
      const sep   = k.indexOf('::')
      const title = k.slice(0, sep)
      const artist = k.slice(sep + 2)
      return { title, artist, plays }
    })

  return {
    artistAffinity,
    timeSlots,
    sessionGraph,
    artistCoOccurrence,
    topSongs,
    recentPlays:  [...recentPlays],
    recentSkips:  [...recentSkips],
    totalEvents:  events.length,
    dateRange:    events.length
      ? `${events[0].ts.slice(0, 10)} → ${events[events.length - 1].ts.slice(0, 10)}`
      : 'no data',
  }
}

// ── Profile builder ────────────────────────────────────────────────────────────

// Anime/series episodes that leaked into the nowplaying stream before the watcher
// learned to divert them (they made One Piece a "top artist"). Same shape-check as
// nowplayingWatcher's EPISODE_RE.
const EPISODE_RE = /^e\d{1,4}\s*[-–]|\bepisode\s*\d+\b|\bs\d{1,2}\s*e\d{1,3}\b/i

export function buildMusicProfile() {
  const events = loadLines(FILES.NOWPLAYING_EVENTS)
    .filter(e => !EPISODE_RE.test(e.title || ''))
  if (events.length < 20) {
    console.log('[musicProfile] not enough events to build profile')
    return null
  }

  // Sort chronologically
  events.sort((a, b) => new Date(a.ts) - new Date(b.ts))

  const analysis = analyseEvents(events)

  // Merge the user's REAL Spotify taste (top/recent/saved artists from sync_spotify_taste.mjs)
  // into artistAffinity, so phone seeds + taste-ranking reflect actual Spotify listening — not
  // just Apple Music plays. (Spotify editorial/audio-features stay 403; only own-taste is usable.)
  try {
    const taste = load(`${process.env.HOME}/.junior/spotify_taste.json`, {})
    const arts = taste.topArtists || []
    const max  = Math.max(1, ...arts.map(a => a.score || 0))
    for (const a of arts) {
      const boost = 3 + Math.round(((a.score || 0) / max) * 5)   // 3..8
      const cur = analysis.artistAffinity[a.name]
      if (cur) cur.score = Math.max(cur.score || 0, boost)
      else analysis.artistAffinity[a.name] = { plays: 0, skips: 0, completions: 0, skipRate: 0, completionRate: 1, score: boost, topSongs: [], peakHours: [] }
    }
    if (arts.length) console.log(`[musicProfile] merged ${arts.length} Spotify taste artists`)
  } catch {}

  // Pull mood data
  const moodIndex = load(FILES.MOOD_INDEX, {})

  // Pull behavioral model
  const behavioralModel   = load(FILES.BEHAVIORAL_MODEL, {})
  const musicBehavior     = behavioralModel.music || {}

  // Pull current activity for right-now context snapshot
  const activity     = load(FILES.CURRENT_ACTIVITY, {})
  const workActive   = activity?.now?.classification === 'work' || activity?.now?.classification === 'coding'
  const currentSlot  = timeSlot(new Date().getHours())
  const steps        = activity?.context?.health?.steps ?? null

  const profile = {
    generatedAt:      new Date().toISOString(),
    version:          2,

    // Core intelligence
    artistAffinity:      analysis.artistAffinity,
    timeSlots:           analysis.timeSlots,
    sessionGraph:        analysis.sessionGraph,
    artistCoOccurrence:  analysis.artistCoOccurrence,
    topSongs:            analysis.topSongs,

    // Avoidance lists (phone uses to filter autofill picks)
    recentPlays:      analysis.recentPlays,
    recentSkips:      analysis.recentSkips,

    // mood → a DIVERSE, behavior-corrected set of {song, artist} (see buildMoodSongs).
    // The raw moodIndex is no longer shipped — nothing consumed it and it was ~450KB
    // of the payload the phone re-downloads on every sync.
    moodSongs: buildMoodSongs(moodIndex, moodEvidenceFromRegistry()),

    // Behavioral patterns
    moodSignals:      musicBehavior.moodSignals  || {},
    peakListeningHour: musicBehavior.peakListeningHour || 20,
    avgSongsPerDay:   musicBehavior.avgSongsPerDay    || 47,

    // Right-now context snapshot (helps phone make smarter picks when offline)
    context: {
      currentSlot,
      workSessionActive: workActive,
      steps,
      snapshotAt: new Date().toISOString(),
    },

    // Data quality metadata
    dataQuality: {
      totalEvents:     analysis.totalEvents,
      dateRange:       analysis.dateRange,
      artistsCovered:  Object.keys(analysis.artistAffinity).length,
    },
  }

  writeFileSync(FILES.MUSIC_PROFILE, JSON.stringify(profile, null, 2))
  console.log(
    `[musicProfile] built ✓ | ${profile.dataQuality.artistsCovered} artists | ` +
    `${profile.dataQuality.totalEvents} events | ${profile.dataQuality.dateRange}`
  )
  return profile
}
