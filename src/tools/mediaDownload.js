// mediaDownload.js — "download the photos/videos from <X>" for three sources:
//   whatsapp  — via the wa web bridge (msg.downloadMedia on a chat's recent media)
//   instagram — from the OPEN Instagram tab in real Chrome (collect cdninstagram img/video srcs → curl)
//   chat      — the Junior app conversation itself (the last artifact Junior produced → ~/Downloads)
//
// Everything lands in ~/Downloads/junior_saved/ with honest counts — never "done" without files on disk.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execFileSync } from 'child_process'
import { run } from '../utils/osascript.js'
import { lastArtifact } from './mediaRegistry.js'

const OUT = path.join(homedir(), 'Downloads', 'junior_saved')

function ensureOut() { fs.mkdirSync(OUT, { recursive: true }); return OUT }

/** WhatsApp: ask the bridge to pull a chat's recent media. Honest failure while the bridge is down. */
export async function downloadWhatsAppMedia({ name, limit = 10 } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:3850/download-media/${encodeURIComponent(name)}?limit=${Math.min(+limit || 10, 25)}`,
      { signal: AbortSignal.timeout(60000) })
    const j = await res.json().catch(() => ({}))
    if (j?.saved?.length) return `📥 Saved ${j.saved.length} file(s) from ${j.chatName || name}'s WhatsApp chat → ${OUT}:\n${j.saved.map(f => `- ${path.basename(f)}`).join('\n')}`
    if (j?.error) {
      // the bridge throws a minified "r" when its web session is dead — translate honestly
      const cryptic = String(j.error).length < 5 || /not ready|not connected|no client/i.test(j.error)
      return cryptic
        ? `❌ The WhatsApp web session is disconnected — it needs a one-time QR re-link (open the bridge and scan). Then chat-media downloads work.`
        : `❌ WhatsApp media download failed: ${j.error}`
    }
    return `No downloadable media found in the recent messages of "${name}".`
  } catch (e) {
    return `❌ The WhatsApp bridge isn't reachable (${e.message.slice(0, 40)}) — its web session needs a QR re-link before I can pull chat media.`
  }
}

/** Instagram: read media URLs straight out of the OPEN Instagram tab in Chrome, download with curl. */
export async function downloadInstagramMedia({ limit = 10 } = {}) {
  ensureOut()
  const js = `(function(){
    var out=[]; document.querySelectorAll('img[src*="cdninstagram"],img[src*="fbcdn"]').forEach(function(i){ if((i.naturalWidth||0)>=200) out.push(i.src) });
    document.querySelectorAll('video').forEach(function(v){ var s=v.currentSrc||v.src; if(s && s.indexOf('blob:')!==0) out.push(s) });
    return JSON.stringify(out.slice(0, ${Math.min(+limit || 10, 25)}));
  })()`
  let raw
  try {
    raw = run(`tell application "Google Chrome"
      set t to missing value
      repeat with w in windows
        try
          set t to (first tab of w whose URL contains "instagram.com")
          exit repeat
        end try
      end repeat
      if t is missing value then return "NOTAB"
      execute t javascript ${JSON.stringify(js)}
    end tell`, 15000)
  } catch (e) {
    if (/JavaScript through AppleScript/i.test(e.message) || /-1728|-10004/.test(e.message)) {
      return `❌ Chrome blocks JavaScript from automation. One-time fix: Chrome menu ▸ View ▸ Developer ▸ "Allow JavaScript from Apple Events" — then I can pull Instagram media.`
    }
    return `❌ Couldn't read the Instagram tab: ${e.message.slice(0, 80)}`
  }
  if (raw === 'NOTAB') return `No Instagram tab is open in Chrome — open the post/chat you want and ask again.`
  let urls = []
  try { urls = JSON.parse(raw) } catch { return `❌ Couldn't parse media from the page.` }
  if (!urls.length) return `The open Instagram page shows no downloadable images/videos (stories/DM media are often blob-protected).`
  const saved = []
  for (const [i, u] of urls.entries()) {
    try {
      const ext = /\.mp4|video/i.test(u) ? 'mp4' : 'jpg'
      const f = path.join(OUT, `insta_${Date.now()}_${i}.${ext}`)
      execFileSync('curl', ['-s', '-L', '-m', '30', '-o', f, u], { timeout: 35000 })
      if (fs.existsSync(f) && fs.statSync(f).size > 5000) saved.push(f)
      else try { fs.unlinkSync(f) } catch {}
    } catch {}
  }
  return saved.length
    ? `📥 Saved ${saved.length} file(s) from the open Instagram page → ${OUT}`
    : `❌ Found ${urls.length} media URLs but none downloaded cleanly (Instagram may require the logged-in session).`
}

/** Junior-app chat: save the LAST artifact Junior produced (screenshot/recording/image) to Downloads. */
export async function saveChatArtifact({ what = null } = {}) {
  ensureOut()
  const art = lastArtifact(what)
  if (!art) return `I don't have a recent ${what || 'image or video'} from our chat to save — ask me for a screenshot/recording first.`
  const dest = path.join(OUT, `junior_${path.basename(art)}`)
  fs.copyFileSync(art, dest)
  return `📥 Saved to ${dest}`
}
