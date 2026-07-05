import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import dotenv from 'dotenv'
dotenv.config()

import { loadBehavioralModel } from '../memory/behavioral/schema.js'
import { fetchRecentTracks } from '../integrations/lastfm.js'
import { getCachedEnrichment } from '../memory/music/enrichSong.js'
import { logEvent } from '../events/logEvent.js'

const JUNIOR_DIR   = path.join(homedir(), '.junior')
const ICLOUD_DIR   = path.join(homedir(), 'Library', 'Mobile Documents', 'iCloud~dk~simonbs~Scriptable', 'Documents', 'Junior')
const ICLOUD_QUEUE = path.join(ICLOUD_DIR, 'music_queue.json')
const LOCAL_QUEUE  = path.join(JUNIOR_DIR, 'music_queue.json')
const STATE_FILE   = path.join(JUNIOR_DIR, 'state.json')
const BOT_TOKEN    = process.env.TELEGRAM_BOT_TOKEN

// ── Target profile ────────────────────────────────────────────────────────────

function buildTargetProfile(trigger, model) {
  const tod = trigger.timeOfDay ?? 'afternoon'
  const timeGenre = {
    morning:   model?.music?.morningGenre,
    afternoon: model?.music?.afternoonGenre,
    evening:   model?.music?.eveningGenre,
    night:     model?.music?.nightGenre,
  }[tod] ?? null

  let genre    = timeGenre
  let language = 'punjabi'  // default for Manvir
  let mood     = null
  let energy   = 'medium'
  let tempo    = 'medium'

  if (trigger.context === 'workout') {
    energy = 'high'; tempo = 'fast'; mood = 'upbeat'
  } else if (trigger.context === 'working') {
    energy = 'medium'; tempo = 'medium'
  } else if (trigger.context === 'chilling') {
    energy = 'low'; tempo = 'slow'; mood = 'chill'
  }

  // Explicit overrides always win
  if (trigger.mood)   mood   = trigger.mood
  if (trigger.energy) energy = trigger.energy

  if (genre) {
    const g = genre.toLowerCase()
    if (/punjabi|bhangra/.test(g))            language = 'punjabi'
    else if (/hindi|bollywood/.test(g))        language = 'hindi'
    else if (/english|pop|rock/.test(g))       language = 'english'
  }

  return { genre, language, mood, energy, tempo }
}

// ── Scoring ───────────────────────────────────────────────────────────────────

function scoreSong(enrichment, targetProfile, historyData) {
  let score = 0
  const { genre, language, mood, energy, tempo } = targetProfile

  if (enrichment) {
    // Genre match
    if (genre && enrichment.genre?.toLowerCase().includes(genre.toLowerCase())) score += 30

    // Language match
    if (language && enrichment.language === language) score += 20

    // Mood match
    if (mood && enrichment.moods?.includes(mood)) score += 25

    // Energy match
    if (energy && enrichment.energy === energy) score += 15

    // Tempo match
    if (tempo && enrichment.tempo === tempo) score += 10
  }

  // History bonuses (apply regardless of enrichment)
  if (historyData.isTopArtist)           score += 10
  if (historyData.playCount > 5)         score += 5
  if (historyData.daysSinceLastPlay > 7) score += 5

  return score
}

function buildReason(enrichment) {
  if (!enrichment) return 'from history'
  const parts = []
  if (enrichment.genre)          parts.push(enrichment.genre)
  if (enrichment.moods?.length)  parts.push(enrichment.moods.slice(0, 2).join('+'))
  return parts.join(', ') || 'from history'
}

// ── Queue builder ─────────────────────────────────────────────────────────────

