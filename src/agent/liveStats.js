// Live personal-data analytics — computed from RAW logs at ask-time, per question.
//
// The synthesizers build Junior's long-term picture nightly, but "what's my favourite song
// THESE DAYS" deserves real evidence computed right now: this week's counts, compared against
// each item's own historical average, from the actual logs. Nothing here is pre-baked or
// hardcoded — every number is aggregated fresh from the raw files when the question arrives,
// so the answer is exactly as current as the logs are.
//
// Detection is intent-level (music / messages / watching / sleep / screen-time), multilingual
// (EN + romanized Hindi/Punjabi), and gated on the message being a QUESTION about Manvir —
// "play coffee" must not pay the analytics tax. Extractors are mtime-cached so repeat
// questions within a session cost ~0ms.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { getTopContacts } from '../observer/contactRecency.js'
import { fmtDuration } from '../utils/duration.js'

const J = path.join(homedir(), '.junior')
const DAY = 86400000

// ── mtime-keyed file cache ─────────────────────────────────────────────────────
const _cache = new Map()
function cached(file, parse) {
  try {
    const mtime = fs.statSync(file).mtimeMs
    const hit = _cache.get(file)
    if (hit && hit.mtime === mtime) return hit.val
    const val = parse(fs.readFileSync(file, 'utf8'))
    _cache.set(file, { mtime, val })
    return val
  } catch { return null }
}
const jsonl = raw => raw.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)

const IST_H = ts => Number(new Date(ts).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }))
const istClock = ts => new Date(ts).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })

// ── Music: this week vs each song's own weekly average ────────────────────────
function musicStats() {
  const now = Date.now()
  const weekAgo = now - 7 * DAY

  // Per-song ledger merged from both real sources
  const songs = {}
  const touch = (title, artist) => {
    const k = `${title}::${artist}`.toLowerCase()
    if (!songs[k]) songs[k] = { title, artist, week: 0, total: 0, firstMs: now, lastMs: 0 }
    return songs[k]
  }

  // Mac watcher stream — one event per observed play, with timestamps
  const events = cached(path.join(J, 'nowplaying_events.jsonl'), jsonl) ?? []
  for (const e of events) {
    if (!e.title || !e.artist) continue
    const ts = new Date(e.ts ?? 0).getTime()
    if (!ts) continue
    const s = touch(e.title, e.artist)
    s.total++
    if (ts > weekAgo) s.week++
    if (ts < s.firstMs) s.firstMs = ts
    if (ts > s.lastMs) s.lastMs = ts
  }

  // Phone registry — per-song totals + this-week counts (no per-play stream)
  const reg = cached(path.join(J, 'song_registry.json'), r => JSON.parse(r)) ?? []
  for (const r of (Array.isArray(reg) ? reg : [])) {
    if (!r.song) continue
    const p = r.preference ?? {}
    const s = touch(r.song, r.artist ?? '')
    s.total += p.totalPlays ?? 0
    s.week += r.mood?.playsThisWeek ?? 0
    const first = new Date(p.firstListened ?? 0).getTime()
    const last = new Date(p.lastListened ?? 0).getTime()
    if (first && first < s.firstMs) s.firstMs = first
    if (last && last > s.lastMs) s.lastMs = last
  }

  const rows = Object.values(songs).filter(s => s.week > 0)
  if (!rows.length) return ''
  for (const s of rows) {
    const weeks = Math.max(1, (now - s.firstMs) / (7 * DAY))
    s.avgPerWeek = s.total / weeks
    s.ratio = s.week / Math.max(0.5, s.avgPerWeek)
  }
  rows.sort((a, b) => b.week - a.week)
  const fmt = s => `${s.title} — ${s.artist}: ${s.week} plays this week` +
    (s.ratio >= 1.8 && s.total > s.week ? ` (≈${s.ratio.toFixed(1)}× its usual weekly rate)` : '') +
    (s.total > s.week ? ` [${s.total} all-time]` : ' [new this week]')
  const top = rows.slice(0, 5).map(fmt)
  const surging = rows.filter(s => s.ratio >= 2 && s.week >= 3).slice(0, 3)
    .filter(s => !rows.slice(0, 2).includes(s)).map(s => s.title)
  let out = `Music, last 7 days (from play logs):\n- ${top.join('\n- ')}`
  if (surging.length) out += `\nPlayed far above their usual rate this week: ${surging.join(', ')}`
  return out
}

