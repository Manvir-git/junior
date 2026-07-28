// Structured message-card payloads — phase-2 chat UI.
// Each builder returns a plain-JSON card the apps render as a styled bubble
// (never a separate page). Deterministic: real data sources, no model calls.
// A card that can't get real data returns null and the reply stays plain text.
import { execFile, execFileSync } from 'child_process'
import fss from 'fs'
import os from 'os'
import path from 'path'
import { JUNIOR_DIR, MODELS, OLLAMA_URL } from '../constants.js'

const HOME = os.homedir()
const PREFS_FILE = path.join(HOME, '.junior', 'ui_prefs.json')

// ── User control: cards on/off (global toggle + per-message "as text") ────────
export function uiPrefs() {
  try { return JSON.parse(fss.readFileSync(PREFS_FILE, 'utf8')) } catch { return {} }
}
export function setUiPref(key, value) {
  const p = uiPrefs(); p[key] = value
  try { fss.writeFileSync(PREFS_FILE, JSON.stringify(p, null, 2)) } catch {}
  return p
}

function osa(script, timeout = 4000) {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout, encoding: 'utf8' },
      (err, stdout) => resolve(err ? null : String(stdout).trim()))
  })
}

const appRunning = (name) => {
  try { execFileSync('pgrep', ['-x', name], { stdio: 'pipe' }); return true } catch { return false }
}

const DEVICE_NAMES = { iphone_13: 'iPhone 13', iphone_x: 'iPhone X', iphone_6splus: 'iPhone 6s Plus', mac: 'MacBook' }
const deviceLabel = (id) => DEVICE_NAMES[id] || id.replace(/_/g, ' ')

function readDevices() {
  try {
    const a = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'current_activity.json'), 'utf8'))
    return a?.context?.devices || {}
  } catch { return {} }
}

const agoLabel = (iso) => {
  if (!iso) return null
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  return s < 90 ? 'now' : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`
}

// ── MUSIC: live now-playing across EVERY device ───────────────────────────────
// Sources, in priority order for the "primary" (the one the live box controls):
//   1. Mac's Music.app / Spotify (AppleScript, read-only — pgrep guard so a query
//      never LAUNCHES a closed player, which would hijack what's playing elsewhere)
//   2. Browser music on the Mac (YouTube Music etc — the screen observer's state)
//   3. Each phone's local player (reported via /iphone/sensor nowPlaying)
// All active sources ride in `sources` so the card can show every device.
export async function musicNow() {
  const sources = []

  if (appRunning('Music')) {
    const out = await osa(`
      tell application "Music"
        set pstate to (player state as text)
        if pstate is "stopped" then return "stopped"
        set trk to current track
        return pstate & "|~|" & (name of trk) & "|~|" & (artist of trk) & "|~|" & (album of trk) & "|~|" & (player position as text) & "|~|" & (duration of trk as text) & "|~|" & (database ID of trk as text)
      end tell`)
    if (out && out !== 'stopped') {
      const [pstate, title, artist, album, pos, dur, id] = out.split('|~|')
      sources.push({ device: 'MacBook', app: 'Apple Music', state: pstate === 'playing' ? 'playing' : 'paused',
                     title, artist, album, position: Math.round(parseFloat(pos) || 0),
                     duration: Math.round(parseFloat(dur) || 0), trackId: id, controllable: true,
                     artworkUrl: `/music/artwork/current.jpg?v=${encodeURIComponent(id || '')}` })
    }
  }
  if (appRunning('Spotify')) {
    const out = await osa(`
      tell application "Spotify"
        set pstate to (player state as text)
        if pstate is "stopped" then return "stopped"
        set trk to current track
        return pstate & "|~|" & (name of trk) & "|~|" & (artist of trk) & "|~|" & (album of trk) & "|~|" & (player position as text) & "|~|" & ((duration of trk) / 1000 as text) & "|~|" & (artwork url of trk)
      end tell`)
    if (out && out !== 'stopped') {
      const [pstate, title, artist, album, pos, dur, art] = out.split('|~|')
      sources.push({ device: 'MacBook', app: 'Spotify', state: pstate === 'playing' ? 'playing' : 'paused',
                     title, artist, album, position: Math.round(parseFloat(pos) || 0),
                     duration: Math.round(parseFloat(dur) || 0), controllable: true, artworkUrl: art || null })
    }
  }
  // Browser music on the Mac (the observer tracks YouTube Music / web players)
  try {
    const st = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'current_state.json'), 'utf8'))
    const m = st?.music
    const fresh = m?.updatedAt && (Date.now() - new Date(m.updatedAt).getTime()) < 10 * 60 * 1000
    if (m?.title && fresh && !['apple_music', 'spotify'].includes(m.source) && m.playing) {
      sources.push({ device: 'MacBook', app: m.source === 'youtube_music' ? 'YouTube Music' : (m.source || 'Browser'),
                     state: 'playing', title: m.title, artist: m.artist || '', controllable: false })
    }
  } catch {}
  // Phones' local players (reported in their sensor pushes)
  for (const [id, dev] of Object.entries(readDevices())) {
    const np = dev?.nowPlaying
    if (!np?.title) continue
    const fresh = dev.lastSeen && (Date.now() - new Date(dev.lastSeen).getTime()) < 15 * 60 * 1000
    if (!fresh || np.state === 'stopped') continue
    sources.push({ device: deviceLabel(id), deviceId: id, app: np.app || 'Music', state: np.state || 'playing',
                   title: np.title, artist: np.artist || '', controllable: true, remote: true })
  }

  if (!sources.length) return { state: 'stopped', sources: [] }
  const rank = (s) => (s.state === 'playing' ? 0 : 2) + (s.duration ? 0 : 1)
  sources.sort((a, b) => rank(a) - rank(b))
  const p = sources[0]
  return { state: p.state, app: p.app, title: p.title, artist: p.artist, album: p.album || null,
           position: p.position ?? null, duration: p.duration ?? null, trackId: p.trackId ?? null,
           artworkUrl: p.artworkUrl ?? null, device: p.device, sources }
}

// Artwork for the CURRENT Apple Music track, cached per track id on disk.
const ART_DIR = path.join(HOME, '.junior', 'chat_media')
export async function currentArtworkFile() {
  if (!appRunning('Music')) return null
  const id = await osa(`tell application "Music" to if player state is not stopped then return (database ID of current track as text)`)
  if (!id) return null
  const file = path.join(ART_DIR, `artwork_${id}.img`)
  if (fss.existsSync(file)) return file
  fss.mkdirSync(ART_DIR, { recursive: true })
  const ok = await osa(`
    tell application "Music"
      set trk to current track
      if (count of artworks of trk) is 0 then return "NONE"
      set d to raw data of artwork 1 of trk
    end tell
    set f to open for access POSIX file "${file}" with write permission
    set eof f to 0
    write d to f
    close access f
    return "OK"`, 8000)
  return ok === 'OK' && fss.existsSync(file) ? file : null
}

// ── SLEEP: chart from health_history.json — RANGE follows what was asked ───────
// "sleep" → last 14 nights. "last 2 days" → 2 daily bars. "compare 2 months" → 8-9
// WEEKLY-average bars. The range is parsed from the message so the card matches the
// question (Manvir: cards must be dynamic to the parameters asked, not a fixed 2 weeks).
export function sleepCard(message = '') {
  let hist
  try { hist = JSON.parse(fss.readFileSync(path.join(JUNIOR_DIR, 'health_history.json'), 'utf8')) } catch { return null }
  const avgOf = (arr) => {
    const w = arr.filter(n => n.minutes != null)
    return w.length ? Math.round(w.reduce((s, n) => s + n.minutes, 0) / w.length) : null
  }
  // The health source sometimes returns a BROKEN sleepEnd — e.g. start 8:32 PM, end 2:50 PM next day
  // (18h "in bed") while sleepMinutes says only 7h 24m — which rendered a nonsensical "→ 2:50 PM".
  // When the raw in-bed span is implausible vs the real duration, show wake = start + sleepMinutes
  // (8:32 PM → 3:56 AM). Keeps a valid raw end when it's reasonable. (Manvir: "check actual data".)
  const saneEnd = (start, end, minutes) => {
    if (!start || minutes == null) return end || null
    const s = new Date(start).getTime()
    if (Number.isNaN(s)) return end || null
    const consistent = new Date(s + minutes * 60000).toISOString()
    if (!end) return consistent
    const e = new Date(end).getTime()
    if (Number.isNaN(e)) return consistent
    const inBedMin = (e - s) / 60000
    return (inBedMin <= 0 || inBedMin > minutes + 180 || inBedMin > 16 * 60) ? consistent : end
  }
  const hasRange = /\b(day|week|month)s?\b/i.test(String(message))
  const { bucketDays, label, span } = parseComparePeriod(message)
  const totalDays = Math.max(2, Math.min(hasRange ? bucketDays : 14, 120))
  const weekly = totalDays > 28   // months of daily bars are unreadable → weekly averages
  const rangeLabel = hasRange
    ? `Last ${span > 1 ? span + ' ' : ''}${label}${span > 1 ? 's' : ''}${weekly ? ' · weekly avg' : ''}` : null

  // Daily sleep across the whole span (oldest → newest).
  const daily = []
  for (let i = totalDays - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000)
    const key = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    const e = hist[key]
    const mins = e?.sleepMinutes != null ? Math.round(e.sleepMinutes) : null
    const sessions = Array.isArray(e?.sleepSessions) && e.sleepSessions.length ? e.sleepSessions : null
    daily.push({ day: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'Asia/Kolkata' }),
                 date: key, minutes: mins,
                 start: e?.sleepStart || null, end: saneEnd(e?.sleepStart, e?.sleepEnd, mins),
                 sessions, sessionCount: e?.sleepCount ?? (sessions ? sessions.length : null),
                 source: e?.sleepSource || null,            // watch | thirdparty:<name> | schedule | phone-estimate
                 measured: e?.sleepMeasured ?? null,        // false = estimated (in-bed / phone signals), not measured sleep
                 confidence: e?.sleepConfidence || null })
  }
  if (!daily.some(n => n.minutes != null)) return null

  let nights = daily
  if (weekly) {
    nights = []
    for (let s = 0; s < daily.length; s += 7) {
      const chunk = daily.slice(s, s + 7)
      nights.push({ day: new Date(chunk[0].date + 'T00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
                    date: chunk[chunk.length - 1].date, minutes: avgOf(chunk), start: null, end: null })
    }
  }
  const lastNight = [...daily].reverse().find(n => n.minutes != null)   // the REAL last night, never a bucket
  return { kind: 'sleep',
           sleep: { nights, avgMinutes: avgOf(nights.slice(-7)), avg14: avgOf(nights), lastNight, rangeLabel, bucket: weekly ? 'week' : 'day' },
           actions: [{ label: 'Health report', command: 'give me my full health report' },
                     { label: 'Heart & HRV', command: 'how is my heart rate and hrv today' }] }
}

// Deterministic sleep ANSWER from the same data the card shows — the model was
// rounding/garbling watch numbers ("5h 40m" when the watch said 5h 27m).
const _hm = (m) => `${Math.floor(m / 60)}h ${m % 60}m`
const _clock = (iso) => { try { return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) } catch { return null } }

export function sleepAnswer() {
  const card = sleepCard()
  const last = card?.sleep?.lastNight
  if (!last?.minutes) return null
  const sessions = Array.isArray(last.sessions) && last.sessions.length ? last.sessions : null
  // Honest source: only watch/3rd-party bands MEASURE sleep. iPhone Sleep Schedule = time IN BED (estimate),
  // and the phone-signal fallback is an estimate too. Never call an estimate "measured sleep".
  const measured = last.measured !== false && last.source !== 'schedule' && last.source !== 'phone-estimate'
  const verb = measured ? 'slept' : 'were in bed for'
  // Don't call a DAYTIME sleep "last night". If they woke in the morning (4–11:59 AM) it was an
  // overnight sleep; otherwise it's their most-recent sleep, labelled honestly by its real timing.
  const istHour = (iso) => { try { return parseInt(new Date(iso).toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }), 10) } catch { return null } }
  const wh = istHour(last.end)
  const nightly = wh != null && wh >= 4 && wh < 12
  const s = _clock(last.start), e = _clock(last.end)
  let line
  if (sessions && sessions.length > 1) {
    // More than one sleep logged — spell out each session (fragmented sleep is the point).
    const parts = sessions.map(x => {
      const a = _clock(x.start), b = _clock(x.end)
      return a && b ? `${a}–${b} (${_hm(x.minutes)})` : _hm(x.minutes)
    })
    line = `You ${verb} ${_hm(last.minutes)} total across ${sessions.length} sessions${nightly ? ' last night' : ' in your last sleep'}: ${parts.join(', ')}`
    const woke = sessions.length - 1
    line += woke >= 2
      ? `. Waking ${woke} times and re-sleeping fragments your rest — that hurts sleep quality even when the hours add up.`
      : `. You woke once and slept again — one broken stretch, worth keeping an eye on.`
  } else if (nightly) {
    line = `You ${verb} ${_hm(last.minutes)} last night`
    if (s && e) line += ` — ${s} to ${e}`
    line += '.'
  } else {
    line = `Your last sleep was ${_hm(last.minutes)}`
    if (s && e) line += ` — ${s} to ${e}`
    line += measured ? ' — a daytime sleep, not overnight.' : '.'
  }
  if (!measured) {
    line += last.source === 'schedule'
      ? ` (Estimated from your iPhone Sleep Schedule — no watch, so this is time in bed, not measured sleep.)`
      : ` (Estimated from your phone — no watch data.)`
  }
  if (card.sleep.avgMinutes) line += ` 7-day average: ${_hm(card.sleep.avgMinutes)}.`
  return { reply: line, card }
}

// Load N days of sleep from health_history (holds far more than the 14-night card).
function sleepDaysBack(days) {
  let hist
  try { hist = JSON.parse(fss.readFileSync(path.join(JUNIOR_DIR, 'health_history.json'), 'utf8')) } catch { return [] }
  const out = []
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000)
    const key = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    const e = hist[key]
    if (e?.sleepMinutes != null) out.push({ date: key, minutes: Math.round(e.sleepMinutes) })
  }
  return out
}

// Parse the requested period → number of days per bucket. "2 weeks"→7, "2 months"→30,
// "last month"→30, "3 days"→3. Defaults to a week when unspecified.
function parseComparePeriod(msg) {
  const m = String(msg).toLowerCase()
  const num = (m.match(/\b(\d+)\s*(day|week|month)/) || [])
  let unit = 7, label = 'week'
  if (num[2] === 'day') { unit = 1; label = 'day' }
  else if (num[2] === 'week') { unit = 7; label = 'week' }
  else if (num[2] === 'month') { unit = 30; label = 'month' }
  else if (/\bmonth\b/.test(m)) { unit = 30; label = 'month' }
  else if (/\bday\b/.test(m)) { unit = 1; label = 'day' }
  // "2 weeks/months" = compare a 2-unit span to the prior 2-unit span
  const span = num[1] ? Math.max(1, parseInt(num[1])) : 1
  return { bucketDays: unit * span, label, span }
}

// REAL comparison over ANY period: recent bucket vs the prior bucket of equal length.
// "compare my sleep past 2 months" → last 60 days avg vs the 60 before that.
export function sleepCompareAnswer(message = '') {
  const { bucketDays, label, span } = parseComparePeriod(message)
  const all = sleepDaysBack(bucketDays * 2)
  const card = sleepCard(message)   // card range matches the compared period
  if (!all.length) return card ? { reply: `I don't have enough sleep history logged yet to compare that range.`, card } : null
  const recent = all.slice(-bucketDays)
  const prior = all.slice(0, all.length - bucketDays)
  const avg = (a) => a.length ? Math.round(a.reduce((s, n) => s + n.minutes, 0) / a.length) : null
  const rAvg = avg(recent), pAvg = avg(prior)
  const periodName = span > 1 ? `${span} ${label}s` : label
  let line = `Over the last ${periodName} you averaged ${_hm(rAvg)} a night (${recent.length} night${recent.length > 1 ? 's' : ''} logged).`
  if (pAvg != null && prior.length >= Math.min(3, bucketDays)) {
    const d = rAvg - pAvg
    line += d === 0 ? ` Exactly the same as the ${periodName} before.`
      : ` That's ${_hm(Math.abs(d))} ${d > 0 ? 'more' : 'less'} than the ${periodName} before (${_hm(pAvg)}) — sleeping ${d > 0 ? 'better' : 'less'}.`
  } else {
    line += ` I don't have a full ${periodName} before that to compare against yet — this is as far back as your logged history goes.`
  }
  const best = [...recent].sort((a, b) => b.minutes - a.minutes)[0]
  const worst = [...recent].sort((a, b) => a.minutes - b.minutes)[0]
  if (best && worst && best.date !== worst.date) {
    const dfmt = (iso) => new Date(iso + 'T00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
    line += ` Best: ${dfmt(best.date)} (${_hm(best.minutes)}); shortest: ${dfmt(worst.date)} (${_hm(worst.minutes)}).`
  }
  return { reply: line, card }
}

// ── FOLDER LISTING: "what's in my Downloads" → a clean files card, not a raw ls dump ──
// Returns text in the findFile card format (numbered *name* — meta, then the PATH line) so the
// phone's FilesListView renders it as tappable rows. Works for ANY folder (named or a path).
const FOLDER_ALIASES = {
  downloads: 'Downloads', download: 'Downloads', documents: 'Documents', docs: 'Documents',
  desktop: 'Desktop', pictures: 'Pictures', photos: 'Pictures', movies: 'Movies', music: 'Music',
  applications: '/Applications', apps: '/Applications', home: '', juniorapp: 'Documents/JuniorApp',
  junior: 'Documents/junior',
}

function resolveFolder(name) {
  const raw = String(name || '').trim()
  if (!raw) return null
  // explicit path
  if (raw.startsWith('/') || raw.startsWith('~')) return raw.replace(/^~/, HOME)
  const key = raw.toLowerCase().replace(/\s+folder$/,'').replace(/^(my|the)\s+/,'').trim()
  if (FOLDER_ALIASES[key] != null) {
    const rel = FOLDER_ALIASES[key]
    return rel.startsWith('/') ? rel : path.join(HOME, rel)
  }
  // try as a subfolder of common roots
  for (const root of ['', 'Downloads', 'Documents', 'Desktop']) {
    const p = path.join(HOME, root, raw)
    try { if (fss.statSync(p).isDirectory()) return p } catch {}
  }
  return null
}

const humanSize = (bytes) => {
  if (bytes < 1024) return `${bytes}B`
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1, n = bytes
  do { n /= 1024; i++ } while (n >= 1024 && i < u.length - 1)
  return `${n < 10 ? n.toFixed(1) : Math.round(n)}${u[i]}`
}

export function folderListing(name, { limit = 40 } = {}) {
  const dir = resolveFolder(name)
  if (!dir) return null
  let entries
  try { entries = fss.readdirSync(dir, { withFileTypes: true }) } catch { return null }
  const rows = []
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    let st; try { st = fss.statSync(full) } catch { continue }
    const isDir = st.isDirectory()
    const when = st.mtime.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    const meta = isDir ? `folder, ${when}` : `${humanSize(st.size)}, ${when}`
    rows.push({ name: e.name, path: full, meta, mtime: st.mtimeMs, isDir })
  }
  if (!rows.length) return { reply: `${path.basename(dir)} is empty.` }
  rows.sort((a, b) => b.mtime - a.mtime)   // newest first
  const shown = rows.slice(0, limit)
  const header = `${path.basename(dir) || dir} — ${rows.length} item${rows.length > 1 ? 's' : ''}${rows.length > limit ? ` (showing ${limit})` : ''}:`
  const body = shown.map((r, i) => `${i + 1}. *${r.name}* — ${r.meta}\n${r.path}`).join('\n')
  return { reply: `${header}\n${body}`, count: rows.length, dir, paths: shown.map(r => r.path) }
}