export async function buildQueue(trigger, count = 10) {
  const model = loadBehavioralModel()
  const targetProfile = buildTargetProfile(trigger, model)
  const topArtists = new Set((model?.music?.topArtists ?? []).map(a => a.toLowerCase()))

  const tracks = await fetchRecentTracks(500)

  // Deduplicate + track metadata per song
  const seen = new Set()
  const unique = []
  const lastPlayMap   = {}
  const playCountMap  = {}

  for (const t of tracks) {
    const key = `${t.title}__${t.artist}`
    const ts  = new Date(t.playedAt).getTime()
    if (!seen.has(key)) { seen.add(key); unique.push(t) }
    if (!lastPlayMap[key] || ts > lastPlayMap[key]) lastPlayMap[key] = ts
    playCountMap[key] = (playCountMap[key] ?? 0) + 1
  }

  const now          = Date.now()
  const twentyFourH  = 24 * 3600000
  const currentKey   = trigger.currentSong
    ? `${trigger.currentSong.title}__${trigger.currentSong.artist}`
    : null

  // Filter: not current song + not played in last 24h
  let candidates = unique.filter(t => {
    const key = `${t.title}__${t.artist}`
    if (key === currentKey) return false
    return (now - (lastPlayMap[key] ?? 0)) > twentyFourH
  })

  // Relax 24h filter if not enough candidates
  if (candidates.length < count) {
    candidates = unique.filter(t => `${t.title}__${t.artist}` !== currentKey)
  }

  // Score
  const scored = candidates.map(t => {
    const key       = `${t.title}__${t.artist}`
    const enrich    = getCachedEnrichment(t.title, t.artist)
    const daysSince = (now - (lastPlayMap[key] ?? 0)) / 86400000
    const score = scoreSong(enrich, targetProfile, {
      playCount:        playCountMap[key] ?? 1,
      daysSinceLastPlay: daysSince,
      isTopArtist:      topArtists.has(t.artist.toLowerCase()),
    })
    return { title: t.title, artist: t.artist, score, reason: buildReason(enrich) }
  })

  // Sort descending, then light shuffle top pool
  scored.sort((a, b) => b.score - a.score)
  const pool = scored.slice(0, Math.min(count * 2, scored.length))
  for (let i = Math.min(pool.length - 1, count - 1); i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
  }

  return {
    trigger,
    targetProfile,
    queue:   pool.slice(0, count),
    builtAt: new Date().toISOString(),
  }
}

// ── iCloud write ──────────────────────────────────────────────────────────────

export async function writeQueueToiCloud(queueObj) {
  const json = JSON.stringify(queueObj, null, 2)
  try {
    fs.mkdirSync(ICLOUD_DIR, { recursive: true })
    fs.writeFileSync(ICLOUD_QUEUE, json)
    console.log(`[music] queue written to iCloud (${queueObj.queue.length} tracks)`)
  } catch {
    fs.writeFileSync(LOCAL_QUEUE, json)
    console.log('[music] iCloud not available, wrote to ~/.junior/')
  }
}

// ── Suggest to user via Telegram ──────────────────────────────────────────────

export async function suggestMusicToUser(trigger) {
  const result = await buildQueue(trigger, 10)
  await writeQueueToiCloud(result)

  const { queue, targetProfile, builtAt } = result
  const top3   = queue.slice(0, 3)
  const rest   = queue.length - 3
  const tsUnix = Math.floor(new Date(builtAt).getTime() / 1000)

  const lines = [
    `🎵 Queue ready for your ${trigger.timeOfDay ?? 'session'}:`,
    ...top3.map(s => `• ${s.title} — ${s.artist}`),
  ]
  if (rest > 0) lines.push(`...and ${rest} more`)
  lines.push('')
  const vibesParts = [
    targetProfile.mood,
    targetProfile.energy ? `${targetProfile.energy} energy` : null,
  ].filter(Boolean)
  if (vibesParts.length) lines.push(`Vibes: ${vibesParts.join(', ')}`)

  try {
    const state  = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    const chatId = Object.values(state.chatIds || {})[0] ?? null
    if (!chatId) { console.log('[music] no chatId, skipping Telegram send'); return result }

    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[
          { text: '▶ Playing on Apple Music', callback_data: `qa|accepted|${trigger.timeOfDay ?? 'session'}|${tsUnix}` },
        ]] },
      }),
    })
    console.log('[music] queue suggestion sent to Telegram')
  } catch (err) {
    console.error('[music] Telegram send error:', err.message)
  }

  return result
}
