import { execSync, execFileSync } from 'child_process'
import { writeFileSync, readFileSync } from 'fs'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { homedir } from 'os'
import { join } from 'path'
import { run } from '../../utils/osascript.js'

const APP_ALIASES = {
  'chrome': 'Google Chrome',
  'google chrome': 'Google Chrome',
  'firefox': 'Firefox',
  'safari': 'Safari',
  'vscode': 'Visual Studio Code',
  'vs code': 'Visual Studio Code',
  'code': 'Visual Studio Code',
  'terminal': 'Terminal',
  'iterm': 'iTerm2',
  'iterm2': 'iTerm2',
  'slack': 'Slack',
  'spotify': 'Spotify',
  'finder': 'Finder',
  'messages': 'Messages',
  'imessage': 'Messages',
  'mail': 'Mail',
  'notes': 'Notes',
  'calendar': 'Calendar',
  'calculator': 'Calculator',
  'whatsapp': 'WhatsApp',
  'telegram': 'Telegram',
  'xcode': 'Xcode',
  'postman': 'Postman',
  'figma': 'Figma',
  'notion': 'Notion',
  'discord': 'Discord',
}

async function openApp({ appName, name, app }) {
  appName = appName ?? name ?? app   // planner palette says openApp{name} — accept all shapes
  if (!appName) return '❌ Which app should I open?'
  // a full PATH handed to openApp is really an open-file ask — route it to openURL
  if (String(appName).startsWith('/') || String(appName).startsWith('~')) return openURL({ url: String(appName) })
  const resolved = APP_ALIASES[String(appName).toLowerCase()] || appName
  run(`tell application "${resolved.replace(/"/g, '\\"')}" to activate`)
  return `✅ Opened ${resolved}`
}

