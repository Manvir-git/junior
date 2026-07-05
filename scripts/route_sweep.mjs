#!/usr/bin/env node
// Routing sweep — fire a multilingual command matrix (English / Hindi / Punjabi) at the REGEX
// BYPASS layer (resolvers) + the intent classifier, with NO execution. Shows, per command:
//   • which tool the direct-dispatch resolver picked (the fast 0-LLM path) — or "—" if it fell through
//   • the classified intent (so even non-resolver tools show where they'd route)
// Purpose: see what works reliably vs what needs regex expansion, especially in Hindi/Punjabi.
import { resolveWifi } from '../src/features/wifi/wifiDispatch.js'
import { resolveBluetooth } from '../src/features/bluetooth/btDispatch.js'
import { resolveMedia } from '../src/features/media/mediaDispatch.js'
import { resolveSystem } from '../src/features/system/systemDispatch.js'
import { resolveEmail } from '../src/features/email/emailDispatch.js'
import { resolveReminders } from '../src/features/reminders/reminderDispatch.js'
import { classifyIntent } from '../src/intentClassifier.js'

const resolveDirect = (m) =>
  resolveWifi(m) || resolveBluetooth(m) || resolveMedia(m) || resolveSystem(m) || resolveEmail(m) || resolveReminders(m) || null

// Each row: [category, expectedTool, { en, hi, pa }]. expectedTool = what the regex SHOULD resolve to
// (null = expected to route via LLM/intent, not a direct-dispatch tool).
const M = [
  ['battery', 'getBatteryStatus', { en: "what's my battery", hi: 'battery kitni hai', pa: 'battery kinni hai' }],
  ['volume-up', 'setVolume', { en: 'turn up the volume', hi: 'volume badha do', pa: 'awaaz vadha do' }],
  ['volume-set', 'setVolume', { en: 'set volume to 50', hi: 'volume 50 kar do', pa: 'awaaz 50 kar do' }],
  ['brightness', 'setBrightness', { en: 'set brightness to 30', hi: 'brightness kam karo', pa: 'roshni ghata do' }],
  ['dark-mode', 'setDarkMode', { en: 'turn on dark mode', hi: 'dark mode on karo', pa: 'dark mode chalu karo' }],
  ['dnd', 'setDoNotDisturb', { en: 'turn on do not disturb', hi: 'disturb mat karo', pa: 'pareshan na karo' }],
  ['disk', 'getDiskSpace', { en: 'how much disk space is free', hi: 'kitni storage bachi hai', pa: 'kinni storage bachi hai' }],
  ['lock', 'lockScreen', { en: 'lock my screen', hi: 'screen lock karo', pa: 'screen lock kar de' }],
  ['screenshot', 'takeScreenshot', { en: 'take a screenshot', hi: 'screenshot le lo', pa: 'screenshot lai le' }],
  ['processes', 'getProcessInfo', { en: "what's using the most ram", hi: 'sabse zyada ram kaun le raha hai', pa: 'sabto vadh ram kaun lai reha' }],
  ['running-apps', 'getRunningApps', { en: 'what apps are open', hi: 'kaun se apps khule hain', pa: 'kehde app khulle ne' }],
  ['clipboard', 'getClipboard', { en: "what's in my clipboard", hi: 'clipboard mein kya hai', pa: 'clipboard ch ki hai' }],

  ['play-song', 'playMusic', { en: 'play Levels by Karan Aujla', hi: 'Karan Aujla ka Levels chalao', pa: 'Karan Aujla da Levels la do' }],
  ['pause', 'controlMusic', { en: 'pause the music', hi: 'gaana rok do', pa: 'gaana rok de' }],
  ['next', 'controlMusic', { en: 'next song', hi: 'agla gaana', pa: 'agla gaana laa' }],
  ['previous', 'controlMusic', { en: 'previous song', hi: 'pichla gaana', pa: 'pichla gaana laa' }],
  ['mood', 'createSmartPlaylist', { en: 'play something chill', hi: 'kuch relaxing chalao', pa: 'kuch sohna jeha la do' }],

  ['wifi-current', 'getWifiNetwork', { en: 'what wifi am I on', hi: 'kaunse wifi pe hun', pa: 'kehde wifi te aan' }],
  ['wifi-off', 'toggleWifi', { en: 'turn off wifi', hi: 'wifi band karo', pa: 'wifi band kar de' }],
  ['wifi-connect', 'switchWifiNetwork', { en: 'connect to JioFiber', hi: 'JioFiber se connect karo', pa: 'JioFiber naal connect kar' }],

  ['bt-on', 'toggleBluetooth', { en: 'turn on bluetooth', hi: 'bluetooth on karo', pa: 'bluetooth chalu kar' }],
  ['bt-connect', 'connectBluetoothDevice', { en: 'connect my airpods', hi: 'airpods connect karo', pa: 'airpods connect kar' }],

  ['reminder', 'createReminder', { en: 'remind me to call mom at 6pm', hi: 'mujhe 6 baje mummy ko call karne ki yaad dilana', pa: '6 vaje mummy nu call karan di yaad dila de' }],
  ['reminder2', 'createReminder', { en: 'set a reminder for 9am to take medicine', hi: 'kal 9 baje dawai ki yaad dilana', pa: 'kal 9 vaje dawai di yaad dila de' }],

  ['email-today', null, { en: 'any emails today', hi: 'aaj koi email aaya', pa: 'aj koi email aaya' }],
  ['email-latest', null, { en: 'latest email from karam', hi: 'karam ka latest email', pa: 'karam da latest email' }],

  // LLM-routed (no resolver) — we check the intent classification instead.
  ['calendar', null, { en: "what's on my calendar today", hi: 'aaj calendar mein kya hai', pa: 'aj calendar ch ki hai' }],
  ['weather', null, { en: "what's the weather", hi: 'mausam kaisa hai', pa: 'mausam kiven hai' }],
  ['memory', null, { en: 'what is my name', hi: 'mera naam kya hai', pa: 'mera naam ki hai' }],
  ['file', null, { en: 'find my resume pdf', hi: 'mera resume dhundo', pa: 'mera resume labh de' }],
]

