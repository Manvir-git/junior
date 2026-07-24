// songMeaning.js — "Junior, what does this song mean?" WITHOUT transcribing audio.
//
// Manvir's insight (2026-07-24): don't make Junior "listen" to the song and transcribe it — that's
// unreliable and pointless. The Mac ALREADY knows the exact track playing (title + artist, via the
// now-playing API). So: read the current track → fetch its real lyrics/meaning from the web → explain.
// Accurate, instant, no audio guessing.

import { musicNow } from '../../api/cards.js'
import { webSearch } from '../../tools/webSearch.js'
import { callLLM } from '../../agent/callLLM.js'
import { MODEL_MAP } from '../../agent/router.js'

// True when the user is asking about the meaning/subject of the CURRENT song (not asking to play one).
export function isSongMeaningQuery(text) {
  const t = String(text || '').toLowerCase()
  return (
    /\b(what('?s| is| does)?\s+)?(this|that|the|current)\s*(song|track|gaana|gana)\s+(mean|meaning|about)\b/.test(t) ||
    /\b(meaning|mean)\s+of\s+(this|that|the|current)?\s*(song|track|gaana|gana)\b/.test(t) ||
    /\bwhat('?s| is)\s+(this|that|the)\s+song\s+about\b/.test(t) ||
    /\b(explain|break\s*down|interpret)\s+(this|that|the|current)?\s*(song|track|lyrics|gaana|gana)\b/.test(t) ||
    /\b(iss?|is)\s+(gaane|gana|song)\s+(ka|da)\s+(matlab|meaning|arth)\b/.test(t) ||   // Hinglish/Punjabi
    /\b(this|current)\s+(song|track)\s+ka\s+(matlab|meaning)\b/.test(t)
  )
}

// Explain the CURRENTLY PLAYING song. Returns a spoken-friendly string, or null if nothing is playing.
export async function explainCurrentSong(userMessage = '') {
  let now = null
  try {
    const arr = await musicNow()
    now = (arr || []).find(s => s.state === 'playing') || (arr || [])[0] || null
  } catch {}
  if (!now?.title) return "Nothing's playing on your Mac right now — start a song and ask me again."

  const { title, artist } = now
  let ctx = ''
  try {
    const results = await webSearch(`${title} ${artist} song meaning what it's about`, 8)
    if (Array.isArray(results)) ctx = results.slice(0, 6).map((r, i) => `${i + 1}. ${r.title}\n${r.snippet || ''}`).join('\n\n')
  } catch {}

  const answer = await callLLM([
    { role: 'system', content: `You are Junior, telling Manvir what the song currently playing is really about — warm and concise, like a friend who knows music. Give the theme/meaning in 2–4 sentences; mention the artist's intent or backstory if it's well known. Use the web context only if it helps; lean on what you actually know about the song. Do NOT dump lyrics. If it's an instrumental or you truly don't know it, say so briefly.` },
    { role: 'user', content: `The song playing is "${title}"${artist ? ` by ${artist}` : ''}.\n\nWeb context:\n${ctx || '(none)'}\n\nWhat is this song about / what does it mean?` },
  ], null, MODEL_MAP.normal, 0.5)

  const text = (typeof answer === 'string' ? answer : (answer?.content || '')).trim()
  return text ? `"${title}"${artist ? ` by ${artist}` : ''} — ${text}` : `That's "${title}"${artist ? ` by ${artist}` : ''}. I couldn't pull together its meaning just now.`
}
