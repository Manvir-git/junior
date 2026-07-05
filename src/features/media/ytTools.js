import { execSync, exec } from 'child_process'
import { readFileSync, writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { createServer } from 'http'
import { google } from 'googleapis'
import dotenv from 'dotenv'
dotenv.config()

// ── ytmusic: Electron + Chrome controls ──────────────────────────────────────

const ELECTRON_API = 'http://localhost:26538/api/v1'

async function electronRequest(method, path, body = null) {
  try {
    const opts = { method, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2000) }
    if (body) opts.body = JSON.stringify(body)
    const res = await fetch(`${ELECTRON_API}${path}`, opts)
    if (!res.ok) return null
    const text = await res.text()
    return text ? JSON.parse(text) : {}
  } catch {
    return null
  }
}

async function isElectronRunning() {
  const state = await electronRequest('GET', '/state')
  return state !== null
}

function chromeYT(js) {
  const safeJs = js.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')
  const script = `tell application "Google Chrome"
  set ytTab to null
  set ytWin to null
  repeat with w in every window
    repeat with t in every tab of w
      if (URL of t) starts with "https://music.youtube.com" then
        set ytTab to t
        set ytWin to w
        exit repeat
      end if
    end repeat
    if ytTab is not null then exit repeat
  end repeat
  if ytTab is null then
    open location "https://music.youtube.com"
    delay 3
    set ytTab to tab 1 of window 1
    set ytWin to window 1
  end if
  set index of ytWin to 1
  tell ytTab to execute javascript "${safeJs}"
end tell`
  const tmpPath = `/tmp/junior_chrome_${Date.now()}.scpt`
  try {
    writeFileSync(tmpPath, script)
    const result = execSync(`osascript "${tmpPath}"`, { encoding: 'utf8', timeout: 10000, stdio: 'pipe' }).trim()
    unlinkSync(tmpPath)
    return result
  } catch (err) {
    try { unlinkSync(tmpPath) } catch {}
    const msg = (err.stderr?.toString?.() || err.message || '').split('\n')[0]
    throw new Error(msg)
  }
}

export async function controlYTMusic({ action }) {
  const ACTION_MAP = { play: 'playPause', pause: 'playPause', next: 'next', previous: 'previous', like: 'toggleLike' }
  const apiAction = ACTION_MAP[action] || action
  if (await isElectronRunning()) {
    await electronRequest('POST', `/command/${apiAction}`)
    return `YouTube Music: ${action}`
  }
  const JS_MAP = {
    play:     `document.querySelector('#play-pause-button')?.click(); 'ok'`,
    pause:    `document.querySelector('#play-pause-button')?.click(); 'ok'`,
    next:     `document.querySelector('.next-button')?.click(); 'ok'`,
    previous: `document.querySelector('.previous-button')?.click(); 'ok'`,
    like:     `document.querySelector('.like.ytmusic-player-bar')?.click(); 'ok'`,
  }
  const js = JS_MAP[action]
  if (!js) return `Unknown YT Music action: ${action}`
  chromeYT(js)
  return `YouTube Music: ${action}`
}

export async function getCurrentYTTrack() {
  if (await isElectronRunning()) {
    const state = await electronRequest('GET', '/state')
    if (state?.player?.trackState) {
      const t = state.video || {}
      return { title: t.title || 'Unknown', artist: t.author || '', album: t.album || '' }
    }
  }
  try {
    const title  = chromeYT(`document.querySelector('yt-formatted-string.title.ytmusic-player-bar')?.textContent?.trim()`)
    const artist = chromeYT(`document.querySelector('yt-formatted-string.byline.ytmusic-player-bar a')?.textContent?.trim()`)
    if (title && title !== 'undefined') return { title, artist: artist || '', album: '' }
  } catch {}
  return { title: 'Nothing playing', artist: '', album: '' }
}