// ── HEALTH: live snapshot + 7-day trend from the same feeds ───────────────────
export function healthCard() {
  let live = {}
  try {
    const st = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'current_state.json'), 'utf8'))
    live = st?.health || {}
  } catch {}
  let hist = {}
  try { hist = JSON.parse(fss.readFileSync(path.join(JUNIOR_DIR, 'health_history.json'), 'utf8')) } catch {}
  const days = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000)
    const key = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    const e = hist[key] || {}
    days.push({ day: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'Asia/Kolkata' }),
                steps: e.steps ?? null, restingHR: e.restingHR ?? null, hrv: e.hrv != null ? Math.round(e.hrv) : null,
                sleepMinutes: e.sleepMinutes != null ? Math.round(e.sleepMinutes) : null })
  }
  const has = live.heartRate != null || live.steps != null || days.some(d => d.steps != null)
  if (!has) return null
  const metrics = []
  if (live.heartRate != null) metrics.push({ key: 'Heart rate', value: `${Math.round(live.heartRate)}`, unit: 'bpm', icon: 'heart.fill', tint: 'coral' })
  if (live.restingHR != null) metrics.push({ key: 'Resting HR', value: `${Math.round(live.restingHR)}`, unit: 'bpm', icon: 'heart.text.square.fill', tint: 'coral' })
  if (live.hrv != null) metrics.push({ key: 'HRV', value: `${Math.round(live.hrv)}`, unit: 'ms', icon: 'waveform.path.ecg', tint: 'cyan' })
  if (live.steps != null) metrics.push({ key: 'Steps', value: `${live.steps}`, unit: 'today', icon: 'figure.walk', tint: 'green' })
  if (live.activeCalories != null) metrics.push({ key: 'Active energy', value: `${Math.round(live.activeCalories)}`, unit: 'kcal', icon: 'flame.fill', tint: 'yellow' })
  if (live.bloodOxygen != null) metrics.push({ key: 'Blood oxygen', value: `${Math.round(live.bloodOxygen)}`, unit: '%', icon: 'lungs.fill', tint: 'cyan' })
  const sleepC = sleepCard()
  return { kind: 'health',
           health: { metrics, trend: days, lastNightSleep: sleepC?.sleep?.lastNight?.minutes ?? null,
                     asOfMinutes: live.ageMinutes ?? null },
           actions: [{ label: 'Sleep chart', command: 'show my sleep chart' },
                     { label: 'Compare sleep', command: 'compare my sleep this week vs last week' },
                     { label: 'Workouts', command: 'show my recent workouts' }] }
}