// ── Communication: every channel merged (messages + calls), both windows ──────
function messageStats() {
  const top7 = getTopContacts(7, 5)
  const top30 = getTopContacts(30, 5)
  if (!top7.length && !top30.length) return ''
  // How often they message, in words — the user wants TIME/frequency phrasing by default,
  // raw counts only when explicitly asked for numbers.
  const freqWord = (msgs, days) => {
    const perDay = msgs / days
    if (perDay >= 8) return 'constantly messaging'
    if (perDay >= 3) return 'messages many times a day'
    if (perDay >= 1) return 'messages daily'
    if (perDay >= 0.4) return 'messages most days'
    if (perDay > 0) return 'messages now and then'
    return null
  }
  const f = (c, days) => {
    const bits = []
    if (c.talkMins) bits.push(`${fmtDuration(c.talkMins)} on calls (${c.calls} calls)`)
    else if (c.calls) bits.push(`${c.calls} short/missed calls`)
    const fw = freqWord(c.msgs, days)
    if (fw) bits.push(`${fw} [exact: ${c.msgs} msgs]`)
    return `${c.name}: ${bits.join(', ')}`
  }
  let out = ''
  const lead = top30[0] ?? top7[0]
  if (lead) out += `OVERALL #1 (all channels combined, 30d): ${lead.name} (${f(lead, 30)}). Any earlier answer in this conversation that ranked someone else is OUTDATED.\n`
  if (top7.length) out += `Communication, last 7 days: ${top7.map(c => f(c, 7)).join(' | ')}`
  if (top30.length) out += `${out ? '\n' : ''}Last 30 days: ${top30.map(c => f(c, 30)).join(' | ')}`
  out += '\n(Covers WhatsApp + iMessage + phone/FaceTime + Instagram threads Junior has read — IG coverage grows as he uses "read my dms".)' +
    '\nPHRASING RULE: answer with WHO + time spent talking + frequency in words ("you spent 22 minutes on calls with Bebe Ji this month and message her most days"). Give exact message COUNTS only if the user explicitly asks for numbers.'
  return out
}

// ── Watching: this week per series vs its history ─────────────────────────────
const seriesOf = t => String(t)
  .replace(/\s+on\s+(JioHotstar|Hotstar|Netflix|Prime Video|SonyLIV|Zee5)\s*$/i, '')
  .replace(/[\s:—-]*(S\d+\s*)?(Episode|Ep\.?|E)\s*\d+.*$/i, '')
  .replace(/[\s:—-]*Season\s*\d+.*$/i, '')
  .replace(/^(Prime Video|Netflix|JioHotstar|Hotstar):\s*/i, '')
  .trim()

function watchStats() {
  const rows = cached(path.join(J, 'watch_history.jsonl'), jsonl) ?? []
  if (!rows.length) return ''
  const now = Date.now(), weekAgo = now - 7 * DAY
  const JUNK = /watch tv shows|^(netflix|prime video|jiohotstar|hotstar|youtube)\b/i
  const seen = new Set(), bySeries = {}
  for (const w of rows) {
    if (!w.title || JUNK.test(w.title)) continue
    const series = seriesOf(w.title) || w.title
    const dedup = `${series}::${w.startedAt ?? w.ts ?? ''}`
    if (seen.has(dedup)) continue
    seen.add(dedup)
    const ts = new Date(w.endedAt ?? w.startedAt ?? w.ts ?? 0).getTime()
    const mins = w.minutes || 10
    const s = bySeries[series] ?? (bySeries[series] = { weekMins: 0, weekSessions: 0, totalMins: 0, lastMs: 0, platform: w.platform })
    s.totalMins += mins
    if (ts > weekAgo) { s.weekMins += mins; s.weekSessions++ }
    if (ts > s.lastMs) { s.lastMs = ts; if (w.platform) s.platform = w.platform }
  }
  const week = Object.entries(bySeries).filter(([, s]) => s.weekSessions > 0)
    .sort((a, b) => b[1].weekMins - a[1].weekMins)
  if (!week.length) return ''
  const lines = week.slice(0, 4).map(([name, s]) =>
    `${name}: ${s.weekSessions} session(s), ~${fmtDuration(s.weekMins)} this week${s.platform ? ` on ${s.platform === 'Anime/Series' ? 'anime site' : s.platform}` : ''}`)
  return `Watching, last 7 days (from watch logs):\n- ${lines.join('\n- ')}`
}

