// macApps.js — open REAL Mac apps (browsers) for the phone's "Browser" mode.
//
// Manvir wanted the Browser tab to ASK which browser (with a "default browser" option) and then SHOW
// that real browser's screen, driven from the phone — not a hidden headless browser that renders
// blank. So this launches a real browser app and brings it to front; the screen-share stream then
// mirrors it and every phone tap is a real click, exactly like My Screen. ("literally do anything.")

import { execFile, execFileSync } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const sh = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 8000 }, (e) => res(!e)))

// Known browsers: app name (for `open -a` + /Applications lookup) + LaunchServices bundle id (to spot
// the system default). Living list — add a name here and it's picked up automatically if installed.
const BROWSERS = [
  { name: 'Safari',         bundle: 'com.apple.safari' },
  { name: 'Google Chrome',  bundle: 'com.google.chrome' },
  { name: 'Brave Browser',  bundle: 'com.brave.browser' },
  { name: 'Microsoft Edge', bundle: 'com.microsoft.edgemac' },
  { name: 'Firefox',        bundle: 'org.mozilla.firefox' },
  { name: 'Arc',            bundle: 'company.thebrowser.browser' },
  { name: 'Opera',          bundle: 'com.operasoftware.opera' },
  { name: 'Vivaldi',        bundle: 'com.vivaldi.vivaldi' },
  { name: 'Chromium',       bundle: 'org.chromium.chromium' },
]

function appInstalled(name) {
  return existsSync(`/Applications/${name}.app`) || existsSync(join(homedir(), 'Applications', `${name}.app`))
}

// The system default browser — read from LaunchServices via plutil→JSON (robust against the plist's
// nested dicts). macOS OMITS an https handler entry when the default is Safari, so "no https handler"
// means Safari. If the whole read fails we just don't mark a default (the "Default" button still works).
function defaultBrowserName() {
  try {
    const plist = join(homedir(), 'Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist')
    const json = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8', timeout: 4000 }))
    const h = (json.LSHandlers || []).find(x => x.LSHandlerURLScheme === 'https')
    const id = (h?.LSHandlerRoleAll || '').toLowerCase()
    if (!id) return 'Safari'                                            // no https handler ⇒ Safari is default
    const hit = BROWSERS.find(b => b.bundle === id)
    return hit ? hit.name : null
  } catch { return null }
}

export function listBrowsers() {
  const def = defaultBrowserName()
  const browsers = BROWSERS.filter(b => appInstalled(b.name)).map(b => ({ name: b.name, isDefault: b.name === def }))
  return { ok: true, browsers, default: def }
}

// Open a browser (named, or the system default) — optionally straight to a URL — and raise it to front.
export async function openBrowser({ app = null, url = null, useDefault = false } = {}) {
  let u = (url || '').trim()
  if (u && !/^https?:\/\//i.test(u) && !/^about:|^chrome:|^file:/i.test(u)) u = 'https://' + u
  let ok = false, opened = app
  if (useDefault) {
    if (u) ok = await sh('open', [u])                                  // system default browser → url
    else { const d = defaultBrowserName() || 'Safari'; ok = await sh('open', ['-a', d]); opened = d }
  } else if (app) {
    ok = u ? await sh('open', ['-a', app, u]) : await sh('open', ['-a', app])
  } else {
    return { ok: false, error: 'no browser specified' }
  }
  return { ok, app: opened || 'default', url: u || null }
}
