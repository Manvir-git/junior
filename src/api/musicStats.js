// musicStats.js — per-song taste stats + a "why this" explanation for the Music screen.
// Reads the SAME stores the taste engine writes (song_registry.json, music_profile.json) plus the
// live kept-toggle state (music_kept.json via keptStore) and the explicit skip LEDGER (music_skips.json
// via skipStore), so the numbers are authoritative and move as you keep/skip. Skip taps land in the
// ledger — never as synthetic play events in real history; keep flips keptStore — this module never
// invents a schema and never vetoes at write time (the per-mood-lane veto + exoneration live in
// profileBuilder, exactly as designed).
import fs from 'fs'
import path from 'path'
import os from 'os'
import { isKept } from '../music/keptStore.js'
import { listSkips } from '../music/skipStore.js'

const HOME = os.homedir()
const REGISTRY = path.join(HOME, '.junior', 'song_registry.json')
const PROFILE  = path.join(HOME, '.junior', 'music_profile.json')

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
const norm = s => String(s || '').trim().toLowerCase()

function findEntry(song, artist) {
  const reg = readJson(REGISTRY, [])
  if (!Array.isArray(reg)) return null
  const s = norm(song), a = norm(artist)
  return reg.find(e => norm(e.song) === s && (!a || norm(e.artist) === a))
      || reg.find(e => norm(e.song) === s) || null
}

// Explicit skip-ledger taps for this song (skipStore) — counted alongside organic skips.
function ledgerSkipCount(song, artist) {
  const s = norm(song), a = norm(artist)
  try {
    return listSkips().filter(k => norm(k.song) === s && (!a || norm(k.artist) === a)).length
  } catch { return 0 }
}

// Per-song keep-rate / skip-rate / a 0–1 confidence, all from real recorded plays + the skip ledger.
export function getSongStats(song, artist) {
  // kept = live toggle state from keptStore (the phone renders its Keep button from this)
  const kept = isKept(song, artist)
  const ledgerSkips = ledgerSkipCount(song, artist)
  const e = findEntry(song, artist)
  if (!e) {
    return { found: false, song, artist, kept, liked: false, tier: 'unknown',
             totalPlays: 0, totalSkips: ledgerSkips, keepRate: 0,
             skipRate: ledgerSkips ? 1 : 0,
             confidence: kept ? 0.8 : 0 }
  }
  const pref = e.preference || {}
  const plays = Array.isArray(e.plays) ? e.plays : []
  // keep = completed, or a "partial" listened past 40% (the same threshold the engine's evidence uses).
  const keeps = plays.filter(p => p.action === 'completed' || (p.action === 'partial' && (p.completion_percent ?? 0) >= 40)).length
  const organicSkips = plays.filter(p => p.action === 'skipped').length
  const skips = organicSkips + ledgerSkips
  const denom = keeps + skips
  const keepRate = denom ? keeps / denom : (e.liked ? 1 : 0)
  const totalPlays = pref.totalPlays ?? keeps
  const totalSkips = (pref.totalSkips ?? organicSkips) + ledgerSkips
  const sDenom = totalPlays + totalSkips
  const skipRate = sDenom ? totalSkips / sDenom : 0

  const tier = pref.tier || (pref.preferenceScore > 15 ? 'loved' : pref.preferenceScore > 5 ? 'liked' : 'neutral')
  const base = tier === 'loved' ? 0.85 : tier === 'liked' ? 0.65 : 0.45
  let confidence = base + Math.min(0.10, totalPlays * 0.01) - skipRate * 0.20
  if (e.liked || kept) confidence = Math.max(confidence, 0.8)
  confidence = Math.max(0.05, Math.min(0.98, confidence))

  return {
    found: true, song: e.song, artist: e.artist, kept, liked: !!e.liked, tier,
    totalPlays, totalSkips,
    keepRate: Math.round(keepRate * 100) / 100,
    skipRate: Math.round(skipRate * 100) / 100,
    confidence: Math.round(confidence * 100) / 100,
  }
}

// Same hour→slot buckets profileBuilder uses; a time habit only counts when the artist's
// AGGREGATED peakHours all land in one slot (one play's time_of_day is an anecdote, not a habit).
function timeSlot(hour) {
  if (hour >= 6  && hour < 12) return 'morning'
  if (hour >= 12 && hour < 18) return 'afternoon'
  if (hour >= 18 && hour < 22) return 'evening'
  return 'night'
}
function peakSlot(aff) {
  const hours = Array.isArray(aff?.peakHours) ? aff.peakHours : []
  if (!hours.length) return null
  const slots = new Set(hours.map(timeSlot))
  return slots.size === 1 ? [...slots][0] : null
}

// A natural-language reason this song fits — composed from mood provenance + artist affinity +
// the artist's aggregated listening pattern. Best-effort; degrades to a simple line if data is thin.
export async function whyThis(song, artist, ctx = {}) {
  const e = findEntry(song, artist)
  const profile = readJson(PROFILE, {})
  const aff = profile?.artistAffinity?.[artist] || (e && profile?.artistAffinity?.[e.artist]) || null

  let mood = null, moodSource = null, moodConf = null
  try {
    const { resolveMood } = await import('../music/moodResolver.js')
    const r = await resolveMood(song, artist, ctx)
    if (r) { mood = r.primary; moodSource = r.source; moodConf = r.confidence }
  } catch {}

  const stats = getSongStats(song, artist)

  const bits = []
  if (mood) bits.push(`fits your ${mood} lane`)
  // Completion claim needs real evidence: ≥5 recorded plays. That floor alone excludes the
  // completionRate:1 default profileBuilder assigns Spotify-boosted artists (they get plays:0),
  // so a genuine 12/12 = 1.0 completion — the strongest evidence — is no longer suppressed.
  // Phrase must match the actual rate — "you finish most of X (25%)" was a lie. ≥0.7 = "most",
  // 0.4–0.7 = "often", below 0.4 the completion claim is omitted entirely.
  if (aff && typeof aff.completionRate === 'number' && (aff.plays ?? 0) >= 5) {
    const pct = Math.round(aff.completionRate * 100)
    if (aff.completionRate >= 0.7) bits.push(`you finish most of ${artist} (${pct}%)`)
    else if (aff.completionRate >= 0.4) bits.push(`you often finish ${artist} (${pct}%)`)
    // < 0.4 → no completion claim
  }
  const habit = peakSlot(aff)
  if (habit) bits.push(`you tend to play ${artist} in the ${habit}`)
  if (stats.found && stats.tier === 'loved') bits.push(`it's in your loved tier`)

  const reason = bits.length
    ? `Picked because ${bits.slice(0, 3).join(', ')}.`
    : (aff ? `You've played ${artist} ${aff.plays ?? 'a few'} times — this is on-taste.`
           : `New to your library — trying it to learn your taste.`)

  return {
    reason,
    mood, moodSource, moodConfidence: moodConf ? Math.round(moodConf * 100) / 100 : null,
    affinityScore: aff ? Math.round((aff.score ?? 0) * 100) / 100 : null,
    completionRate: aff && typeof aff.completionRate === 'number' ? Math.round(aff.completionRate * 100) / 100 : null,
    stats,
  }
}
