// secrets.cjs — per-machine secret loader (CommonJS; ecosystem.config.cjs consumes it).
//
// WHY: auth secrets must NEVER be committed or shared between installs (OpenClaw's cautionary
// tale: shared/default tokens → anyone could command the agent). Each Junior install gets its
// OWN random JUNIOR_JWT_SECRET + JUNIOR_API_TOKEN, generated on first boot and stored 0600 in
// ~/.junior/secrets.json — the one place outside the repo. Nothing secret lives in git.
//
// Load order for each value: ~/.junior/secrets.json → process.env → (for the two auth secrets
// only) freshly generated + persisted. Optional third-party keys (GROQ/SARVAM/…) stay blank
// until the user adds them; Junior runs locally without any of them.

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const DIR = path.join(os.homedir(), '.junior')
const FILE = path.join(DIR, 'secrets.json')

function readStore() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} }
}

function writeStore(obj) {
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(obj, null, 2), { mode: 0o600 })
    fs.chmodSync(FILE, 0o600)   // enforce even if the file pre-existed with looser perms
  } catch (e) { console.error('[secrets] could not persist:', e.message) }
}

// The auth secrets that MUST exist and MUST be unique per machine.
const GENERATED = {
  JUNIOR_JWT_SECRET: () => crypto.randomBytes(64).toString('hex'),
  JUNIOR_API_TOKEN:  () => crypto.randomBytes(32).toString('hex'),
}

function loadSecrets() {
  const store = readStore()
  let mutated = false

  for (const [key, gen] of Object.entries(GENERATED)) {
    if (!store[key]) {
      store[key] = process.env[key] || gen()
      mutated = true
      console.log(`[secrets] generated ${key} (first boot) → ~/.junior/secrets.json`)
    }
  }
  if (mutated) writeStore(store)

  // Merge: generated/stored auth secrets + any optional keys the user has added to the store
  // or to their environment. Blank is fine — those features simply stay off.
  const optional = ['RELAY_URL', 'RELAY_SECRET', 'ANTHROPIC_API_KEY', 'GROQ_API_KEY',
    'SARVAM_API_KEY', 'TUNNEL_TOKEN']
  const out = { ...store }
  for (const k of optional) if (out[k] == null && process.env[k]) out[k] = process.env[k]
  return out
}

module.exports = { loadSecrets, FILE }