// Deterministic health ANSWER — the model kept deflecting ("I'd need to access the
// raw historical logs"). It HAS the logs; answer from them.
export function healthAnswer() {
  const card = healthCard()
  if (!card) return null
  const m = card.health.metrics
  const pick = (k) => m.find(x => x.key === k)
  const bits = []
  const hr = pick('Heart rate'), rhr = pick('Resting HR'), hrv = pick('HRV'), steps = pick('Steps'), cal = pick('Active energy')
  if (hr) bits.push(`heart rate ${hr.value} bpm`)
  if (rhr) bits.push(`resting ${rhr.value}`)
  if (hrv) bits.push(`HRV ${hrv.value} ms`)
  if (steps) bits.push(`${steps.value} steps today`)
  if (cal) bits.push(`${cal.value} kcal burned`)
  if (card.health.lastNightSleep) bits.push(`slept ${_hm(card.health.lastNightSleep)}`)
  if (!bits.length) return null
  // one line of trend context if we have a week of steps
  const stepsWeek = card.health.trend.filter(d => d.steps != null)
  let trend = ''
  if (stepsWeek.length >= 4) {
    const avg = Math.round(stepsWeek.reduce((s, d) => s + d.steps, 0) / stepsWeek.length)
    trend = ` Your 7-day step average is ${avg.toLocaleString()}.`
  }
  return { reply: `Here's where you're at right now: ${bits.join(', ')}.${trend}`, card }
}

// Device targeting — "iphone 13 battery" / "mac storage" narrow the rows; no mention → all.
function deviceFilter(rows, cmd = '') {
  const c = String(cmd).toLowerCase()
  const wantsMac = /\bmac(book)?\b/.test(c)
  const wants13 = /\biphone\s*13\b|\b13'?s\b/.test(c)
  const wantsX = /\biphone\s*x\b/.test(c)
  const wantsPhone = /\b(i?phone)\b/.test(c) && !wants13 && !wantsX
  if (!wantsMac && !wants13 && !wantsX && !wantsPhone) return rows
  const kept = rows.filter(r => {
    const d = r.device.toLowerCase()
    return (wantsMac && d.includes('mac')) || (wants13 && d.includes('13'))
      || (wantsX && /iphone x/.test(d)) || (wantsPhone && d.includes('iphone'))
  })
  return kept.length ? kept : rows   // asked-for device not reporting → show everything, hide nothing
}

// ── BATTERY: Mac + EVERY phone that reports + bluetooth accessories ───────────
export function batteryCard(cmd = '') {
  const rows = []
  try {
    const raw = execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 3000 })
    const pct = parseInt(raw.match(/(\d+)%/)?.[1] ?? '')
    if (!Number.isNaN(pct)) {
      const charging = raw.includes('AC Power') || /\bcharging\b/.test(raw)
      const left = raw.match(/(\d+:\d+) remaining/)?.[1] || null
      rows.push({ device: 'MacBook', icon: 'laptopcomputer', pct, charging, timeLeft: left })
    }
  } catch {}
  // every phone that has pushed battery via /iphone/sensor
  for (const [id, dev] of Object.entries(readDevices())) {
    const b = dev?.battery
    if (b?.level == null) continue
    rows.push({ device: deviceLabel(id), icon: 'iphone', pct: Math.round(b.level * 100),
                charging: !!b.charging, timeLeft: null, sub: agoLabel(dev.lastSeen) })
  }
  // legacy single-phone hook state (only if that phone didn't already report)
  try {
    const hook = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'proactive_hooks_state.json'), 'utf8'))
    if (hook?.lastIphonePct != null && !rows.some(r => r.icon === 'iphone')) {
      rows.push({ device: 'iPhone', icon: 'iphone', pct: hook.lastIphonePct, charging: false, timeLeft: null })
    }
  } catch {}
  try {
    const io = execFileSync('sh', ['-c', 'ioreg -r -c AppleDeviceManagementHIDEventService -k BatteryPercent 2>/dev/null'], { encoding: 'utf8', timeout: 5000 })
    for (const block of io.split('+-o ')) {
      const pct = block.match(/"BatteryPercent"\s*=\s*(\d+)/)
      const nm = block.match(/"Product"\s*=\s*"([^"]+)"/) || block.match(/"Name"\s*=\s*"([^"]+)"/)
      if (pct && nm) rows.push({ device: nm[1], icon: /pod/i.test(nm[1]) ? 'airpodspro' : 'wave.3.right', pct: parseInt(pct[1]), charging: false, timeLeft: null })
    }
  } catch {}
  if (!rows.length) return null
  return { kind: 'battery', battery: { rows: deviceFilter(rows, cmd) },
           actions: [{ label: 'Storage', command: 'how much storage is free' },
                     { label: 'System check', command: 'full system status' }] }
}

// ── WORKOUTS: from the phone's HealthKit push (stored in workouts.json) ────────
const WORKOUT_ICON = { running: 'figure.run', walking: 'figure.walk', cycling: 'figure.outdoor.cycle',
  hiit: 'figure.highintensity.intervaltraining', functionalStrengthTraining: 'figure.strengthtraining.functional',
  traditionalStrengthTraining: 'dumbbell.fill', yoga: 'figure.yoga', swimming: 'figure.pool.swim',
  elliptical: 'figure.elliptical', rowing: 'figure.rower', coreTraining: 'figure.core.training',
  dance: 'figure.dance', hiking: 'figure.hiking' }
const prettyWorkout = (t) => String(t || 'Workout').replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase()).trim()

export function workoutCard() {
  let list = []
  try { list = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'workouts.json'), 'utf8')) } catch {}
  if (!Array.isArray(list) || !list.length) return null
  const rows = list.slice(0, 10).map(w => ({
    type: prettyWorkout(w.type), icon: WORKOUT_ICON[w.type] || 'figure.mixed.cardio',
    minutes: w.durationMinutes != null ? Math.round(w.durationMinutes) : null,
    calories: w.calories != null ? Math.round(w.calories) : null,
    distanceKm: w.distanceKm != null ? Math.round(w.distanceKm * 100) / 100 : null,
    avgHR: w.avgHR != null ? Math.round(w.avgHR) : null,
    when: w.start || null,
  }))
  return { kind: 'workouts', workouts: rows,
           actions: [{ label: 'Health snapshot', command: 'how is my health' },
                     { label: 'This week', command: 'how many workouts this week' }] }
}

export function workoutAnswer() {
  const card = workoutCard()
  if (!card) return { reply: `I don't have any workouts logged from your watch yet. Once you record one in the Fitness/Workout app, it'll sync here automatically.`, card: null }
  const w = card.workouts[0]
  const bits = [`${w.type}`]
  if (w.minutes) bits.push(`${w.minutes} min`)
  if (w.calories) bits.push(`${w.calories} kcal`)
  if (w.distanceKm) bits.push(`${w.distanceKm} km`)
  if (w.avgHR) bits.push(`avg HR ${w.avgHR}`)
  const when = w.when ? new Date(w.when).toLocaleDateString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : null
  return { reply: `Your most recent workout${when ? ` (${when})` : ''}: ${bits.join(' · ')}. ${card.workouts.length} total on record.`, card }
}

// ── STORAGE: Mac disk + every phone that reports ──────────────────────────────
export function storageCard(cmd = '') {
  const rows = []
  try {
    const out = execFileSync('df', ['-g', '/'], { encoding: 'utf8', timeout: 4000 }).trim().split('\n').pop()
    const c = out.split(/\s+/)
    const total = parseInt(c[1]), free = parseInt(c[3])
    if (!Number.isNaN(free)) rows.push({ device: 'MacBook', icon: 'laptopcomputer', freeGB: free, totalGB: total })
  } catch {}
  for (const [id, dev] of Object.entries(readDevices())) {
    const s = dev?.storage
    if (s?.freeGB == null) continue
    rows.push({ device: deviceLabel(id), icon: 'iphone', freeGB: Math.round(s.freeGB), totalGB: Math.round(s.totalGB || 0), sub: agoLabel(dev.lastSeen) })
  }
  if (!rows.length) return null
  return { kind: 'storage', storage: { rows: deviceFilter(rows, cmd) },
           actions: [{ label: 'Battery', command: 'battery status' },
                     { label: 'Biggest files', command: 'what are the biggest files on my mac' }] }
}

// ── SYSTEM CHECK: battery + storage + wifi + uptime, all devices ──────────────
export function systemCard(cmd = '') {
  const bat = batteryCard(cmd)?.battery?.rows || []
  const sto = storageCard(cmd)?.storage?.rows || []
  const wifi = wifiCard()?.wifi || null
  let uptime = null
  try {
    const raw = execFileSync('uptime', [], { encoding: 'utf8', timeout: 3000 })
    uptime = raw.match(/up\s+([^,]+(?:,\s*\d+:\d+)?)/)?.[1]?.trim() || null
  } catch {}
  if (!bat.length && !sto.length) return null
  return { kind: 'system', system: { battery: bat, storage: sto, wifi, uptime },
           actions: [{ label: 'Recent calls', command: 'show recent calls' },
                     { label: "What's playing", command: 'what song is playing' }] }
}

// ── WIFI: connection + preferred networks (tappable switch targets) ───────────
export function wifiCard() {
  try {
    const iface = execFileSync('sh', ['-c', "/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'"], { encoding: 'utf8', timeout: 4000 }).trim() || 'en0'
    // macOS 15 redacts the CURRENT SSID from every CLI/CoreWLAN call unless the process has
    // Location Services. Junior (a background service) doesn't, so the real name is genuinely
    // unreadable. We show the REAL name ONLY if macOS actually returns it — NEVER a remembered
    // guess (that "state" was misleading Manvir). ssid stays null → the card says "hidden by macOS".
    let ssid = null
    try {
      const raw = execFileSync('/usr/sbin/networksetup', ['-getairportnetwork', iface], { encoding: 'utf8', timeout: 4000 }).trim()
      const s = raw.replace(/^Current AirPort Network:\s*/i, '').trim()
      if (s && !/not associated|redacted/i.test(s)) ssid = s
    } catch {}
    let ip = null
    try { ip = execFileSync('ipconfig', ['getifaddr', iface], { encoding: 'utf8', timeout: 3000 }).trim() } catch {}
    // SIMPLE status only (Manvir: "just tell which wifi is connected — name + ip, that's it"). No
    // network list / switching (macOS blocks that from the background — see wave 44). The name is
    // shown only when macOS actually provides it; otherwise nameHidden flags it honestly.
    return { kind: 'wifi', wifi: { connected: !!ip, ssid, ip, iface, nameHidden: !ssid && !!ip },
             actions: [{ label: 'Battery', command: 'battery status' },
                       { label: 'System check', command: 'full system status' }] }
  } catch { return null }
}

