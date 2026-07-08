// musicStats.js — per-song taste stats + a "why this" explanation for the Music screen.
// Reads the SAME stores the taste engine writes (song_registry.json, music_profile.json), so the
// numbers are authoritative and move as you keep/skip. Keep/skip WRITE paths reuse the engine's
// own logPlayEvent + likeTrack — this module never invents a schema and never vetoes at write time
// (the per-mood-lane veto + exoneration live in profileBuilder, exactly as designed).
import fs from 'fs'
import path from 'path'
import os from 'os'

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

// Per-song keep-rate / skip-rate / a 0–1 confidence, all from real recorded plays.
export function getSongStats(song, artist) {
  const e = findEntry(song, artist)
  if (!e) {
    return { found: false, song, artist, liked: false, tier: 'unknown',
             totalPlays: 0, totalSkips: 0, keepRate: 0, skipRate: 0, confidence: 0 }
  }
  const pref = e.preference || {}
  const plays = Array.isArray(e.plays) ? e.plays : []
  // keep = completed, or a "partial" listened past 40% (the same threshold the engine's evidence uses).
  const keeps = plays.filter(p => p.action === 'completed' || (p.action === 'partial' && (p.completion_percent ?? 0) >= 40)).length
  const skips = plays.filter(p => p.action === 'skipped').length
  const denom = keeps + skips
  const keepRate = denom ? keeps / denom : (e.liked ? 1 : 0)
  const totalPlays = pref.totalPlays ?? keeps
  const totalSkips = pref.totalSkips ?? skips
  const sDenom = totalPlays + totalSkips
  const skipRate = sDenom ? totalSkips / sDenom : 0

  const tier = pref.tier || (pref.preferenceScore > 15 ? 'loved' : pref.preferenceScore > 5 ? 'liked' : 'neutral')
  const base = tier === 'loved' ? 0.85 : tier === 'liked' ? 0.65 : 0.45
  let confidence = base + Math.min(0.10, totalPlays * 0.01) - skipRate * 0.20
  if (e.liked) confidence = Math.max(confidence, 0.8)
  confidence = Math.max(0.05, Math.min(0.98, confidence))

  return {
    found: true, song: e.song, artist: e.artist, liked: !!e.liked, tier,
    totalPlays, totalSkips,
    keepRate: Math.round(keepRate * 100) / 100,
    skipRate: Math.round(skipRate * 100) / 100,
    confidence: Math.round(confidence * 100) / 100,
  }
}

// A natural-language reason this song fits — composed from mood provenance + artist affinity +
// the song's last play context. Best-effort; degrades to a simple line if data is thin.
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

  const last = e && Array.isArray(e.plays) && e.plays.length ? e.plays[e.plays.length - 1] : null
  const stats = getSongStats(song, artist)

  const bits = []
  if (mood) bits.push(`fits your ${mood} lane`)
  if (aff && typeof aff.completionRate === 'number')
    bits.push(`you finish ${Math.round(aff.completionRate * 100)}% of ${artist}`)
  if (last?.time_of_day) bits.push(`you tend to play it in the ${last.time_of_day}`)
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
