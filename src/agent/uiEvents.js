// uiEvents.js — what the user just DID on Junior's presence UI (closed the video, paused it by hand,
// dismissed a card…). The Mac posts each action; the brain reads the recent tail so it never talks
// about a surface the user already closed, and deterministic gates sync their sessions off it.
const ring = []
const MAX = 40

export function pushUiEvent(event, detail = '') {
  ring.push({ event: String(event).slice(0, 40), detail: String(detail).slice(0, 120), at: Date.now() })
  if (ring.length > MAX) ring.splice(0, ring.length - MAX)
}

/// Human-readable tail for the prompt: "12s ago: video_closed", newest last. Empty string when quiet.
export function recentUiEvents(windowMs = 10 * 60 * 1000, limit = 6) {
  const now = Date.now()
  const rows = ring.filter(e => now - e.at < windowMs).slice(-limit)
  if (!rows.length) return ''
  return rows.map(e => {
    const s = Math.round((now - e.at) / 1000)
    const ago = s < 60 ? `${s}s` : `${Math.round(s / 60)}m`
    return `${ago} ago: ${e.event}${e.detail ? ` (${e.detail})` : ''}`
  }).join('; ')
}