async function openURL({ url, path: pathArg, file, browser = null }) {
  url = url ?? pathArg ?? file   // the model names the arg url/path/file interchangeably
  // SECURITY: `url` is model-derived (and can come from web/email content). Everything goes through
  // execFileSync's args array — never a shell — so `$(...)`/backticks/;| are inert data.
  let u = String(url || '').trim()
  // Allow http(s) web links AND a LOCAL file the user asked to open in the browser (e.g. an HTML
  // Junior just created via writeFile). A local path is resolved to a file:// URL, confined to $HOME.
  const isWeb = /^https?:\/\//i.test(u)
  const isFile = /^file:\/\//i.test(u) || u.startsWith('/') || u.startsWith('~')
  if (!isWeb && !isFile) return 'I can only open http(s) web links or a local file you created.'
  if (isFile) {
    const home = process.env.HOME || ''
    let p = u.replace(/^file:\/\//, '').replace(/^~/, home)
    p = path.resolve(p)
    if (home && p !== home && !p.startsWith(home + path.sep)) return 'I can only open files inside your home folder.'
    if (!fs.existsSync(p)) return `That file doesn't exist: ${p}`
    u = 'file://' + p
  }
  // Browser-eyes only make sense for things a BROWSER shows (web pages, html). A pdf/docx opens in
  // Preview/Pages — probing Safari/Chrome for it just spammed "-1719 can't get document" errors.
  const browserish = isWeb || /\.(html?|svg)(\?|#|$)/i.test(u)
  if (browser) {
    const b = browser.toLowerCase()
    const appName = APP_ALIASES[b] || (b.includes('chrome') ? 'Google Chrome' : b.includes('firefox') ? 'Firefox' : 'Safari')
    execFileSync('open', ['-a', appName, u])
    return browserish ? await eyesConfirmOpen(u, isWeb, appName) : `Opened ${u.replace('file://', '').split('/').pop()} in ${appName}.`
  }
  execFileSync('open', [u])
  if (!browserish) return `Opened ${u.replace('file://', '').split('/').pop()} in its default app.`
  return await eyesConfirmOpen(u, isWeb, null)
}

// EYES INSIDE THE PRIMITIVE — every caller (planner, normal loop, gates) inherits perceive→verify→fix.
// `open` exiting 0 only means "asked"; the page can land in a BACKGROUND tab/window (seen live: html
// "opened" while YouTube stayed in front). Read what the screen actually shows; if our page isn't the
// active tab, SELECT the tab that has it (or activate the browser) — then report what's truly visible.
async function eyesConfirmOpen(u, isWeb, appName) {
  const label = isWeb ? u : u.replace('file://', '')
  try {
    const osa = s => execSync(`osascript -e ${JSON.stringify(s)}`, { timeout: 6000, encoding: 'utf8' }).trim()
    const target = decodeURIComponent(u.replace(/^file:\/\//, ''))
    const tail = target.split('/').pop()
    await new Promise(r => setTimeout(r, 700))   // let the browser register the tab
    // Browser-agnostic perception: the default browser may be Safari, not Chrome.
    for (const [app, script] of [
      ['Safari', 'tell application "Safari" to get URL of front document'],
      ['Google Chrome', 'tell application "Google Chrome" to get URL of active tab of front window'],
    ]) {
      let active = ''
      try { active = osa(script) } catch {}
      if (active && (decodeURIComponent(active).includes(tail) || active === u)) {
        try { osa(`tell application "${app}" to activate`) } catch {}
        return `Opened ${label} — verified on screen (${app}).`
      }
    }
    // Not the active tab → find the tab that HAS it and bring it forward (perceive, then fix).
    try {
      const fixed = osa(`tell application "Google Chrome"
        repeat with w in windows
          set i to 0
          repeat with t in tabs of w
            set i to i + 1
            if URL of t contains ${JSON.stringify(tail)} then
              set active tab index of w to i
              set index of w to 1
              activate
              return "fixed"
            end if
          end repeat
        end repeat
        return "notfound"
      end tell`)
      if (fixed === 'fixed') return `Opened ${label} — it was behind another tab, brought it to the front (verified).`
    } catch {}
    if (appName) { try { osa(`tell application ${JSON.stringify(appName)} to activate`) } catch {} }
    return `Opened ${label}`
  } catch { return `Opened ${label}` }
}

async function getBatteryStatus() {
  try {
    const raw = execSync(`pmset -g batt`, { encoding: 'utf8' })
    const match = raw.match(/(\d+)%.*?([A-Za-z ]+);/)
    if (match) return `${match[1]}% — ${match[2].trim()}`
    return raw.trim()
  } catch {
    return 'Could not read battery status'
  }
}

async function getClipboard() {
  try {
    return execSync('pbpaste', { encoding: 'utf8' }).trim() || '(clipboard is empty)'
  } catch {
    return 'Could not read clipboard'
  }
}

async function setClipboard({ text }) {
  execSync(`echo ${JSON.stringify(text)} | pbcopy`)
  const preview = text.length > 60 ? text.slice(0, 60) + '…' : text
  return `✅ Copied to clipboard: "${preview}"`
}

async function getDiskSpace() {
  try {
    // APFS: `/` is the sealed system snapshot — it reports "2% used" no matter how full the
    // disk is. Real usage lives on the Data volume (same Size/Avail, true Used/Capacity).
    const raw = execSync('df -h /System/Volumes/Data 2>/dev/null | tail -1 || df -h / | tail -1', { encoding: 'utf8' }).trim()
    const parts = raw.split(/\s+/)
    return `Disk: ${parts[1]} total, ${parts[3]} free (${parts[4]} used)`
  } catch {
    return 'Could not read disk space'
  }
}

async function getSystemStats() {
  try {
    const disk = await getDiskSpace()
    const totalBytes = parseInt(execSync('sysctl -n hw.memsize', { encoding: 'utf8' }).trim())
    const totalGB = (totalBytes / 1073741824).toFixed(0)
    const vmstat = execSync('vm_stat', { encoding: 'utf8' })
    // Parse actual page size from vm_stat header — 4096 on Intel, 16384 on Apple Silicon
    const pageSizeMatch = vmstat.match(/page size of (\d+) bytes/)
    const page = pageSizeMatch ? parseInt(pageSizeMatch[1]) : 4096
    const get = (key) => {
      const m = vmstat.match(new RegExp(`${key}[^:]*:\\s*(\\d+)`))
      return m ? parseInt(m[1]) : 0
    }
    // Used = active + wired + compressed (matches Activity Monitor "Used Memory")
    const usedPages = get('Pages active') + get('Pages wired down') + get('Pages occupied by compressor')
    const freePages = get('Pages free') + get('Pages inactive') + get('Pages speculative')
    const freeGB  = (freePages * page / 1073741824).toFixed(1)
    const usedGB  = (usedPages * page / 1073741824).toFixed(1)
    const cpu = execSync("top -l 1 -s 0 | awk '/CPU usage/{print $3\" user, \"$5\" sys\"}'", { encoding: 'utf8' }).trim()
    return `${disk}\nRAM: ${usedGB}GB used / ${totalGB}GB total (${freeGB}GB free)\nCPU: ${cpu}`
  } catch (err) {
    return `Could not read system stats: ${err.message}`
  }
}

async function lockScreen() {
  run('tell application "System Events" to keystroke "q" using {command down, control down}')
  return '🔒 Screen locked.'
}

async function takeScreenshot({ sendToTelegram = false, name = null } = {}) {
  const ts = Date.now()
  let label = name
  if (!label) {
    try {
      const app = run(`tell application "System Events" to get name of first application process whose frontmost is true`)
      label = app.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30)
    } catch { label = 'screen' }
  }
  const filePath = `/tmp/junior_${label}_${ts}.png`
  execSync(`screencapture -x "${filePath}"`)
  if (sendToTelegram) return filePath  // caller will sendFileTelegram
  return filePath
}

// ps process names (different from APP_ALIASES which maps to full AppleScript app names)
const PROCESS_NAME_MAP = {
  imessage: 'Messages', facetime: 'FaceTime', appstore: 'App Store',
  vscode: 'Code', 'vs code': 'Code', xcode: 'Xcode',
  chrome: 'Google Chrome', iterm: 'iTerm2', iterm2: 'iTerm2',
}

async function getProcessInfo({ name = null } = {}) {
  try {
    if (name) {
      const resolved = PROCESS_NAME_MAP[name.toLowerCase().replace(/\s+/g, '')] || name
      const safe = resolved.replace(/['"\\]/g, '')
      const raw = execSync(`ps -Ao pid,pcpu,pmem,rss,comm | grep -i "${safe}" | grep -v grep`, { encoding: 'utf8' }).trim()
      if (!raw) return `No process found matching "${resolved}". It is not running.`
      const lines = raw.split('\n').map(line => {
        const parts = line.trim().split(/\s+/)
        const pid = parts[0]
        const cpu = parts[1]
        const mem = parts[2]
        const rss = Math.round(parseInt(parts[3]) / 1024)
        const comm = parts.slice(4).join(' ')
        return `${comm} — PID: ${pid} | CPU: ${cpu}% | RAM: ${rss}MB (${mem}%)`
      })
      return `"${name}" is running:\n${lines.join('\n')}`
    } else {
      // top 35 processes by memory with full path for identification
      const raw = execSync(`ps -Ao pid,pcpu,pmem,rss,comm -m | head -36`, { encoding: 'utf8' }).trim()
      const lines = raw.split('\n').slice(1).map(line => {
        const parts = line.trim().split(/\s+/)
        const pid = parts[0]
        const cpu = parts[1]
        const rss = Math.round(parseInt(parts[3]) / 1024)
        const comm = parts.slice(4).join(' ')
        const name = comm.split('/').pop()
        return `${name} — PID: ${pid} | CPU: ${cpu}% | RAM: ${rss}MB | path: ${comm}`
      })
      return `Top processes by memory:\n${lines.join('\n')}`
    }
  } catch {
    return name ? `No process found matching "${name}". It is not running.` : 'Could not retrieve process info.'
  }
}

async function getRunningApps() {
  try {
    const script = `
      tell application "System Events"
        set appNames to name of every application process whose background only is false
        return appNames
      end tell
    `
    const result = run(script)
    return `Running apps:\n${result}`
  } catch {
    return 'Could not list running apps'
  }
}

const SHELL_BLOCKLIST = [
  /rm\s+-[rRfF]*\s*\//, /rm\s+-[rRfF]{2}/, // rm -rf anything dangerous
  /sudo\s/,             // no privilege escalation
  /mkfs/, /fdisk/, /diskutil\s+erase/, /diskutil\s+format/, // disk wipes
  /dd\s+if=/, /dd\s+of=\/dev\//, // raw disk writes
  /chmod\s+[0-9]*\s+\//, // chmod root
  />\s*\/dev\/[sh]d[a-z]/, // redirect to raw devices
  /shutdown/, /reboot/, /halt/, /poweroff/,
  /launchctl\s+(disable|remove|unload)/, // don't let it remove system services
  /defaults\s+delete\s+com\.apple\.(loginitems|SystemPreferences)/, // don't touch system prefs
  /curl.*\|\s*(?:bash|sh|zsh)/, /wget.*\|\s*(?:bash|sh|zsh)/, // remote code execution
]

async function runShellCommand({ command, timeout = 10 }) {
  if (!command || typeof command !== 'string') return '❌ No command provided.'

  let trimmed = command.trim()
  // MALFORMED-ARG unwrap: gemma's textual tool-calls sometimes arrive as the LITERAL wrapper
  // `{command:echo "x" | rev}` — the whole pseudo-JSON lands in `command` and /bin/sh runs
  // "{command:echo...}: command not found". Strip the wrapper so the real command runs.
  const wrap = trimmed.match(/^\{?\s*["']?command["']?\s*:\s*["']?([\s\S]*?)["']?\s*\}?$/)
  if (wrap && wrap[1] && /\s|\|/.test(wrap[1])) trimmed = wrap[1].trim()

  for (const pattern of SHELL_BLOCKLIST) {
    if (pattern.test(trimmed)) {
      return `❌ Command blocked for safety: matched restricted pattern.\nIf you need this, do it manually in Terminal.`
    }
  }

  try {
    const output = execSync(trimmed, {
      encoding: 'utf8',
      timeout: timeout * 1000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return output || '(command ran, no output)'
  } catch (err) {
    const stderr = err.stderr?.trim() || ''
    const stdout = err.stdout?.trim() || ''
    const msg = stderr || stdout || err.message || 'Unknown error'
    return `❌ Command failed: ${msg}`
  }
}

async function setDarkMode({ enabled }) {
  run(`tell application "System Events" to tell appearance preferences to set dark mode to ${enabled ? 'true' : 'false'}`)
  return `Dark mode ${enabled ? 'on' : 'off'}`
}

async function setBrightness({ level }) {
  const { writeFileSync } = await import('fs')
  const { join } = await import('path')
  const { tmpdir } = await import('os')
  const clamped = Math.min(100, Math.max(0, level))
  const steps = Math.round(clamped / 100 * 16)
  // Build AppleScript: reset to 0 (16 down presses) then step up to target
  const lines = [
    'tell application "System Events"',
    ...Array(16).fill('  key code 145'),   // brightness down to 0
    ...Array(steps).fill('  key code 144'), // brightness up to target
    'end tell',
  ]
  const scriptFile = join(tmpdir(), 'junior_brightness.scpt')
  try {
    writeFileSync(scriptFile, lines.join('\n'))
    execSync(`osascript "${scriptFile}"`, { timeout: 8000 })
    return `Brightness set to ${clamped}%`
  } catch (e) {
    return `❌ Brightness change failed: ${e.message.slice(0, 80)}`
  }
}

async function setDoNotDisturb({ enabled }) {
  const { writeFileSync, existsSync, unlinkSync } = await import('fs')
  const { join } = await import('path')
  const { tmpdir, homedir } = await import('os')
  const { execFileSync } = await import('child_process')

  const shortcutName = enabled ? 'Junior DND On' : 'Junior DND Off'

  // Auto-create shortcuts if missing (one-time setup, silent)
  const existing = execSync('shortcuts list 2>/dev/null', { encoding: 'utf8' })
  if (!existing.includes(shortcutName)) {
    try {
      await _createDNDShortcut(enabled, shortcutName)
    } catch {}
  }

  try {
    execSync(`shortcuts run "${shortcutName}"`, { timeout: 8000 })
    return `Do Not Disturb ${enabled ? 'on' : 'off'}`
  } catch (err) {
    return `❌ DND failed: ${err.message.split('\n')[0]}`
  }
}

async function _createDNDShortcut(enabled, name) {
  const { writeFileSync, unlinkSync } = await import('fs')
  const { join } = await import('path')
  const { tmpdir } = await import('os')
  // Build plist — 'Enabled' + optional AssertionType are the correct macOS params
  const params = enabled ? { Enabled: true, AssertionType: 'Default' } : { Enabled: false }
  const xmlPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>WFWorkflowMinimumClientVersion</key><integer>900</integer>
  <key>WFWorkflowClientVersion</key><string>1174.14</string>
  <key>WFWorkflowHasShortcutInputVariables</key><false/>
  <key>WFWorkflowIcon</key><dict>
    <key>WFWorkflowIconStartColor</key><integer>4287001215</integer>
    <key>WFWorkflowIconGlyphNumber</key><integer>59527</integer>
  </dict>
  <key>WFWorkflowImportQuestions</key><array/>
  <key>WFWorkflowActions</key>
  <array>
    <dict>
      <key>WFWorkflowActionIdentifier</key><string>is.workflow.actions.dnd.set</string>
      <key>WFWorkflowActionParameters</key>
      <dict>
        <key>Enabled</key><${enabled ? 'true' : 'false'}/>
        ${enabled ? '<key>AssertionType</key><string>Default</string>' : ''}
      </dict>
    </dict>
  </array>
  <key>WFWorkflowTypes</key><array/>
  <key>WFWorkflowOutputContentItemClasses</key><array/>
</dict>
</plist>`
  const tmpXml = join(tmpdir(), `junior_dnd_${Date.now()}.shortcut`)
  const signed = join(tmpdir(), `junior_dnd_signed_${Date.now()}.shortcut`)
  writeFileSync(tmpXml, xmlPlist, 'utf8')
  try {
    execSync(`shortcuts sign -i "${tmpXml}" -o "${signed}"`, { timeout: 5000 })
    // Open for import and auto-accept dialog via Return key
    execSync(`open "${signed}"`, { timeout: 3000 })
    await new Promise(r => setTimeout(r, 1500))
    execSync(`osascript -e 'tell application "Shortcuts" to activate' -e 'delay 0.3' -e 'tell application "System Events" to tell process "Shortcuts" to key code 36'`, { timeout: 4000 })
    await new Promise(r => setTimeout(r, 1000))
  } finally {
    try { unlinkSync(tmpXml) } catch {}
    try { unlinkSync(signed) } catch {}
  }
}

function getMacActivity({ hours = 4 } = {}) {
  const actFile  = join(homedir(), '.junior', 'mac_activity.json')
  const axFile   = join(homedir(), '.junior', 'focus_events.jsonl')
  const cutoff   = Date.now() - hours * 3600 * 1000

  let sessions = []
  try { sessions = JSON.parse(readFileSync(actFile, 'utf8')) } catch {}
  const recent = sessions.filter(s => new Date(s.start).getTime() >= cutoff)

  // Aggregate by app
  const byApp = {}
  for (const s of recent) {
    const app = s.app || 'Unknown'
    if (!byApp[app]) byApp[app] = { app, total_sec: 0, titles: new Set(), urls: new Set() }
    byApp[app].total_sec += s.duration_sec || 0
    if (s.title) byApp[app].titles.add(s.title.slice(0, 60))
    if (s.url)   byApp[app].urls.add(s.url.replace(/^https?:\/\//, '').split('/')[0])
    if (s.media_title) byApp[app].titles.add(`🎬 ${s.media_title}`)
  }

  const summary = Object.values(byApp)
    .sort((a, b) => b.total_sec - a.total_sec)
    .map(a => ({
      app: a.app,
      minutes: Math.round(a.total_sec / 60),
      titles: [...a.titles].slice(0, 3),
      domains: [...a.urls].slice(0, 3),
    }))

  // Recent focus events (last 10)
  let focusEvents = []
  try {
    const lines = readFileSync(axFile, 'utf8').trim().split('\n').filter(Boolean)
    focusEvents = lines.slice(-10).map(l => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch {}

  if (summary.length === 0 && focusEvents.length === 0) {
    return `No Mac activity recorded in the last ${hours} hours.`
  }

  const parts = []
  if (summary.length) {
    parts.push(`Mac activity (last ${hours}h):`)
    for (const a of summary) {
      const info = [
        a.minutes > 0 ? `${a.minutes}min` : null,
        a.titles.length ? a.titles.join(', ') : null,
        a.domains.length ? a.domains.join(', ') : null,
      ].filter(Boolean).join(' | ')
      parts.push(`  ${a.app}: ${info}`)
    }
  }
  if (focusEvents.length) {
    parts.push(`\nRecent focus:`)
    for (const e of focusEvents.slice(-5)) {
      const detail = e.document || e.focused_desc || e.url || e.window_title || ''
      parts.push(`  ${e.app}${detail ? ': ' + detail.slice(0, 80) : ''}`)
    }
  }
  return parts.join('\n')
}

async function getCurrentDateTime() {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
  const days   = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December']
  const h = ist.getUTCHours(), m = ist.getUTCMinutes()
  const h12 = h % 12 || 12
  const mStr = m < 10 ? `0${m}` : String(m)
  const period = h < 6 ? 'at night' : h < 12 ? 'in the morning' : h < 17 ? 'in the afternoon' : h < 21 ? 'in the evening' : 'at night'
  const timeStr = m === 0 ? `${h12} o'clock` : `${h12}:${mStr}`
  return `It's ${timeStr} ${period} — ${days[ist.getUTCDay()]}, ${ist.getUTCDate()} ${months[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`
}

async function goingOutCheck() {
  const items = []

  // Mac battery
  try {
    const raw = execSync('pmset -g batt', { encoding: 'utf8', timeout: 3000 })
    const pct = parseInt(raw.match(/(\d+)%/)?.[1] ?? '100')
    const charging = raw.includes('AC Power') || /\bcharging\b/.test(raw)
    const timeLeft = raw.match(/(\d+:\d+) remaining/)
    if (charging) {
      items.push(`Mac: ${pct}% (charging)`)
    } else if (pct < 30) {
      items.push(`Mac: ${pct}% — LOW, charge before leaving${timeLeft ? ` (~${timeLeft[1]} left)` : ''}`)
    } else {
      items.push(`Mac: ${pct}%${timeLeft ? ` (~${timeLeft[1]} remaining)` : ''}`)
    }
  } catch { items.push('Mac battery: unknown') }

  // iPhone battery from last proactive hook state (written when iPhone pings)
  try {
    const hookState = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.junior', 'proactive_hooks_state.json'), 'utf8'))
    if (hookState?.lastIphonePct != null) {
      const p = hookState.lastIphonePct
      if (p < 30) items.push(`iPhone: ${p}% — LOW, charge before leaving`)
      else items.push(`iPhone: ${p}%`)
    }
  } catch {}

  // AirPods / Watch via ioreg
  try {
    const ioOut = execSync('ioreg -r -c AppleDeviceManagementHIDEventService -k BatteryPercent 2>/dev/null',
      { encoding: 'utf8', shell: true, timeout: 5000 })
    const blocks = ioOut.split('+-o ')
    for (const block of blocks) {
      const pctM = block.match(/"BatteryPercent"\s*=\s*(\d+)/)
      const nameM = block.match(/"Product"\s*=\s*"([^"]+)"/) || block.match(/"Name"\s*=\s*"([^"]+)"/)
      if (pctM && nameM) {
        const p = parseInt(pctM[1])
        const n = nameM[1]
        const note = p < 15 ? ' — LOW' : ''
        items.push(`${n}: ${p}%${note}`)
      }
    }
  } catch {}

  // Weather
  try {
    const WEATHER_CACHE = path.join(os.homedir(), '.junior', 'weather_cache.json')
    const w = JSON.parse(fs.readFileSync(WEATHER_CACHE, 'utf8'))
    const age = Date.now() - new Date(w.fetchedAt).getTime()
    if (age < 2 * 3600000) {
      items.push(`Weather: ${w.temp_C}°C, ${w.weatherDesc}${w.uvIndex > 6 ? ` — UV ${w.uvIndex} (high, take sunscreen)` : ''}`)
    }
  } catch {}

  // Calendar events in next 4 hours
  try {
    const script = `tell application "Calendar"
  set cutoff to (current date) + 14400
  set result to {}
  repeat with c in calendars
    set evs to events of c whose start date >= (current date) and start date <= cutoff
    repeat with e in evs
      set result to result & {(summary of e) & " at " & (time string of (start date of e))}
    end repeat
  end repeat
  return result
end tell`
    const out = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`,
      { encoding: 'utf8', timeout: 8000, stdio: 'pipe' }).trim()
    if (out) items.push(`Upcoming: ${out}`)
  } catch {}

  // WiFi status — will they lose connection?
  try {
    const iface = execSync(`/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'`,
      { encoding: 'utf8', shell: true }).trim() || 'en0'
    const wifi = execSync(`/usr/sbin/networksetup -getairportnetwork ${iface}`, { encoding: 'utf8' }).trim()
    const ssid = wifi.replace(/^Current AirPort Network:\s*/i, '').trim()
    if (!ssid.toLowerCase().includes('not associated')) {
      items.push(`Connected to: ${ssid} (will disconnect when you leave)`)
    }
  } catch {}

  if (!items.length) return 'Everything looks ready — you\'re good to go.'
  return items.join('\n')
}

export { getBatteryStatus, getClipboard, setClipboard, getDiskSpace, getSystemStats, lockScreen, takeScreenshot, getProcessInfo, getRunningApps, openApp, openURL, runShellCommand, setDarkMode, setBrightness, setDoNotDisturb, getMacActivity, getCurrentDateTime, goingOutCheck }
