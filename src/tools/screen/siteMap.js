// KNOWN DESTINATIONS — where a site's section maps to a STABLE url, jump straight there instead of
// hunting the UI. This is the reliability AND latency fix at once (Manvir: 30s of transcribe→think→hunt
// "breaks the fun"): a direct nav is ~instant and 100% reliable — no exploration, no false-claim risk,
// no gemma. The reasoned leaf stays the fallback for sections that AREN'T a plain url (in-place panels
// like IG notifications/search) or sites not listed here.
import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const HANDLES = () => join(homedir(), '.junior', 'site_handles.json')
const loadHandles = () => { try { return JSON.parse(fs.readFileSync(HANDLES(), 'utf8')) } catch { return {} } }
const hostKey = (h) => String(h || '').replace(/^www\./, '').toLowerCase()
// The user's OWN handle per site — what makes "my profile" a dead-on direct nav to /<handle>/ instead of
// guessing which of dozens of avatars is his. Learned once (told, or read off the logged-in page).
export function getHandle(host) { return loadHandles()[hostKey(host)] || null }
export function setHandle(host, handle) {
  const h = loadHandles(); h[hostKey(host)] = String(handle).replace(/^@/, '').trim()
  try { fs.mkdirSync(join(homedir(), '.junior'), { recursive: true }); fs.writeFileSync(HANDLES(), JSON.stringify(h, null, 2)) } catch {}
  return h[hostKey(host)]
}

// null = the section is an in-place PANEL (no url) → reasoned leaf. {handle} = the user's own page.
const SECTION_URLS = {
  'instagram.com': { explore: '/explore/', reels: '/reels/', messages: '/direct/inbox/', direct: '/direct/inbox/', inbox: '/direct/inbox/', 'my profile': '/{handle}/', 'your profile': '/{handle}/', profile: '/{handle}/', saved: '/{handle}/saved/', home: '/', notifications: null, search: null },
  'x.com': { home: '/home', explore: '/explore', notifications: '/notifications', messages: '/messages', 'my profile': '/{handle}', profile: '/{handle}', bookmarks: '/i/bookmarks' },
  'twitter.com': { home: '/home', explore: '/explore', notifications: '/notifications', messages: '/messages', profile: '/{handle}' },
  'reddit.com': { popular: '/r/popular/', home: '/', 'my profile': '/user/{handle}/', profile: '/user/{handle}/', saved: '/user/{handle}/saved/' },
  'github.com': { notifications: '/notifications', 'my profile': '/{handle}', profile: '/{handle}', explore: '/explore' },
  'youtube.com': { subscriptions: '/feed/subscriptions', history: '/feed/history', 'watch later': '/playlist?list=WL', library: '/feed/you', trending: '/feed/trending' },
  'linkedin.com': { 'my network': '/mynetwork/', jobs: '/jobs/', messages: '/messaging/', notifications: '/notifications/' },
}

// Resolve a section to a direct url. Returns the full url, or {needHandle} when the section is the user's
// own page and we don't know his handle yet, or null when there's no known direct url (→ reasoned leaf).
export function directSectionUrl(host, section, origin) {
  const h = hostKey(host)
  const map = SECTION_URLS[h]; if (!map) return null
  const key = String(section || '').toLowerCase().trim()
  const path = map[key] ?? map[key.replace(/^(my|your|the)\s+/, '')]   // "my explore" → "explore"
  if (path == null) return null
  if (path.includes('{handle}')) {
    const handle = getHandle(h)
    if (!handle) return { needHandle: true, host: h }
    return String(origin).replace(/\/$/, '') + path.replace('{handle}', handle)
  }
  return String(origin).replace(/\/$/, '') + path
}
export function hasSiteMap(host) { return !!SECTION_URLS[hostKey(host)] }
