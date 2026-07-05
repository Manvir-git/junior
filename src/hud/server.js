// junior-hud — the Jarvis wall: real-time everything on one screen.
// Separate service: reads junior-api over HTTP only (server-side JWT — token never reaches the
// browser), plus its own video/news endpoints so the HUD can POP UP actually-playing videos.
import express from 'express'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
const API = process.env.JUNIOR_API_URL || `http://localhost:${process.env.JUNIOR_PORT || 4521}`
const API_TOKEN = process.env.JUNIOR_API_TOKEN || ''

let _jwt = null, _jwtAt = 0
async function jwt() {
  if (_jwt && Date.now() - _jwtAt < 20 * 24 * 3600 * 1000) return _jwt
  const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: API_TOKEN }) })
  _jwt = (await r.json()).token; _jwtAt = Date.now()
  return _jwt
}

app.use(express.json())

// FIRST-RUN: a fresh install with no profile set lands on Setup, not a blank wall. Once the
// profile has a name+email, root serves the HUD normally. (Only the bare "/" redirects.)
app.get('/', async (req, res, next) => {
  try {
    const { isProfileSet } = await import('../profile.js')
    if (!isProfileSet()) return res.redirect('/setup')
  } catch {}
  next()
})
app.use(express.static(path.join(__dirname, 'public')))

// Proxy the api (GET + POST /command) with the JWT injected server-side.
app.all(/^\/api\/(.*)/, async (req, res) => {
  try {
    const t = await jwt()
    const url = `${API}/${req.params[0]}${req.url.includes('?') ? '?' + req.url.split('?')[1] : ''}`
    // SSE passthrough
    if (req.params[0] === 'stream') {
      const up = await fetch(url, { headers: { Authorization: `Bearer ${t}` } })
      res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-cache')
      for await (const chunk of up.body) { res.write(chunk); if (res.writableEnded) break }
      return res.end()
    }
    const r = await fetch(url, {
      method: req.method,
      headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
      body: ['POST', 'PUT'].includes(req.method) ? JSON.stringify(req.body) : undefined,
    })
    res.status(r.status).type(r.headers.get('content-type') || 'application/json').send(await r.text())
  } catch (e) { res.status(502).json({ error: e.message }) }
})

// Actually-playing videos: search → YouTube ids the HUD embeds (start/end = cuts).
app.get('/hud/videos', async (req, res) => {
  try {
    const { videoSearch } = await import('../tools/webSearch.js')
    const hits = await videoSearch(String(req.query.q || ''), 6)
    res.json(hits.map(h => ({ ...h, id: (h.url.match(/[?&]v=([\w-]{6,})|youtu\.be\/([\w-]{6,})/) || []).slice(1).find(Boolean) || null })).filter(h => h.id))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// News with videos: headlines + a matching playable clip per story.
app.get('/hud/news', async (req, res) => {
  try {
    const { webSearch, videoSearch } = await import('../tools/webSearch.js')
    const q = String(req.query.q || 'top news india today')
    const [heads, vids] = await Promise.all([webSearch(`${q} news`, 6), videoSearch(`${q} news`, 4)])
    res.json({
      headlines: heads,
      videos: vids.map(h => ({ ...h, id: (h.url.match(/[?&]v=([\w-]{6,})|youtu\.be\/([\w-]{6,})/) || []).slice(1).find(Boolean) || null })).filter(h => h.id),
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Latency straight from Junior's own measurements — NEVER via /command (an automated chat
// message once got parsed as LOGIN CREDENTIALS while a site was parked, 2026-07-05).
app.get('/hud/latency', async (_req, res) => {
  try {
    const fs = await import('fs'); const os = await import('os'); const p = await import('path')
    const lines = fs.readFileSync(p.join(os.homedir(), '.junior', 'latency_log.jsonl'), 'utf8')
      .trim().split('\n').slice(-300).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(x => x && x.kind === 'command')
    const ms = lines.map(x => x.ms).sort((a, b) => a - b)
    res.json({ median: ms[Math.floor(ms.length / 2)] || 0, p90: ms[Math.floor(ms.length * .9)] || 0, n: ms.length })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Setup wizard page (no CLI onboarding). Proxies /setup/* to the API with the server-side JWT.
app.get('/setup', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'setup.html')))
// Connectors manager (one-click add/remove, Cowork-style).
app.get('/connectors', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'connectors.html')))

const PORT = process.env.HUD_PORT || 4630
app.listen(PORT, () => console.log(`[hud] Jarvis wall on http://localhost:${PORT} (setup at /setup)`))
