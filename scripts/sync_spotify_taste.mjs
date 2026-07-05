// Pull the user's REAL Spotify taste (top artists, recently-played, saved-track artists) and
// write ~/.junior/spotify_taste.json. profileBuilder merges these into artistAffinity so the
// phone's seeds + taste-ranking reflect actual Spotify listening. Playback stays on Apple Music.
// (Editorial playlist contents / audio-features stay 403 under Spotify's dev-mode lockdown.)
// Run: node scripts/sync_spotify_taste.mjs   (cron-friendly)
import { readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const TOK = join(homedir(), '.junior', 'spotify_tokens.json')
const OUT = join(homedir(), '.junior', 'spotify_taste.json')

function envFromDotenv(key) {
  try {
    const line = readFileSync('.env', 'utf8').split('\n').find(l => l.startsWith(key + '='))
    return line ? line.slice(key.length + 1).replace(/JUNIOR_.*$/, '').trim() : ''
  } catch { return '' }
}
const ID  = process.env.SPOTIFY_CLIENT_ID     || envFromDotenv('SPOTIFY_CLIENT_ID')
const SEC = process.env.SPOTIFY_CLIENT_SECRET || envFromDotenv('SPOTIFY_CLIENT_SECRET')

async function token() {
  const t = JSON.parse(readFileSync(TOK, 'utf8'))
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${ID}:${SEC}`).toString('base64') },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh_token }),
  })
  const d = await r.json()
  if (!d.access_token) throw new Error('refresh failed: ' + JSON.stringify(d).slice(0, 120))
  return d.access_token
}

async function get(url, h) { const r = await fetch(url, { headers: h }); return r.ok ? r.json() : null }

const AT = await token()
const h = { Authorization: 'Bearer ' + AT }

// Rank artists: top-artists (weighted by rank) + recently-played + saved-track artists.
const score = {}
const bump = (name, w) => { if (name) score[name] = (score[name] || 0) + w }

for (const range of ['short_term', 'medium_term', 'long_term']) {
  const j = await get(`https://api.spotify.com/v1/me/top/artists?limit=50&time_range=${range}`, h)
  ;(j?.items || []).forEach((a, i) => bump(a.name, (50 - i) * (range === 'short_term' ? 3 : range === 'medium_term' ? 2 : 1)))
}
const rec = await get('https://api.spotify.com/v1/me/player/recently-played?limit=50', h)
;(rec?.items || []).forEach(it => it.track?.artists?.forEach(a => bump(a.name, 4)))
const sav = await get('https://api.spotify.com/v1/me/tracks?limit=50', h)
;(sav?.items || []).forEach(it => it.track?.artists?.forEach(a => bump(a.name, 2)))

const topArtists = Object.entries(score).sort((a, b) => b[1] - a[1]).slice(0, 60)
  .map(([name, s]) => ({ name, score: s }))

writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), topArtists }, null, 2))
console.log(`[spotify-taste] wrote ${topArtists.length} artists → ${OUT}`)
console.log('  top 10:', topArtists.slice(0, 10).map(a => a.name).join(', '))
