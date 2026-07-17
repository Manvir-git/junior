// LEARN-BY-WATCHING — recorder + route store. "Junior, watch me do it once."
// Spawns mac_control's `watch` event-tap, collects the user's real clicks/typing, enriches each web
// action with the live Chrome URL, and saves a DETERMINISTIC route: an ordered list of steps, each
// identified by WHAT it is (role + label), never by pixels — so replay re-grounds it through the eyes
// and survives UI change (Manvir: "our model can tell where the buttons are"). Secrets are never
// recorded (the swift side emits <SECRET>; the value comes from the vault at replay).
import { spawn, execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import fs from 'fs'

const pexec = promisify(execFile)
const BIN = () => join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
const ROUTES = () => join(process.cwd(), 'src', 'tools', 'screen', 'routes')

const chromeUrl = async () => {
  try { const { stdout } = await pexec('osascript', ['-e', 'tell application "Google Chrome" to get URL of active tab of front window'], { timeout: 6000 }); return String(stdout).trim() } catch { return '' }
}
export const hostOf = (u) => (String(u || '').match(/^https?:\/\/([^/]+)/) || [, ''])[1].replace(/^www\./, '')
const slug = (s) => String(s || 'route').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)

// Start recording. Returns a handle; call .stop() to finish → { steps, startUrl }.
export function startRecording({ app = 'Google Chrome', onStep = () => {} } = {}) {
  const proc = spawn(BIN(), ['watch'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const raw = []
  let buf = ''
  let startUrl = ''
  chromeUrl().then(u => { startUrl = startUrl || u })

  // ENUMERATE SNAPSHOT POLLER — a recent (≤~600ms old) picture of the page's elements. Article-body
  // links hit-test to the bare AXWebArea inside the tap callback, and a full enumerate there stalls the
  // tap; so we enrich such clicks OUT-of-callback by matching the click's coords to this pre-click
  // snapshot (which HAS the real link with label + path). Snapshot is fresh, so it predates navigation.
  let snapshot = []
  let polling = false
  const poll = setInterval(async () => {
    if (polling) return                       // never let enumerates overlap/pile up (slow on big pages)
    polling = true
    try { const { stdout } = await pexec(BIN(), ['enumerate'], { timeout: 6000 }); snapshot = (JSON.parse(stdout.trim().split('\n').pop()).elements || []) } catch {}
    polling = false
  }, 900)
  const nearestInSnapshot = (x, y) => {
    let best = null, bd = 34
    for (const e of snapshot) { if (!e.label || e.label.length <= 1) continue; const d = Math.hypot((e.x || 0) - x, (e.y || 0) - y); if (d < bd) { bd = d; best = e } }
    return best
  }

  proc.stdout.on('data', async (d) => {
    buf += d.toString()
    const lines = buf.split('\n'); buf = lines.pop()
    for (const line of lines) {
      let ev; try { ev = JSON.parse(line) } catch { continue }
      if (ev.kind === 'ready') { onStep({ kind: 'ready' }); continue }
      if (ev.app && app && !ev.app.toLowerCase().includes(app.toLowerCase().replace('google ', ''))) continue
      // Bad-label click (hit-test pierced to a container / the web-area root) → resolve via the recent
      // enumerate snapshot at the click coordinates. This is how article-body link clicks get their real
      // identity without heavy work in the tap callback.
      if (ev.kind === 'click' && (!ev.label || ev.label.length <= 1 || /^AXWebArea$|^AXGroup$|^AXScrollArea$/.test(ev.role || ''))) {
        const alt = nearestInSnapshot(ev.x, ev.y)
        if (alt) { ev.label = alt.label; ev.role = alt.role; ev.path = alt.path; ev.hit = true }
      }
      if (/chrome/i.test(app)) ev.url = await chromeUrl()
      if (!startUrl && ev.url) startUrl = ev.url
      raw.push(ev)
      onStep(ev)
    }
  })

  return {
    proc,
    async stop() {
      clearInterval(poll)
      try { proc.kill('SIGTERM') } catch {}
      await new Promise(r => setTimeout(r, 200))
      const finalUrl = await chromeUrl()   // where we ended up — the route's EXPECTED OUTCOME (endUrl)
      return { steps: distill(raw, finalUrl), startUrl, endUrl: finalUrl }
    },
  }
}

// Turn raw events into clean route steps. Manvir's model: every action gets us there, then FILTER to
// the useful ones. Filters applied in order: misclicks → backtracked excursions → duplicate clicks.
const isMisclick = (e) => e.kind === 'click' && (e.hit === false || (!e.label && (!e.role || /^(AXGroup|AXScrollArea|AXStaticText|AXUnknown|AXImage)$/.test(e.role))))
// BROWSER CHROME — the address bar, tabs, back/forward/reload are NOT page actions; a route only
// captures interactions with the WEB PAGE (navigation is handled by startUrl). Drop these entirely.
const isBrowserChrome = (e) => /^(address and search bar|new tab|reload this page|reload|^back$|^forward$|search or type url|view site information|bookmark this tab|you|extensions|tab list)/i.test(String(e.label || '').trim())

// BACKTRACK FILTER (Manvir: "I did a wrong step then went backwards — Junior should notice and filter").
// Carry the page URL through every event; if the URL RETURNS to an earlier value (after going
// elsewhere), everything done on the abandoned page(s) in between was an excursion the user backed out
// of — drop it. Repeats until no more reversals (handles nested back-tracking).
function filterBacktracks(evs) {   // evs already carry ._url
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < evs.length && !changed; i++) {
      for (let j = i + 2; j < evs.length; j++) {
        const between = evs.slice(i + 1, j).map(e => e._url)
        if (evs[i]._url && evs[i]._url === evs[j]._url && between.some(u => u && u !== evs[i]._url)) {
          // The excursion = events between the two occurrences of the return-URL. Also drop the CLICK
          // that navigated INTO it (its own _url is the source page, so it isn't inside the excursion):
          // that's the last event before the first off-page event, IF it's a click.
          let firstDiff = i + 1
          while (firstDiff < j && evs[firstDiff]._url === evs[i]._url) firstDiff++
          let dropStart = firstDiff
          if (evs[firstDiff - 1] && evs[firstDiff - 1].kind === 'click') dropStart = firstDiff - 1
          evs.splice(dropStart, j - dropStart)   // drop the wrong click + everything on the abandoned page(s)
          changed = true
          break
        }
      }
    }
  }
  return evs
}

