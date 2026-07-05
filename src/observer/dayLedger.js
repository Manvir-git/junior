/**
 * dayLedger.js — the missing UNDERSTAND layer.
 *
 * Junior observed everything (app sessions, music, watching, health) but never turned
 * the raw logs into knowledge of the day: what Manvir did, when, for how long, when he
 * was away, what played while he worked, phone-vs-Mac. This module reads the sources
 * that actually work and writes one ledger per day:
 *
 *   ~/.junior/day_ledger/YYYY-MM-DD.json
 *   {
 *     date, firstActivity, lastActivity,
 *     timeline:    [{ from, to, category, label, minutes }]   // merged blocks + away gaps
 *     totals:      { coding: min, browsing: min, watching: min, chat: min, ai_work: min, media: min, other: min, away: min }
 *     music:       { plays, completed, skipped, byDevice, whileDoing, topArtists }
 *     watching:    [{ title, platform, minutes }]
 *     summaryText: human-readable day story (chat + memory browser render this)
 *   }
 *
 * Sources: mac_activity.json (full-fidelity, ~24h rolling — fine for today/yesterday;
 * daily events/*.jsonl app_session records take over for history now that the
 * starvation bug is fixed), watch_history.jsonl, song_registry plays[].
 *
 * Consumers: scheduler (rebuild every 30 min + finalize at 03:10), /memory-browser
 * ("lifestyle" section), agentLoop day-summary gate, memorySynthesizer trends.
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { FILES } from '../constants.js'

const JUNIOR_DIR = path.join(homedir(), '.junior')
const LEDGER_DIR = path.join(JUNIOR_DIR, 'day_ledger')
const EVENTS_DIR = path.join(JUNIOR_DIR, 'events')

// ── Categorisation ─────────────────────────────────────────────────────────────

const CATS = ['coding', 'ai_work', 'watching', 'chat', 'browsing', 'media', 'other']

function categorize(app = '', title = '', url = '') {
  const a = app.toLowerCase()
  const hay = `${title} ${url}`.toLowerCase()
  // Locked screen / screensaver = not at the Mac. Without this, an overnight lock shows
  // up as a 4-hour "other stuff (loginwindow)" block.
  if (/^(loginwindow|screensaverengine|lockscreen)/.test(a)) return 'away'
  if (/\b(code|cursor|xcode|terminal|iterm|warp|android studio)\b/.test(a)) return 'coding'
  if (/vlc/.test(a)) return 'watching'
  if (/music|spotify/.test(a) || /music\.youtube|youtube music/.test(hay)) return 'media'
  if (/whatsapp|messages|telegram|discord/.test(a) || /whatsapp/.test(hay)) return 'chat'
  if (/netflix|primevideo|prime video|hotstar|jiocinema|streamzy/.test(hay)) return 'watching'
  if (/youtube/.test(hay)) return 'watching'
  if (/claude|chatgpt|gemini\.google|perplexity/.test(hay)) return 'ai_work'
  if (/chrome|safari|brave|edge|firefox/.test(a)) return 'browsing'
  return 'other'
}

const AWAY_GAP_MIN  = 15   // no Mac activity this long = away (from the Mac, at least)
const MERGE_GAP_MIN = 3    // same-category sessions this close merge into one block
const MIN_BLOCK_MIN = 5    // timeline shows blocks this big; smaller ones still count in totals

// ── Source readers ─────────────────────────────────────────────────────────────

function readJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }

// His day runs on IST; timestamps are stored UTC. Bucket by IST calendar date or a
// past-midnight coding session lands on the wrong day.
function istDate(iso) {
  try { return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) } catch { return '' }
}
export function todayIST() { return istDate(new Date().toISOString()) }
function readLines(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

// App sessions for a date: mac_activity (rolling, precise) + daily event file (durable).
// Deduped by start-timestamp so days covered by both sources don't double-count.
function sessionsFor(dateStr) {
  const out = []
  const seen = new Set()
  for (const s of readJson(FILES.MAC_ACTIVITY, [])) {
    if (istDate(s.start) !== dateStr) continue
    seen.add(s.start)
    out.push({ start: s.start, app: s.app, title: s.title || '', url: s.url || null, sec: s.duration_sec || 0 })
  }
  // Event files are named by UTC date; an IST day spans two of them.
  const prevUtc = new Date(new Date(`${dateStr}T00:00:00+05:30`).getTime() - 3600000).toISOString().slice(0, 10)
  const eventLines = [...readLines(path.join(EVENTS_DIR, `${prevUtc}.jsonl`)),
                      ...readLines(path.join(EVENTS_DIR, `${dateStr}.jsonl`))]
  for (const e of eventLines) {
    if (e.event !== 'app_session' || istDate(e.ts) !== dateStr) continue
    // app_session is logged at session END with its duration — reconstruct the start
    const start = new Date(new Date(e.ts).getTime() - (e.data?.duration_sec || 0) * 1000).toISOString()
    if (seen.has(start)) continue
    out.push({ start, app: e.data?.app, title: e.data?.windowTitle || '', url: e.data?.url || null, sec: e.data?.duration_sec || 0 })
  }
  out.sort((a, b) => a.start.localeCompare(b.start))
  return out
}

// ── Core build ─────────────────────────────────────────────────────────────────

export function buildDayLedger(dateStr = todayIST()) {
  const sessions = sessionsFor(dateStr)
  if (!sessions.length) return null

  // Timeline: walk sessions → merge into category blocks, insert away gaps
  const blocks = []
  const totals = Object.fromEntries([...CATS, 'away'].map(c => [c, 0]))
  let cur = null

  for (const s of sessions) {
    const cat = categorize(s.app, s.title, s.url)
    const t0 = new Date(s.start).getTime()
    const t1 = t0 + s.sec * 1000
    totals[cat] += s.sec / 60

    if (cur) {
      const gapMin = (t0 - cur.end) / 60000
      if (gapMin >= AWAY_GAP_MIN) {
        blocks.push(cur)
        blocks.push({ category: 'away', start: cur.end, end: t0, labels: {} })
        totals.away += gapMin
        cur = null
      } else if (cur.category === cat && gapMin < MERGE_GAP_MIN) {
        cur.end = Math.max(cur.end, t1)
        cur.labels[s.app] = (cur.labels[s.app] || 0) + s.sec
      } else if (cur.category !== cat) {
        blocks.push(cur)
        cur = null
      } else {
        cur.end = Math.max(cur.end, t1)
        cur.labels[s.app] = (cur.labels[s.app] || 0) + s.sec
      }
    }
    if (!cur) cur = { category: cat, start: t0, end: t1, labels: { [s.app]: s.sec } }
  }
  if (cur) blocks.push(cur)

  // 12-hour display (his call: "change to 12h") — logic below parses the leading hour
  // with parseInt, which still works on "6:19 am".
  const hhmm = ms => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).replace(/\s?([AP])M/i, m => ' ' + m.trim().toLowerCase())
  const timeline = blocks
    .map(b => ({
      from: hhmm(b.start),
      to: hhmm(b.end),
      category: b.category,
      label: b.category === 'away' ? 'away from Mac'
        : Object.entries(b.labels).sort((a, c) => c[1] - a[1])[0]?.[0] || '',
      minutes: +((b.end - b.start) / 60000).toFixed(0),
    }))
    .filter(b => b.minutes >= MIN_BLOCK_MIN)

  // Music for the day, correlated against the timeline
  const music = { plays: 0, completed: 0, skipped: 0, byDevice: {}, whileDoing: {}, topArtists: [] }
  const artistCount = {}
  const blockAt = ts => blocks.find(b => ts >= b.start && ts < b.end)
  for (const song of readJson(FILES.SONG_REGISTRY, [])) {
    for (const p of (song.plays || [])) {
      if (p.date !== dateStr) continue
      music.plays++
      if (p.action === 'completed') music.completed++
      if (p.action === 'skipped') music.skipped++
      const dev = p.device || 'mac'
      music.byDevice[dev] = (music.byDevice[dev] || 0) + 1
      artistCount[song.artist] = (artistCount[song.artist] || 0) + 1
      if (p.time) {
        const ts = new Date(`${p.date}T${p.time}:00+05:30`).getTime()
        const b = blockAt(ts)
        const ctx = b ? b.category : 'away'
        music.whileDoing[ctx] = (music.whileDoing[ctx] || 0) + 1
      }
    }
  }
  music.topArtists = Object.entries(artistCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([a]) => a)

  // Places for the day (location_log points → visits: consecutive same-area ≥20 min)
  const places = []
  {
    const pts = readLines(path.join(JUNIOR_DIR, 'location_log.jsonl'))
      .filter(p => istDate(p.ts) === dateStr)
    let v = null
    const flushVisit = (endTs) => {
      if (!v) return
      const mins = (new Date(endTs) - new Date(v.start)) / 60000
      if (mins >= 20) places.push({ area: v.area || v.context || 'unknown', from: hhmm(new Date(v.start).getTime()), minutes: Math.round(mins) })
      v = null
    }
    for (const p of pts) {
      const label = p.area || p.context || 'unknown'
      if (v && (v.area || v.context || 'unknown') === label) { v.last = p.ts; continue }
      flushVisit(p.ts)
      v = { area: p.area, context: p.context, start: p.ts, last: p.ts }
    }
    if (v) flushVisit(new Date().toISOString())
  }

  // Calls for the day (Continuity call log via phoneChannels)
  const calls = { total: 0, missed: 0, minutes: 0, people: {} }
  for (const c of readLines(path.join(JUNIOR_DIR, 'call_log.jsonl'))) {
    if (istDate(c.ts || '') !== dateStr) continue
    calls.total++
    if (!c.answered && c.direction === 'incoming') calls.missed++
    calls.minutes += (c.seconds || 0) / 60
    const who = c.name || c.number
    if (who) calls.people[who] = (calls.people[who] || 0) + 1
  }
  calls.minutes = Math.round(calls.minutes)

  // Watching for the day
  const watching = []
  for (const w of readLines(FILES.WATCH_HISTORY)) {
    if (istDate(w.startedAt || '') !== dateStr) continue
    const hit = watching.find(x => x.title === (w.title || '?') && x.platform === w.platform)
    if (hit) hit.minutes += w.minutes || 0
    else watching.push({ title: w.title || '?', platform: w.platform, minutes: w.minutes || 0 })
  }
  watching.sort((a, b) => b.minutes - a.minutes)

  const ledger = {
    date: dateStr,
    builtAt: new Date().toISOString(),
    firstActivity: hhmm(new Date(sessions[0].start).getTime()),
    lastActivity: hhmm(new Date(sessions[sessions.length - 1].start).getTime()
      + (sessions[sessions.length - 1].sec || 0) * 1000),
    timeline,
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Math.round(v)])),
    music,
    calls,
    places,
    watching: watching.map(w => ({ ...w, minutes: Math.round(w.minutes) })),
  }
  ledger.summaryText = renderDayLedger(ledger)

  fs.mkdirSync(LEDGER_DIR, { recursive: true })
  const tmp = path.join(LEDGER_DIR, `.${dateStr}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2))
  fs.renameSync(tmp, path.join(LEDGER_DIR, `${dateStr}.json`))
  return ledger
}

export function readDayLedger(dateStr) {
  return readJson(path.join(LEDGER_DIR, `${dateStr}.json`), null)
}

// ── Human-readable day story ───────────────────────────────────────────────────

const CAT_LABEL = {
  coding: 'coding', ai_work: 'AI/Claude work', watching: 'watching', chat: 'chatting',
  browsing: 'browsing', media: 'music apps', other: 'other stuff', away: 'away from Mac',
}

export function renderDayLedger(l) {
  if (!l) return null
  const lines = []
  lines.push(`${l.date} — active ${l.firstActivity} to ${l.lastActivity}`)
  const tot = Object.entries(l.totals).filter(([, v]) => v >= 5).sort((a, b) => b[1] - a[1])
  lines.push('Time: ' + tot.map(([k, v]) => `${CAT_LABEL[k] || k} ${Math.floor(v / 60) ? `${Math.floor(v / 60)}h${v % 60 ? v % 60 + 'm' : ''}` : v + 'm'}`).join(' · '))
  const tl = l.timeline.filter(b => b.minutes >= 15).slice(0, 14)
  if (tl.length) lines.push('Day: ' + tl.map(b => `${b.from} ${CAT_LABEL[b.category] || b.category}${b.category !== 'away' && b.label ? ` (${b.label})` : ''} ${b.minutes}m`).join(' → '))
  if (l.music.plays) {
    const dev = Object.entries(l.music.byDevice).map(([d, n]) => `${d === 'mac' ? 'Mac' : d.replace(/_/g, ' ')} ${n}`).join(', ')
    const whl = Object.entries(l.music.whileDoing).sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([c, n]) => `${n} while ${CAT_LABEL[c] || c}`).join(', ')
    lines.push(`Music: ${l.music.plays} plays (${l.music.completed} full, ${l.music.skipped} skips) on ${dev}${whl ? ` — ${whl}` : ''}${l.music.topArtists.length ? `; top: ${l.music.topArtists.slice(0, 3).join(', ')}` : ''}`)
  }
  if (l.watching?.length) {
    lines.push('Watched: ' + l.watching.slice(0, 4).map(w => `${w.title} (${w.minutes}m)`).join(' · '))
  }
  if (l.calls?.total) {
    const who = Object.entries(l.calls.people).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n]) => n).join(', ')
    lines.push(`Calls: ${l.calls.total} (${l.calls.minutes}m on the phone${l.calls.missed ? `, ${l.calls.missed} missed` : ''})${who ? ` — ${who}` : ''}`)
  }
  if (l.places?.length) {
    lines.push('Places: ' + l.places.slice(0, 5).map(p => `${p.area} from ${p.from} (${p.minutes}m)`).join(' · '))
  }
  return lines.join('\n')
}

// ── Conversational day story ───────────────────────────────────────────────────
// renderDayLedger is a data block — fine for the Memory tab, terrible when Junior
// SPEAKS it ("active 00:38 to 00:09, coding 10h43m..." — his words: "sounds really
// bad and non understandable"). This renders the same facts as talk. Deterministic
// (no model → no invented numbers), sentences assembled only from what happened.

function natMin(m) {
  if (m < 60) return `${Math.round(m)} minutes`
  const h = m / 60
  const whole = Math.floor(h)
  const frac = h - whole
  if (frac < 0.25) return whole === 1 ? 'an hour' : `${whole} hours`
  if (frac < 0.75) return whole === 0 ? 'about half an hour' : `${whole} and a half hours`
  return `almost ${whole + 1} hours`
}

function natTime(hhmmStr) {
  if (/am|pm/i.test(hhmmStr || '')) return hhmmStr   // already 12h — pass through
  const [h, m] = (hhmmStr || '').split(':').map(Number)
  if (!Number.isFinite(h)) return hhmmStr
  const ampm = h < 12 ? 'am' : 'pm'
  const h12 = h % 12 === 0 ? 12 : h % 12
  return m === 0 ? `${h12} ${ampm}` : `${h12}:${String(m).padStart(2, '0')} ${ampm}`
}

export function renderDayStory(l, { today = false } = {}) {
  if (!l) return null
  const s = []
  const t = l.totals || {}
  const build = (t.coding || 0) + (t.ai_work || 0)
  const day = today ? 'So far today' : 'Yesterday'

  // Opening: the day's dominant activity
  const cats = [['building', build], ['watching stuff', t.watching || 0], ['browsing', t.browsing || 0], ['chatting', t.chat || 0]]
    .filter(([, v]) => v >= 20).sort((a, b) => b[1] - a[1])
  if (cats.length) {
    const [what, mins] = cats[0]
    const opener = what === 'building'
      ? `${day} ${today ? "it's been" : 'was'} ${mins >= 480 ? 'a heavy' : mins >= 180 ? 'a solid' : 'a light'} build day — ${natMin(mins)} of coding, mostly in ${topLabel(l, 'coding') || 'VS Code'}`
      : `${day} ${today ? "you've" : 'you'} spent most of your screen time ${what} — ${natMin(mins)}`
    const rest = cats.slice(1, 3).map(([w, m]) => `${natMin(m)} ${w === 'building' ? 'coding' : w}`)
    s.push(rest.length ? `${opener}, plus ${rest.join(' and ')}.` : `${opener}.`)
  } else if (!today) {
    s.push(`${day} was quiet on the Mac.`)
  }

  // Late-night + the long morning gap (phrased carefully — it's "off the Mac", not claimed sleep)
  if (!today) {
    const lastBlock = (l.timeline || []).filter(b => b.category !== 'away').slice(-1)[0]
    const nightWork = (l.timeline || []).find(b => b.category === 'coding' && parseInt(b.from) < 5)
    if (nightWork) s.push(`You were still at it past ${natTime(nightWork.from)}.`)
    const morningGap = (l.timeline || []).find(b => b.category === 'away' && b.minutes >= 150 && parseInt(b.from) >= 3 && parseInt(b.from) <= 9)
    if (morningGap) s.push(`You were off the Mac from about ${natTime(morningGap.from)} to ${natTime(morningGap.to)} — sleep, most likely.`)
  }

  // Music: volume + skip mood + where it played
  if (l.music?.plays >= 10) {
    const m = l.music
    const dev = Object.entries(m.byDevice || {}).sort((a, b) => b[1] - a[1])[0]?.[0]
    const devWord = dev === 'mac' ? 'the Mac' : dev ? `your ${dev.replace('iphone_', 'iPhone ').replace('_', ' ')}` : 'your phone'
    const ctx = Object.entries(m.whileDoing || {}).sort((a, b) => b[1] - a[1])[0]?.[0]
    const ctxWord = ctx === 'coding' ? ', mostly while you coded' : ctx === 'browsing' ? ', mostly while browsing' : ''
    let line = `Music ran through it — ${m.plays} songs on ${devWord}${ctxWord}`
    if (m.skipped > m.plays * 0.5) line += `, though you were skipping a lot (${m.skipped} skips — restless day?)`
    if (m.topArtists?.length) line += `. ${m.topArtists.slice(0, 2).join(' and ')} on top`
    s.push(line + '.')
  }

  // Watching
  if (l.watching?.length) {
    const known = l.watching.filter(w => w.title && w.title !== '?')
    const total = Math.round(l.watching.reduce((a, w) => a + w.minutes, 0))
    if (known.length) {
      s.push(`You watched ${known.slice(0, 2).map(w => `${w.title} (${natMin(w.minutes)})`).join(' and ')}.`)
    } else {
      const plat = l.watching[0]?.platform || 'Netflix'
      s.push(`There was ${natMin(total)} of ${plat.replace('Anime/Series', 'shows')} too — couldn't catch the title from the player.`)
    }
  }

  // Calls
  if (l.calls?.total >= 3) {
    const who = Object.entries(l.calls.people).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([n]) => n)
    s.push(`On the phone side: ${l.calls.total} calls, ${natMin(l.calls.minutes)} total${who.length ? ` — mostly ${who.join(' and ')}` : ''}${l.calls.missed ? `, ${l.calls.missed} missed` : ''}.`)
  }

  // Places
  if (l.places?.length) {
    const top = l.places.filter(p => p.minutes >= 30).slice(0, 3)
    if (top.length) s.push(`You were at ${top.map(p => `${p.area} (${natMin(p.minutes)})`).join(', ')}.`)
  }

  return s.join(' ')
}

function topLabel(l, cat) {
  const b = (l.timeline || []).filter(x => x.category === cat)
    .sort((a, c) => c.minutes - a.minutes)[0]
  return b?.label && b.label !== 'Code' ? b.label : b?.label === 'Code' ? 'VS Code' : null
}

// ── Trends: this week vs last, with deltas ─────────────────────────────────────

export function ledgerTrends(days = 7) {
  const ledgers = []
  for (let i = 0; i < days * 2; i++) {
    const d = istDate(new Date(Date.now() - i * 86400000).toISOString())
    const l = readDayLedger(d)
    if (l) ledgers.push(l)
  }
  const cur = ledgers.filter(l => l.date > istDate(new Date(Date.now() - days * 86400000).toISOString()))
  const prev = ledgers.filter(l => !cur.includes(l))
  const avg = (arr, fn) => arr.length ? arr.reduce((s, l) => s + fn(l), 0) / arr.length : null
  const metrics = {
    codingMin:  l => (l.totals.coding || 0) + (l.totals.ai_work || 0),
    watchingMin: l => l.totals.watching || 0,
    awayMin:    l => l.totals.away || 0,
    musicPlays: l => l.music?.plays || 0,
    skipRate:   l => l.music?.plays ? (l.music.skipped / l.music.plays) : 0,
  }
  const out = { daysTracked: ledgers.length, comparable: prev.length >= 3 }
  for (const [name, fn] of Object.entries(metrics)) {
    const a = avg(cur, fn), b = avg(prev, fn)
    out[name] = {
      now: a != null ? +a.toFixed(1) : null,
      before: b != null ? +b.toFixed(1) : null,
      deltaPct: (a != null && b) ? Math.round(((a - b) / b) * 100) : null,
    }
  }
  return out
}

// ── Trend story — "watching up 3h, coding down 2h — trade?" ────────────────────
// Turns week-vs-week ledger deltas into conversation, and names the cross-metric
// TRADES (time going up somewhere usually came from somewhere). Deterministic.
// Returns null until ~10 days of ledgers exist (trends need a previous week).
export function renderTrendStory(t = ledgerTrends()) {
  if (!t?.comparable) return null
  const s = []
  const sig = (m, minAbs) => m?.deltaPct != null && Math.abs(m.deltaPct) >= 25
    && Math.abs((m.now ?? 0) - (m.before ?? 0)) >= minAbs
  const dir = m => m.deltaPct > 0 ? 'up' : 'down'
  const hm = min => min >= 60 ? `${(min / 60).toFixed(1).replace('.0', '')}h` : `${Math.round(min)}m`

  // The trade: watching vs coding moving in opposite directions
  const w = t.watchingMin, c = t.codingMin
  if (sig(w, 30) && sig(c, 30) && Math.sign(w.deltaPct) !== Math.sign(c.deltaPct)) {
    s.push(`Watching is ${dir(w)} ${hm(Math.abs(w.now - w.before))}/day and coding is ${dir(c)} ${hm(Math.abs(c.now - c.before))}/day vs last week — looks like a straight trade. Intentional?`)
  } else {
    if (sig(c, 30)) s.push(`Coding is ${dir(c)} ${hm(Math.abs(c.now - c.before))}/day compared to last week (${hm(c.before)} → ${hm(c.now)}).`)
    if (sig(w, 30)) s.push(`Watching is ${dir(w)} ${hm(Math.abs(w.now - w.before))}/day (${hm(w.before)} → ${hm(w.now)}).`)
  }
  if (sig(t.awayMin, 60)) s.push(`You're away from the Mac ${dir(t.awayMin)} ${hm(Math.abs(t.awayMin.now - t.awayMin.before))}/day — ${t.awayMin.deltaPct > 0 ? 'more time off-screen' : 'more screen-bound'} than last week.`)
  if (sig(t.musicPlays, 15)) s.push(`Music ${dir(t.musicPlays)} to ~${Math.round(t.musicPlays.now)} songs/day.`)
  if (t.skipRate?.deltaPct != null && t.skipRate.deltaPct >= 40 && t.skipRate.now >= 0.4) {
    s.push(`You're skipping ${Math.round(t.skipRate.now * 100)}% of songs lately (was ${Math.round(t.skipRate.before * 100)}%) — restless, or the queues are off? Tell me which.`)
  }
  return s.length ? s.join(' ') : null
}
