// One-time migration: lift the secrets currently living inline in ecosystem.config.cjs into
// ~/.junior/secrets.json (0600), so the committed config can be stripped without changing any
// running install's tokens (the phone's 30-day JWT stays valid — same JUNIOR_JWT_SECRET).
//
// Reads the EXISTING config on disk — it embeds nothing itself. Idempotent: if secrets.json
// already exists it leaves it untouched. Safe to delete after running.
//
//   node scripts/migrate-secrets.cjs

const fs = require('fs')
const os = require('os')
const path = require('path')

const FILE = path.join(os.homedir(), '.junior', 'secrets.json')
if (fs.existsSync(FILE)) {
  console.log('secrets.json already exists — nothing to migrate.')
  process.exit(0)
}

let eco
try {
  eco = require(path.join(__dirname, '..', 'ecosystem.config.cjs'))
} catch (e) {
  console.error('Could not read ecosystem.config.cjs:', e.message)
  process.exit(1)
}

const api = (eco.apps || []).find(a => a.name === 'junior-api')?.env || {}
const tunnel = (eco.apps || []).find(a => a.name === 'junior-tunnel') || {}
const tunnelToken = (() => {
  const m = String(tunnel.args || '').match(/--token\s+(\S+)/)
  return m ? m[1] : undefined
})()

const pick = ['JUNIOR_JWT_SECRET', 'JUNIOR_API_TOKEN', 'RELAY_URL', 'RELAY_SECRET',
  'ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'SARVAM_API_KEY']
const store = {}
for (const k of pick) if (api[k] != null) store[k] = api[k]
if (tunnelToken) store.TUNNEL_TOKEN = tunnelToken

if (!store.JUNIOR_JWT_SECRET || !store.JUNIOR_API_TOKEN) {
  console.error('Expected auth secrets not found in ecosystem.config.cjs — aborting so nothing is lost.')
  process.exit(1)
}

fs.mkdirSync(path.dirname(FILE), { recursive: true })
fs.writeFileSync(FILE, JSON.stringify(store, null, 2), { mode: 0o600 })
fs.chmodSync(FILE, 0o600)
console.log(`Migrated ${Object.keys(store).length} secrets → ${FILE} (0600). Your tokens are unchanged.`)