// SIBLING-TAB DETOUR (Manvir clicked "Pull requests" then "Issues" — both repo tabs, back-to-back).
// An action's DESTINATION = the page the NEXT event is on. Two CONSECUTIVE clicks whose destinations
// are SIBLING pages (same parent path, different leaf) → the first was a mis-tab; drop it. Any real
// action ON the first page would sit between the two clicks, so legit "go to page, do a thing" is safe.
function filterDetours(events, finalUrl = '') {
  // dest of the LAST event = the URL after recording stopped (else its dest is unknown → the mis-tab
  // looks identical to the good tab). All others: the page the next event is on.
  const destOf = (idx) => idx + 1 < events.length ? (events[idx + 1]._url || events[idx]._url) : (finalUrl || events[idx]._url)
  const parentOf = (u) => { try { const x = new URL(u); const s = x.pathname.split('/').filter(Boolean); s.pop(); return s.length ? x.host + '/' + s.join('/') : '' } catch { return '' } }
  const drop = new Set()
  for (let i = 0; i < events.length - 1; i++) {
    if (events[i].kind !== 'click' || events[i + 1].kind !== 'click') continue
    const d1 = destOf(i), d2 = destOf(i + 1), p1 = parentOf(d1), p2 = parentOf(d2)
    if (p1 && p1 === p2 && d1 !== d2) drop.add(i)   // sibling-tab detour → drop the earlier tab click
  }
  return events.filter((_, i) => !drop.has(i))
}

