import { readFileSync } from 'fs'
import { FILES } from '../../constants.js'
import { writeJsonAtomic } from '../../utils/atomicWrite.js'

const FILE = FILES.DEVICE_COMMANDS

// ─── Song resolution from listening history ────────────────────────────────

function normalize(s) {
  return s
    .toLowerCase()
    .normalize('NFD').replace(/\p{Mn}/gu, '')  // strip diacritics
    .replace(/[^a-z0-9]+/g, ' ').trim()
}

function phoneticKey(s) {
  let k = normalize(s)
  k = k.replace(/eya\b/g, 'a')   // sohneya → sohna
  k = k.replace(/iya\b/g, 'a')   // sohniya → sohna
  k = k.replace(/ea\b/g, 'a')    // sohnea  → sohna
  k = k.replace(/hn/g, 'n')      // sohnea → sonea (after above: sohna → sona)
  k = k.replace(/(.)\1+/g, '$1') // doubled letters → single
  return k.trim()
}

function wordHits(tokens, text) {
  const words = new Set(text.split(' '))
  let hits = 0
  for (const t of tokens) {
    if (words.has(t)) { hits++; continue }
    // 5-char prefix for 6+ char tokens ("darvaz" matches "darvaze", but "lifeline" won't match "lifehacks")
    if (t.length >= 6 && [...words].some(w => w.startsWith(t.slice(0, 5)))) hits++
  }
  return hits
}

function readRegistry() {
  try { return JSON.parse(readFileSync(FILES.SONG_REGISTRY, 'utf8')) } catch { return [] }
}

/**
 * Resolve a user query to the most-played matching song in listening history.
 * Returns {resolvedTitle, resolvedArtist} or null if no confident match.
 */
// Mood/genre words that signal a playlist/vibe request, not a specific song title.
// resolveSongQuery should never try to fuzzy-match these against the registry —
// the result is always a false positive ("romantic songs" → "Junoon").
const MOOD_GENRE_WORDS = /\b(chill|chilled|sad|happy|upbeat|party|focus|focused|gym|workout|relax|relaxing|romantic|soothing|hype|lofi|lo.fi|calm|peaceful|ambient|moody|dreamy|soft|cozy|groovy|sleep|sleepy|study|energetic|mellow|vibes?|feel.good|late.night|slow|fast|devotional|bhangra|punjabi|hindi|english|bollywood|songs?|music|tracks?|playlist|mix|type|stuff)\b/i

export function resolveSongQuery(query) {
  if (!query || !query.trim()) return null

  // Bail on mood/genre phrases — phone's MusicKit resolves these better than we can
  if (MOOD_GENRE_WORDS.test(query.trim())) return null

  const pq = phoneticKey(query)
  const tokens = pq.split(' ').filter(t => t.length > 2)
  if (!tokens.length) return null

  const registry = readRegistry()
  let best = null
  let bestScore = [-1, -1, -1]

  for (const entry of registry) {
    const pt = phoneticKey(entry.song || '')
    const pa = phoneticKey(entry.artist || '')
    const titleHits = wordHits(tokens, pt)
    const anyHits   = wordHits(tokens, `${pt} ${pa}`)
    const plays     = entry.preference?.totalPlays ?? 0

    // require at least 1 token to land in the title, and majority of tokens to land anywhere
    const threshold = Math.max(1, Math.ceil(tokens.length / 2))
    if (titleHits >= 1 && anyHits >= threshold) {
      const score = [titleHits, anyHits, plays]
      if (score[0] > bestScore[0] ||
         (score[0] === bestScore[0] && score[1] > bestScore[1]) ||
         (score[0] === bestScore[0] && score[1] === bestScore[1] && score[2] > bestScore[2])) {
        bestScore = score
        best = entry
      }
    }
  }

  if (!best) return null
  console.log(`[songResolve] "${query}" → "${best.song}" / "${best.artist}" (plays=${bestScore[2]})`)
  return { resolvedTitle: best.song, resolvedArtist: best.artist }
}

function read() {
  try { return JSON.parse(readFileSync(FILE, 'utf8')) } catch { return [] }
}

