#!/usr/bin/env node
// DEEP routing sweep — typos, misspellings, and romanization variants in EN/HI/PA, fired at the
// same normalize→resolve chain agentLoop uses. Complements route_sweep.mjs (clean phrasings).
import { resolveWifi } from '../src/features/wifi/wifiDispatch.js'
import { resolveBluetooth } from '../src/features/bluetooth/btDispatch.js'
import { resolveMedia } from '../src/features/media/mediaDispatch.js'
import { resolveSystem } from '../src/features/system/systemDispatch.js'
import { resolveEmail } from '../src/features/email/emailDispatch.js'
import { resolveReminders } from '../src/features/reminders/reminderDispatch.js'
import { normalizeMsg } from '../src/features/normalizeMsg.js'

const resolveDirect = (m) => {
  const n = normalizeMsg(m)
  return resolveWifi(n) || resolveBluetooth(n) || resolveMedia(n) || resolveSystem(n) || resolveEmail(n) || resolveReminders(n) || null
}

// [label, expectedTool, [variants...]] — every variant must resolve to expectedTool.
const M = [
  ['battery-typos', 'getBatteryStatus', [
    'whats my battry', 'bettery kitni hai', 'battary kinni hai', 'batttery status', 'battery ktni hai',
  ]],
  ['volume-typos', 'setVolume', [
    'turn up the volum', 'volumne badha do', 'volume bdha do', 'awaaz vadhaa do', 'volume 50 krdo',
  ]],
  ['bluetooth-typos', 'toggleBluetooth', [
    'turn on blutooth', 'bluetooh on kro', 'bluethooth chalu kar', 'blootooth on karo',
  ]],
  ['screenshot-typos', 'takeScreenshot', [
    'take a screenshoot', 'screnshot le lo', 'screenshoot lai le', 'sceenshot lelo',
  ]],
  ['wifi-typos', 'toggleWifi', [
    'turn off wify', 'wifii bnd karo', 'wiffi band kar de', 'wifi bnd krdo',
  ]],
  ['music-pause-typos', 'controlMusic', [
    'pasue the music', 'gana rok do', 'ganna rok de', 'gaana rokk do',
  ]],
  ['music-next-typos', 'controlMusic', [
    'nxt song', 'agle gana', 'agla ganna laa',
  ]],
  ['wifi-connect-bare', 'switchWifiNetwork', [
    'connect to JioFiber', 'JioFiber se connect karo', 'JioFiber naal connect kar', 'conect to JioFiber',
  ]],
  ['bt-connect-guard', 'connectBluetoothDevice', [
    'connect my airpods', 'conect my airpods', 'airpods connect kro',
  ]],
  ['reminder-typos', 'createReminder', [
    'remnd me to call mom at 6pm', 'set a remindr for 9am to take medicine', 'mujhe 6 baje mummy ko call karne ki yad dilana',
  ]],
  ['brightness-typos', 'setBrightness', [
    'set brightnes to 30', 'britness kam karo',
  ]],
  ['processes-typos', 'getProcessInfo', [
    'whats using the most ram', 'sabse jyada ram kaun le raha hai', 'sab to vadh ram kaun lai reha',
  ]],
]

let pass = 0, fail = 0
const failures = []
for (const [label, want, variants] of M) {
  console.log(`\n▌ ${label}  (want: ${want})`)
  for (const v of variants) {
    const r = resolveDirect(v)
    const got = r?.tool || '(LLM)'
    const ok = got === want
    if (ok) pass++
    else { fail++; failures.push({ label, v, want, got }) }
    console.log(`   ${ok ? '✅' : '❌'} "${v}"  →  ${got}`)
  }
}
console.log(`\n══════ ${pass} pass / ${fail} fail ══════`)
for (const f of failures) console.log(`   [${f.label}] "${f.v}" want ${f.want}, got ${f.got}`)
process.exit(fail ? 1 : 0)
