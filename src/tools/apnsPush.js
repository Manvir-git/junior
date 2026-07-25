// Real Apple Push Notification sender (token-based, .p8 key) — replaces Pushover now that there's a
// paid developer account. The iPhone app already registers and POSTs its device token to
// /iphone/apns-token (stored in ~/.junior/apns_token.json). This sends a push to that token.
//
// One-time setup (you do this):
//   1. developer.apple.com → Certificates, Identifiers & Profiles → Keys → "+" → enable
//      "Apple Push Notifications service (APNs)" → download the AuthKey_XXXXXX.p8 + note the Key ID.
//   2. Save the .p8 to ~/.junior/apns_key.p8
//   3. Create ~/.junior/apns_config.json:
//        { "keyId": "ABC123DEF4", "teamId": "3353FX77RU",
//          "bundleId": "com.manvir.JuniorPhone", "keyPath": "~/.junior/apns_key.p8",
//          "production": false }
//      (production:false = APNs sandbox, which is what a sideloaded/Xcode "development" build uses.)

import http2 from 'http2'
import crypto from 'crypto'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const CONFIG_FILE = join(homedir(), '.junior', 'apns_config.json')
const TOKEN_FILE  = join(homedir(), '.junior', 'apns_token.json')
// Sticky delivery-path memory (direct APNs vs Cloudflare relay) — survives restarts so the first
// push after boot doesn't re-pay the direct-path timeout on networks where Apple is blocked.
const PATH_FILE   = join(homedir(), '.junior', 'apns_path.json')
let _lastGoodPath = null
try { _lastGoodPath = JSON.parse(readFileSync(PATH_FILE, 'utf8')).path || null } catch {}

function expand(p) { return p && p.startsWith('~') ? join(homedir(), p.slice(1).replace(/^[/\\]/, '')) : p }

function loadConfig() {
  try {
    const c = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    const keyPath = expand(c.keyPath || join(homedir(), '.junior', 'apns_key.p8'))
    if (c.keyId && c.teamId && c.bundleId && existsSync(keyPath)) return { ...c, keyPath, production: c.production === true }
  } catch {}
  return null
}
// All registered device tokens (supports multiple phones). Falls back to the legacy single-token shape.
function loadTokens() {
  try {
    const d = JSON.parse(readFileSync(TOKEN_FILE, 'utf8'))
    if (Array.isArray(d.tokens) && d.tokens.length) return d.tokens.filter(t => t?.token)
    if (d.token) return [{ token: d.token, env: d.env }]
  } catch {}
  return []
}

