/**
 * Music Profile Builder
 *
 * Synthesizes Junior's full data (nowplaying history, behavioral model, mood index,
 * current activity) into a portable music_profile.json that the phone can use
 * offline for intelligent autofill — without needing Mac to be online.
 *
 * Data sources:
 *   - nowplaying_events.jsonl  → Mac watcher plays (listen durations inferred from gaps)
 *   - song_registry.json       → the phone's REAL plays (ground-truth listened/completion) —
 *                                merged with watcher events, deduped, weighted identically.
 *                                This was the split brain: 1,100+ phone plays used to be invisible here.
 *   - music_skips.json         → explicit skip ledger (skipStore) — unioned with organic skips
 *   - behavioral_model.json    → mood-by-slot, peak hour, avg songs/day
 *   - mood_index.json          → song→mood tags
 *   - current_activity.json    → right-now context (work session, steps, etc.)
 *   - music_denylist.json      → non-music leaks (browser/YouTube generic media) excluded by artist
 *
 * Rebuilt: on demand (GET /music/profile) + on API startup + debounced on keep/skip.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs'
import { FILES } from '../constants.js'
import { listKept } from './keptStore.js'
import { recentSkips as ledgerRecentSkips } from './skipStore.js'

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

// ── Non-music denylist ─────────────────────────────────────────────────────────
// Browser/YouTube generic media leaked into the listening data before the watcher learned to
// divert it ('BrainBooster' study videos, 'Zee News' made it into artistAffinity). Explicit
// artist denylist at ~/.junior/music_denylist.json — seeded once, Manvir can extend it.
const DENYLIST_FILE = `${process.env.HOME}/.junior/music_denylist.json`

function loadDenylist() {
  if (!existsSync(DENYLIST_FILE)) {
    try { writeFileSync(DENYLIST_FILE, JSON.stringify({ artists: ['BrainBooster', 'Zee News'] }, null, 2)) } catch {}
  }
  const raw = load(DENYLIST_FILE, {})
  const artists = Array.isArray(raw?.artists) ? raw.artists : []
  return new Set(artists.map(a => String(a).trim().toLowerCase()))
}

// ── Unified play collection (the split-brain fix) ──────────────────────────────
// Normalizes BOTH sources into one shape: { ts, tsMs, title, artist, duration, listenedSec }.
//   - Watcher events (nowplaying_events.jsonl): listened inferred from the gap to the NEXT
//     watcher event (gaps must never span an interleaved phone play, so it's computed here,
//     before the merge).
//   - Phone plays (song_registry.json plays[] carrying a device/day_type context): ground-truth
//     listened_seconds, ts reconstructed from the play's local date+time.
// Dedupe: a watcher event whose song+artist also has a phone play within ±5 min is dropped
// (the phone record carries real listened data). Both sources weight identically after that.
const DEDUPE_WINDOW_MS = 5 * 60 * 1000

function collectPlays() {
  const denied = loadDenylist()
  const notDenied = p => p.artist && !denied.has(p.artist.trim().toLowerCase())

  // Watcher events → normalized, with gap-inferred listened time
  const watcherEvents = loadLines(FILES.NOWPLAYING_EVENTS)
    .filter(e => !EPISODE_RE.test(e.title || ''))
    .filter(e => e.title && e.artist)
    .sort((a, b) => new Date(a.ts) - new Date(b.ts))
  const watcher = watcherEvents.map((ev, i) => {
    const next   = watcherEvents[i + 1]
    const durSec = ev.duration || 180
    const listenedSec = next
      ? Math.max(0, (new Date(next.ts) - new Date(ev.ts)) / 1000)
      : durSec  // last event — assume completed
    return { ts: ev.ts, tsMs: new Date(ev.ts).getTime(), title: ev.title.trim(),
             artist: ev.artist.trim(), duration: durSec, listenedSec }
  }).filter(notDenied)

  // Phone plays from the registry (identified by their rich per-command context keys —
  // Mac-watcher registry writes carry none). Old collapsed timestamps stay as recorded.
  const registry = load(FILES.SONG_REGISTRY, [])
  const phone = []
  for (const e of (Array.isArray(registry) ? registry : [])) {
    if (!e?.song || !e?.artist || EPISODE_RE.test(e.song)) continue
    for (const p of (e.plays || [])) {
      if (!('device' in p) && !('day_type' in p)) continue   // not a phone-reported play
      if (!p.date || !p.time) continue
      const ts = `${p.date}T${p.time}:00`                    // local time, matches how it was written
      const tsMs = new Date(ts).getTime()
      if (!Number.isFinite(tsMs)) continue
      phone.push({ ts, tsMs, title: e.song.trim(), artist: e.artist.trim(),
                   duration: e.duration_seconds || 180, listenedSec: p.listened_seconds ?? 0 })
    }
  }
  const phoneClean = phone.filter(notDenied)

  // Dedupe watcher vs phone: same song+artist within the window = one play (keep the phone one)
  const phoneTimes = {}
  for (const p of phoneClean) {
    (phoneTimes[`${p.title}::${p.artist}`.toLowerCase()] ||= []).push(p.tsMs)
  }
  const deduped = watcher.filter(w => {
    const times = phoneTimes[`${w.title}::${w.artist}`.toLowerCase()]
    return !times || !times.some(t => Math.abs(t - w.tsMs) <= DEDUPE_WINDOW_MS)
  })

  const merged = [...deduped, ...phoneClean].sort((a, b) => a.tsMs - b.tsMs)
  console.log(`[musicProfile] plays: ${deduped.length} watcher + ${phoneClean.length} phone (${watcher.length - deduped.length} deduped, denylist=${denied.size} artists)`)
  return merged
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

// song key ("title::artist" lowercased) → mood → {keep, skip} from real plays UNION the explicit
// skip ledger (skipStore). Explicit skip taps used to be synthetic play events in the registry;
// they now live in their own ledger — same veto math, same weight as an organic skip.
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
  try {
    for (const s of ledgerRecentSkips(30 * 24)) {   // same 30d horizon the rest of the analysis uses
      const mood = s.context?.mood || s.context?.lane
      if (!mood || !s.song || !s.artist) continue
      const key = `${s.song}::${s.artist}`.toLowerCase()
      const e = ((evid[key] ||= {})[mood] ||= { keep: 0, skip: 0 })
      e.skip++
    }
  } catch {}
  return evid
}

// keptSet = live explicit-keep state from keptStore ("song::artist" lowercased). This is where
// the keep boost comes from now — NOT synthetic completed plays — so un-keeping a song reverts
// its boost on the very next rebuild.
// Live kept-toggle keys, same "song::artist" lowercased shape as the evidence map
function keptKeySet() {
  try {
    return new Set(listKept().map(k => `${String(k.song).trim()}::${String(k.artist).trim()}`.toLowerCase()))
  } catch { return new Set() }
}

function buildMoodSongs(moodIndex, evid, keptSet = new Set()) {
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
      // explicit keep = strong like (live, revertible) → in, overriding veto + tag exclusivity
      if (keptSet.has(key)) return true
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
      const key = `${s.song}::${s.artist}`.toLowerCase()
      const e = evid[key]?.[mood]
      // kept boost (+4) outranks a single behavioral keep (+3) — it's an explicit strong like
      return (s.score || 0) + (e ? e.keep * 3 - e.skip * 2 : 0) + (keptSet.has(key) ? 4 : 0)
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

// Takes the unified play list from collectPlays() — listened time is already resolved per source
// (gap-inferred for watcher events, ground-truth for phone plays), so every play is weighted
// identically here regardless of where it came from.
function analyseEvents(events) {
  const now        = Date.now()
  const cut48h     = now - 48 * 3600 * 1000
  const cut7d      = now - 7  * 24 * 3600 * 1000

  // artist → { plays, completions, skips, songs:{}, hours:{}, slotCounts:{} }
  const artistStats = {}
  // slot → artist → count
  const slotMap = { morning: {}, afternoon: {}, evening: {}, night: {} }
  // artist → nextArtist → count (transition graph)
  const graph = {}
  // song key → count
  const songCounts = {}
  // song key → recency-weighted score + last play. Raw all-time counts made "favourite song"
  // immortal: a one-day binge months ago (Gudti, 13 plays on 2026-05-12, none since) permanently
  // outranked what he actually plays now. Each play is worth 0.5^(ageDays/14) — a play today
  // counts 1.0, two weeks old 0.5, two months old ~0.05 — so the crown follows his CURRENT taste.
  const songScore = {}
  const songLastPlay = {}
  const nowMs = Date.now()

  const recentPlays = new Set()
  const recentSkips = new Set()

  for (let i = 0; i < events.length; i++) {
    const ev   = events[i]
    const next = events[i + 1]
    if (!ev.artist || !ev.title) continue

    const artist  = ev.artist
    const title   = ev.title
    const key     = `${title}::${artist}`
    const tsMs    = ev.tsMs
    const hour    = new Date(ev.ts).getHours()
    const slot    = timeSlot(hour)
    const durSec  = ev.duration || 180
    const listenedSec = ev.listenedSec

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
    const ageDays = Math.max(0, (nowMs - tsMs) / 86400000)
    songScore[key] = (songScore[key] || 0) + Math.pow(0.5, ageDays / 14)
    if (!songLastPlay[key] || tsMs > songLastPlay[key]) songLastPlay[key] = tsMs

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
  // Ranked by recency-weighted score (see songScore above), NOT raw all-time count.
  const topSongs = Object.entries(songScore)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([k, score]) => {
      const sep   = k.indexOf('::')
      const title = k.slice(0, sep)
      const artist = k.slice(sep + 2)
      return {
        title, artist,
        plays: songCounts[k] ?? 0,
        score: Math.round(score * 100) / 100,
        lastPlayed: songLastPlay[k] ? new Date(songLastPlay[k]).toISOString().slice(0, 10) : null,
      }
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

// ── Song energy (deterministic, from tags/genres — no new APIs) ────────────────
// 0–2 scale the phone's ramp logic reads (context-seeded start, adjacent songs ≤ ±0.6 apart).
// A song's energy = the MAX across its mood tags (a party+romantic track is playable high).
// Songs with no mapped tag are omitted — the phone treats unknown as "no constraint".
const MOOD_ENERGY = {
  party: 2.0, bhangra: 2.0, hiphop: 2.0,
  upbeat: 1.5,
  romantic: 0.7, chill: 0.7,
  sad: 0.4, devotional: 0.4,
}
const HIPHOP_GENRE_RE = /hip.?hop|\brap\b/i

function buildSongEnergy(moodIndex) {
  const energy = {}   // "song::artist" lowercased → 0-2
  const bump = (song, artist, val) => {
    if (!song || !artist || val == null) return
    const key = `${song}::${artist}`.trim().toLowerCase()
    energy[key] = Math.max(energy[key] ?? 0, val)
  }
  for (const [mood, val] of Object.entries(MOOD_ENERGY)) {
    for (const s of (Array.isArray(moodIndex[mood]) ? moodIndex[mood] : [])) bump(s.song, s.artist, val)
  }
  // Registry metadata: genre/moods carry hiphop signal the 7-lane mood index doesn't
  const registry = load(FILES.SONG_REGISTRY, [])
  for (const e of (Array.isArray(registry) ? registry : [])) {
    const meta = e?.metadata || {}
    if (HIPHOP_GENRE_RE.test(meta.genre || '')) bump(e.song, e.artist, 2.0)
    for (const m of (Array.isArray(meta.moods) ? meta.moods : [])) bump(e.song, e.artist, MOOD_ENERGY[m])
  }
  return energy
}

export function buildMusicProfile() {
  _lastBuildAt = Date.now()

  // Unified plays: Mac watcher events + the phone's real plays, deduped + denylist-filtered
  const events = collectPlays()
  if (events.length < 20) {
    console.log('[musicProfile] not enough events to build profile')
    return null
  }

  const analysis = analyseEvents(events)

  // Explicit skip ledger UNION organic recent skips (same key shape, same avoidance semantics)
  try {
    const organic = new Set(analysis.recentSkips)
    for (const s of ledgerRecentSkips(7 * 24)) organic.add(`${s.song}::${s.artist}`)
    analysis.recentSkips = [...organic]
  } catch {}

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
    version:          3,

    // Shared playback constants — the ONE source of truth the phone AND the Mac speaker
    // fallback both read (kills the upbeat-vs-party divergence between the two players).
    defaultMood:      'party',

    // "song::artist" (lowercased) → 0-2 energy from mood tags/genres, for the phone's
    // gentle ramp (adjacent songs never jump more than ±0.6). Deterministic; see MOOD_ENERGY.
    songEnergy:       buildSongEnergy(moodIndex),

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
    moodSongs: buildMoodSongs(moodIndex, moodEvidenceFromRegistry(), keptKeySet()),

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

// ── Debounced rebuild (what keep/skip should call) ─────────────────────────────
// Rapid keep/skip toggles used to fire a full rebuild per tap (360 rebuilds logged = pure churn).
// If a rebuild ran <30s ago, schedule ONE trailing rebuild for when the window reopens instead of
// stacking — the live auto-tune still lands, just coalesced.
const REBUILD_MIN_GAP_MS = 30 * 1000
let _lastBuildAt = 0
let _trailingRebuild = null

export function requestProfileRebuild() {
  const elapsed = Date.now() - _lastBuildAt
  if (elapsed >= REBUILD_MIN_GAP_MS) {
    try { buildMusicProfile() } catch (e) { console.warn('[musicProfile] rebuild error:', e.message) }
    return
  }
  if (_trailingRebuild) return   // one trailing rebuild already pending — it'll see this change too
  _trailingRebuild = setTimeout(() => {
    _trailingRebuild = null
    try { buildMusicProfile() } catch (e) { console.warn('[musicProfile] rebuild error:', e.message) }
  }, REBUILD_MIN_GAP_MS - elapsed)
  if (typeof _trailingRebuild.unref === 'function') _trailingRebuild.unref()
}
