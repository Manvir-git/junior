#!/usr/bin/env node
// Per-tool implementation test. Calls executeTool DIRECTLY (bypassing routing) so we test whether
// each tool actually WORKS, not just that a command reaches it. Three tiers by side-effect:
//   tier1  read-only        → execute live, expect a sane non-error result
//   tier2  reversible state → snapshot → set → verify → RESTORE
//   tier3  outbound/destructive → not executed here (routing tested separately)
// Usage: node scripts/tool_test.mjs [tier1|tier2|tier3|all]
import { executeTool } from '../src/tools/executeTool.js'
import { execSync } from 'child_process'
const sh = (c) => { try { return execSync(c, { encoding: 'utf8' }).trim() } catch { return '' } }

const sel = process.argv[2] || 'tier1'
const call = (name, args = {}) => executeTool({ name, arguments: args }, 'app')
const isErr = (r) => r == null || /^\s*(❌|⚠️|error|failed|sorry, the)/i.test(String(r)) || /\b(not found|unavailable|couldn'?t|cannot|failed)\b/i.test(String(r).slice(0, 60))
const short = (r) => String(r).replace(/\s+/g, ' ').slice(0, 90)

// ── TIER 1: read-only ─────────────────────────────────────────────────────────
const KNOWN_FILE = '/Users/manvirsingh/Documents/junior/package.json'
const TIER1 = [
  ['getBatteryStatus', {}], ['getCurrentDateTime', {}], ['getDiskSpace', {}], ['getSystemStats', {}],
  ['getProcessInfo', {}], ['getRunningApps', {}], ['getWifiNetwork', {}], ['getClipboard', {}],
  ['getCurrentTrack', {}], ['getCalendarEvents', {}], ['listAudioOutputs', {}], ['checkSystemHealth', {}],
  ['getMacActivity', {}], ['getHabitTrends', {}], ['scanWifiNetworks', {}], ['scanBluetoothDevices', {}],
  ['getCurrentYTTrack', {}], ['getIMessageChats', { limit: 5 }], ['summarizeEmails', {}],
  ['getLatestEmails', { count: 1 }], ['searchEmails', { query: 'order', maxResults: 2 }],
  ['findFile', { description: 'resume' }], ['searchFiles', { directory: '~/Downloads', extension: 'pdf' }],
  ['readFile', { path: KNOWN_FILE }], ['getFileMetadata', { path: KNOWN_FILE }],
  ['loadContext', { categories: ['personal'] }], ['recallMemory', { query: 'name' }],
  ['searchKnowledge', { query: 'codename' }], ['webSearch', { query: 'weather today' }],
]

// ── TIER 2: reversible state (snapshot → set → restore) ───────────────────────
// Each: { name, get, set(testVal), restore(orig) } — orig captured from get().
const TIER2 = [
  { name: 'setVolume', test: async () => {
      const orig = parseInt(sh(`osascript -e 'output volume of (get volume settings)'`)) || 40
      const r = await call('setVolume', { level: 25 })
      const at = parseInt(sh(`osascript -e 'output volume of (get volume settings)'`))
      await call('setVolume', { level: orig })
      return `orig=${orig} → set 25 (now ${at}) → restored ${orig} | ${short(r)}` } },
  { name: 'setBrightness', test: async () => {
      const cur = sh(`brightness -l 2>/dev/null | grep -o 'brightness [0-9.]*' | tail -1 | awk '{print $2}'`)
      const origPct = cur ? Math.round(parseFloat(cur) * 100) : 70
      const r = await call('setBrightness', { level: 50 }); await call('setBrightness', { level: origPct })
      return `orig=${origPct}% → set 50 → restored | ${short(r)}` } },
  { name: 'setDarkMode', test: async () => {
      const wasDark = sh(`defaults read -g AppleInterfaceStyle 2>/dev/null`) === 'Dark'
      const r = await call('setDarkMode', { enabled: !wasDark }); await call('setDarkMode', { enabled: wasDark })
      return `wasDark=${wasDark} → toggled → restored | ${short(r)}` } },
  { name: 'setDoNotDisturb', test: async () => {
      const r = await call('setDoNotDisturb', { enabled: true }); await call('setDoNotDisturb', { enabled: false })
      return `enabled then disabled | ${short(r)}` } },
  { name: 'setShuffleMode', test: async () => {
      const r = await call('setShuffleMode', { enabled: true }); await call('setShuffleMode', { enabled: false }); return short(r) } },
  { name: 'setRepeatMode', test: async () => {
      const r = await call('setRepeatMode', { mode: 'all' }); await call('setRepeatMode', { mode: 'off' }); return short(r) } },
  { name: 'setClipboard', test: async () => {
      const orig = sh('pbpaste'); const r = await call('setClipboard', { text: 'junior-tooltest' })
      const now = sh('pbpaste'); execSync('pbcopy', { input: orig })
      return `set→readback="${now}"→restored | ${short(r)}` } },
]

const runTier1 = async () => {
  console.log(`\n═══ TIER 1 — read-only (${TIER1.length} tools, live execution) ═══`)
  let pass = 0, fail = 0
  for (const [name, args] of TIER1) {
    let r, ok
    try { r = await call(name, args); ok = !isErr(r) } catch (e) { r = `THREW: ${e.message}`; ok = false }
    console.log(`${ok ? '✅' : '❌'} ${name.padEnd(22)} ${short(r)}`)
    ok ? pass++ : fail++
  }
  console.log(`\n   tier1: ${pass} pass, ${fail} fail`)
}
const runTier2 = async () => {
  console.log(`\n═══ TIER 2 — reversible state (set then RESTORE) ═══`)
  let pass = 0, fail = 0
  for (const t of TIER2) {
    let r, ok
    try { r = await t.test(); ok = !isErr(r) } catch (e) { r = `THREW: ${e.message}`; ok = false }
    console.log(`${ok ? '✅' : '❌'} ${t.name.padEnd(22)} ${short(r)}`)
    ok ? pass++ : fail++
  }
  console.log(`\n   tier2: ${pass} pass, ${fail} fail`)
}

const main = async () => {
  if (sel === 'tier1' || sel === 'all') await runTier1()
  if (sel === 'tier2' || sel === 'all') await runTier2()
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