// Drop double-clicks / impatient re-clicks on the same control within 1.5s.
function dedupeClicks(events) {
  const out = []
  for (const e of events) {
    const p = out[out.length - 1]
    if (e.kind === 'click' && p && p.kind === 'click' && p.label === e.label && p.label && (e.t - p.t) < 1.5) continue
    out.push(e)
  }
  return out
}

const nlabel = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()
export function distill(raw, finalUrl = '') {
  // Annotate every event with the page it happened on (carry the last known URL forward).
  let lastUrl = ''
  let events = raw.map(e => { if (e.url) lastUrl = e.url; return { ...e, _url: e.url || lastUrl } })
  events = events.filter(e => !isMisclick(e))
  events = filterBacktracks(events)          // "went somewhere then came BACK" → drop the excursion
  events = filterDetours(events, finalUrl)   // "clicked a sibling tab then the right one" → drop the mis-tab
  events = dedupeClicks(events)              // double/impatient clicks
  const steps = []
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (e.kind === 'click') {
      const next = events[i + 1]
      // a click on a field then typing → ONE "fill" step. Text = the field's REAL value (AX at flush).
      if (next && next.kind === 'type') {
        const val = next.secret ? next.text : (next.value || next.text)
        // AUTOCOMPLETE: if a CLICK follows the typing (the user picked a dropdown suggestion), the fill
        // must NOT submit — the suggestion click commits it. Flag it so replay waits for the dropdown.
        const after = events[i + 2]
        const viaSuggestion = !!(after && after.kind === 'click')
        steps.push({ action: 'fill', role: next.role || e.role, label: next.label || e.label, path: next.path || e.path || '', text: val, secret: !!next.secret, url: e.url, viaSuggestion })
        i++ // consume the type
        if (viaSuggestion) i++ // consume the dropdown-suggestion click too — replay selects it by keyboard
        continue
      }
      steps.push({ action: 'click', role: e.role, label: e.label, path: e.path || '', url: e.url })
    } else if (e.kind === 'type') {
      const val = e.secret ? e.text : (e.value || e.text)
      const after = events[i + 1]
      const viaSuggestion = !!(after && after.kind === 'click')
      steps.push({ action: 'fill', role: e.role, label: e.label, path: e.path || '', text: val, secret: !!e.secret, url: e.url, viaSuggestion })
      if (viaSuggestion) i++ // consume the suggestion click
    } else if (e.kind === 'key' && e.key === 'return') {
      if (steps.length && steps[steps.length - 1].action === 'fill') steps[steps.length - 1].submit = true
      else steps.push({ action: 'key', key: 'return' })
    }
  }
  // MERGE consecutive fills on the same field — typing flushes mid-run into several partial fills
  // ("pyt"/"pytorch"/"pytorch/pytorch"); the last value (read from the field) is the real one.
  const merged = []
  for (const s of steps) {
    const p = merged[merged.length - 1]
    if (s.action === 'fill' && p && p.action === 'fill' && nlabel(p.label) === nlabel(s.label)) { merged[merged.length - 1] = { ...s, viaSuggestion: s.viaSuggestion || p.viaSuggestion } ; continue }
    merged.push(s)
  }
  return merged
}

export function saveRoute(host, name, goalTemplate, steps, startUrl, endUrl = '') {
  const dir = join(ROUTES(), slug(host))
  fs.mkdirSync(dir, { recursive: true })
  const file = join(dir, `${slug(name)}.json`)
  const route = { host, name, goalTemplate, startUrl, endUrl, steps, recordedAt: null, version: 1 }
  fs.writeFileSync(file, JSON.stringify(route, null, 2))
  return file
}

export function loadRoutes(host) {
  const dir = join(ROUTES(), slug(host))
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
    try { return JSON.parse(fs.readFileSync(join(dir, f), 'utf8')) } catch { return null }
  }).filter(Boolean)
}
