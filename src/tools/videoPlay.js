// videoPlay.js — resolve a natural-language video request into INSTANT playback + TRUE-HD swap.
//
// YouTube's single-URL (muxed) formats top out at 360p, real 1080p ships as separate DASH streams,
// and AVFoundation cannot negotiate with googlevideo directly (probes stall — proven). So:
//   1. INSTANT: return the muxed URL — the player starts in ~1s at 360p.
//   2. HD SWAP: kick a background yt-dlp download of 137+140 merged locally (ffmpeg); the block
//      carries a predictable local file URL; the Mac polls it and hot-swaps mid-playback at the
//      same timestamp. Quality jumps ok→crisp without interrupting the viewing.
import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import fss from 'fs'
import path from 'path'
import { homedir } from 'os'
import crypto from 'crypto'

const run = promisify(execFile)
const YTDLP = ['/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp'].find(p => fss.existsSync(p))
const FFMPEG_DIR = '/opt/homebrew/bin'
const CACHE = path.join(homedir(), '.junior', 'video_cache')
fss.mkdirSync(CACHE, { recursive: true })

const hdJobs = new Set()

function pruneCache(keepBytes = 2 * 1024 ** 3) {
  // Budget by SIZE, not count — one 4K tour can be 3GB+ on its own. Newest kept first.
  try {
    const files = fss.readdirSync(CACHE).filter(f => f.endsWith('.mp4'))
      .map(f => { const s = fss.statSync(path.join(CACHE, f)); return { f, t: s.mtimeMs, size: s.size } })
      .sort((a, b) => b.t - a.t)
    let used = 0
    for (const { f, size } of files) {
      used += size
      if (used > keepBytes) fss.unlinkSync(path.join(CACHE, f))
    }
  } catch {}
}

/// Background: download+merge true HD to CACHE/<id>.mp4 (atomic rename at the end).
function startHdDownload(pageUrl, id) {
  if (hdJobs.has(id) || fss.existsSync(path.join(CACHE, `${id}.mp4`))) return
  hdJobs.add(id)
  const out = path.join(CACHE, `${id}.tmp.mp4`)
  const args = ['-f', 'bv*[height<=1080][vcodec^=avc]+ba[ext=m4a]/b',
                '--merge-output-format', 'mp4', '--ffmpeg-location', FFMPEG_DIR,
                // moov up front: the Mac hot-swaps to this file over HTTP mid-playback — with the
                // atom at the end AVFoundation must fetch the tail first before a frame renders.
                '--postprocessor-args', 'Merger+ffmpeg_o:-movflags +faststart',
                '--no-playlist', '-o', out, pageUrl]
  const child = spawn(YTDLP, args, { stdio: 'ignore' })
  child.on('exit', code => {
    hdJobs.delete(id)
    try {
      if (code === 0 && fss.existsSync(out)) {
        fss.renameSync(out, path.join(CACHE, `${id}.mp4`))
        pruneCache()
        console.log(`[videoPlay] HD ready: ${id}`)
      } else { fss.rmSync(out, { force: true }) }
    } catch {}
  })
}

export async function resolveVideo(query, opts = {}) {
  if (!YTDLP) return null
  try {
    const { stdout } = await run(YTDLP,
      ['--print', 'title', '--print', 'webpage_url', '--print', 'duration', '--print', 'urls',
       '-f', 'b[height<=1080]/b', '--no-playlist', `ytsearch1:${query}`],
      { timeout: 30000 })
    const lines = stdout.trim().split('\n').filter(Boolean)
    if (lines.length >= 4 && /^https?:/.test(lines[3])) {
      const [title, page, durRaw, stream] = lines
      const duration = Number(durRaw) || 0
      const id = crypto.createHash('sha1').update(page).digest('hex').slice(0, 12)
      const cached = path.join(CACHE, `${id}.mp4`)
      if (fss.existsSync(cached)) {
        // Already downloaded in HD — instant AND crisp.
        return { stream: `http://127.0.0.1:4521/videofile/${id}.mp4`, hdUrl: null,
                 title, page, at: Date.now() }
      }
      // HD is worth a background download for normal videos — NOT for hour-long ambience
      // (a single 4K walking tour merged to 3.1GB), and NOT for news-story clips (opts.hd=false):
      // those are glanceable, so 360p keeps disk + fetch cheap.
      const wantHd = opts.hd !== false && duration > 0 && duration <= 25 * 60
      if (wantHd) startHdDownload(page, id)
      return { stream, hdUrl: wantHd ? `http://127.0.0.1:4521/videofile/${id}.mp4` : null,
               title, page, at: Date.now() }
    }
  } catch (e) { console.warn('[videoPlay] resolve failed', e.message?.slice(0, 80)) }
  return null
}