// Switch to a saved network. Saved = password already known to macOS, so this works
// non-interactively; a NEW network would need a password and honestly says so.
export function switchWifi(name, { force = false } = {}) {
  try {
    const iface = execFileSync('sh', ['-c', "/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'"], { encoding: 'utf8', timeout: 4000 }).trim() || 'en0'
    let known = []
    try {
      const out = execFileSync('/usr/sbin/networksetup', ['-listpreferredwirelessnetworks', iface], { encoding: 'utf8', timeout: 4000 })
      known = out.split('\n').slice(1).map(l => l.trim()).filter(Boolean)
    } catch {}
    const target = known.find(n => n.toLowerCase() === name.toLowerCase())
      || known.find(n => n.toLowerCase().includes(name.toLowerCase()))
    if (!target) {
      return { ok: false, needsPassword: true, target: name,
        reply: `"${name}" isn't a network the Mac has joined before, so I'd need its password to connect. Tell me the password ("connect to ${name}, password is …") and I'll join it.` }
    }
    // macOS gates Wi-Fi switching behind an ADMIN authorization for a background tool: running
    // `networksetup -setairportnetwork` on a secured network pops the "enter admin username/password"
    // dialog EVERY time (Manvir's complaint). We can't suppress that — it's a deliberate OS security
    // gate. So by DEFAULT we DON'T fire that command; we explain and hand it back. Only an explicit
    // "force" (the user accepting the one prompt) actually runs it.
    if (!force) {
      return { ok: false, needsAdmin: true, target,
        reply: `macOS won't let a background app switch Wi-Fi to a secured network without your admin approval — that's the password box you saw, and I can't skip it. Fastest is the Wi-Fi menu in your menu bar. If you'd rather I do it, say "force switch Wi-Fi to ${target}" and approve the one prompt.` }
    }
    let out = ''
    try {
      out = execFileSync('/usr/sbin/networksetup', ['-setairportnetwork', iface, target], { encoding: 'utf8', timeout: 20000 }).trim()
    } catch (e) { out = String(e.stdout || e.message || '') }
    const hasIP = () => { try { return !!execFileSync('ipconfig', ['getifaddr', iface], { encoding: 'utf8', timeout: 3000 }).trim() } catch { return false } }
    let ok = !/could not|failed|error|not find|incorrect/i.test(out)
    if (ok) { for (let i = 0; i < 4 && !hasIP(); i++) execFileSync('sleep', ['1']); ok = hasIP() }
    if (!ok) {
      try {
        execFileSync('/usr/sbin/networksetup', ['-setairportpower', iface, 'off'], { timeout: 5000 })
        execFileSync('sleep', ['2'])
        execFileSync('/usr/sbin/networksetup', ['-setairportpower', iface, 'on'], { timeout: 5000 })
      } catch {}
      return { ok: false, reply: `Couldn't get ${target} to connect — it may need its password or be out of range. I've reconnected your usual network so you're not stranded.` }
    }
    setUiPref('lastWifiName', target)
    return { ok: true, reply: `Switched Wi-Fi to ${target}.` }
  } catch (e) {
    return { ok: false, reply: `Couldn't switch: ${String(e.message).slice(0, 120)}` }
  }
}

// Join a NEW (password-protected) network — the password is used for this call only, never stored.
export function joinWifi(name, password) {
  try {
    const iface = execFileSync('sh', ['-c', "/usr/sbin/networksetup -listallhardwareports | grep -A1 'Wi-Fi' | grep Device | awk '{print $2}'"], { encoding: 'utf8', timeout: 4000 }).trim() || 'en0'
    let out = ''
    try {
      out = execFileSync('/usr/sbin/networksetup', ['-setairportnetwork', iface, name, password], { encoding: 'utf8', timeout: 25000 }).trim()
    } catch (e) { out = String(e.stdout || e.message || '') }
    if (/could not|failed|error|not find|incorrect/i.test(out)) {
      return { ok: false, reply: `Couldn't join ${name} — ${/incorrect|password/i.test(out) ? 'the password looks wrong' : 'it may be out of range'}. (${out.slice(0, 80)})` }
    }
    let ok = false
    try { if (execFileSync('ipconfig', ['getifaddr', iface], { encoding: 'utf8', timeout: 4000 }).trim()) ok = true } catch {}
    return ok ? { ok: true, reply: `Connected to ${name}.` }
              : { ok: false, reply: `Tried to join ${name} but couldn't confirm a connection — double-check the password or range.` }
  } catch (e) {
    return { ok: false, reply: `Couldn't join: ${String(e.message).slice(0, 120)}` }
  }
}

// ── NEWS: Google News RSS — deterministic fetch, 10-min cache, DISTINCT stories ──
let _newsCache = { at: 0, topic: '', rows: [] }

function stripHtml(s = '') {
  return String(s)
    // DECODE entities FIRST — Google News descriptions are entity-encoded HTML (&lt;a href&gt;…),
    // so stripping tags before decoding left literal <a href="…"> URLs in the text (which Junior
    // then read aloud as gibberish). Decode → strip real tags → collapse space.
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')          // belt-and-braces: never read a raw URL
    .replace(/\s+/g, ' ').trim()
}

function parseRssItems(xml, cap = 12) {
  const rows = []
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item = m[1]
    let title = item.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)?.[1]?.trim() || ''
    let link = item.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim() || null
    // Bing wraps the real article in an apiclick tracker — decode `url=` to the real publisher, so
    // the link opens the actual story AND og:description/og:image can be fetched from it.
    if (link && /apiclick\.aspx/i.test(link)) {
      const u = link.replace(/&amp;/g, '&').match(/[?&]url=([^&]+)/)
      if (u) { try { link = decodeURIComponent(u[1]) } catch {} }
    }
    // <News:Source> (Bing) or <source> (Google) — the real outlet name (was NULL on every Bing row).
    let source = item.match(/<(?:News:)?[Ss]ource[^>]*>([\s\S]*?)<\/(?:News:)?[Ss]ource>/)?.[1]?.trim() || null
    // <News:Image> is the outlet's OWN editorial photo — guaranteed on-topic. Size it up (Bing's th
    // proxy). Becomes images[0]; imageSearch adds variety for the strip.
    const rawImg = item.match(/<News:Image>([\s\S]*?)<\/News:Image>/i)?.[1]?.trim()
    const feedImage = rawImg ? rawImg.replace(/&amp;/g, '&') + '&w=1000&h=666&c=14' : null
    const published = item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1]?.trim() || null
    // Google News <description> is an entity-encoded HTML <ol> of how OTHER outlets headline the same
    // story — decode it, pull each <a> text: those are real, distinct angles = genuine content.
    const descRaw = item.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/)?.[1] || ''
    const descDecoded = descRaw.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    const related = []
    for (const a of descDecoded.matchAll(/<a[^>]*>([\s\S]*?)<\/a>/g)) {
      const t = stripHtml(a[1])
      if (t.length > 15) related.push(t)
    }
    const desc = stripHtml(descRaw).slice(0, 400)
    title = title.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3))
    if (title.length > 8) rows.push({ title, source, url: link, published, desc, related, feedImage })
    if (rows.length >= cap) break
  }
  return rows
}

// Same story, ten outlets — collapse near-duplicate headlines (word-set overlap).
function dedupeNews(rows) {
  const kept = [], sets = []
  for (const r of rows) {
    const words = new Set(r.title.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3))
    const dup = sets.some(s => {
      const inter = [...words].filter(w => s.has(w)).length
      const uni = new Set([...words, ...s]).size
      return uni > 0 && inter / uni > 0.42
    })
    if (!dup) { kept.push(r); sets.push(words) }
  }
  return kept
}

async function rssFetch(url, headers = {}) {
  try { return parseRssItems(await (await fetch(url, { headers, signal: AbortSignal.timeout(7000) })).text()) } catch { return [] }
}

