// googleAuth.js — the REAL "fix email" flow. Junior detects an expired/revoked Google token
// (toolProbe → needs_auth) and for months told the user "say fix email — one tap" while no such
// flow existed (the legacy gmail.js printed a URL to a console and read the code from stdin —
// invisible to a phone user). This makes the promise true:
//
//   startGoogleAuth() → opens the Google consent page in the Mac's browser, catches the redirect
//   on the ALREADY-REGISTERED redirect URI (localhost:3000 — a temp listener, the ytTools.js
//   pattern, so no Google-Console changes), exchanges the code, and writes repo-root token.json.
//   Every email tool re-reads that file per call (ensureAuth), so email is fixed LIVE, no restart.
//
// prompt:'consent' + access_type:'offline' guarantee a FRESH refresh_token every re-auth (Google
// only returns one on consent), which is exactly what a revoked/stale-token recovery needs.

import { google } from 'googleapis'
import http from 'http'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'
import dotenv from 'dotenv'

dotenv.config()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TOKEN_PATH = path.join(__dirname, '..', '..', '..', 'token.json')   // repo root — shared by all email tools

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar',
]

let _active = null   // one flow at a time; a second "fix email" reuses the pending one

// Kick off the sign-in. Returns { ok, url, opened } immediately (the exchange completes in the
// background when the user finishes in the browser) — or { ok:false, error } if it can't start.
export function startGoogleAuth({ open = true, onDone = null } = {}) {
  if (!process.env.CLIENT_ID || !process.env.CLIENT_SECRET) {
    return { ok: false, error: 'Google CLIENT_ID/CLIENT_SECRET missing from .env — can\'t start a sign-in.' }
  }
  if (_active) {
    if (open) { try { execSync(`open "${_active.url}"`) } catch {} }
    return { ok: true, url: _active.url, opened: open, alreadyPending: true }
  }

  const redirect = process.env.REDIRECT_URI || 'http://localhost:3000'
  const port = Number(new URL(redirect).port || 80)
  const oauth2Client = new google.auth.OAuth2(process.env.CLIENT_ID, process.env.CLIENT_SECRET, redirect)
  const state = crypto.randomBytes(16).toString('hex')
  const url = oauth2Client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES, state })

  let server
  const finish = (err) => {
    try { server?.close() } catch {}
    _active = null
    if (onDone) { try { onDone(err || null) } catch {} }
  }

  try {
    server = http.createServer(async (req, res) => {
      const u = new URL(req.url, redirect)
      const code = u.searchParams.get('code')
      if (!code) { res.writeHead(404); res.end(); return }
      if (u.searchParams.get('state') !== state) {           // forged/replayed callback — reject
        res.writeHead(400); res.end('Bad state.'); return
      }
      try {
        const { tokens } = await oauth2Client.getToken(code)
        // Merge over the old file so a re-auth that (rarely) omits refresh_token keeps the old one.
        let prev = {}
        try { prev = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8')) } catch {}
        fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...prev, ...tokens }, null, 2))
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<html><body style="font-family:-apple-system;text-align:center;padding-top:80px"><h2>✅ Junior is reconnected to Google</h2><p>Email is working again — you can close this tab.</p></body></html>')
        console.log('[googleAuth] token.json refreshed — email tools live again')
        finish(null)
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('Sign-in failed: ' + e.message)
        console.error('[googleAuth] token exchange failed:', e.message)
        finish(e)
      }
    })
    server.on('error', (e) => { console.error('[googleAuth] listener error:', e.message); finish(e) })
    server.listen(port, '127.0.0.1')
  } catch (e) {
    return { ok: false, error: `couldn't listen on port ${port}: ${e.message}` }
  }

  // Auto-expire the flow after 10 minutes so the port isn't held forever.
  const timer = setTimeout(() => finish(new Error('timed out')), 10 * 60000)
  timer.unref?.()

  _active = { url }
  let opened = false
  if (open) { try { execSync(`open "${url}"`); opened = true } catch {} }
  return { ok: true, url, opened }
}

// Quick status for health checks: does token.json exist, and is the access token fresh?
export function googleAuthStatus() {
  try {
    const t = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))
    return {
      hasToken: true,
      hasRefresh: !!t.refresh_token,
      accessExpired: t.expiry_date ? Date.now() > t.expiry_date : true,
      scopes: t.scope || '',
    }
  } catch { return { hasToken: false, hasRefresh: false, accessExpired: true, scopes: '' } }
}
