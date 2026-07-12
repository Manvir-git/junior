#!/usr/bin/env node
// scrub_music_test_data.mjs — one-shot honest-data scrub for the music stores.
//
// 1. Removes test entries ('Smoke Test%', 'Verify Test%', 'Verify Toggle%') from
//    song_registry.json, music_event_ids.jsonl and mood_index.json.
// 2. Removes the synthetic full-listen plays the OLD /music/keep handler injected
//    (source 'phone', action 'completed', listened_seconds exactly = the duration the
//    handler passed — 240s default — during the keep era 2026-07-08..2026-07-11) and
//    walks the affected entries' preference counters back so tiers stay honest.
//    CONSERVATIVE: anything ambiguous is left alone and noted.
//
// Each file is backed up to <name>.pre-scrub.bak BEFORE the first scrub (backups are
// never overwritten, so the true pre-scrub state survives reruns).

import fs from 'fs'
import path from 'path'
import os from 'os'

const DIR = path.join(os.homedir(), '.junior')
const REGISTRY  = path.join(DIR, 'song_registry.json')
const EVENT_IDS = path.join(DIR, 'music_event_ids.jsonl')
const MOOD_IDX  = path.join(DIR, 'mood_index.json')

const TEST_PREFIXES = ['Smoke Test', 'Verify Test', 'Verify Toggle']
const isTestSong = s => TEST_PREFIXES.some(p => String(s || '').startsWith(p))

// Keep era: the old synthetic-keep handler shipped 2026-07-08 and was replaced 2026-07-11.
const KEEP_ERA_FROM = '2026-07-08'
const KEEP_ERA_TO   = '2026-07-11'
const OLD_KEEP_DEFAULT_DUR = 240   // the `Number(b.duration) || 240` default the old handler used

function backup(file) {
  const bak = `${file}.pre-scrub.bak`
  if (!fs.existsSync(file)) { console.log(`  (skip) ${path.basename(file)} — not found`); return false }
  if (fs.existsSync(bak))   { console.log(`  backup exists: ${path.basename(bak)} (kept)`) }
  else { fs.copyFileSync(file, bak); console.log(`  backed up → ${path.basename(bak)}`) }
  return true
}

function writeAtomic(file, content) {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, file)
}

console.log('── scrub_music_test_data ──')
console.log('backups:')
const hasRegistry = backup(REGISTRY)
const hasIds      = backup(EVENT_IDS)
const hasMoodIdx  = backup(MOOD_IDX)

// ── 1. song_registry.json ──────────────────────────────────────────────────────
if (hasRegistry) {
  const registry = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'))
  const beforeEntries = registry.length
  const beforePlays   = registry.reduce((n, e) => n + (e.plays?.length || 0), 0)

  // Test entries out wholesale
  const testEntries = registry.filter(e => isTestSong(e.song))
  const kept = registry.filter(e => !isTestSong(e.song))

  // Synthetic keep plays: [phone]-source completed plays whose listened_seconds equals the
  // duration the old handler passed (240 default, or the entry's own duration if the phone
  // ever sent one) with 100% completion, dated inside the keep era.
  let removedPlays = 0
  const removedBySong = {}
  const ambiguous = []
  for (const e of kept) {
    if (!Array.isArray(e.plays) || !e.plays.length) continue
    const before = e.plays.length
    e.plays = e.plays.filter(p => {
      if (p.source !== 'phone') return true
      if (p.action !== 'completed' || (p.completion_percent ?? 0) !== 100) return true
      const inEra = p.date >= KEEP_ERA_FROM && p.date <= KEEP_ERA_TO
      const exactSynthetic =
        p.listened_seconds === OLD_KEEP_DEFAULT_DUR ||
        p.listened_seconds === Math.round(e.duration_seconds || 0)
      if (inEra && exactSynthetic) return false
      ambiguous.push(`"${e.song}" — ${e.artist} (${p.date} ${p.listened_seconds}s) left: not an exact old-keep signature`)
      return true
    })
    const removed = before - e.plays.length
    if (!removed) continue
    removedPlays += removed
    removedBySong[`${e.song} — ${e.artist}`] = removed
    // Walk the counters back so tiers stay honest (each synthetic play credited 240s = 4 min)
    if (e.preference) {
      e.preference.totalPlays = Math.max(0, (e.preference.totalPlays ?? 0) - removed)
      e.preference.totalListenMinutes = Math.max(0, +(((e.preference.totalListenMinutes ?? 0) - removed * (OLD_KEEP_DEFAULT_DUR / 60))).toFixed(2))
      e.preference.preferenceScore = e.preference.totalPlays * 2 - (e.preference.totalSkips ?? 0)
      e.preference.tier = e.preference.preferenceScore > 15 ? 'loved'
        : e.preference.preferenceScore > 5 ? 'liked' : 'neutral'
      e.total_plays = e.preference.totalPlays
    }
    if (e.mood) e.mood.playsThisWeek = Math.max(0, (e.mood.playsThisWeek ?? 0) - removed)
  }

  writeAtomic(REGISTRY, JSON.stringify(kept, null, 2))
  const afterPlays = kept.reduce((n, e) => n + (e.plays?.length || 0), 0)
  console.log('\nsong_registry.json:')
  console.log(`  entries: ${beforeEntries} → ${kept.length} (−${testEntries.length} test: ${testEntries.map(e => `"${e.song}"`).join(', ') || 'none'})`)
  console.log(`  plays:   ${beforePlays} → ${afterPlays} (−${removedPlays} synthetic old-keep plays)`)
  for (const [k, n] of Object.entries(removedBySong)) console.log(`    − ${n}× ${k}`)
  if (ambiguous.length) {
    console.log(`  ambiguous phone plays LEFT in place (${ambiguous.length}):`)
    for (const a of ambiguous) console.log(`    · ${a}`)
  }
}

// ── 2. music_event_ids.jsonl ───────────────────────────────────────────────────
if (hasIds) {
  const lines = fs.readFileSync(EVENT_IDS, 'utf8').split('\n').filter(Boolean)
  const keep = lines.filter(l => {
    try { return !/smoke|verify/i.test(JSON.parse(l)) } catch { return true }
  })
  writeAtomic(EVENT_IDS, keep.length ? keep.join('\n') + '\n' : '')
  console.log(`\nmusic_event_ids.jsonl: ${lines.length} → ${keep.length} ids (−${lines.length - keep.length} test)`)
}

// ── 3. mood_index.json ─────────────────────────────────────────────────────────
if (hasMoodIdx) {
  const idx = JSON.parse(fs.readFileSync(MOOD_IDX, 'utf8'))
  let removed = 0
  for (const [bucket, arr] of Object.entries(idx)) {
    if (bucket === '_meta' || !Array.isArray(arr)) continue
    const before = arr.length
    idx[bucket] = arr.filter(s => !isTestSong(s.song))
    removed += before - idx[bucket].length
  }
  if (idx._meta) {
    // recompute total_tagged the same way spotify.js countTagged does (unique, non-underscore buckets)
    const normKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    const seen = new Set()
    for (const [k, arr] of Object.entries(idx)) {
      if (k.startsWith('_') || !Array.isArray(arr)) continue
      for (const s of arr) seen.add(normKey(s.song + s.artist))
    }
    idx._meta.total_tagged = seen.size
    idx._meta.last_updated = new Date().toISOString().split('T')[0]
  }
  writeAtomic(MOOD_IDX, JSON.stringify(idx, null, 2))
  console.log(`mood_index.json: −${removed} test entries across buckets`)
}

console.log('\n✓ scrub complete')