// Bing News RSS — the key win over Google News: every item carries a REAL summary in <description>
// (Google News strips it and hides the article behind a redirect). This is what gives each story
// actual content instead of just a headline.
async function bingNews(q) {
  return rssFetch(`https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss`,
    { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' })
}

// Bing is finicky: a bare category ("sports", "business") returns nothing, but "latest sports news"
// / "<topic> today" do. ACCUMULATE across phrasings (each alone may be thin) until we have enough.
// A real, fresh, non-live-blog story.
const goodStory = r => !isJunkStory(r) && isFresh(r)

async function bingNewsSmart(topic) {
  const acc = []
  for (const q of [topic, `latest ${topic} news`, `${topic} today`, `${topic} news`]) {
    acc.push(...(await bingNews(q)).filter(goodStory))
    if (dedupeNews(acc).length >= 8) break
  }
  return dedupeNews(acc)
}

export async function fetchNews(topic = '') {
  const t = topic.trim().toLowerCase()
  if (_newsCache.rows.length && _newsCache.topic === t && Date.now() - _newsCache.at < 10 * 60 * 1000) return _newsCache.rows
  let rows
  if (t) {
    // Topic → Bing (real summaries) with phrasing fallbacks, Google News last if Bing is dry.
    rows = dedupeNews(await bingNewsSmart(t)).slice(0, 8)
    if (!rows.length) rows = dedupeNews((await rssFetch(`https://news.google.com/rss/search?q=${encodeURIComponent(t)}&hl=en-IN&gl=IN&ceid=IN:en`)).filter(goodStory)).slice(0, 8)
  } else {
    // Bare "news" spans the world: a section-diverse mix, each item with a real summary. (Phrasings
    // chosen because they actually return results — bare "sports"/"business" return 0 from Bing.)
    const [india, world, tech, sports, biz] = await Promise.all([
      bingNews('india news today'), bingNews('world latest news'),
      bingNews('latest technology news'), bingNews('latest sports news'), bingNews('latest business news'),
    ])
    // Take the good ones per section (up to 3), round-robin so the deck stays section-diverse even
    // after junk is filtered out.
    const secs = [india, world, tech, sports, biz].map(s => s.filter(goodStory))
    const mixed = []
    for (let k = 0; k < 3; k++) for (const s of secs) if (s[k]) mixed.push(s[k])
    rows = dedupeNews(mixed).slice(0, 8)
    if (!rows.length) rows = dedupeNews((await rssFetch(`https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en`)).filter(goodStory)).slice(0, 8)
  }
  if (rows.length) _newsCache = { at: Date.now(), topic: t, rows }
  return rows
}

// Fresh cached rows (for "summarize those headlines") — null if stale/absent.
export function cachedNews() {
  return _newsCache.rows.length && Date.now() - _newsCache.at < 15 * 60 * 1000 ? _newsCache.rows : null
}

// Text form of the same headlines (spoken / cards-off fallback).
export function newsReplyText(rows) {
  return 'Today\'s top headlines:\n' + rows.map((r, i) => `${i + 1}. ${r.title}${r.source ? ` — ${r.source}` : ''}`).join('\n')
}

// Dynamic follow-up chips derived from the ACTUAL headlines (not hardcoded categories):
// the most frequent significant entities across the titles → "More on <entity>", + Summarize.
const NEWS_STOP = new Set('the a an of to in on for and or with from into over after amid as at by is are was were will has have had says say new latest news today this that after live update updates report reports vs get set out how why what when who amp'.split(' '))
function dynamicNewsActions(rows) {
  const counts = new Map()
  for (const r of rows) {
    for (const w of String(r.title).split(/[^A-Za-z0-9']+/)) {
      // keep proper-noun-ish tokens (Capitalized, ≥3 chars) or all-caps acronyms
      if (w.length < 3) continue
      const lower = w.toLowerCase()
      if (NEWS_STOP.has(lower)) continue
      const isEntity = /^[A-Z][a-z]{2,}$/.test(w) || /^[A-Z]{2,5}$/.test(w)
      if (!isEntity) continue
      counts.set(w, (counts.get(w) || 0) + 1)
    }
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => w)
  const actions = top.map(t => ({ label: `More on ${t}`, command: `news about ${t}` }))
  actions.push({ label: 'Summarize', command: 'summarize those headlines in 3 lines' })
  return actions
}

// Give the top headlines a face: one image each via the existing imageSearch, in parallel, capped
// hard so news never feels slow, cached on the row so repeats are free. General mechanism — works
// for any topic, no per-site anything.
async function enrichNewsImages(rows, topN = 4, capMs = 3500) {
  const need = rows.slice(0, topN).filter(r => !r.image)
  if (!need.length) return rows
  try {
    const { imageSearch } = await import('../tools/webSearch.js')
    await Promise.race([
      Promise.allSettled(need.map(async r => {
        const imgs = await imageSearch(`${r.title} ${r.source || ''}`.trim(), 1)
        if (imgs?.[0]?.image || imgs?.[0]?.url) r.image = imgs[0].image || imgs[0].url
      })),
      new Promise(res => setTimeout(res, capMs)),
    ])
  } catch {}
  return rows
}

// The article's own summary — og:description / meta description of the real page (the Google News
// url redirects to it). General mechanism, no per-site anything. Empty on failure.
// Google News RSS urls redirect through a consent wall whose og:description is a GENERIC blurb —
// reject it (and anything that's obviously the aggregator, not the story).
// Boilerplate that live-blog / section landing pages use as their description — never real reporting.
const GENERIC_DESC = /aggregated from sources|comprehensive,?\s*up-?to-?date news|google news|read (all )?(the )?(latest|full)|latest news headline|breaking news updates|get all the|top stories from|news headline updates|photos and videos|catch all the|stay updated with|stay informed|in-?depth.{0,24}coverage|bringing you the latest|latest developments across|discover insights|major developments from|get the latest.{0,20}(news|updates)|your (one-?stop|go-?to)|track (the )?latest|round-?up of/i

// A live-blog / aggregator LANDING page, not a discrete story — a title that's just "… Live Updates",
// "… Live Highlights", "Track Latest …", "Updates on", "Top N … headlines". (Titles that carry a
// SPECIFIC story after a colon are kept — those are real, just framed as a highlights entry.)
const LIVEBLOG_RE = /\blive\s+(updates?|blog|coverage|highlights?|today)\b|\bupdates?\s+on\s*$|\bnews\s+live\b|\btrack\s+(the\s+)?latest\b|\btop\s+\d+\b.*\b(news|headlines?|stories)\b|round-?up|\bhighlights?\s*$/i
function isLiveBlog(title = '') {
  const t = String(title)
  // A SPECIFIC story after a colon rescues it ("India News Highlights, DATE: Kapil Sibal announces
  // Rs 1 crore fund") — but only if that part isn't itself live-blog/boilerplate ("…: Track Latest…").
  const colon = t.indexOf(':')
  if (colon > 0) {
    const after = t.slice(colon + 1).trim()
    if (after.length > 15 && !LIVEBLOG_RE.test(after) && !GENERIC_DESC.test(after)) return false
  }
  return LIVEBLOG_RE.test(t)
}

// A real STORY, not a section/aggregator/live-blog page. Real headlines run long and specific.
function isJunkStory(r) {
  const title = String(r?.title || '').trim()
  const words = title.split(/\s+/).filter(Boolean)
  if (words.length < 4 && !/\d/.test(title) && !/[:'"?!]/.test(title)) return true
  if (/^(latest|top|breaking|world|global|india|technology|business|sports?)\s+(news|stories|updates|industry|headlines?)$/i.test(title)) return true
  if (isLiveBlog(title)) return true
  return false
}

// Fresh enough? Drop stories dated more than ~5 days ago (a Feb-2025 "live update" is not news).
function isFresh(r) {
  if (!r?.published) return true
  const t = Date.parse(r.published)
  return isNaN(t) || (Date.now() - t) < 5 * 24 * 3600 * 1000
}

// Cut a summary at a SENTENCE boundary so narration/display never stops mid-thought.
function trimToSentence(s = '', max = 300) {
  const t = String(s).trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  if (end > max * 0.45) return cut.slice(0, end + 1).trim()
  const sp = cut.lastIndexOf(' ')
  return (sp > 40 ? cut.slice(0, sp) : cut).trim() + '…'
}
// READ THE ACTUAL ARTICLE and summarize it: fetch the real publisher page and take its LEDE — the
// opening paragraphs, where journalism puts the actual news (the "inverted pyramid"). That's the real
// story summarized, not the feed's marketing blurb. og:description is the fallback.
async function fetchStorySummary(url) {
  if (!url) return ''
  try {
    const html = await (await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' } })).text()
    const pick = re => html.match(re)?.[1]
    const og = stripHtml(pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
      || pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)
      || pick(/<meta[^>]+name=["']twitter:description["'][^>]+content=["']([^"']+)["']/i) || '')
    // The article body — prefer a real <article>/articleBody/<main> scope so we skip nav & footers.
    const scope = (html.match(/<article[\s\S]*?<\/article>/i)
      || html.match(/itemprop=["']articleBody["'][\s\S]*?<\/(?:div|section|article)>/i)
      || html.match(/<main[\s\S]*?<\/main>/i) || [html])[0]
    const paras = []
    for (const p of scope.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
      const t = stripHtml(p[1])
      // real sentences only — skip nav/CTA/legal boilerplate
      if (t.length > 60 && /[.!?]/.test(t) && !/subscribe|sign up|cookie|advertisement|newsletter|read more|follow us|all rights reserved|©|terms of|privacy policy/i.test(t)) {
        paras.push(t)
        if (paras.join(' ').length > 260) break
      }
    }
    const lede = paras.join(' ').trim()
    // The article's own opening beats the meta blurb when it's real; reject aggregator boilerplate.
    let summary = (lede.length > 90 && !GENERIC_DESC.test(lede)) ? lede : og
    if (!summary || GENERIC_DESC.test(summary)) summary = ''
    return trimToSentence(summary, 340)
  } catch { return '' }
}

// Build a real brief from how OTHER outlets headline the same story (Google bundles them). Distinct
// framings = genuine extra content; near-duplicates of the headline are dropped. Empty only when
// there's truly nothing to add.
function briefFromRelated(related = [], ownTitle = '') {
  const norm = s => String(s).toLowerCase().replace(/\s*[-–—]\s*[a-z0-9.& ]{2,24}$/i, '')
    .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
  const own = norm(ownTitle)
  const seen = new Set([own.slice(0, 40)]), out = []
  for (const r of related) {
    const clean = String(r).replace(/\s*[-–—]\s*[A-Z][A-Za-z0-9.& ]{2,24}$/, '').trim()   // drop trailing " - Outlet"
    const k = norm(clean).slice(0, 40)
    if (k.length < 12 || seen.has(k)) continue
    // skip a framing that's basically the headline
    if (own.includes(k.slice(0, 24)) || k.includes(own.slice(0, 24))) continue
    seen.add(k); out.push(clean)
    if (out.length >= 3) break
  }
  return out.length ? `Also being covered as — ${out.join('; ')}.` : ''
}

// STORY enrichment: give the top stories a face (MULTIPLE images) AND a body (real summary), in
// parallel, hard-capped so news never feels slow. Images and the summary are independent races so a
// slow article page never starves the pictures. images[] carries all; r.image stays = images[0].
// One batched local-LLM call → a clean, neutral one-sentence summary per headline. Google News has
// no usable article summaries (redirect wall), and the RSS description is a link list; grounding a
// short sentence in the headline+source is the reliable way to get readable "what this is about"
// text. One call for all stories, low temp, headline-grounded.
async function llmSummaries(rows) {
  if (!rows.length) return
  try {
    const { callLLM } = await import('../agent/callLLM.js')
    const list = rows.map((r, i) => `${i + 1}. ${r.title}${r.source ? ` (${r.source})` : ''}`).join('\n')
    const messages = [{ role: 'user', content:
      `For each news headline, write ONE short neutral sentence (max 16 words) on what it's about. Grounded in the headline, no invented specifics. Reply ONLY as a numbered list, one line each.\n\n${list}` }]
    const res = await Promise.race([
      callLLM(messages, null, undefined, 0.2),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 11000)),
    ])
    const text = typeof res === 'string' ? res : (res?.content || res?.message?.content || '')
    for (const l of String(text).split('\n')) {
      const m = l.trim().match(/^(\d{1,2})[.)]\s*(.{15,})$/)
      if (m) { const i = parseInt(m[1], 10) - 1; if (rows[i]) rows[i].summary = m[2].trim() }
    }
  } catch (e) { console.warn('[news] llm summaries:', e.message?.slice(0, 60)) }
}

async function enrichNewsStories(rows, topN = 6, capMs = 8000) {
  // Idempotent: newsCard re-enriches on every cache hit. Skip rows enriched recently so a re-open
  // never re-fires imageSearch + resolveVideo (and its yt-dlp/ffmpeg) again.
  const need = rows.slice(0, topN).filter(r => !r._enriched || Date.now() - r._enriched > 9 * 60 * 1000)
  if (!need.length) return rows
  try {
    const { imageSearch } = await import('../tools/webSearch.js')
    const { resolveVideo } = await import('../tools/videoPlay.js')
    await Promise.race([
      Promise.allSettled([
        ...need.map(async r => {
          // The outlet's OWN editorial photo (feedImage) leads — guaranteed on-topic; imageSearch
          // adds variety for the strip. (Was a keyword search only → occasional mismatched photo.)
          const imgs = await imageSearch(`${r.title} ${r.source || ''}`.trim(), 4)
          const found = (imgs || []).map(i => i.image || i.url).filter(Boolean)
          const urls = [...(r.feedImage ? [r.feedImage] : []), ...found].filter((u, i, a) => a.indexOf(u) === i)
          if (urls.length) { r.images = urls.slice(0, 4); r.image = urls[0] }
          r._enriched = Date.now()
        }),
        // A clip for the top 2 stories — 360p only (hd:false) so news never triggers a heavy yt-dlp
        // + ffmpeg HD merge. Plays in the same panel (the Mac tolerates the 360p stream for a clip).
        ...need.slice(0, 2).map(async r => {
          const v = await resolveVideo(r.title, { hd: false })
          if (v?.stream) r.videoUrl = v.stream
        }),
        // READ THE ACTUAL ARTICLE for every top story and use its lede — the real news, in the
        // outlet's own words — as the summary Junior speaks. (The feed blurb is only the fallback.)
        ...need.map(async r => {
          const article = await fetchStorySummary(r.url)
          if (article && article.length > 70) r.articleSummary = article
        }),
      ]),
      new Promise(res => setTimeout(res, capMs)),
    ])
  } catch {}
  // The summary = the ACTUAL ARTICLE'S lede (read + summarized) → the feed blurb if it's real → other
  // outlets' framing → empty (headline-led). Complete sentences, never a headline echo, never HTML.
  for (const r of rows) {
    if (!r.summary) {
      if (r.articleSummary) { r.summary = r.articleSummary }
      else {
        let d = (r.desc || '').trim()
        const titleWords = new Set(String(r.title).toLowerCase().split(/\W+/).filter(w => w.length > 3))
        const novel = d.toLowerCase().split(/\W+/).filter(w => w.length > 3 && !titleWords.has(w))
        const usable = d.length > 55 && novel.length >= 6 && !GENERIC_DESC.test(d) && !/^https?:|<a /i.test(d)
        r.summary = usable ? trimToSentence(d) : briefFromRelated(r.related, r.title)
      }
    }
    if (!r.images && r.image) r.images = [r.image]
  }
  return rows
}

// EXPLAINER → the universal InfoDeck for "tell me about X". Reads the real source (Wikipedia summary)
// + images, so ANY topic gets the same rich narrated deck news uses. Same story shape → same Mac path.
async function wikiSummary(topic) {
  const get = t => fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t)}`,
    { headers: { 'User-Agent': 'Junior/1.0 (personal assistant)' }, signal: AbortSignal.timeout(5000) })
    .then(r => r.ok ? r.json() : null).catch(() => null)
  let w = await get(topic)
  if (!w?.extract) {
    // Resolve the real page via Wikipedia search (handles articles, aliases, casing).
    const s = await fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(topic)}&format=json&srlimit=1`,
      { headers: { 'User-Agent': 'Junior/1.0' }, signal: AbortSignal.timeout(5000) }).then(r => r.json()).catch(() => null)
    const hit = s?.query?.search?.[0]?.title
    if (hit) w = await get(hit)
  }
  return w?.extract ? w : null
}

export async function explainerCard(cmd = '') {
  let topic = String(cmd).replace(/^(?:junior[,: ]+)?(tell me about|who (?:is|was|are|were)|what (?:is|are|was) (?:a |an |the )?|explain(?: to me)?|give me (?:a |an )?(?:brief|rundown|overview|explainer)(?: (?:on|of|about))?)\s+/i, '')
    .replace(/^(the|a|an)\s+/i, '').replace(/[?.!]+$/, '').trim()
  if (topic.length < 2) return null
  try {
    const wiki = await wikiSummary(topic)
    if (!wiki || !wiki.extract) return null
    const item = {
      title: wiki.title || topic,
      summary: trimToSentence(stripHtml(wiki.extract), 340),
      url: wiki.content_urls?.desktop?.page || '',
      source: 'Wikipedia',
      image: wiki.originalimage?.source || wiki.thumbnail?.source || null,
    }
    try {
      const { imageSearch } = await import('../tools/webSearch.js')
      const imgs = await Promise.race([imageSearch(topic, 4), new Promise(res => setTimeout(() => res([]), 4000))])
      const urls = [...(item.image ? [item.image] : []), ...(imgs || []).map(i => i.image || i.url).filter(Boolean)]
      if (urls.length) { item.images = [...new Set(urls)].slice(0, 4); item.image = item.images[0] }
    } catch {}
    return { kind: 'story', story: [item], actions: [{ label: 'Read more', command: `search ${topic}` }] }
  } catch { return null }
}

// ── SHOPPING DECK: explore → RANKED OPTIONS in the narrated deck ────────────────
// Renders specific ranked product picks as the SAME story deck as news/explainer — image left, price +
// why right, browse by voice or arrows, best pick first. It's FAST and RELIABLE by design: live scraping
// of Amazon/Flipkart is bot-blocked and slow (~50s), so the deck instead asks the model for real,
// specific models (it reliably names "ASICS Gel-Contend 9", "adidas Adizero SL" etc. with reasons + an
// approx price) and enriches each with a real image (imageSearch) + a shopping link. It's honest —
// prices are "~approx"; the DEEP, live-priced, stop-before-pay checkout is the conversational buy loop,
// reached from the deck's "Buy the <pick>" action (`buy <model>`). The larder caches it; the warmer
// keeps recurring shopping topics warm — so a repeat ask is instant.
function shortName(s, n = 42) { s = String(s || '').trim(); return s.length > n ? s.slice(0, n - 1).trim() + '…' : s }

// Parse the budget INTENT from the query — "under X" is a ceiling, "around X" a target band, "between
// X and Y" a range, "over X" a floor. So Junior honours "under 4000" (≤ below 4000) differently from
// "around 4000" (~₹3200–4800), instead of leaving it to the model to guess.
function parseBudget(q) {
  // Expand shorthand FIRST so "4k" / "1.5 lakh" become real numbers before matching.
  const s = String(q).toLowerCase().replace(/,/g, '')
    .replace(/(\d+(?:\.\d+)?)\s*k\b/g, (_, n) => String(Math.round(parseFloat(n) * 1000)))
    .replace(/(\d+(?:\.\d+)?)\s*(?:lakh|lac)\b/g, (_, n) => String(Math.round(parseFloat(n) * 100000)))
  let m = s.match(/(?:between|from)\s*₹?\s*(\d{3,7})\s*(?:to|and|-|–|—)\s*₹?\s*(\d{3,7})/)
  if (m) { const a = +m[1], b = +m[2]; return { min: Math.min(a, b), max: Math.max(a, b), kind: 'between' } }
  m = s.match(/(?:around|about|approx\w*|roughly|near(?:ly)?|~|circa)\s*₹?\s*(\d{3,7})/)
  if (m) { const t = +m[1]; return { min: Math.round(t * 0.8), max: Math.round(t * 1.2), target: t, kind: 'around' } }
  m = s.match(/(?:under|below|less than|upto|up ?to|within|max(?:imum)?|budget(?: of)?)\s*₹?\s*(\d{3,7})/)
  if (m) return { max: +m[1], kind: 'under' }
  m = s.match(/(?:over|above|more than|min(?:imum)?|at ?least|starting(?: at)?)\s*₹?\s*(\d{3,7})/)
  if (m) return { min: +m[1], kind: 'over' }
  m = s.match(/(?:for|₹|rs\.?|inr)\s*(\d{3,7})\b/)
  if (m) return { max: +m[1], kind: 'under' }   // bare "shoes for 4000" → treat as a ceiling
  return null
}
function budgetPhrase(b) {
  if (!b) return ''
  if (b.kind === 'between') return `priced between ₹${b.min} and ₹${b.max}`
  if (b.kind === 'around') return `priced AROUND ₹${b.target} (roughly ₹${b.min}–₹${b.max})`
  if (b.kind === 'under') return `priced UNDER ₹${b.max}`
  if (b.kind === 'over') return `priced OVER ₹${b.min}`
  return ''
}
const inBudget = (n, b) => !b || !n || ((b.max == null || n <= b.max) && (b.min == null || n >= b.min))

// Constraints beyond price that we can VERIFY against real scraped data: a rating floor and a review-count
// floor. ("5-star" is aspirational — real top products sit ~4.3+, so we treat it as ≥4.3.) Everything
// else a product cares about — storage bytes, grams, organic, pack size, water-resistance — is open-ended
// ("constraints can be anything"), so the MODEL honours those when it names the products (it knows the
// specs), and the buy loop's rankList verifies specs on the actual page before purchase.
function parseConstraints(q) {
  const s = String(q).toLowerCase()
  const c = { budget: parseBudget(q) }
  let m = s.match(/(\d(?:\.\d)?)\s*[-+]?\s*stars?\b/) || s.match(/\brating\s*(?:of|above|over|>=?|at least)?\s*(\d(?:\.\d)?)/) || s.match(/(\d(?:\.\d)?)\s*\+?\s*rating/)
  if (m) { const r = parseFloat(m[1]); c.ratingMin = r >= 4.8 ? 4.3 : r }
  else if (/\b(top|best|highly|well)[\s-]*rated\b/.test(s)) c.ratingMin = 4.3
  m = s.match(/(\d{2,7})\s*\+?\s*(?:reviews?|ratings?)\b/)
  if (m) c.reviewsMin = parseInt(m[1], 10)
  else if (/\b(well|lots of|many|plenty of|thousands? of)\s+reviews?\b/.test(s)) c.reviewsMin = 100
  return c
}
function constraintPhrase(c) {
  const parts = []
  const bp = budgetPhrase(c.budget); if (bp) parts.push(bp)
  if (c.ratingMin) parts.push(`well-rated (${c.ratingMin}★ or higher)`)
  if (c.reviewsMin) parts.push(`with at least ${c.reviewsMin} reviews`)
  return parts.join(', ')
}
const toNum = v => { const n = Number(String(v ?? '').replace(/[^\d.]/g, '')); return Number.isFinite(n) && n > 0 ? n : null }

// Ask the model for the best real, specific products for a query — ranked best-first, each with a
// one-line why + an approximate current price. Constrained to a JSON array (like the intent router).
async function shopPicks(query, constraints = null) {
  const cp = constraints ? constraintPhrase(constraints) : ''
  const prompt = `You are a shopping expert for India. List 6 real, specific, currently-available products for: "${query}".\nHONOUR EVERY CONSTRAINT in that request — price, size/weight (e.g. 200g), storage/specs (e.g. 500-byte / NTAG chip), quantity or pack size (e.g. a pack of 10), material (e.g. organic), water-resistance, and any quality bar. Pick ONLY products that genuinely meet ALL of them.${cp ? ` They must be ${cp}.` : ''}\nUse the EXACT real model name only (e.g. "Xiaomi Ultra Compact Hair Dryer", "NTAG215 NFC Tags pack of 10"). NEVER a placeholder, bracketed note, or "(specific model)" — if you don't know an exact model, pick a different real one you do know. Always give all 6.\nReply with ONLY a JSON array, no other text:\n[{"name":"<exact real model, no placeholders>","why":"<one concise line, note how it meets the key constraint>","price":"<approx e.g. ₹4,499>"}]`
  try {
    const r = await fetch(OLLAMA_URL + '/api/generate', { method: 'POST', body: JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, options: { temperature: 0.2, num_predict: 460 } }), signal: AbortSignal.timeout(18000) })
    let txt = ((await r.json()).response || '').replace(/```json|```/g, '')
    const arr = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1))
    const PLACEHOLDER = /\(?\b(specific|exact|model name|placeholder|e\.g\.|tbd|xyz|various|any\b)\b|\bmodel\)|<|>|\.\.\./i
    return Array.isArray(arr)
      ? arr.filter(p => p && p.name && String(p.name).length > 2 && !PLACEHOLDER.test(String(p.name))).slice(0, 6)
      : []
  } catch { return [] }
}

const shopQuery = (cmd) => String(cmd)
  .replace(/^(?:junior[,: ]+)?(?:find|get|show(?: me)?|buy|order|compare|recommend|suggest|which|explore)\s+(?:me\s+)?(?:are\s+)?(?:the\s+)?(?:best\s+)?/i, '')
  .replace(/\bfor me\b/i, '').replace(/[?.!]+$/, '').trim()

// Find the REAL current deal for ONE specific product across sites: locate its real product page on
// each site (web search + product-URL match), open the page and read the price. Returns the cheapest
// real listing (the "deal") + always the real product link, even when a site blocks the price read.
async function realDeal(name) {
  // Search the CLEAN base name — a marketing tail or version suffix ("5.0", "v2") on a model name makes
  // the search miss the actual product page, tanking the price-read rate.
  const q = String(name).replace(/[|(].*$/, '').replace(/\s+(v?\d+(?:\.\d+)?)\s*$/i, '').replace(/\s+/g, ' ').trim().slice(0, 70)
  if (q.length < 3) return { best: null, priced: [] }
  const { webSearch, fetchProduct } = await import('../tools/webSearch.js')
  const sites = ['flipkart.com', 'croma.com', 'amazon.in']   // flipkart/croma read cleanly; amazon gives the link
  const readPrice = async url => {
    try {
      const pg = await Promise.race([fetchProduct(url, { timeout: 7000 }), new Promise(r => setTimeout(() => r(null), 7500))])
      if (pg && pg.price) { const n = Number(String(pg.price).replace(/[^\d.]/g, '')) || null; if (n) return n }
    } catch {}
    return null
  }
  const hits = await Promise.all(sites.map(async site => {
    try {
      const rs = await Promise.race([webSearch(`${q} price site:${site}`, 5), new Promise(r => setTimeout(() => r([]), 6000))]) || []
      const cands = rs.filter(h => h.url && (/\/(dp|gp|p|product|buy|item)\//i.test(h.url) || h.url.includes(site))).slice(0, 2)
      if (!cands.length) return null
      for (const prod of cands) {   // try up to 2 product URLs — first hit that yields a price wins
        const n = await readPrice(prod.url)
        if (n) return { site: site.split('.')[0], url: prod.url, price: `₹${n.toLocaleString('en-IN')}`, priceNum: n }
      }
      return { site: site.split('.')[0], url: cands[0].url, price: null, priceNum: null }   // link, no price
    } catch { return null }
  }))
  const valid = hits.filter(Boolean)
  const priced = valid.filter(h => h.priceNum).sort((a, b) => a.priceNum - b.priceNum)
  return { best: priced[0] || valid[0] || null, priced }
}

// Accessory / knockoff / compatible-with listings — never the actual product, and usually much cheaper,
// which is exactly why a naive "cheapest match" grabs them. Reject them outright.
const ACCESSORY_RE = /\b(case|cover|pouch|tips|ear\s?tips|eartips|silicone|protector|protective|skin|sticker|cable|charger\s+only|replacement|strap|holder|stand|guard|compatible\s+(?:with|for)|cover\s+for|for\s+(?:boat|realme|oneplus|jbl|sony|noise|nike|adidas|puma|asics))\b/i
// Does a scraped listing actually match the SPECIFIC model we searched for? (So "boAt Airdopes 132"
// takes the real 132's price — not a velpron knockoff or a ₹179 case that merely contains "boat".)
function titleMatches(title, name) {
  const t = String(title).toLowerCase()
  if (ACCESSORY_RE.test(t)) return false
  const all = String(name).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  const modelTok = all.find(w => /\d/.test(w) && w.length >= 2)   // 132, vs104, t100, c500 — the distinctive id
  if (modelTok && !t.includes(modelTok)) return false            // must carry the exact model number
  const STOP = new Set(['the', 'for', 'men', 'women', 'with', 'and', 'running', 'shoes', 'shoe', 'buds', 'bud', 'wireless', 'earbuds', 'sports', 'sport', 'new'])
  const sig = all.filter(w => w.length > 2 && !STOP.has(w))
  if (!sig.length) return true
  return sig.filter(w => t.includes(w)).length >= Math.min(2, sig.length)
}
const approxLow = (priceStr) => { const m = String(priceStr || '').replace(/,/g, '').match(/\d{3,7}/); return m ? parseInt(m[0], 10) : null }

// DEEP, REAL pricing: for each quality pick, drive Junior's REAL browser to search that exact model on
// Amazon + Flipkart and read its REAL current price + rating (the browser reads what plain fetches can't,
// incl. Amazon). Picks run sequentially (both sites in parallel per pick) so at most two browsers are up
// at once — bounded, real, no fakes. A price floor from the model's own estimate rejects accessories that
// slipped the title filter; the cheapest surviving GENUINE match is the deal.
async function deepPricePicks(picks, max = 5) {
  const web = await import('../agent/webAgent.js')
  const domains = ['amazon.in', 'flipkart.com']
  const out = []
  for (const pick of picks.slice(0, max)) {
    try {
      const floor = approxLow(pick.price)
      const lo = floor ? floor * 0.45 : 0   // reject a "match" priced far below the model's own estimate
      const lists = await Promise.all(domains.map(d =>
        web.collectPlatformParallel(d, pick.name, pick.name).then(g => (g || []).map(x => ({ ...x, platform: d }))).catch(() => [])))
      const cand = lists.flat().filter(x => x && x.priceNum && x.priceNum >= lo && titleMatches(x.title, pick.name))
      cand.sort((a, b) => a.priceNum - b.priceNum)
      out.push({ pick, best: cand[0] || null, priced: cand })
    } catch { out.push({ pick, best: null, priced: [] }) }
  }
  return out
}

// THE SHOPPING DECK: quality picks × real deal. Getting BOTH great quality AND reliable live prices out
// of a fast card turned out to be the real wall — a live CATEGORY scrape returns gamed ₹200 no-name junk
// a small model can't tell from a real brand. So the deck does what Manvir asked: NAMES FIRST, THEN GOES
// DEEP. (1) The model names the genuinely best specific products (reliable — real brands/models). (2) For
// each pick, Junior's REAL browser searches that exact model on Amazon + Flipkart and reads its REAL
// current price + rating — no approximations, no fake reviews (deepPricePicks). Result: real quality
// products, real live prices, real ratings, best-price-across-sites. Slower (real web work), but real —
// the larder caches it and the warmer pre-explores recurring asks, so repeats are instant. "Buy the top
// pick" hands to the stop-before-pay purchase loop. Where a page can't be priced, the pick still shows
// with a model estimate ("~") + a real search link, clearly distinguished from live prices.
export async function shopCard(cmd = '') {
  const query = shopQuery(cmd)
  if (query.length < 2) return null
  const cons = parseConstraints(cmd)   // budget + rating/review floors; the rest the model + buy loop enforce
  const budget = cons.budget
  try {
    const picks = await shopPicks(query, cons)   // quality spine, told ALL constraints so it picks in-spec
    if (!picks || picks.length < 2) return null
    const { imageSearch } = await import('../tools/webSearch.js')
    const cap = s => s ? s[0].toUpperCase() + s.slice(1) : ''
    // DEEP: real-browser live prices + ratings for the top picks (both sites per pick, sequential → ≤2
    // browsers). Capped at 4 so a slow site can't push past the ear's 90s timeout; the rest show as
    // clearly-labeled model estimates. The warmer pre-explores recurring asks, so repeats are instant.
    const deep = await deepPricePicks(picks, 4).catch(() => [])
    const byName = new Map(deep.map(d => [d.pick.name, d]))
    const items = await Promise.all(picks.slice(0, 6).map(async (p) => {
      const d = byName.get(p.name)
      let images = [], image = null
      try { const im = await Promise.race([imageSearch(String(p.name), 2), new Promise(r => setTimeout(() => r([]), 4500))]); images = (im || []).map(x => x.image || x.url).filter(Boolean).slice(0, 3); image = images[0] || null } catch {}
      let priceStr = '', siteName = '', url = '', real = false, ratingStr = '', priceNum = null, ratingNum = null, reviewsNum = null
      if (d?.best) {
        real = true; priceNum = d.best.priceNum; ratingNum = toNum(d.best.rating); reviewsNum = toNum(d.best.reviews)
        priceStr = `₹${d.best.priceNum.toLocaleString('en-IN')}`
        siteName = cap((d.best.platform || '').split('.')[0]); url = d.best.url || ''
        ratingStr = d.best.rating ? `${d.best.rating}★${d.best.reviews ? ` (${d.best.reviews})` : ''}` : ''
      } else {
        priceStr = p.price ? `~${String(p.price).replace(/^~+/, '').trim()}` : ''
        priceNum = approxLow(p.price)   // estimate → lenient budget check only
        url = `https://www.google.com/search?q=${encodeURIComponent(String(p.name) + ' buy india')}`
      }
      // CONSTRAINT CHECK. Budget: real price exact, estimate lenient (low end). Rating/reviews: only a REAL
      // scraped value counts as "meets" — a pick we couldn't price is UNVERIFIED for those, never claimed
      // to pass. Violations are flagged + sunk, not hidden; unverified sit between met and violated.
      const flags = []
      let violated = false, unverified = false
      if (budget && priceNum && !inBudget(priceNum, budget)) { violated = true; flags.push(budget.max ? `over ₹${budget.max.toLocaleString('en-IN')}` : 'off-budget') }
      if (cons.ratingMin) {
        if (ratingNum == null) { unverified = true; flags.push('rating unverified') }
        else if (ratingNum < cons.ratingMin) { violated = true; flags.push(`${ratingNum}★ < ${cons.ratingMin}★`) }
      }
      if (cons.reviewsMin) {
        if (reviewsNum == null) { if (!unverified) { unverified = true; flags.push('reviews unverified') } }
        else if (reviewsNum < cons.reviewsMin) { violated = true; flags.push(`${reviewsNum} reviews < ${cons.reviewsMin}`) }
      }
      const deal = (d?.priced?.length || 0) > 1 ? `best of ${d.priced.length}` : ''
      const head = [priceStr, ratingStr, deal, ...flags].filter(Boolean).join(' · ')
      // BEST-among-the-right ranking key: verified real quality (rating × review-trust) wins; unverified/violated fall.
      const quality = (ratingNum || 0) * (0.5 + 0.5 * Math.min(reviewsNum || 0, 1000) / 1000)
      return {
        story: {
          title: shortName(p.name, 90),
          summary: trimToSentence([head, stripHtml(p.why || '')].filter(Boolean).join(' — '), 260),
          url, source: siteName, image, images,
        },
        real, violated, unverified, quality,
      }
    }))
    const clean = items.filter(x => x.story.title)
    if (clean.length < 2) return null
    // TIERS: fully-satisfying (met all, real-verified) → unverified → violated. Within the top tier, rank by
    // real QUALITY (the BEST, not just a right one). Nothing hidden — violated items still show, flagged.
    const met = clean.filter(x => !x.violated && !x.unverified).sort((a, b) => b.quality - a.quality)
    const unv = clean.filter(x => !x.violated && x.unverified)
    const bad = clean.filter(x => x.violated)
    const ranked = [...met, ...unv, ...bad]
    const rec = ranked[0]
    if (rec && !rec.story.source) rec.story.source = 'Top pick'
    const recName = rec?.story.title || picks[0].name
    const story = ranked.map(x => x.story)
    console.log(`[shopCard] ${story.length} picks — ${met.length} meet all, ${unv.length} unverified, ${bad.length} off-constraint${budget ? ` · budget ${budget.kind}` : ''}${cons.ratingMin ? ` · ≥${cons.ratingMin}★` : ''}${cons.reviewsMin ? ` · ≥${cons.reviewsMin} rev` : ''} — top "${shortName(recName, 40)}"`)
    return {
      kind: 'story', story, shop: true, real: clean.some(x => x.real), recommended: recName,
      constraints: constraintPhrase(cons) || undefined,
      actions: [
        { label: `Buy the ${shortName(recName, 30)}`, command: `buy ${recName}` },
        { label: 'Deep-explore live', command: `find me the best ${query}` },
      ],
    }
  } catch (e) { console.warn('[shopCard]', e.message); return null }
}

export async function newsCard(reply = '') {
  // Prefer the freshly fetched rows (they carry URLs; the text reply doesn't)
  if (_newsCache.rows.length && Date.now() - _newsCache.at < 10 * 60 * 1000) {
    await enrichNewsStories(_newsCache.rows)
    return { kind: 'news', news: _newsCache.rows, actions: dynamicNewsActions(_newsCache.rows) }
  }
  const lines = String(reply).split('\n').map(l => l.trim()).filter(Boolean)
  const items = []
  for (const l of lines) {
    const m = l.match(/^(?:[•\-*]|\d+[.)])\s+(.{10,})$/)
    if (!m) continue
    let rest = m[1]
    const url = rest.match(/https?:\/\/\S+/)?.[0] || null
    if (url) rest = rest.replace(url, '').trim()
    let source = null
    const src = rest.match(/[—–-]\s*([A-Z][A-Za-z .]{2,24})$/)
    if (src) { source = src[1].trim(); rest = rest.slice(0, src.index).trim() }
    rest = rest.replace(/[()\[\]]+\s*$/, '').trim()
    if (rest.length >= 10) items.push({ title: rest, source, url })
  }
  if (items.length < 2) return null
  const rows = items.slice(0, 10)
  await enrichNewsStories(rows)
  return { kind: 'news', news: rows, actions: dynamicNewsActions(rows) }
}

// ── WEATHER: open-meteo now + 5-day, with real day/date labels ────────────────
const WMO = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 80: 'Showers', 81: 'Showers', 82: 'Heavy showers',
  95: 'Thunderstorm', 96: 'Thunderstorm', 99: 'Thunderstorm' }
const wmoIcon = (c, night = false) =>
  c === 0 ? (night ? 'moon.stars.fill' : 'sun.max.fill')
  : c <= 2 ? 'cloud.sun.fill' : c === 3 ? 'cloud.fill' : c <= 48 ? 'cloud.fog.fill'
  : c <= 65 ? 'cloud.rain.fill' : c <= 75 ? 'cloud.snow.fill' : c <= 82 ? 'cloud.heavyrain.fill' : 'cloud.bolt.rain.fill'

export async function weatherCard(cmd = '') {
  try {
    // ONE weather source (src/tools/weather.js): identical numbers + location to what Junior speaks.
    const { getWeather } = await import('../tools/weather.js')
    const w = await getWeather(cmd)
    if (!w) return null
    const dateLabel = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' })
    // Forecast strip = tomorrow onward (today already shown big up top); today's rain rides the
    // now-block via rainTodayPct so the card's rain matches the spoken "rain chance X%".
    const days = (w.days || []).slice(1, 6)
    return { kind: 'weather', weather: {
        place: w.place, dateLabel, tempC: w.tempC, feelsC: w.feelsC,
        condition: w.condition, icon: w.icon,
        humidity: w.humidity, windKmh: w.windKmh, rainTodayPct: w.rainTodayPct, days },
      actions: [{ label: 'Going out?', command: 'am i good to go out' },
                { label: 'This week', command: 'weekly forecast' }] }
  } catch { return null }
}

// ── CALLS: recent call log, names from macOS Contacts + memory ────────────────
// The people-memory only knows a handful of numbers; the Mac's Contacts DB knows
// them all (synced from the iPhone). Read it directly, cache 12h.
let _contactsCache = { at: 0, map: {} }
export function contactsNameFor(number) {
  const tail = String(number).replace(/\D/g, '').slice(-10)
  return contactsMap()[tail] || null
}
function contactsMap() {
  if (Object.keys(_contactsCache.map).length && Date.now() - _contactsCache.at < 12 * 3600 * 1000) return _contactsCache.map
  const map = {}
  try {
    const dbs = []
    const base = path.join(HOME, 'Library', 'Application Support', 'AddressBook')
    const srcDir = path.join(base, 'Sources')
    try { for (const d of fss.readdirSync(srcDir)) { const p = path.join(srcDir, d, 'AddressBook-v22.abcddb'); if (fss.existsSync(p)) dbs.push(p) } } catch {}
    const rootDb = path.join(base, 'AddressBook-v22.abcddb')
    if (fss.existsSync(rootDb)) dbs.push(rootDb)
    for (const db of dbs) {
      try {
        const out = execFileSync('sqlite3', [db,
          "SELECT COALESCE(r.ZFIRSTNAME,'') || ' ' || COALESCE(r.ZLASTNAME,''), p.ZFULLNUMBER FROM ZABCDRECORD r JOIN ZABCDPHONENUMBER p ON p.ZOWNER = r.Z_PK"],
          { encoding: 'utf8', timeout: 10000 })
        for (const line of out.split('\n')) {
          const [name, num] = line.split('|')
          if (!name?.trim() || !num) continue
          const tail = num.replace(/\D/g, '').slice(-10)
          if (tail.length === 10 && !map[tail]) map[tail] = name.trim()
        }
      } catch {}
    }
  } catch {}
  if (Object.keys(map).length) _contactsCache = { at: Date.now(), map }
  return map
}

export async function callsCard(limit = 8) {
  const CALLDB = path.join(HOME, 'Library', 'Application Support', 'CallHistoryDB', 'CallHistory.storedata')
  let rows
  try {
    const out = execFileSync('sqlite3', [CALLDB,
      `SELECT ZADDRESS, datetime(ZDATE+978307200,'unixepoch','localtime'), ZANSWERED, ZORIGINATED FROM ZCALLRECORD ORDER BY ZDATE DESC LIMIT ${Math.min(+limit || 8, 25)}`],
      { encoding: 'utf8', timeout: 8000 })
    rows = out.trim().split('\n').filter(Boolean)
  } catch { return null }
  if (!rows.length) return null
  let people = {}
  try {
    const { loadContext } = await import('../agent/memory.js')
    people = (await loadContext(['people']))?.people || {}
  } catch {}
  const contacts = contactsMap()
  const nameFor = (num) => {
    const tail = String(num).replace(/\D/g, '').slice(-10)
    if (contacts[tail]) return contacts[tail]
    for (const [k, v] of Object.entries(people)) {
      const p = String(v?.phone || '').replace(/\D/g, '').slice(-10)
      if (p && p === tail) return v?.name || k
    }
    return null
  }
  const calls = rows.map(r => {
    const [num, dt, answered, originated] = r.split('|')
    return { name: nameFor(num), number: num, when: dt,
             outgoing: originated === '1', missed: answered === '0' && originated === '0' }
  })
  return { kind: 'calls', calls,
           actions: [{ label: 'Unknown callers', command: 'any unknown numbers in my recent calls' }] }
}

// ── COMPARE: any markdown table in the reply → structured table ───────────────
export function compareCard(reply = '') {
  const lines = String(reply).split('\n')
  const start = lines.findIndex(l => /^\s*\|.+\|\s*$/.test(l))
  if (start === -1 || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[start + 1] || '')) return null
  const parse = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim().replace(/\*\*/g, ''))
  const columns = parse(lines[start])
  const rows = []
  for (let i = start + 2; i < lines.length && /^\s*\|.+\|\s*$/.test(lines[i]); i++) rows.push(parse(lines[i]))
  if (!rows.length) return null
  return { kind: 'compare', compare: { columns, rows: rows.slice(0, 12) }, actions: [] }
}