// Atomic write (unique tmp + rename) — a plain writeFileSync could leave truncated JSON on a crash
// mid-write, and read() would then swallow it to [] → queued phone commands silently vanish.
function write(cmds) {
  writeJsonAtomic(FILE, cmds.slice(-500))
}

/**
 * Resolve a human alias ("phone", "x", "6s") to the canonical registered deviceId.
 *
 * Resolution order:
 *   1. Already a canonical ID (iphone_* prefix) → return as-is
 *   2. Explicit model names → hardcoded canonical
 *   3. "phone" / "mobile" / "device" → device_roles.json playback field
 *   4. Fallback: first online device with role=portable from current_activity.json
 *   5. Last resort: 'iphone_x'
 */
export function resolveDeviceId(alias) {
  if (!alias || /^iphone_\w/.test(alias)) return alias || 'iphone_x'

  const a = alias.toLowerCase().trim()

  // explicit model aliases
  if (a === 'x' || a === 'iphone x' || a === 'iphone_x') return 'iphone_x'
  if (a === '6s' || a === 'iphone 6s' || a === 'iphone_6s') return 'iphone_6s'

  // "phone" / "mobile" / generic → configured playback device
  let roles = {}
  try { roles = JSON.parse(readFileSync(FILES.DEVICE_ROLES, 'utf8')) } catch {}
  if (roles.playback) return roles.playback

  // fallback: first online portable from current_activity.json
  try {
    const activity = JSON.parse(readFileSync(FILES.CURRENT_ACTIVITY, 'utf8'))
    const devices = activity?.context?.devices ?? {}
    const entry = Object.entries(devices).find(([, d]) => d.role === 'portable' && d.online)
    if (entry) return entry[0]
  } catch {}

  return 'iphone_x'
}

export function enqueueDeviceCommand(deviceId, action, query = '') {
  const canonical = resolveDeviceId(deviceId)
  const cmds = read()

  const cmd = {
    id: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    deviceId: canonical,
    action,
    query,
    ts: new Date().toISOString(),
    delivered: false,
  }

  // For play commands, resolve against listening history to get the exact
  // song/artist the user actually knows — avoids wrong-version matches on phone.
  if (action === 'play' && query) {
    const resolved = resolveSongQuery(query)
    if (resolved) {
      cmd.resolvedTitle  = resolved.resolvedTitle
      cmd.resolvedArtist = resolved.resolvedArtist
    }
  }

  cmds.push(cmd)
  write(cmds)
  nudgePhone(canonical)
  const label = cmd.resolvedTitle
    ? `${action} "${query}" → "${cmd.resolvedTitle}" / "${cmd.resolvedArtist}"`
    : `${action} "${query}"`
  console.log(`[deviceCmd] enqueued: ${canonical} / ${label}`)
  return cmd
}

// Poke the device's SSE stream (via the API process — works from the scheduler process too)
// so the phone fetches this command immediately instead of waiting out its battery-saver
// poll interval. Fire-and-forget: the poll remains the guaranteed delivery path.
function nudgePhone(deviceId) {
  fetch('http://127.0.0.1:4521/internal/nudge', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {})
}

// Enqueue a full song list for the phone to play (smart playlist: taste + exploration).
// The phone resolves each {title, artist} via MusicKit and plays them as a queue.
export function enqueuePlaylistCommand(deviceId, name, songs) {
  const canonical = resolveDeviceId(deviceId)
  const cmds = read()
  const cmd = {
    id: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    deviceId: canonical,
    action: 'play_list',
    name,
    songs,
    ts: new Date().toISOString(),
    delivered: false,
  }
  cmds.push(cmd)
  write(cmds)
  nudgePhone(canonical)
  console.log(`[deviceCmd] enqueued play_list: ${canonical} / "${name}" (${songs.length} songs)`)
  return cmd
}

export function getUndeliveredCommands(deviceId) {
  return read().filter(c => c.deviceId === deviceId && !c.delivered)
}

export function markCommandsDelivered(ids) {
  const cmds = read()
  ids.forEach(id => { const c = cmds.find(c => c.id === id); if (c) c.delivered = true })
  write(cmds)
}