async function ytMusicSearch(searchUrl, waitMs = 5000) {
  const tmpPath = `/tmp/junior_yt_${Date.now()}.scpt`
  // Walk all list-item links and return the first /watch?v= URL.
  // a[href*="/watch?v="] returns 0 results on YT Music's current DOM because the
  // href attribute isn't set directly — it's resolved at runtime. We must iterate
  // ytmusic-responsive-list-item-renderer anchors and read .href (the resolved property).
  // Skip /browse/ (albums) and /channel/ (artists) — only take song watch URLs.
  const jsGetUrl = `(function(){var ls=document.querySelectorAll('ytmusic-responsive-list-item-renderer a');for(var i=0;i<ls.length;i++){if(ls[i].href&&ls[i].href.indexOf('/watch?v=')>-1)return ls[i].href}return ''})()`.replace(/"/g, '\\"')
  // Only click play if the button shows "Play" (paused). YT Music autoplays on navigation;
  // clicking unconditionally inverts that and pauses the track.
  const jsPlay = `(function(){var b=document.querySelector('#play-pause-button');if(b&&b.getAttribute('title')==='Play')b.click();return b?b.getAttribute('title'):'no-btn'})()`.replace(/"/g, '\\"')
  const initialDelay = Math.max(4, Math.ceil(waitMs / 1000))
  const script = `
tell application "Google Chrome"
  set ytTab to null
  set ytWin to null
  repeat with w in every window
    repeat with t in every tab of w
      if (URL of t) starts with "https://music.youtube.com" then
        set ytTab to t
        set ytWin to w
        exit repeat
      end if
    end repeat
    if ytTab is not null then exit repeat
  end repeat
  if ytTab is null then
    open location "${searchUrl}"
    delay ${initialDelay + 2}
    set ytTab to tab 1 of window 1
    set ytWin to window 1
  else
    set URL of ytTab to "${searchUrl}"
    set index of ytWin to 1
    delay ${initialDelay}
  end if
  set songUrl to ""
  repeat 4 times
    try
      set songUrl to execute ytTab javascript "${jsGetUrl}"
      if songUrl is not "" then exit repeat
    on error
    end try
    delay 2
  end repeat
  if songUrl is "" then return "no-song-url"
  set URL of ytTab to songUrl
  delay 3
  try
    execute ytTab javascript "${jsPlay}"
  on error
  end try
  return "played:" & songUrl
end tell`
  writeFileSync(tmpPath, script)
  return new Promise((resolve, reject) => {
    const child = exec(`osascript "${tmpPath}"`, { encoding: 'utf8', timeout: 30000 }, (err, stdout, stderr) => {
      try { unlinkSync(tmpPath) } catch {}
      if (err) {
        const msg = (stderr || err.message || '').split('\n')[0]
        reject(new Error(msg))
      } else {
        resolve((stdout || '').trim())
      }
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
    child.on('close', () => clearTimeout(timer))
  })
}

// Resolve the top YouTube videoId SERVER-SIDE — no Chrome JS needed. The old flow injected JS
// into the YT Music tab to find + click the first result, but "Allow JavaScript from Apple
// Events" is a per-profile Chrome setting that's often OFF → Junior opened the search page and
// played nothing. A watch URL needs no JS at all: YT Music autoplays it on navigation.
async function resolveYTVideoId(q) {
  const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36' },
    signal: AbortSignal.timeout(8000),
  })
  const html = await res.text()
  const m = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/)
  return m ? m[1] : null
}

// Navigate the YT Music tab (reuse or open) to a URL — pure AppleScript, zero JS.
// Returns the tab title after load so the caller can verify what's actually on screen.
function ytNavigate(url, settleSec = 5) {
  const tmpPath = `/tmp/junior_ytnav_${Date.now()}.scpt`
  // NOTE: nested repeat-with over tabs crashes with "Invalid index" when window/tab counts
  // shift mid-iteration — use Chrome's "first tab whose URL starts with" filter per window.
  const script = `
tell application "Google Chrome"
  set navDone to false
  repeat with w in windows
    try
      set t to (first tab of w whose URL starts with "https://music.youtube.com")
      set URL of t to "${url}"
      set navDone to true
      exit repeat
    end try
  end repeat
  if not navDone then open location "${url}"
  delay ${settleSec}
  repeat with w in windows
    try
      return title of (first tab of w whose URL starts with "https://music.youtube.com")
    end try
  end repeat
  return ""
end tell`
  writeFileSync(tmpPath, script)
  return new Promise((resolve, reject) => {
    const child = exec(`osascript "${tmpPath}"`, { encoding: 'utf8', timeout: 25000 }, (err, stdout, stderr) => {
      try { unlinkSync(tmpPath) } catch {}
      if (err) reject(new Error((stderr || err.message || '').split('\n')[0]))
      else resolve((stdout || '').trim())
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 25000)
    child.on('close', () => clearTimeout(timer))
  })
}

export async function searchAndPlayYT({ query }) {
  const q = query.trim()
  if (await isElectronRunning()) {
    const result = await electronRequest('POST', '/search', { query: q })
    if (result) return `Searching YouTube Music for "${q}"...`
  }
  // 1) JS-free path: resolve videoId server-side → navigate to watch URL → YT Music autoplays.
  try {
    const id = await resolveYTVideoId(`${q} song`)
    if (id) {
      const tabTitle = await ytNavigate(`https://music.youtube.com/watch?v=${id}`)
      console.log(`[ytmusic] direct watch nav → tab title: "${tabTitle}"`)
      const song = (tabTitle || '').replace(/\s*-\s*YouTube Music\s*$/i, '').trim()
      if (song && !/^YouTube Music$/i.test(song)) return `▶ Playing "${song}" on YouTube Music`
      return `▶ Playing on YouTube Music`
    }
  } catch (e) { console.log(`[ytmusic] direct nav failed: ${e.message}`) }
  // 2) Legacy JS-injection path (needs Chrome "Allow JavaScript from Apple Events")
  const searchUrl = `https://music.youtube.com/search?q=${encodeURIComponent(q)}&params=EgWKAQIIAWoKEAMQBBAKEAUQCQ%3D%3D`
  try {
    const jsResult = await ytMusicSearch(searchUrl, 6000)
    console.log(`[ytmusic] searchAndPlayYT js result: ${jsResult}`)
    if (String(jsResult).startsWith('played:')) return `▶ Playing on YouTube Music`
  } catch (e) {
    console.log(`[ytmusic] searchAndPlayYT error: ${e.message}`)
  }
  return `Opened YouTube Music search for "${q}" — couldn't auto-play (enable Chrome ▸ View ▸ Developer ▸ Allow JavaScript from Apple Events for full control).`
}

// Play a real YouTube VIDEO (youtube.com, NOT YT Music) in Chrome on the Mac. Resolves the top
// video server-side (no Chrome JS needed), opens/navigates the watch page (which autoplays),
// brings Chrome to the front, and returns the video title so we can confirm what's on screen.
export async function playYouTubeVideo({ query }) {
  const q = String(query || '').trim()
  if (!q) return 'What video should I play on YouTube?'
  let id
  try { id = await resolveYTVideoId(q) } catch (e) { return `Couldn't search YouTube for "${q}" (${e.message}).` }
  if (!id) return `Couldn't find a YouTube video for "${q}".`
  const url = `https://www.youtube.com/watch?v=${id}`
  // Register as "the video Junior opened" so seek/volume/pause commands target THIS tab,
  // never some other tab that happens to contain a video.
  try { const { recordWebVideo } = await import('./playerControl.js'); recordWebVideo(url) } catch {}
  const tmpPath = `/tmp/junior_ytvid_${Date.now()}.scpt`
  const script = `
tell application "Google Chrome"
  activate
  set navDone to false
  repeat with w in windows
    try
      set t to (first tab of w whose URL starts with "https://www.youtube.com/watch")
      set URL of t to "${url}"
      set active tab index of w to (get index of t)
      set index of w to 1
      set navDone to true
      exit repeat
    end try
  end repeat
  if not navDone then open location "${url}"
  delay 4
  repeat with w in windows
    try
      return title of (first tab of w whose URL starts with "https://www.youtube.com/watch")
    end try
  end repeat
  return ""
end tell`
  writeFileSync(tmpPath, script)
  const title = await new Promise((resolve) => {
    const child = exec(`osascript "${tmpPath}"`, { encoding: 'utf8', timeout: 20000 }, (err, stdout) => {
      try { unlinkSync(tmpPath) } catch {}
      resolve((stdout || '').trim())
    })
    setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 20000)
  })
  const clean = (title || '').replace(/\s*-\s*YouTube\s*$/i, '').replace(/^\(\d+\)\s*/, '').trim()
  return (clean && !/^YouTube$/i.test(clean)) ? `▶ Playing "${clean}" on YouTube` : `▶ Playing "${q}" on YouTube`
}

export async function searchAndPlayYTAlbum({ query }) {
  const q = query.trim()
  const searchUrl = `https://music.youtube.com/search?q=${encodeURIComponent(q)}&params=EgWKAQIYAWoKEAMQBBAKEAUQCQ%3D%3D`
  await ytMusicSearch(searchUrl, 4000)
  return `Playing "${q}" on YouTube Music`
}

// ── ytPlaylist: YouTube Data API playlist creation ────────────────────────────

const TOKENS_FILE = join(homedir(), '.junior', 'youtube_tokens.json')
const YT_REDIRECT_URI = 'http://127.0.0.1:3001'

function getOAuth2Client() {
  const id  = process.env.YOUTUBE_CLIENT_ID
  const sec = process.env.YOUTUBE_CLIENT_SECRET
  if (!id || !sec) throw new Error('YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET not set in .env. Run: node src/tools/ytPlaylist.js auth')
  return new google.auth.OAuth2(id, sec, YT_REDIRECT_URI)
}

function loadTokens() {
  try { return JSON.parse(readFileSync(TOKENS_FILE, 'utf8')) } catch { return null }
}

async function getAuthClient() {
  const client = getOAuth2Client()
  const tokens = loadTokens()
  if (!tokens) throw new Error('YouTube not authenticated. Run: node src/tools/ytPlaylist.js auth')
  client.setCredentials(tokens)
  client.on('tokens', t => writeFileSync(TOKENS_FILE, JSON.stringify({ ...tokens, ...t }, null, 2)))
  return client
}

export async function authenticate() {
  const client = getOAuth2Client()
  const url = client.generateAuthUrl({ access_type: 'offline', scope: ['https://www.googleapis.com/auth/youtube'] })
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

export async function createYTMusicPlaylist(name, songs) {
  const auth = await getAuthClient()
  const yt   = google.youtube({ version: 'v3', auth })
  const plRes = await yt.playlists.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: { title: name, description: `Created by Junior — ${new Date().toLocaleDateString()}` },
      status:  { privacyStatus: 'private' },
    },
  })
  const playlistId = plRes.data.id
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
