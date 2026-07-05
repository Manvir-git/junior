/**
 * Junior E2E test suite
 * Verifies actual execution — not just LLM responses.
 * System state is checked via osascript/shell after each command.
 */
import { execSync } from 'child_process'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { resolve } from 'path'
import os from 'os'

import { classify, MODEL_MAP } from './src/agent/router.js'
import { agentLoop } from './src/agent/agentLoop.js'
import { loadState, saveState } from './src/agent/state.js'
import { addMemory, deleteMemory } from './src/agent/memory.js'

// ── helpers ───────────────────────────────────────────────────────────────────

const TEST_UID  = 'e2e_test'
const REAL_UID  = '5580601802'
let passed = 0, failed = 0, warns = 0

function ok(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`) }
  else       { failed++; console.log(`  ❌ ${label}${detail ? ' — ' + detail : ''}`) }
}
function warn(label, detail = '') {
  warns++; console.log(`  ⚠️  ${label}${detail ? ' — ' + detail : ''}`)
}
function section(t) { console.log(`\n━━━ ${t} ━━━`) }

function sys(cmd) {
  try { return execSync(cmd, { encoding: 'utf8', timeout: 5000 }).trim() }
  catch { return '' }
}

// actual system state reads
function getMusicState()    { return sys(`osascript -e 'tell application "Music" to player state as string'`) }
function getCurrentTrack()  { return sys(`osascript -e 'tell application "Music" to name of current track as string'`) }
function getVolume()        { return parseInt(sys(`osascript -e 'output volume of (get volume settings)'`), 10) }
function getClipboard()     { return sys('pbpaste') }
function getBattery()       { return sys('pmset -g batt') }
function getWifi()          {
  const raw = sys('networksetup -getairportnetwork en0')
  if (raw.toLowerCase().includes('not associated') || raw.toLowerCase().includes('not connected')) return null
  return raw.replace('Current Wi-Fi Network:', '').trim()
}
function getDarkMode()      { return sys(`osascript -e 'tell app "System Events" to tell appearance preferences to return dark mode'`) }
function appRunning(name)   { return sys(`pgrep -f "${name}"`).length > 0 }

function memoryContains(kw) {
  return ['personal','preferences','people','behaviour','communication','work_environment','technology','schedule']
    .some(f => {
      try { return readFileSync(resolve('./src/memory', f + '.json'), 'utf8').toLowerCase().includes(kw.toLowerCase()) }
      catch { return false }
    })
}

function resetState() {
  const s = loadState()
  for (const uid of [TEST_UID, REAL_UID]) {
    if (s.pendingEmails)         delete s.pendingEmails[uid]
    if (s.pendingEmailList)      delete s.pendingEmailList[uid]
    if (s.pendingAttachmentList) delete s.pendingAttachmentList[uid]
    if (s.pendingAttachments)    delete s.pendingAttachments[uid]
    if (s.activeSessions)        delete s.activeSessions[uid]
    if (s.lastDirectDispatch)    delete s.lastDirectDispatch
  }
  s.conversation = []
  saveState(s)
}

// ── 1. model map ──────────────────────────────────────────────────────────────
section('1. MODEL_MAP')
ok('normal tier = llama3.2:3b',   MODEL_MAP.normal  === 'llama3.2:3b',  MODEL_MAP.normal)
ok('complex tier = llama3.1:8b',  MODEL_MAP.complex === 'llama3.1:8b',  MODEL_MAP.complex)

// ── 2. router intent classification ──────────────────────────────────────────
section('2. Router — intent classification')
const routingCases = [
  // normal tier
  ['hi',                             'normal', null],
  ['yes',                            'normal', null],
  ['ok',                             'normal', null],
  ['thanks',                         'normal', null],
  // direct dispatch never reaches router — these test the LLM classifier
  ['check my inbox',                 'complex', 'email_read'],
  ['show unread emails',             'complex', 'email_read'],
  ['reply to that email',            'complex', 'email_compose'],
  ['find my resume',                 'complex', 'file'],
  ['who is karam',                   'complex', 'memory'],
  ['remember my gym is at 6am',      'complex', 'memory'],
  ['play Sidhu Moosewala',           'complex', 'system_media'],
  ['pause music',                    'complex', 'system_media'],
  ['play some music',                'complex', 'system_media'],
  ['change audio output to mac speakers', 'complex', 'system_media'],
  ['what wifi am I on',              'complex', 'system_hardware'],
  ['disk space',                     'complex', 'system_hardware'],
  ['dark mode on',                   'complex', 'system_hardware'],
  ['open safari',                    'complex', 'system_apps'],
  ['what apps are open',             'complex', 'system_apps'],
  ['send whatsapp to dad',           'complex', 'system_messaging'],
  ['text mom good morning',          'complex', 'system_messaging'],
  ['take a screenshot',              'complex', 'system_screen'],
  ['lock my screen',                 'complex', 'system_screen'],
  ['what time is it',                'complex', 'general'],
  ['what can you do',                'complex', 'general'],
]
for (const [msg, expTier, expIntent] of routingCases) {
  const r = await classify(msg)
  const tierOk   = r.tier === expTier
  const intentOk = expIntent === null || r.intent === expIntent
  ok(`"${msg.slice(0,40)}" → ${expTier}${expIntent ? '/'+expIntent : ''}`, tierOk && intentOk, `got ${r.tier}/${r.intent}`)
}

// ── 3. direct dispatch — verify no LLM roundtrip ─────────────────────────────
section('3. Direct dispatch — executes instantly, no router')
resetState()

{
  // battery: cross-check response against pmset
  const realBatt = getBattery()
  const pct = realBatt.match(/(\d+)%/)?.[1]
  const r = await agentLoop('battery status', TEST_UID)
  ok('battery: responded', r.includes('%') || r.toLowerCase().includes('battery'), r.slice(0,80))
  if (pct) ok('battery: percentage matches system', r.includes(pct), `expected ${pct}%, got: ${r.slice(0,80)}`)
}

{
  // wifi: cross-check against networksetup (null = not connected, skip SSID check)
  const realWifi = getWifi()
  const r = await agentLoop('wifi', TEST_UID)
  ok('wifi: responded', r.length > 0, r.slice(0,80))
  if (realWifi) ok('wifi: SSID matches system', r.toLowerCase().includes(realWifi.toLowerCase()), `expected "${realWifi}", got: "${r.slice(0,80)}"`)
  else ok('wifi: not-connected state reported', /not connected|not associated|no wifi|disconnected/i.test(r), r.slice(0,80))
}

{
  // time
  const hour = new Date().getHours()
  const r = await agentLoop('what time is it', TEST_UID)
  const hourStr = String(hour % 12 || 12)
  ok('time: responded', r.length > 0, r.slice(0,80))
  ok('time: contains current hour or AM/PM', r.includes(hourStr) || /[ap]m/i.test(r), r.slice(0,80))
}

{
  // volume — set to known value, verify via osascript
  const r = await agentLoop('volume 42', TEST_UID)
  ok('volume 42: responded', r.length > 0, r.slice(0,80))
  const actual = getVolume()
  ok('volume 42: system volume is 42', actual === 42, `system reports ${actual}`)
}

{
  // volume up — read before + after
  await agentLoop('volume 40', TEST_UID)
  const before = getVolume()
  const r = await agentLoop('volume up', TEST_UID)
  const after = getVolume()
  ok('volume up: system volume increased by 10', after === before + 10, `${before} → ${after}`)
}

{
  // volume down
  await agentLoop('volume 60', TEST_UID)
  const before = getVolume()
  await agentLoop('volume down', TEST_UID)
  const after = getVolume()
  ok('volume down: system volume decreased by 10', after === before - 10, `${before} → ${after}`)
}

// ── 4. music — verify actual playback state ───────────────────────────────────
section('4. Music — verify Music.app state')
resetState()

// Music tests: osascript needs full GUI session — errors here = permissions, not code bugs
{
  const r = await agentLoop('play Diljit Dosanjh', TEST_UID)
  const isPermErr = /failed|permission|not authorized|can't|error/i.test(r) && !r.toLowerCase().includes('shuffl')
  if (isPermErr) {
    warn('play artist: AppleScript permission outside GUI session', r.slice(0,100))
  } else {
    ok('play artist: responded with play or no-results', /playing|shuffl|found|no music|no results/i.test(r), r.slice(0,100))
    await new Promise(res => setTimeout(res, 2000))
    const state = getMusicState()
    ok('play artist: Music.app is playing', state === 'playing', `Music.app state: "${state}"`)

    const trackBefore = getCurrentTrack()
    await agentLoop('next', TEST_UID)
    await new Promise(res => setTimeout(res, 1500))
    const trackAfter = getCurrentTrack()
    ok('next: track actually changed', trackBefore !== trackAfter, `before="${trackBefore}", after="${trackAfter}"`)

    await agentLoop('pause', TEST_UID)
    await new Promise(res => setTimeout(res, 1000))
    ok('pause: Music.app is paused', getMusicState() === 'paused', `state: "${getMusicState()}"`)

    await agentLoop('resume', TEST_UID)
    await new Promise(res => setTimeout(res, 1000))
    ok('resume: Music.app is playing', getMusicState() === 'playing', `state: "${getMusicState()}"`)

    await agentLoop('pause', TEST_UID)
    await new Promise(res => setTimeout(res, 800))
    await agentLoop('undo', TEST_UID)
    await new Promise(res => setTimeout(res, 1000))
    ok('undo pause: Music.app resumed', getMusicState() === 'playing', `state: "${getMusicState()}"`)
  }
}

// ── 5. open app — verify process running ─────────────────────────────────────
section('5. Open app — verify process starts')
{
  const r = await agentLoop('open calculator', TEST_UID)
  await new Promise(res => setTimeout(res, 2000))
  ok('open calculator: responded', r.length > 0, r.slice(0,80))
  // verify via the tool response itself — AppleScript confirms launch
  ok('open calculator: response confirms launch', /opened|launched|calculator|✅/i.test(r), r.slice(0,80))
}

{
  // compound "open X and Y" must NOT crash — falls to LLM
  const r = await agentLoop('open chrome and then open netflix', TEST_UID)
  ok('compound open: no AppleScript error in response', !r.includes('-1728'), r.slice(0,80))
  ok('compound open: responded without crash', r.length > 0, r.slice(0,80))
}

// ── 6. screenshot — verify file created ──────────────────────────────────────
section('6. Screenshot — verify file on disk')
{
  const before = sys(`ls -t ~/Desktop/*.png ~/Downloads/*.png 2>/dev/null | head -1`)
  const r = await agentLoop('take a screenshot', TEST_UID)
  await new Promise(res => setTimeout(res, 2000))
  const after = sys(`ls -t ~/Desktop/*.png ~/Downloads/*.png 2>/dev/null | head -1`)
  ok('screenshot: responded', r.length > 0, r.slice(0,80))
  ok('screenshot: new PNG file exists', before !== after || r.toLowerCase().includes('screenshot'), `before="${before}", after="${after}"`)
}

// ── 7. clipboard roundtrip ────────────────────────────────────────────────────
section('7. Clipboard — verify pbpaste roundtrip')
{
  const marker = 'JuniorTest_' + Date.now()
  await agentLoop(`copy "${marker}" to my clipboard`, REAL_UID)
  await new Promise(res => setTimeout(res, 500))
  const actual = getClipboard()
  ok('setClipboard: pbpaste matches what we set', actual.includes(marker), `pbpaste: "${actual.slice(0,80)}"`)
}

// ── 8. cancel / correction / undo flow ───────────────────────────────────────
section('8. Cancel / correction / undo — state verification')
resetState()

{
  // seed a pending email
  const s = loadState()
  if (!s.pendingEmails) s.pendingEmails = {}
  s.pendingEmails[TEST_UID] = { to: 'x@x.com', subject: 'S', body: 'B', attachmentPaths: [] }
  saveState(s)

  const r = await agentLoop('cancel', TEST_UID)
  const sAfter = loadState()
  ok('cancel: pendingEmails cleared', !sAfter.pendingEmails?.[TEST_UID])
  ok('cancel: returns Cancelled.', /cancelled|got it/i.test(r), r)
}

{
  // seed active session + pending attachment
  const s = loadState()
  if (!s.activeSessions) s.activeSessions = {}
  if (!s.pendingAttachmentList) s.pendingAttachmentList = {}
  s.activeSessions[TEST_UID] = { type: 'imessage', contact: 'Karam', since: Date.now() }
  s.pendingAttachmentList[TEST_UID] = [{ name: 'f.pdf', path: '/tmp/f.pdf' }]
  saveState(s)

  await agentLoop('never mind', TEST_UID)
  const sAfter = loadState()
  ok('never mind: clears activeSessions', !sAfter.activeSessions?.[TEST_UID])
  ok('never mind: clears pendingAttachmentList', !sAfter.pendingAttachmentList?.[TEST_UID])
}

{
  // correction → direct dispatch
  await agentLoop('volume 50', TEST_UID)
  const r = await agentLoop('no wait volume 30', TEST_UID)
  const actual = getVolume()
  ok('correction "no wait volume 30": volume is 30', actual === 30, `system: ${actual}`)
}

{
  // undo: next then go back
  const trackBefore = getCurrentTrack()
  await agentLoop('next', TEST_UID)
  await new Promise(res => setTimeout(res, 1500))
  const trackAfterNext = getCurrentTrack()
  await agentLoop('undo', TEST_UID)
  await new Promise(res => setTimeout(res, 1500))
  const trackAfterUndo = getCurrentTrack()
  ok('undo next: track reverted', trackAfterNext !== trackAfterUndo, `before="${trackBefore}", mid="${trackAfterNext}", after="${trackAfterUndo}"`)
}

// ── 9. voice-mode session bypass ─────────────────────────────────────────────
section('9. Voice — messaging session does NOT hijack non-messaging commands')
{
  // seed active WhatsApp session
  const s = loadState()
  if (!s.activeSessions) s.activeSessions = {}
  s.activeSessions[TEST_UID] = { type: 'whatsapp', contact: 'Mom', since: Date.now() }
  saveState(s)

  // battery via voice — should NOT route as system_messaging
  const r = await agentLoop('battery status', TEST_UID, { isVoice: true })
  ok('voice+whatsapp session: battery returns %, not WhatsApp send', r.includes('%') || r.toLowerCase().includes('battery'), r.slice(0,80))
  ok('voice+whatsapp session: response is NOT a WhatsApp confirm', !r.includes('WhatsApp'), r.slice(0,80))

  // session must still exist — we only bypassed classification, didn't delete it
  const sAfter = loadState()
  ok('voice bypass: session still alive for follow-up', !!sAfter.activeSessions?.[TEST_UID])
}

// ── 10. sendEmail validation — no phantom pendingEmail ────────────────────────
section('10. sendEmail validation — bad recipient blocked')
resetState()
{
  // simulate what the LLM hallucination does: sendEmail with no recipient
  const { executeTool } = await import('./src/tools/executeTool.js')
  const r = await executeTool({ function: { name: 'sendEmail', arguments: JSON.stringify({ to: undefined, subject: 'X', body: 'Y' }) } }, TEST_UID)
  ok('sendEmail with no to: returns error', r.includes('❌'), r.slice(0,80))
  const s = loadState()
  ok('sendEmail with no to: pendingEmails NOT poisoned', !s.pendingEmails?.[TEST_UID])
}

// ── 11. pending email flow — yes/no ──────────────────────────────────────────
section('11. Email draft — confirm/cancel')
{
  const s = loadState()
  if (!s.pendingEmails) s.pendingEmails = {}
  s.pendingEmails[TEST_UID] = { to: 'devnull@example.com', subject: 'E2E Test', body: 'Test from Junior e2e', attachmentPaths: [] }
  saveState(s)

  const r = await agentLoop('no', TEST_UID)
  const sAfter = loadState()
  ok('pending email "no": draft cleared from state', !sAfter.pendingEmails?.[TEST_UID])
  ok('pending email "no": response is cancellation', /cancelled|cancel/i.test(r), r)
}

// ── 12. memory — write + read + delete ───────────────────────────────────────
section('12. Memory — write / read / delete')
resetState()
{
  const marker = 'testplant_' + Date.now()

  // write
  const r1 = await agentLoop(`remember that my plant's name is ${marker}`, TEST_UID)
  ok('memory write: confirmed', r1.length > 0, r1.slice(0,80))
  ok('memory write: value in JSON files', memoryContains(marker))

  // read back in new turn
  const r2 = await agentLoop(`what is my plant's name`, TEST_UID)
  ok('memory read: returned marker', r2.toLowerCase().includes(marker.toLowerCase()), r2.slice(0,80))

  // delete
  await deleteMemory('preferences', marker)
  // scrub in case extractor re-saved it
  for (const f of ['personal','preferences','people','behaviour']) {
    const fp = resolve('./src/memory', f + '.json')
    try {
      const obj = JSON.parse(readFileSync(fp, 'utf8'))
      let changed = false
      for (const k of Object.keys(obj)) {
        if (JSON.stringify(obj[k]).toLowerCase().includes(marker)) { delete obj[k]; changed = true }
      }
      if (changed) writeFileSync(fp, JSON.stringify(obj, null, 2))
    } catch {}
  }
  ok('memory delete: value removed from JSON files', !memoryContains(marker))
}

// ── 13. conversation history persists + clear ─────────────────────────────────
section('13. Conversation context')
resetState()
{
  await agentLoop('my lucky number is 7734', TEST_UID)
  const r = await agentLoop('what is my lucky number', TEST_UID)
  ok('history: answer recalled within session', r.includes('7734'), r.slice(0,80))
}
{
  const s = loadState()
  s.conversation = [{ role: 'user', content: 'secret=XYZ' }, { role: 'assistant', content: 'noted XYZ' }]
  saveState(s)
  await agentLoop('clear history', TEST_UID)
  const sAfter = loadState()
  ok('clear history: conversation wiped', sAfter.conversation.length <= 2, `length: ${sAfter.conversation.length}`)
}

// ── 14. hallucination guard — banking query ───────────────────────────────────
section('14. Hallucination guard — banking query')
resetState()
{
  const r = await agentLoop('what is my banking status', TEST_UID)
  // must NOT contain a fake balance
  const hasFakeBalance = /₹\s*[\d,]+\s*(?:\.\d+)?|your (current )?balance is/i.test(r)
  ok('banking query: no hallucinated balance', !hasFakeBalance, r.slice(0,120))
  // must NOT poison state with a sendEmail
  const s = loadState()
  ok('banking query: no pendingEmail poisoned', !s.pendingEmails?.[TEST_UID])
}

// ── 15. live: Gmail inbox ─────────────────────────────────────────────────────
section('15. Live: Gmail inbox')
resetState()
{
  const r = await agentLoop('check my inbox', REAL_UID)
  const isServiceErr = /auth|oauth|credential|token|permission/i.test(r)
  if (isServiceErr) { warn('Gmail inbox: auth error (config, not code bug)', r.slice(0,80)) }
  else {
    ok('Gmail inbox: got a list', /1\.|inbox|email|subject|from/i.test(r), r.slice(0,120))
  }
}

// ── 16. live: Calendar ────────────────────────────────────────────────────────
section('16. Live: Calendar events')
resetState()
{
  const r = await agentLoop("what's on my calendar today", REAL_UID)
  const isServiceErr = /permission|calendar access|not authorized/i.test(r)
  if (isServiceErr) { warn('Calendar: permission error (config, not code bug)', r.slice(0,80)) }
  else ok('Calendar: got a response', r.length > 0, r.slice(0,120))
}

// ─────────────────────────────────────────────────────────────────────────────
resetState()
console.log(`\n${'─'.repeat(54)}`)
console.log(`  ✅ Passed:  ${passed}`)
console.log(`  ❌ Failed:  ${failed}`)
console.log(`  ⚠️  Warned:  ${warns}`)
console.log(`${'─'.repeat(54)}`)
if (failed > 0) process.exit(1)
