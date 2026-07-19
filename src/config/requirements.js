// requirements.js — "what does Junior need from me?" as one honest, self-describing registry.
//
// Onboarding truth: a local assistant still needs a few things from the user (an email app-password,
// optional cloud keys, OS permissions). Instead of failing silently or burying them in a .env, Junior
// KNOWS its own requirements — what each one is, WHY it needs it, whether it's required or optional,
// how to get it, and whether it's satisfied right now. The setup wizard renders this; Junior can also
// ask for a missing one conversationally when a task needs it ("to read your email I need a Gmail app
// password — here's the 30-second way to make one").
//
// Each requirement:
//   id, label, why, tier: 'required'|'recommended'|'optional',
//   unlocks: what feature it turns on, howTo: [steps], store: how the value is saved,
//   detect(): boolean — is it satisfied now?

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { loadSecrets } from './secrets.cjs'
import { getProfile } from '../profile.js'

const J = join(homedir(), '.junior')
const exists = p => { try { return fs.existsSync(p) } catch { return false } }
const secrets = () => { try { return loadSecrets() } catch { return {} } }

export const REQUIREMENTS = [
  {
    id: 'profile', label: 'Your name & city', tier: 'required',
    why: 'So Junior addresses you correctly and knows where "here" is for weather, local search and travel.',
    unlocks: 'Personalised answers, weather, local results',
    howTo: ['Fill in the "Who am I helping?" card above.'],
    store: '~/.junior/profile.json',
    field: null,
    detect: () => { const p = getProfile(); return !!(p.name && p.city) },
  },
  {
    id: 'gmail', label: 'Email access (Gmail)', tier: 'recommended',
    why: 'Lets Junior read your mail to connect dots (job replies, orders, bills) and send email you ask it to.',
    unlocks: 'Email reading & sending, "check my mail", job-reply detection',
    howTo: [
      'Easiest: click "Connect Gmail" and approve (OAuth).',
      'Or app password: Google Account → Security → 2-Step Verification → App passwords → generate one for "Mail", paste it below.',
    ],
    store: 'Encrypted on-device (OAuth token / Keychain)',
    field: 'GMAIL_APP_PASSWORD',
    detect: () => exists(join(homedir(), 'Documents', 'junior', 'token.json')) || exists(join(J, 'token.json')) || exists(join(J, 'gmail_token.json')) || !!secrets().GMAIL_APP_PASSWORD,
  },
  {
    id: 'remote', label: 'Remote access (relay + tunnel)', tier: 'optional',
    why: 'Only needed to reach Junior when your phone is off your home Wi-Fi, and for background push notifications. On the same Wi-Fi, everything works without it.',
    unlocks: 'Use Junior anywhere, phone push notifications, phone-to-phone with the Mac asleep',
    howTo: [
      'Advanced/optional. Deploy the Cloudflare relay (cloudflare/relay) and run `wrangler secret put RELAY_SECRET`.',
      'Then paste the relay URL and secret below. Skip this for a local-only demo.',
    ],
    store: '~/.junior/secrets.json',
    field: 'RELAY_SECRET',
    detect: () => !!(secrets().RELAY_URL && secrets().RELAY_SECRET),
  },
  {
    id: 'stt', label: 'Better voice recognition (optional cloud STT)', tier: 'optional',
    why: 'On-device speech works out of the box. A Sarvam (Indic) or Groq (Whisper) key makes transcription sharper, especially for Hindi/Punjabi/mixed speech.',
    unlocks: 'More accurate voice commands in Indian languages',
    howTo: [
      'Get a free key from sarvam.ai (Indic) or groq.com (Whisper).',
      'Paste below. Leave blank to use the on-device recognizer.',
    ],
    store: '~/.junior/secrets.json',
    field: 'SARVAM_API_KEY',
    detect: () => !!(secrets().SARVAM_API_KEY || secrets().GROQ_API_KEY),
  },
  {
    id: 'claude', label: 'Claude for hard reasoning (optional)', tier: 'optional',
    why: 'Junior runs fully on the local brain. If you add an Anthropic API key (or Max subscription), the hardest tasks can optionally use Claude. Costs money per use.',
    unlocks: 'Optional cloud brain for complex research/coding lanes',
    howTo: ['Paste an Anthropic API key from console.anthropic.com, or leave blank to stay 100% local.'],
    store: '~/.junior/secrets.json',
    field: 'ANTHROPIC_API_KEY',
    detect: () => !!secrets().ANTHROPIC_API_KEY,
  },
  {
    id: 'browser', label: 'Web automation (Chrome)', tier: 'recommended',
    why: 'Junior drives a real Chrome to log in, look things up and place orders on sites — the "hands" that other assistants do not have.',
    unlocks: 'Logins, orders, on-site tasks',
    howTo: ['Install Google Chrome. Junior reuses your logged-in sessions (nothing to re-enter).'],
    store: 'Uses your installed Chrome',
    field: null,
    detect: () => exists('/Applications/Google Chrome.app'),
  },
  {
    id: 'messages', label: 'Read SMS codes (Full Disk Access)', tier: 'recommended',
    why: 'So Junior can read one-time login codes from Messages and finish logins for you — never sent anywhere, read locally only.',
    unlocks: 'Automatic OTP entry during logins',
    howTo: ['System Settings → Privacy & Security → Full Disk Access → enable it for your Terminal (or the host app), then restart Junior.'],
    store: 'macOS permission (nothing stored)',
    field: null,
    detect: () => exists(join(homedir(), 'Library/Messages/chat.db')),   // finer check lives in readiness.js
  },
]

/** Snapshot every requirement with its current satisfied state. */
export function checkRequirements() {
  const items = REQUIREMENTS.map(r => {
    let satisfied = false
    try { satisfied = !!r.detect() } catch {}
    const { detect, ...rest } = r
    return { ...rest, satisfied }
  })
  const missingRequired = items.filter(i => i.tier === 'required' && !i.satisfied)
  const missingRecommended = items.filter(i => i.tier === 'recommended' && !i.satisfied)
  return {
    ready: missingRequired.length === 0,
    items,
    missingRequired: missingRequired.map(i => i.id),
    missingRecommended: missingRecommended.map(i => i.id),
  }
}

/** Save a user-provided value for a requirement's field into ~/.junior/secrets.json (0600). */
export function saveRequirementValue(field, value) {
  if (!field) return { ok: false, error: 'not a savable field' }
  const known = REQUIREMENTS.find(r => r.field === field)
  if (!known) return { ok: false, error: 'unknown field' }
  const FILE = join(J, 'secrets.json')
  let store = {}
  try { store = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch {}
  // Extra keys travel together: a relay needs both URL and secret.
  store[field] = String(value ?? '').trim()
  try {
    fs.mkdirSync(J, { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(store, null, 2), { mode: 0o600 })
    fs.chmodSync(FILE, 0o600)
  } catch (e) { return { ok: false, error: e.message } }
  return { ok: true, field, note: 'Saved. Restart the affected service (pm2 restart junior-api) to use it.' }
}

/** A short line Junior can SAY when a task needs a missing requirement. */
export function requirementAsk(id) {
  const r = REQUIREMENTS.find(x => x.id === id)
  if (!r) return null
  let ok = false; try { ok = !!r.detect() } catch {}
  if (ok) return null
  return `To do that I need ${r.label.toLowerCase()} — ${r.why} ${r.howTo[0]} You can also set it up on the Setup page (localhost:4630/setup).`
}
