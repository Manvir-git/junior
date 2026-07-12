// Mac actions — Junior acting ON the Mac, not just observing it (Manvir 2026-07-12: "use junior
// to start acting on my mac too — auto + manual commands").
//
// Manual: "open xcode", "open finder", "open youtube on mac" (apps here; sites via the existing
// open-site gate). Auto: when a research/purchase brief lands while Manvir is ACTIVE at the Mac,
// the pick opens in his browser — show, don't just tell. All actions are non-destructive opens.

import { execFile } from 'child_process'

// Known apps by spoken name → real app name. Generic names still try `open -a` as-said.
const APPS = {
  'xcode': 'Xcode', 'vscode': 'Visual Studio Code', 'vs code': 'Visual Studio Code', 'code': 'Visual Studio Code',
  'safari': 'Safari', 'chrome': 'Google Chrome', 'finder': 'Finder', 'terminal': 'Terminal',
  'notes': 'Notes', 'music': 'Music', 'photos': 'Photos', 'calendar': 'Calendar', 'mail': 'Mail',
  'messages': 'Messages', 'facetime': 'FaceTime', 'whatsapp': 'WhatsApp', 'slack': 'Slack',
  'settings': 'System Settings', 'system settings': 'System Settings', 'activity monitor': 'Activity Monitor',
  'calculator': 'Calculator', 'preview': 'Preview', 'reminders': 'Reminders',
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10000 }, (err) => resolve(!err))
  })
}

// Open a macOS app by spoken name. Returns the resolved app name, or null if it failed.
export async function openApp(spoken) {
  const key = String(spoken || '').toLowerCase().trim()
  const name = APPS[key] || (key.length > 1 ? key.replace(/\b\w/g, c => c.toUpperCase()) : null)
  if (!name) return null
  return (await run('open', ['-a', name])) ? name : null
}

export async function openUrl(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) return false
  return run('open', [url])
}

export function knownApp(spoken) {
  return !!APPS[String(spoken || '').toLowerCase().trim()]
}

// AUTO-SHOW: open a URL on the Mac only when Manvir is actually THERE (recent input), so an
// empty room never gets random browser tabs. Returns true when it opened.
export async function autoShowIfAtMac(url) {
  try {
    const { activeDevice } = await import('../observer/presence.js')
    if (activeDevice({ phoneForeground: false, preferDevice: 'mac' }) !== 'mac') return false
  } catch { return false }
  return openUrl(url)
}
