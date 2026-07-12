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

import apn from '@parse/node-apn'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const CONFIG_FILE = join(homedir(), '.junior', 'apns_config.json')
const TOKEN_FILE  = join(homedir(), '.junior', 'apns_token.json')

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
const _providers = {}
function getProvider(cfg, production) {
  const key = `${cfg.keyId}:${production}`
  if (_providers[key]) return _providers[key]
  _providers[key] = new apn.Provider({ token: { key: cfg.keyPath, keyId: cfg.keyId, teamId: cfg.teamId }, production })
  return _providers[key]
}

export function isApnsConfigured() { return !!loadConfig() && loadTokens().length > 0 }

// Send a push to ALL registered devices. Returns { ok, sent, error? }. Same shape as Pushover sendPush.
export async function sendApnsPush({ title, body, data = {}, badge, sound = 'default', category = null }) {
  try { const { getControl } = await import('../config/controls.js'); if (!getControl('delivery.push')) return { ok: false, reason: 'push disabled' } } catch {}
  const cfg = loadConfig()
  if (!cfg) return { ok: false, error: 'APNs not configured — add ~/.junior/apns_config.json + ~/.junior/apns_key.p8' }
  const tokens = loadTokens()
  if (!tokens.length) return { ok: false, error: 'no device token yet — open the app once so it registers' }
  try {
    const mkNote = () => {
      const note = new apn.Notification()
      note.topic = cfg.bundleId
      note.alert = { title: title || 'Junior', body: body || '' }
      note.sound = sound
      if (badge != null) note.badge = badge
      note.pushType = 'alert'
      // category maps to the phone-side registered actions (e.g. SCREEN_APPROVAL → Approve/Deny
      // buttons on the notification). mutableContent lets the app tweak it before display.
      if (category) { note.category = category; note.mutableContent = 1 }
      note.payload = data || {}
      return note
    }
    // The phone's env LABEL is unreliable (a sideloaded build can report "production" but actually
    // hold a sandbox token). So try the labelled env first, and any token that comes back
    // BadDeviceToken, retry on the OPPOSITE env. Each token lands on whichever server is correct.
    const allTokens = tokens.map(t => t.token)
    const delivered = new Set()
    const deadReasons = {}                 // token → last hard-failure reason (both envs)
    let lastErr = null
    const firstEnv = /prod/i.test(tokens[0]?.env || '') || cfg.production
    for (const prod of [firstEnv, !firstEnv]) {
      const pending = allTokens.filter(t => !delivered.has(t))
      if (!pending.length) break
      const res = await getProvider(cfg, prod).send(mkNote(), pending)
      for (const s of (res.sent || [])) delivered.add(s.device)
      for (const f of (res.failed || [])) {
        const reason = f?.response?.reason || f?.error?.message
        if (reason) { lastErr = reason; if (/BadDeviceToken|Unregistered|DeviceTokenNotForTopic/i.test(reason)) deadReasons[f.device] = reason }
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