const LANGS = ['en', 'hi', 'pa']

const run = async () => {
  console.log('\n══════ ROUTING SWEEP (regex bypass + intent) ══════')
  console.log('legend: ✅ resolved to expected tool · 🟡 resolved to OTHER tool · ⬜ no bypass (→LLM) · ❌ expected bypass but none\n')
  const gaps = []
  for (const [cat, expect, cmds] of M) {
    console.log(`▌ ${cat}${expect ? `  (want: ${expect})` : '  (→ intent)'}`)
    for (const lang of LANGS) {
      const cmd = cmds[lang]
      const d = resolveDirect(cmd)
      const tool = d?.tool || null
      let intent = ''
      try { const c = await classifyIntent(cmd); intent = `${c.intent}/${c.tier}` } catch { intent = '?' }
      let mark
      if (expect) {
        if (tool === expect) mark = '✅'
        else if (tool) { mark = '🟡'; gaps.push({ cat, lang, cmd, got: tool, want: expect }) }
        else { mark = '❌'; gaps.push({ cat, lang, cmd, got: '(LLM)', want: expect }) }
      } else {
        mark = tool ? '🟡' : '⬜'
      }
      console.log(`   ${mark} ${lang}  "${cmd}"  →  ${tool || intent}`)
    }
  }
  if (gaps.length) {
    console.log(`\n══════ ${gaps.length} REGEX GAPS (expected bypass, got something else) ══════`)
    for (const g of gaps) console.log(`   [${g.cat}/${g.lang}] want ${g.want}, got ${g.got}  ←  "${g.cmd}"`)
  } else console.log('\n✅ no regex gaps')
}
run().catch(e => { console.error(e); process.exit(1) })