// One provider per environment — a token registered as "production" must be pushed via the
// production APNs server, "development"/sandbox via the sandbox server. Mismatching them →
// BadDeviceToken. We cache both and route each token to the right one.
// Native APNs over HTTP/2. The @parse/node-apn provider's persistent HTTP/2 session dies on Node 24
// ("pending stream has been canceled"), so EVERY push silently failed → the "no background notifications"
// bug. This signs the ES256 provider JWT with the .p8 key and POSTs straight to Apple — works on modern Node,
// no dependency. One short-lived connection per send (fine at Junior's low push volume).
function b64url(b) { return Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_') }
let _jwt = { token: null, at: 0 }
function apnsJwt(cfg) {
  const now = Math.floor(Date.now() / 1000)
  if (_jwt.token && now - _jwt.at < 2400) return _jwt.token          // APNs JWTs live ~60min; refresh at 40
  const signingInput = `${b64url(JSON.stringify({ alg: 'ES256', kid: cfg.keyId }))}.${b64url(JSON.stringify({ iss: cfg.teamId, iat: now }))}`
  const sig = crypto.sign('SHA256', Buffer.from(signingInput), { key: readFileSync(cfg.keyPath, 'utf8'), dsaEncoding: 'ieee-p1363' })
  _jwt = { token: `${signingInput}.${b64url(sig)}`, at: now }
  return _jwt.token
}
// POST one notification to one device on one env. Resolves { ok, status, reason } — never throws.
function apnsSendOne(cfg, token, production, payloadStr, pushType = 'alert', priority = '10') {
  return new Promise((resolve) => {
    let done = false
    let client
    const finish = (r) => { if (done) return; done = true; try { client && client.close() } catch {} ; resolve(r) }
    try { client = http2.connect(production ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com') }
    catch (e) { return finish({ ok: false, reason: 'connect: ' + e.message }) }
    client.on('error', (e) => finish({ ok: false, reason: 'connect: ' + e.message }))
    const req = client.request({
      ':method': 'POST', ':path': `/3/device/${token}`,
      authorization: `bearer ${apnsJwt(cfg)}`,
      'apns-topic': cfg.bundleId, 'apns-push-type': pushType, 'apns-priority': priority,
    })
    let status = 0, body = ''
    req.setTimeout(8000, () => finish({ ok: false, reason: 'timeout' }))
    req.on('response', (h) => { status = h[':status'] })
    req.on('data', (d) => { body += d })
    req.on('error', (e) => finish({ ok: false, reason: 'req: ' + e.message }))
    req.on('end', () => finish({ ok: status === 200, status, reason: status === 200 ? 'ok' : (() => { try { return JSON.parse(body).reason } catch { return body || ('status ' + status) } })() }))
    req.end(payloadStr)
  })
}

// Forward one signed push through the Cloudflare relay (see /apns in cloudflare/relay/relay.js). The .p8 key
// never leaves the Mac — we sign the JWT here and the Worker just relays the HTTP request to APNs.
async function sendViaRelay(cfg, token, production, payloadStr, pushType = 'alert', priority = '10') {
  const base = process.env.RELAY_URL
  if (!base) return { ok: false, reason: 'no RELAY_URL' }
  const httpsBase = base.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/+$/, '')
  try {
    const res = await fetch(`${httpsBase}/apns`, {
      method: 'POST',
      headers: { 'x-relay-secret': process.env.RELAY_SECRET || '', 'content-type': 'application/json' },
      // pushType/priority so the relay can forward a silent 'background' push (proactive) vs an 'alert'.
      body: JSON.stringify({ token, production, topic: cfg.bundleId, jwt: apnsJwt(cfg), payload: payloadStr, pushType, priority }),
    })
    const j = await res.json().catch(() => ({}))
    return { ok: j.status === 200, status: j.status, reason: j.reason || ('status ' + res.status) }
  } catch (e) { return { ok: false, reason: e.message } }
}

export function isApnsConfigured() { return !!loadConfig() && loadTokens().length > 0 }

// Send a push to ALL registered devices. Returns { ok, sent, error? }. Same shape as Pushover sendPush.
// wake:true → also set content-available so iOS gives the app a brief background wake to SPEAK the text
// (low-power: event-driven per message, no persistent audio session). The body is copied into the
// payload as `speak` so the background handler has the words even before the alert is presented.
export async function sendApnsPush({ title, body, data = {}, badge, sound = 'default', category = null, wake = false, target = 'active' }) {
  try { const { getControl } = await import('../config/controls.js'); if (!getControl('delivery.push')) return { ok: false, reason: 'push disabled' } } catch {}
  // NEARBY-VOICE WINDOW: wake:true = a device near the Mac may READ this aloud. Stamp a window so the
  // MAC EAR ignores wakes while the phone speaks Junior's words next to it (it took commands from the
  // phone's voice twice, 2026-07-26). Duration ≈ reading time + buffer.
  if (wake && body) {
    try {
      const fs2 = await import('fs'); const os2 = await import('os')
      const secs = Math.min(20, Math.ceil(String(body).length / 12) + 3)
      fs2.writeFileSync(`${os2.homedir()}/.junior/phone_speaking.json`, JSON.stringify({ until: Date.now() + secs * 1000 }))
    } catch {}
  }
  const cfg = loadConfig()
  if (!cfg) return { ok: false, error: 'APNs not configured — add ~/.junior/apns_config.json + ~/.junior/apns_key.p8' }
  let tokens = loadTokens()
  if (!tokens.length) return { ok: false, error: 'no device token yet — open the app once so it registers' }

  // TARGET THE DEVICE IN USE, don't broadcast (Manvir: "I want it on the device I'm using").
  // target: 'active' (default) → the last-active device's token when a mapping exists;
  //         'all' → every device (emergencies / explicit broadcasts); '<deviceId>' → that one.
  // Tokens registered without a deviceId can't be mapped → safe fallback is broadcast.
  if (target !== 'all' && tokens.length > 1) {
    try {
      let wantId = target
      if (target === 'active') {
        const la = JSON.parse(readFileSync(join(homedir(), '.junior', 'last_active_device.json'), 'utf8'))
        // only trust recent activity — a device idle for a day isn't "in use"
        if (la?.deviceId && Date.now() - new Date(la.at).getTime() < 6 * 3600000) wantId = la.deviceId
        else wantId = null
      }
      if (wantId) {
        const matched = tokens.filter(t => t.deviceId === wantId)
        if (matched.length) tokens = matched
        // no mapping (old app builds register deviceId:null) → keep all, log once per call
        else console.log(`[apns] no token mapped to active device "${wantId}" — broadcasting until phones re-register with deviceId`)
      }
    } catch {}
  }
  try {
    // Build the aps payload. category → phone-side notification actions (Approve/Deny). wake → a background
    // content-available push so the phone can SPEAK the text without a 24/7 session; `speak` carries the words.
    // wake (proactive) → a SILENT background push: content-available only, NO alert/sound, so the LIVE
    // ACTIVITY is the surface, not a banner per line (Manvir: "that single UI should change in real time,
    // not notifications"). iOS wakes the app to speak + update the activity; the foreground path is handled
    // by SSE. Trade-off (Manvir accepted): a background push isn't delivered to a fully-TERMINATED app, so
    // a proactive line is missed only when the app is completely closed — there's no banner fallback there.
    const aps = wake
      ? { 'content-available': 1 }
      : { alert: { title: title || 'Junior', body: body || '' }, sound }
    if (badge != null) aps.badge = badge
    if (category) { aps.category = category; aps['mutable-content'] = 1 }
    const payloadObj = { aps, ...(data || {}) }
    if (wake) payloadObj.speak = String(body || '')
    const payloadStr = JSON.stringify(payloadObj)
    // A content-available (no-alert) push MUST go as push-type 'background' at priority 5, or APNs rejects it.
    const pushType = wake ? 'background' : 'alert'
    const priority = wake ? '5' : '10'

    // The phone's env LABEL is unreliable (a sideloaded build can report "production" but hold a sandbox
    // token). Try the labelled env first; a token that comes back BadDeviceToken retries on the OPPOSITE
    // env, so each lands on whichever APNs server is correct.
    const delivered = new Set()
    const deadReasons = {}                 // token → last hard-failure reason (both envs)
    let lastErr = null
    const firstEnv = /prod/i.test(tokens[0]?.env || '') || cfg.production
    const tryPath = async (via) => {
      for (const prod of [firstEnv, !firstEnv]) {
        for (const t of tokens.map(x => x.token)) {
          if (delivered.has(t)) continue
          const r = via === 'direct'
            ? await apnsSendOne(cfg, t, prod, payloadStr, pushType, priority)
            : await sendViaRelay(cfg, t, prod, payloadStr, pushType, priority)
          if (r.ok) delivered.add(t)
          else if (r.reason) { lastErr = (via === 'relay' ? 'relay: ' : '') + r.reason; if (/BadDeviceToken|Unregistered|DeviceTokenNotForTopic/i.test(r.reason)) deadReasons[t] = r.reason }
        }
      }
    }
    // STICKY PATH: on this network direct APNs is often BLOCKED (proven ETIMEDOUT) and every direct attempt
    // burns an 8s timeout × token × env before the relay saves it — up to ~16s of dead latency per push,
    // which killed time-critical nudges (mac_awake reconnect). Remember which path delivered last time and
    // LEAD with it; still fall back to the other, so a network change heals itself on the next send.
    // (The relay Worker forwards to APNs from Cloudflare's network; the .p8 still never leaves the Mac.)
    const order = _lastGoodPath === 'relay' && process.env.RELAY_URL ? ['relay', 'direct'] : ['direct', 'relay']
    for (const via of order) {
      if (via === 'relay' && !process.env.RELAY_URL) continue
      await tryPath(via)
      if (delivered.size) {
        if (via !== _lastGoodPath) { _lastGoodPath = via; try { const { writeFileSync } = await import('fs'); writeFileSync(PATH_FILE, JSON.stringify({ path: via })) } catch {} }
        if (via === 'relay') console.log(`[apns] delivered ${delivered.size} via relay (direct APNs unreachable)`)
        break
      }
    }
    // Prune tokens that are permanently dead on BOTH envs (old app installs) so the file doesn't
    // rot with stale entries that make every send report partial failures.
    const dead = Object.keys(deadReasons).filter(t => !delivered.has(t))
    if (dead.length) {
      try {
        const d = JSON.parse(readFileSync(TOKEN_FILE, 'utf8'))
        if (Array.isArray(d.tokens)) {
          d.tokens = d.tokens.filter(t => !dead.includes(t.token))
          const { writeFileSync } = await import('fs')
          writeFileSync(TOKEN_FILE, JSON.stringify(d, null, 2))
          console.log(`[apns] pruned ${dead.length} dead device token(s)`)
        }
      } catch {}
    }
    if (delivered.size) return { ok: true, sent: delivered.size }
    return { ok: false, error: lastErr || 'APNs send failed' }
  } catch (e) { return { ok: false, error: e.message } }
}
