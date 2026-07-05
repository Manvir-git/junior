import { google } from 'googleapis'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { createServer } from 'http'
import { execSync } from 'child_process'
import dotenv from 'dotenv'
dotenv.config()

const TOKENS_FILE = join(homedir(), '.junior', 'youtube_tokens.json')
const REDIRECT_URI = 'http://127.0.0.1:3001'

// ── OAuth2 client ─────────────────────────────────────────────────────────────

function getOAuth2Client() {
  const id  = process.env.YOUTUBE_CLIENT_ID
  const sec = process.env.YOUTUBE_CLIENT_SECRET
  if (!id || !sec) throw new Error('YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET not set in .env. Run: node src/tools/ytPlaylist.js auth')
  return new google.auth.OAuth2(id, sec, REDIRECT_URI)
}

function loadTokens() {
  try { return JSON.parse(readFileSync(TOKENS_FILE, 'utf8')) } catch { return null }
}

async function getAuthClient() {
  const client = getOAuth2Client()
  const tokens = loadTokens()
  if (!tokens) throw new Error('YouTube not authenticated. Run: node src/tools/ytPlaylist.js auth')
  client.setCredentials(tokens)
  // auto-refresh if expired
  client.on('tokens', t => writeFileSync(TOKENS_FILE, JSON.stringify({ ...tokens, ...t }, null, 2)))
  return client
}

// ── One-time OAuth flow ───────────────────────────────────────────────────────

export async function authenticate() {
  const client = getOAuth2Client()
  const url = client.generateAuthUrl({
    access_type: 'offline',
    scope: ['https://www.googleapis.com/auth/youtube'],
  })
  console.log('\nOpening Google login in browser...')
  execSync(`open "${url}"`)

  const code = await new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost:3001')
      res.end('<html><body><h2>Junior: YouTube connected ✓ Close this tab.</h2></body></html>')
      server.close()
      if (u.searchParams.get('error')) reject(new Error('Auth denied'))
      else resolve(u.searchParams.get('code'))
    })
    server.listen(3001, '127.0.0.1', () => console.log('Waiting for Google callback on 127.0.0.1:3001...'))
    setTimeout(() => { server.close(); reject(new Error('Auth timeout')) }, 120000)
  })

  const { tokens } = await client.getToken(code)
  writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2))
  console.log('✓ YouTube authenticated and tokens saved.')
}

// ── Playlist creation ─────────────────────────────────────────────────────────

export async function createYTMusicPlaylist(name, songs) {
  const auth = await getAuthClient()
  const yt   = google.youtube({ version: 'v3', auth })

  // 1. Create playlist
  const plRes = await yt.playlists.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: { title: name, description: `Created by Junior — ${new Date().toLocaleDateString()}` },
      status:  { privacyStatus: 'private' },
    },
  })
  const playlistId = plRes.data.id

  // 2. Search each song and add first result
  let added = 0
  for (const s of songs) {
    try {
      const q = `${s.song ?? s.name} ${s.artist} official audio`
      const search = await yt.search.list({ part: ['id'], q, type: ['video'], maxResults: 1 })
      const videoId = search.data.items?.[0]?.id?.videoId
      if (!videoId) continue
      await yt.playlistItems.insert({
        part: ['snippet'],
        requestBody: { snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } } },
      })
      added++
    } catch {}
  }

  return `✅ Created "${name}" on YouTube Music with ${added} of ${songs.length} tracks. Open YouTube Music → Library → Playlists.`
}

// ── CLI entry ─────────────────────────────────────────────────────────────────

if (process.argv[1]?.endsWith('ytPlaylist.js')) {
  if (process.argv[2] === 'auth') {
    await authenticate()
  } else {
    console.log('Usage: node src/tools/ytPlaylist.js auth')
  }
}