// ── EXTERNAL COMPARE: "compare A vs B" of things Junior doesn't have local data for.
// Web-search each side, then let the model synthesize a comparison TABLE from the snippets
// (which compareCard then renders). Quick search by default; deep = more results + read pages.
// Returns { context } to inject, or null if it isn't an external A-vs-B compare.
export async function externalCompareContext(message, { deep = false } = {}) {
  const m = String(message)
  // "compare X and Y" / "X vs Y" / "difference between X and Y"
  const pair = m.match(/\bcompare\s+(.+?)\s+(?:vs\.?|versus|and|with|to)\s+(.+?)(?:\s+in\s+a\s+table|\s+for\s+me)?\s*\??\s*$/i)
    || m.match(/\bdifference between\s+(.+?)\s+and\s+(.+?)\s*\??\s*$/i)
    || m.match(/\b(.+?)\s+(?:vs\.?|versus)\s+(.+?)\s*\??\s*$/i)
  if (!pair) return null
  const a = pair[1].trim().replace(/^(the|a|an)\s+/i, ''), b = pair[2].trim().replace(/^(the|a|an)\s+/i, '')
  if (!a || !b || a.length > 60 || b.length > 60) return null
  try {
    const { webSearch } = await import('../tools/webSearch.js')
    const n = deep ? 6 : 3
    const [ra, rb] = await Promise.all([
      webSearch(`${a} specifications features details`, n),
      webSearch(`${b} specifications features details`, n),
    ])
    const fmt = (r) => {
      const arr = Array.isArray(r) ? r : (r?.results || [])
      return arr.slice(0, n).map(x => `- ${x.title || ''}: ${(x.snippet || x.description || x.body || '').slice(0, 200)}`).join('\n')
    }
    const ca = fmt(ra), cb = fmt(rb)
    if (!ca && !cb) return null
    return { a, b, context: `Search results for ${a}:\n${ca}\n\nSearch results for ${b}:\n${cb}` }
  } catch { return null }
}

