import { execSync, exec } from 'child_process'
import { writeFileSync, unlinkSync } from 'fs'

const ELECTRON_API = 'http://localhost:26538/api/v1'

// ── Electron app (th-ch/youtube-music) ───────────────────────────────────────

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

// ── Chrome tab JS injection ────────────────────────────────────────────────────

function chromeYT(js) {
  // Write to temp file — avoids both double-quote (AppleScript) and single-quote (shell) escaping issues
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

// ── Controls ─────────────────────────────────────────────────────────────────

export async function controlYTMusic({ action }) {
  const ACTION_MAP = { play: 'playPause', pause: 'playPause', next: 'next', previous: 'previous', like: 'toggleLike' }
  const apiAction = ACTION_MAP[action] || action

  if (await isElectronRunning()) {
    await electronRequest('POST', `/command/${apiAction}`)
    return `YouTube Music: ${action}`
  }

  // Chrome fallback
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

  // Chrome fallback
  try {
    const title  = chromeYT(`document.querySelector('yt-formatted-string.title.ytmusic-player-bar')?.textContent?.trim()`)
    const artist = chromeYT(`document.querySelector('yt-formatted-string.byline.ytmusic-player-bar a')?.textContent?.trim()`)
    if (title && title !== 'undefined') return { title, artist: artist || '', album: '' }
  } catch {}
  return { title: 'Nothing playing', artist: '', album: '' }
}

async function ytMusicSearch(searchUrl, waitMs = 5000) {
  const tmpPath = `/tmp/junior_yt_${Date.now()}.scpt`
  // Step 1: walk list-item links and return the first /watch?v= URL (skips /browse/ and /channel/).
  // a.yt-simple-endpoint returns the homepage anchor — resolved .href on list-item renderers is correct.
  const jsGetUrl = `(function(){var ls=document.querySelectorAll('ytmusic-responsive-list-item-renderer a');for(var i=0;i<ls.length;i++){if(ls[i].href&&ls[i].href.indexOf('/watch?v=')>-1)return ls[i].href}return ''})()`.replace(/"/g, '\\"')
  // Step 2: only click if paused — YT Music autoplays on navigation; clicking unconditionally pauses it.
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

export async function searchAndPlayYT({ query }) {
  const q = query.trim()
  if (await isElectronRunning()) {
    const result = await electronRequest('POST', '/search', { query: q })
    if (result) return `Searching YouTube Music for "${q}"...`
  }
  // EgWKAQIIAWoK... = "Songs" filter
  const searchUrl = `https://music.youtube.com/search?q=${encodeURIComponent(q)}&params=EgWKAQIIAWoKEAMQBBAKEAUQCQ%3D%3D`
  try {
    const jsResult = await ytMusicSearch(searchUrl, 6000)
    console.log(`[ytmusic] searchAndPlayYT js result: ${jsResult}`)
  } catch (e) {
    console.log(`[ytmusic] searchAndPlayYT error: ${e.message}`)
  }
  return `Searching YouTube Music for "${q}"...`
}

export async function searchAndPlayYTAlbum({ query }) {
  const q = query.trim()
  const searchUrl = `https://music.youtube.com/search?q=${encodeURIComponent(q)}&params=EgWKAQIYAWoKEAMQBBAKEAUQCQ%3D%3D`
  await ytMusicSearch(searchUrl, 4000)
  return `Playing "${q}" on YouTube Music`
}