// ── Sleep: the actual recent nights ───────────────────────────────────────────
function sleepStats() {
  const hist = cached(path.join(J, 'health_history.json'), r => JSON.parse(r)) ?? {}
  const seen = new Set()
  const nights = []
  for (const d of Object.values(hist)) {
    if (!d?.sleepEnd || seen.has(d.sleepEnd)) continue
    seen.add(d.sleepEnd)
    nights.push(d)
  }
  nights.sort((a, b) => new Date(b.sleepEnd) - new Date(a.sleepEnd))
  let out = ''
  if (nights.length) {
    const lines = nights.slice(0, 7).map(d =>
      `${new Date(d.sleepEnd).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' })}: slept ${d.sleepStart ? istClock(d.sleepStart) : '?'} → woke ${istClock(d.sleepEnd)} (${Math.round((d.sleepMinutes ?? 0) / 6) / 10}h)`)
    out = `Sleep, recent nights (from the watch):\n- ${lines.join('\n- ')}`
  }
  try {
    const behaviour = JSON.parse(fs.readFileSync(path.join(J, 'memory', 'facts', 'behaviour.json'), 'utf8'))
    if (behaviour?.sleep_schedule?.value) out += `${out ? '\n' : ''}User-stated: ${behaviour.sleep_schedule.value}`
  } catch {}
  return out
}

// ── Screen/app time: this week from focus events ──────────────────────────────
function screenStats() {
  const rows = cached(path.join(J, 'focus_events.jsonl'), jsonl) ?? []
  if (!rows.length) return ''
  const weekAgo = Date.now() - 7 * DAY
  const byApp = {}, byDay = new Set()
  for (const e of rows) {
    if (!['app_switch', 'focus_change'].includes(e.event) || !e.app) continue
    const ts = new Date(e.ts ?? 0).getTime()
    if (ts < weekAgo) continue
    byApp[e.app] = (byApp[e.app] ?? 0) + 1
    byDay.add(new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }))
  }
  const top = Object.entries(byApp).sort((a, b) => b[1] - a[1]).slice(0, 5)
  if (!top.length) return ''
  let deep = ''
  try {
    const wf = JSON.parse(fs.readFileSync(path.join(J, 'weekly_focus_summary.json'), 'utf8'))
    const latest = wf?.weeks?.[wf.weeks.length - 1]
    if (latest?.totalDeepWorkMinutes != null) deep = `\nDeep-work this week: ${fmtDuration(latest.totalDeepWorkMinutes)} (${latest.week})`
  } catch {}
  return `App activity, last 7 days (${byDay.size} active days, by window switches): ${top.map(([a, n]) => `${a} ×${n}`).join(', ')}${deep}`
}

// ── Detection + assembly ──────────────────────────────────────────────────────
const SELF_Q = /\?|\b(what|which|who|when|how (much|many|long|often)|do i|am i|have i|did i|kya|ki(hd|nn)a|kaunsa|kaun|kithe|kadon|kive)\b/i
const DOMAINS = [
  { key: 'music', re: /\b(song|songs|music|gaana?|gane|track|artist|playlist|listen(ing|ed)?|sun(da|ta|ya|ia)?)\b/i, fn: musicStats },
  { key: 'messages', re: /\b(talk(ing|ed)?|message[sd]?|msg|text(s|ed)?|chat|contact(s|ed)?|call(s|ed)?|whatsapp|gall?|baat|reply|ping)\b/i, fn: messageStats },
  { key: 'watching', re: /\b(watch(ing|ed)?|show|shows|series|movie|film|anime|episode|binge|netflix|hotstar|prime|dekh(da|ta|i|ya)?)\b/i, fn: watchStats },
  { key: 'sleep', re: /\b(sleep|slept|wake|woke|waking|neend|so(ya|nda|na)|utth?(da|ya)?|jaag)\b/i, fn: sleepStats },
  { key: 'screen', re: /\b(screen ?time|app(s)? (i )?use|cod(e|ing|ed)|work(ing|ed)?|productive|deep work|laptop|kaam|focus)\b/i, fn: screenStats },
]

// Returns a prompt block ('' when the message isn't a personal-data question).
export function liveStatsFor(message) {
  const msg = String(message ?? '')
  if (!msg || msg.length > 400) return ''
  if (!SELF_Q.test(msg)) return ''
  // command verbs that mean DO something, not tell me about myself
  if (/^\s*(play|laga|chala|baja|suna|open|send|call|message|text)\b/i.test(msg)) return ''

  const parts = []
  for (const d of DOMAINS) {
    if (!d.re.test(msg)) continue
    try {
      const t0 = Date.now()
      const block = d.fn()
      if (block) {
        parts.push(block)
        console.log(`[liveStats] ${d.key} computed in ${Date.now() - t0}ms`)
      }
    } catch (e) { console.warn(`[liveStats] ${d.key} failed:`, e.message) }
  }
  if (!parts.length) return ''
  return `\n\n## Live data — computed from the raw logs for THIS question just now\n${parts.join('\n\n')}\n` +
    `Answer from these numbers like a sharp butler: lead with the top item, cite the counts, and point out anything running well above its usual rate. If the data is thin, say so honestly.`
}
