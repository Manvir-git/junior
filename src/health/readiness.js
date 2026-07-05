// readiness.js — "is Junior actually set up and working?" as one honest checklist.
//
// This is both the reliability backbone AND what the setup wizard shows. Each check returns
// { id, label, ok, detail, fixHint } — a green/red the user (or a fresh installer) can act on.
// No check ever throws; a failed probe is a red row, never a crash.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { execFile } from 'child_process'
import { getProfile, isProfileSet } from '../profile.js'
import { OLLAMA_URL } from '../constants.js'

const J = join(homedir(), '.junior')
const exists = p => { try { return fs.existsSync(p) } catch { return false } }

function sh(cmd, args, timeout = 4000) {
  return new Promise(res => {
    execFile(cmd, args, { timeout }, (err, out) => res({ err, out: (out || '').trim() }))
  })
}

async function checkProfile() {
  const p = getProfile()
  return { id: 'profile', label: 'Your profile', ok: isProfileSet(),
    detail: isProfileSet() ? `${p.name} · ${p.email}` : 'name + email not set',
    fixHint: 'Open Setup and fill in your name and email.' }
}

async function checkModel() {
  try {
    const r = await fetch(OLLAMA_URL + '/api/tags', { signal: AbortSignal.timeout(3000) })
    const j = await r.json()
    const has = (j.models || []).some(m => /gemma-4|gemma4/i.test(m.name || m.model || ''))
    return { id: 'model', label: 'Local brain (gemma)', ok: has,
      detail: has ? `${(j.models || []).length} model(s) loaded` : 'gemma model not found',
      fixHint: 'Install Ollama and pull the gemma-4 model.' }
  } catch {
    return { id: 'model', label: 'Local brain (gemma)', ok: false, detail: 'Ollama not reachable on :11434', fixHint: 'Start Ollama.' }
  }
}

async function checkGmail() {
  // gmail.js persists OAuth tokens to <repo>/token.json (project root, two up from this file).
  const repoToken = join(homedir(), 'Documents', 'junior', 'token.json')
  const ok = exists(repoToken) || exists(join(J, 'token.json')) || exists(join(J, 'gmail_token.json'))
  return { id: 'gmail', label: 'Email connected', ok, detail: ok ? 'Gmail authorized' : 'not connected',
    fixHint: 'Open Setup → Connect Gmail and approve access.' }
}

async function checkKeychain() {
  // Any junior-login:* entry means the password vault is in use; presence of the CLI is the floor.
  const { err } = await sh('/usr/bin/security', ['help'], 2000)
  return { id: 'keychain', label: 'Password vault (Keychain)', ok: !err,
    detail: err ? 'security CLI unavailable' : 'ready (encrypted, on-device)',
    fixHint: 'macOS Keychain is used automatically; no action needed.' }
}

async function checkPush() {
  const ok = exists(join(J, 'apns_config.json')) && exists(join(J, 'apns_token.json'))
  let n = 0; try { n = (JSON.parse(fs.readFileSync(join(J, 'apns_token.json'), 'utf8')).tokens || []).length } catch {}
  return { id: 'push', label: 'Phone notifications', ok, detail: ok ? `${n} device(s) registered` : 'no phone registered',
    fixHint: 'Open the phone app once so it registers for push.' }
}

async function checkBrowser() {
  const ok = exists('/Applications/Google Chrome.app')
  return { id: 'browser', label: 'Web automation (Chrome)', ok, detail: ok ? 'Chrome found' : 'Chrome not installed',
    fixHint: 'Install Google Chrome — Junior drives it for logins/tasks.' }
}

async function checkFullDisk() {
  // Reading chat.db (for OTP/iMessage) needs Full Disk Access. Probe by trying to open it read-only.
  const db = join(homedir(), 'Library/Messages/chat.db')
  if (!exists(db)) return { id: 'fda', label: 'Messages access (OTP reading)', ok: false, detail: 'no Messages db', fixHint: 'Sign in to Messages on this Mac.' }
  const { err } = await sh('/usr/bin/sqlite3', ['-readonly', db, 'SELECT 1 LIMIT 1;'], 3000)
  return { id: 'fda', label: 'Messages access (OTP reading)', ok: !err,
    detail: err ? 'Full Disk Access not granted' : 'can read SMS codes',
    fixHint: 'System Settings → Privacy → Full Disk Access → enable for the terminal/host app.' }
}

// Run all checks in parallel; returns { ready, score, checks: [...] }.
export async function readiness() {
  const checks = await Promise.all([
    checkProfile(), checkModel(), checkGmail(), checkKeychain(), checkPush(), checkBrowser(), checkFullDisk(),
  ].map(p => p.catch(e => ({ id: 'error', label: 'check failed', ok: false, detail: e.message, fixHint: '' }))))
  const done = checks.filter(c => c.ok).length
  // "ready to use" = the core three are green (profile, model, browser); the rest are enhancers.
  const core = ['profile', 'model', 'browser']
  const ready = core.every(id => checks.find(c => c.id === id)?.ok)
  return { ready, score: `${done}/${checks.length}`, checks }
}
