// Tool CONTRACTS — the explicit version of what every tool already promises implicitly.
//
// Why: every "shape mismatch, silently swallowed" bug (webSearch array shape, gemma's vanished
// tool calls, inconsistent failure returns) was an implicit contract with no enforcer. This makes
// each tool's promise STRUCTURED DATA: inputs (single-sourced from the schema in tools/index.js —
// no drift), plus the dimensions the LLM schema never captured: side-effect class, confirmation
// policy, output kind, preconditions. Structured contracts are also what small-model orchestration
// (Sage-style) consumes: prompts, mocks, tests and runtime verification all derive from them.
//
// Enforcement is OBSERVE-MODE: validateCall/validateResult log violations (console +
// ~/.junior/contract_violations.jsonl) and repair what's trivially repairable — they NEVER block a
// call. Fail-open first; we tighten only after the violation log shows us what actually fires.
import { appendFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { tools } from './index.js'

// ── Per-tool metadata the LLM schema doesn't carry ─────────────────────────────
// effects:  pure | read-local | read-network | write-local | write-external | destructive
//           (write-external = leaves the user's machine; destructive = hard/impossible to undo)
// confirm:  never | gated (flow already requires explicit user confirmation) | always
// output:   text (human-readable string) | json (JSON.stringify'd structure)
// pre:      preconditions that must hold or the tool CANNOT succeed
export const meta = {
  webSearch:               { effects: 'read-network',  confirm: 'never', output: 'text', pre: ['network'] },
  tradebot:                { effects: 'read-network',  confirm: 'never', output: 'json', pre: ['tradebot-api'], note: 'localhost tradebot engine — deterministic portfolio/P&L/backtest numbers' },
  searchKnowledge:         { effects: 'read-local',    confirm: 'never', output: 'text' },
  searchEmails:            { effects: 'read-network',  confirm: 'never', output: 'json', pre: ['gmail-auth'] },
  sendEmail:               { effects: 'write-external', confirm: 'gated', output: 'text', pre: ['gmail-auth'], note: 'drafts only — real send happens after user confirms' },
  summarizeEmails:         { effects: 'read-network',  confirm: 'never', output: 'text', pre: ['gmail-auth'] },
  fetchEmail:              { effects: 'read-network',  confirm: 'never', output: 'json', pre: ['gmail-auth'] },
  getLatestEmails:         { effects: 'read-network',  confirm: 'never', output: 'json', pre: ['gmail-auth'] },
  createReminder:          { effects: 'write-local',   confirm: 'never', output: 'text' },
  listReminders:           { effects: 'read-local',    confirm: 'never', output: 'text' },
  completeReminders:       { effects: 'write-local',   confirm: 'never', output: 'text' },
  readFile:                { effects: 'read-local',    confirm: 'never', output: 'text' },
  writeFile:               { effects: 'write-local',   confirm: 'never', output: 'text' },
  findFile:                { effects: 'read-local',    confirm: 'never', output: 'text' },
  searchFiles:             { effects: 'read-local',    confirm: 'never', output: 'text' },
  getFileMetadata:         { effects: 'read-local',    confirm: 'never', output: 'text' },
  addMemory:               { effects: 'write-local',   confirm: 'never', output: 'text' },
  loadContext:             { effects: 'read-local',    confirm: 'never', output: 'text' },
  updateMemory:            { effects: 'write-local',   confirm: 'never', output: 'text' },
  deleteMemory:            { effects: 'write-local',   confirm: 'never', output: 'text' },
  getCalendarEvents:       { effects: 'read-local',    confirm: 'never', output: 'text' },
  createCalendarEvent:     { effects: 'write-local',   confirm: 'never', output: 'text' },
  openApp:                 { effects: 'write-local',   confirm: 'never', output: 'text' },
  openURL:                 { effects: 'write-local',   confirm: 'never', output: 'text' },
  getBatteryStatus:        { effects: 'read-local',    confirm: 'never', output: 'text' },
  goingOutCheck:           { effects: 'read-local',    confirm: 'never', output: 'text' },
  getWifiNetwork:          { effects: 'read-local',    confirm: 'never', output: 'text' },
  playMusic:               { effects: 'write-local',   confirm: 'never', output: 'text' },
  createSmartPlaylist:     { effects: 'write-local',   confirm: 'never', output: 'text' },
  getCurrentTrack:         { effects: 'read-local',    confirm: 'never', output: 'text' },
  setRepeatMode:           { effects: 'write-local',   confirm: 'never', output: 'text' },
  setShuffleMode:          { effects: 'write-local',   confirm: 'never', output: 'text' },
  likeTrack:               { effects: 'write-local',   confirm: 'never', output: 'text' },
  loveCurrentTrack:        { effects: 'write-local',   confirm: 'never', output: 'text' },
  rateCurrentTrack:        { effects: 'write-local',   confirm: 'never', output: 'text' },
  controlMusic:            { effects: 'write-local',   confirm: 'never', output: 'text' },
  setVolume:               { effects: 'write-local',   confirm: 'never', output: 'text' },
  sendWhatsAppMessage:     { effects: 'write-external', confirm: 'gated', output: 'text', pre: ['whatsapp-session'], note: 'draft gate — user confirms before send' },
  setAudioOutput:          { effects: 'write-local',   confirm: 'never', output: 'text' },
  listAudioOutputs:        { effects: 'read-local',    confirm: 'never', output: 'text' },
  getClipboard:            { effects: 'read-local',    confirm: 'never', output: 'text' },
  setClipboard:            { effects: 'write-local',   confirm: 'never', output: 'text' },
  getDiskSpace:            { effects: 'read-local',    confirm: 'never', output: 'text' },
  getSystemStats:          { effects: 'read-local',    confirm: 'never', output: 'text' },
  checkSystemHealth:       { effects: 'read-local',    confirm: 'never', output: 'text' },
  lockScreen:              { effects: 'write-local',   confirm: 'never', output: 'text' },
  takeScreenshot:          { effects: 'read-local',    confirm: 'never', output: 'text' },
  getProcessInfo:          { effects: 'read-local',    confirm: 'never', output: 'text' },
  getRunningApps:          { effects: 'read-local',    confirm: 'never', output: 'text' },
  runShellCommand:         { effects: 'destructive',   confirm: 'gated', output: 'text', note: 'arbitrary shell — the most dangerous tool in the box' },
  getIMessageChats:        { effects: 'read-local',    confirm: 'never', output: 'text' },
  readIMessages:           { effects: 'read-local',    confirm: 'never', output: 'text' },
  sendIMessage:            { effects: 'write-external', confirm: 'gated', output: 'text', note: 'draft gate — user confirms before send' },
  deleteIMessageChat:      { effects: 'destructive',   confirm: 'always', output: 'text', note: 'irreversible deletion' },
  setDarkMode:             { effects: 'write-local',   confirm: 'never', output: 'text' },
  setBrightness:           { effects: 'write-local',   confirm: 'never', output: 'text' },
  setDoNotDisturb:         { effects: 'write-local',   confirm: 'never', output: 'text' },
  scanWifiNetworks:        { effects: 'read-local',    confirm: 'never', output: 'text' },
  switchWifiNetwork:       { effects: 'write-local',   confirm: 'never', output: 'text' },
  toggleWifi:              { effects: 'write-local',   confirm: 'never', output: 'text' },
  toggleBluetooth:         { effects: 'write-local',   confirm: 'never', output: 'text' },
  scanBluetoothDevices:    { effects: 'read-local',    confirm: 'never', output: 'text' },
  connectBluetoothDevice:  { effects: 'write-local',   confirm: 'never', output: 'text' },
  disconnectBluetoothDevice:{ effects: 'write-local',  confirm: 'never', output: 'text' },
  setVSCodeSetting:        { effects: 'write-local',   confirm: 'never', output: 'text' },
  getCurrentDateTime:      { effects: 'pure',          confirm: 'never', output: 'text' },
  getMacActivity:          { effects: 'read-local',    confirm: 'never', output: 'text' },
  getHabitTrends:          { effects: 'read-local',    confirm: 'never', output: 'text' },
  controlYTMusic:          { effects: 'write-local',   confirm: 'never', output: 'text' },
  getCurrentYTTrack:       { effects: 'read-local',    confirm: 'never', output: 'json' },
  searchAndPlayYT:         { effects: 'write-local',   confirm: 'never', output: 'text' },
  playYouTubeVideo:        { effects: 'write-local',   confirm: 'never', output: 'text' },
  sharePlaylist:           { effects: 'write-external', confirm: 'gated', output: 'text' },
  processOutreach:         { effects: 'write-external', confirm: 'gated', output: 'text', note: 'drafts outreach — user confirms delivery' },
  playSpotify:             { effects: 'write-local',   confirm: 'never', output: 'text' },
  playMoreLikeThis:        { effects: 'write-local',   confirm: 'never', output: 'text' },
  addToPlaylist:           { effects: 'write-local',   confirm: 'never', output: 'text' },
  addToQueue:              { effects: 'write-local',   confirm: 'never', output: 'text' },
  searchAndPlayCatalog:    { effects: 'write-local',   confirm: 'never', output: 'text' },
  updateJobProfile:        { effects: 'write-local',   confirm: 'never', output: 'text' },
  findJobs:                { effects: 'read-network',  confirm: 'never', output: 'text', pre: ['network'] },
  setJuniorMode:           { effects: 'write-local',   confirm: 'never', output: 'text' },
  sendPushNotification:    { effects: 'write-external', confirm: 'never', output: 'text', note: 'to the user\'s own device only' },
  recallMemory:            { effects: 'read-local',    confirm: 'never', output: 'text' },

  // INTERNAL tools — called by deterministic routing layers via synthetic calls, deliberately NOT
  // offered to the model (the model would misuse them; the router knows better). internal: true
  // tells the coverage checker this is by design, not drift.
  enqueuePhoneCommand:     { effects: 'write-local',   confirm: 'never', output: 'text', internal: true, note: 'device routing — media commands to a phone' },
  routePlay:               { effects: 'write-local',   confirm: 'never', output: 'text', internal: true, note: 'deterministic music routing entry' },
  downloadSong:            { effects: 'write-local',   confirm: 'never', output: 'text', internal: true },
  suggestDownloads:        { effects: 'read-local',    confirm: 'never', output: 'text', internal: true },
}

// ── Merged contract: schema from index.js (single source) + metadata above ─────
const schemaByName = Object.fromEntries(tools.map(t => [t.function.name, t.function]))

export function getContract(name) {
  const fn = schemaByName[name]
  const m  = meta[name]
  if (!fn && !m) return null
  return {
    name,
    description: fn?.description || '',
    inputs: fn?.parameters || { type: 'object', properties: {} },
    ...(m || { effects: 'unknown', confirm: 'never', output: 'text' }),
  }
}

/** The whole registry as structured data — what Sage-style orchestration (and prompt/mock/test
 *  generation) consumes. */
export function allContracts() {
  const names = new Set([...Object.keys(schemaByName), ...Object.keys(meta)])
  return [...names].map(getContract)
}

// ── Observe-mode enforcement ───────────────────────────────────────────────────
const VIOLATIONS = join(homedir(), '.junior', 'contract_violations.jsonl')

function logViolation(entry) {
  try {
    mkdirSync(join(homedir(), '.junior'), { recursive: true })
    appendFileSync(VIOLATIONS, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  } catch {}
  console.warn(`[contract] ${entry.tool}: ${entry.kind} — ${entry.detail}`)
}

/** Validate + minimally repair a tool call's args against its declared inputs.
 *  Never blocks: returns { args } (possibly coerced) and logs anything off-contract. */
export function validateCall(name, args) {
  const c = getContract(name)
  if (!c) {
    logViolation({ tool: name, kind: 'unknown-tool', detail: 'no schema and no metadata' })
    return { args }
  }
  if (!meta[name]) logViolation({ tool: name, kind: 'missing-metadata', detail: 'schema exists but no contract metadata' })
  const props    = c.inputs?.properties || {}
  const required = c.inputs?.required || []
  const out      = { ...args }

  for (const r of required) {
    if (out[r] === undefined || out[r] === null || out[r] === '') {
      logViolation({ tool: name, kind: 'missing-required-input', detail: `"${r}" absent`, args: safeArgs(out) })
    }
  }
  for (const [k, v] of Object.entries(out)) {
    const spec = props[k]
    if (!spec) {
      logViolation({ tool: name, kind: 'undeclared-input', detail: `"${k}" not in schema`, args: safeArgs(out) })
      continue
    }
    // Trivial repairs (the classic small-model slip: numbers as strings, single value for array).
    if (spec.type === 'number' && typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v))) {
      out[k] = Number(v)
      logViolation({ tool: name, kind: 'coerced-input', detail: `"${k}" string→number` })
    } else if (spec.type === 'array' && typeof v === 'string') {
      out[k] = [v]
      logViolation({ tool: name, kind: 'coerced-input', detail: `"${k}" string→[string]` })
    } else if (spec.type === 'string' && typeof v === 'number') {
      out[k] = String(v)
      logViolation({ tool: name, kind: 'coerced-input', detail: `"${k}" number→string` })
    } else if (spec.type && spec.type !== 'array' && typeof v !== spec.type && v !== undefined && v !== null) {
      logViolation({ tool: name, kind: 'input-type-mismatch', detail: `"${k}" is ${typeof v}, contract says ${spec.type}`, args: safeArgs(out) })
    }
  }
  return { args: out }
}

/** Validate a tool's result against its declared output kind. Observe-only. */
export function validateResult(name, result) {
  const c = getContract(name)
  if (!c || !meta[name]) return
  if (result === undefined || result === null) {
    logViolation({ tool: name, kind: 'null-output', detail: 'contract promises output, got null/undefined' })
    return
  }
  const s = String(result)
  if (c.output === 'json') {
    try { JSON.parse(s) } catch {
      logViolation({ tool: name, kind: 'output-not-json', detail: `contract says json, got: ${s.slice(0, 80)}` })
    }
  } else if (s.trim() === '') {
    logViolation({ tool: name, kind: 'empty-output', detail: 'contract says text, got empty string' })
  }
}

// Never log secrets/bodies wholesale — keep violation entries small and scrubbed.
function safeArgs(args) {
  const out = {}
  for (const [k, v] of Object.entries(args || {})) {
    const s = typeof v === 'string' ? v : JSON.stringify(v)
    out[k] = s && s.length > 60 ? s.slice(0, 60) + '…' : s
  }
  return out
}
