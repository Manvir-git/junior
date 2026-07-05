// Re-tag every song's mood with Claude via the SUBSCRIPTION CLI (claude -p) — no API key.
// Fixes the broken mood_index (gemma-4B tagged on title alone, allowed multiple moods →
// 546 romantic∩upbeat overlaps, rap in "romantic", anime OST in "sad").
// Each song gets exactly ONE primary mood. Usage:
//   node scripts/retag_moods.mjs --limit 40   (dry-run, prints, no write)
//   node scripts/retag_moods.mjs              (full run, rewrites mood_index.json)
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'fs'
import { spawnSync } from 'child_process'
import { homedir } from 'os'
import { join } from 'path'

const MOOD_FILE = join(homedir(), '.junior', 'mood_index.json')
const REG_FILE  = join(homedir(), '.junior', 'song_registry.json')
const CLAUDE    = process.env.CLAUDE_CODE_EXECPATH || join(homedir(), '.local', 'bin', 'claude')
const MOODS     = ['romantic', 'upbeat', 'party', 'sad', 'chill', 'devotional', 'bhangra']

const argLimit = (() => { const i = process.argv.indexOf('--limit'); return i > -1 ? parseInt(process.argv[i + 1]) : 0 })()
const BATCH = 60

const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function loadSongs() {
  const out = new Map()  // key -> {song, artist, score}
  try {
    const m = JSON.parse(readFileSync(MOOD_FILE, 'utf8'))
    for (const arr of Object.values(m)) {
      if (!Array.isArray(arr)) continue
      for (const s of arr) {
        if (!s.song || !s.artist) continue
        const k = norm(s.song) + '|' + norm(s.artist)
        if (!out.has(k)) out.set(k, { song: s.song, artist: s.artist, score: s.score || 0 })
      }
    }
  } catch {}
  try {
    const reg = JSON.parse(readFileSync(REG_FILE, 'utf8'))
    for (const s of reg) {
      if (!s.song || !s.artist) continue
      const k = norm(s.song) + '|' + norm(s.artist)
      if (!out.has(k)) out.set(k, { song: s.song, artist: s.artist, score: 0 })
    }
  } catch {}
  return [...out.values()]
}

function classifyBatch(batch) {
  const list = batch.map((s, i) => `${i + 1}. "${s.song}" by ${s.artist}`).join('\n')
  const prompt = `Task: label songs for a personal music app's mood playlists. Use your knowledge of these artists and songs. An approximate best-guess label is expected and totally fine — you are NOT expected to listen to audio. Do NOT refuse and do NOT add any caveats or prose; always output the JSON for every song. If genuinely unsure, pick the single most likely mood.

For each numbered song pick the ONE primary mood that best fits how the song feels:
- romantic: love, tender, intimate, longing
- sad: heartbreak, grief, melancholy, pain
- chill: calm, relaxed, mellow, lo-fi, soft
- party: high-energy dance/club bangers, flexing, hype, swagger, drill/trap/rap
- upbeat: happy, bright, energetic but not a club banger
- devotional: spiritual, bhajan, shabad, kirtan, prayer
- bhangra: traditional dhol-driven Punjabi folk dance
- other: only for clear non-music (anime/game OST, meme, ambient, pure instrumental)
Also language: punjabi | hindi | english | urdu | other.

Output ONLY a JSON array, no markdown, no commentary:
[{"i":1,"mood":"party","lang":"punjabi"}]

Songs:
${list}`
  const res = spawnSync(CLAUDE, ['-p', prompt, '--model', 'claude-haiku-4-5'], {
    encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024,
  })
  const text = (res.stdout || '').trim()
  const match = text.match(/\[[\s\S]*\]/)
  if (!match) throw new Error('no JSON: ' + text.slice(0, 200))
  return JSON.parse(match[0])
}

const all = loadSongs()
const songs = argLimit ? all.slice(0, argLimit) : all
console.log(`[retag] ${all.length} unique songs${argLimit ? ` (dry-run ${songs.length})` : ''}, batch=${BATCH}`)

const newIndex = Object.fromEntries([...MOODS, 'other', '_meta'].map(m => [m, m === '_meta' ? {} : []]))
let done = 0, failed = 0
for (let i = 0; i < songs.length; i += BATCH) {
  const batch = songs.slice(i, i + BATCH)
  try {
    const result = classifyBatch(batch)
    for (const r of result) {
      const s = batch[r.i - 1]
      if (!s) continue
      const mood = MOODS.includes(r.mood) ? r.mood : 'other'
      newIndex[mood].push({ song: s.song, artist: s.artist, score: s.score, lang: r.lang || 'other' })
      done++
    }
    process.stdout.write(`  ${Math.min(i + BATCH, songs.length)}/${songs.length}\r`)
  } catch (e) {
    failed += batch.length
    console.error(`\n[retag] batch ${i} failed: ${e.message}`)
  }
}
console.log(`\n[retag] classified ${done}, failed ${failed}`)
for (const m of [...MOODS, 'other']) console.log(`  ${m}: ${newIndex[m].length}`)

if (argLimit) {
  console.log('\n[retag] DRY-RUN — sample:')
  for (const m of MOODS) newIndex[m].slice(0, 4).forEach(s => console.log(`  [${m}] ${s.song} — ${s.artist} (${s.lang})`))
} else {
  newIndex._meta = { last_updated: new Date().toISOString().slice(0, 10), total_tagged: done, tagger: 'claude-haiku-4-5 single-mood' }
  if (existsSync(MOOD_FILE)) copyFileSync(MOOD_FILE, MOOD_FILE + '.bak.' + Date.now())
  writeFileSync(MOOD_FILE, JSON.stringify(newIndex, null, 2))
  console.log(`[retag] wrote ${MOOD_FILE} (backup saved)`)
}