// ── GALLERY: ≥2 images in this turn's blocks → one swipeable grid ─────────────
export function galleryCard(blocks = []) {
  const imgs = []
  for (const b of blocks || []) {
    if (b?.type !== 'cards') continue
    for (const cd of b.cards || []) if (cd?.image) imgs.push({ url: cd.image, title: cd.title || null })
  }
  if (imgs.length < 2) return null
  return { kind: 'gallery', gallery: imgs.slice(0, 24), actions: [] }
}

// ── PAYMENT: pending order approval → dedicated approve card ──────────────────
export async function paymentCard() {
  try {
    const { getPendingPayment } = await import('../agent/actionLayer.js')
    const p = getPendingPayment()
    if (!p) return null
    return { kind: 'payment', payment: { item: p.productName || 'Order', total: p.total != null ? String(p.total) : null },
             actions: [{ label: 'Approve & place order', command: 'approve', style: 'approve' },
                       { label: 'Cancel order', command: 'cancel the order', style: 'cancel' }] }
  } catch { return null }
}

// ── Router: category (+ cmd/reply/blocks) → the one card for this message ─────
export async function buildCard(category, cmd = '', reply = '', blocks = []) {
  try {
    // user control: global "cards off" + per-message "as text / in plain text"
    if (uiPrefs().cards === false) return null
    if (/\b(?:as|in)\s+(?:plain\s+)?text\b|\bno\s+cards?\b/i.test(String(cmd))) return null
    // payment outranks everything — an order waiting on money is THE message
    const pay = await paymentCard()
    if (pay) return pay
    const gal = galleryCard(blocks)
    if (gal) return gal
    switch (category) {
      case 'music': {
        const m = await musicNow()
        return m.state !== 'stopped'
          ? { kind: 'music', music: m, actions: [] }
          : null
      }
      case 'sleep':   return sleepCard(cmd)
      case 'health':  return healthCard()
      case 'workouts':return workoutCard()
      case 'battery': return batteryCard(cmd)
      case 'storage': return storageCard(cmd)
      case 'system':  return systemCard(cmd)
      case 'wifi':    return wifiCard()
      case 'weather': return await weatherCard(cmd)
      case 'calls':   return await callsCard()
      case 'news':    return await newsCard(reply)
      case 'explainer': return await explainerCard(cmd)
      case 'shop':    return await shopCard(cmd)
      case 'compare': return compareCard(reply)
      default:        return compareCard(reply)   // any reply with a real table gets the table UI
    }
  } catch (e) {
    console.warn('[cards] build failed:', e.message)
    return null
  }
}
