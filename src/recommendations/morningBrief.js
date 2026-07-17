// The butler's daily moment — surfaces what matters after overnight.
// CODE assembles all facts. MODEL only phrases individual commitment lines.
// Delivery: Pushover (primary) + Mac app feed + voice if presence detected.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'

import { getOpenCommitments } from '../memory/commitmentTracker.js'
import { dueStatus, since, cleanName } from '../memory/timeContext.js'
import { phrase } from './proactivePhraser.js'
import { claimConfidence } from '../memory/visibility.js'
import { logInteraction } from '../memory/interactionLedger.js'
import { deliver } from '../utils/deliver.js'
import { sendPush } from '../tools/apns.js'

const JUNIOR_DIR       = path.join(homedir(), '.junior')
const BRIEF_QUEUE_FILE = path.join(JUNIOR_DIR, 'brief_queue.jsonl')
const SUMMARIES_DIR    = path.join(JUNIOR_DIR, 'summaries', 'people')
const PEOPLE_FILE      = path.join(JUNIOR_DIR, 'memory', 'people.json')

// ── Greeting ─────────────────────────────────────────────────────────────────

function greeting(late = false) {
  const hour = parseInt(
    new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }), 10
  )
  // Use minute as seed so it stays stable within the same minute but varies day-to-day
  const seed = new Date().getMinutes()
  if (late) {
    const opts = ['Afternoon, Manvir.', 'Late start, Manvir.', 'Still morning somewhere, Manvir.']
    return opts[seed % opts.length]
  }
  if (hour < 8) {
    const opts = ['Morning, Manvir.', 'Subah ho gayi, Manvir.', 'Good morning.']
    return opts[seed % opts.length]
  }
  if (hour < 10) {
    const opts = ['Morning, Manvir.', 'Good morning.', 'Hey, morning.']
    return opts[seed % opts.length]
  }
  const opts = ['Morning, Manvir.', 'Hey, morning.', 'Subah ho gayi, Manvir.']
  return opts[seed % opts.length]
}

// ── Section 1 + 2: Commitments ───────────────────────────────────────────────

async function commitmentLines() {
  const mine   = []  // direction=me
  const theirs = []  // direction=them

  let open = []
  try { open = getOpenCommitments(14) } catch { return { mine, theirs } }

  // The tracker holds near-duplicate records of the same commitment, re-extracted across days
  // with DIFFERENT wording ("Provide the Apple ID password" / "Give Apple ID pass"). Key on
  // person + sorted content-word stems so phrasing variants collapse to one line.
  const STOP = new Set(['provide', 'give', 'send', 'share', 'the', 'a', 'an', 'to', 'for', 'my', 'his', 'her', 'their', 'your', 'me', 'him'])
  const gist = what => String(what).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')
    .filter(w => w.length >= 2 && !STOP.has(w)).map(w => w.slice(0, 4)).sort().slice(0, 4).join(' ')
  const seen = new Set()
  open = open.filter(c => {
    const k = `${c.direction}|${String(c.person).toLowerCase()}|${gist(c.what)}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })

  for (const c of open) {
    const status   = dueStatus(c.dueDate ?? null, c.dueTime ?? null)
    const agoInfo  = since(c.ts)
    const name     = cleanName(c.person.replace(/_/g, ' '))

    if (c.direction === 'me') {
      // Only surface if due_today / due_now / overdue / upcoming within 2 days
      if (!['due_today', 'due_now', 'overdue'].includes(status.state) && (status.daysDelta ?? 99) > 2) continue

      // you_owe_to / task keys make the actor crystal-clear to the LLM
      const fp = {
        kind: 'you_owe',
        you_owe_to: name,
        task: c.what,
        committed: agoInfo.phrase,
        status: status.phrase,
        daysOverdue: status.state === 'overdue' ? Math.abs(status.daysDelta ?? 0) : 0,
        dueTimePhrase: c.dueTime ?? null,
      }
      const fallback = `You owe ${name}: ${c.what} — ${status.phrase}`
      const line = await phrase(fp).catch(() => fallback)
      mine.push({ line, state: status.state, daysDelta: status.daysDelta ?? 0 })
    } else if (c.direction === 'them') {
      // Only surface if asked > 1 day ago
      if (agoInfo.days < 2) continue
      const fp = {
        kind: 'they_owe_you',
        they_owe_you: name,
        task: c.what,
        asked: agoInfo.phrase,
        status: status.phrase,
        daysOverdue: status.state === 'overdue' ? Math.abs(status.daysDelta ?? 0) : 0,
        dueTimePhrase: c.dueTime ?? null,
      }
      const fallback = `Still waiting on ${name} for ${c.what} — asked ${agoInfo.phrase}`
      const line = await phrase(fp).catch(() => fallback)
      theirs.push({ line })
    }
  }

  // Sort mine: overdue first, then due_now/today, then upcoming
  mine.sort((a, b) => a.daysDelta - b.daysDelta)

  return { mine, theirs }
}

// ── Section 3: Calendar ───────────────────────────────────────────────────────

function calendarToday() {
  try {
    const d     = new Date()
    const month = d.getMonth() + 1, day = d.getDate(), year = d.getFullYear()
    const script = `
      set targetDate to date "${month}/${day}/${year}"
      set nextDay to targetDate + (60 * 60 * 24)
      set output to ""
      tell application "Calendar"
        repeat with cal in every calendar
          set evts to (every event of cal whose start date >= targetDate and start date < nextDay)
          repeat with e in evts
            set t to time string of (start date of e)
            set output to output & summary of e & " at " & t & "\\n"
          end repeat
        end repeat
      end tell
      if output is "" then return "none"
      return output`
    const raw = execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, {
      encoding: 'utf8', timeout: 8000, stdio: 'pipe',
    }).trim()
    if (!raw || raw === 'none') return []
    return raw.split('\n').filter(Boolean).slice(0, 5)
  } catch { return [] }
}

// ── Section 4: Overnight messages ────────────────────────────────────────────

function overnightMessages(sinceMs = 12 * 3600 * 1000) {
  const cutoff = Date.now() - sinceMs
  const hits   = []

  try {
    const files = fs.readdirSync(SUMMARIES_DIR).filter(f => f.endsWith('.jsonl'))
    for (const file of files) {
      const lines = fs.readFileSync(path.join(SUMMARIES_DIR, file), 'utf8')
        .trim().split('\n').filter(Boolean)
      for (const line of lines) {
        try {
          const s = JSON.parse(line)
          const savedAt = new Date(s.savedAt || 0).getTime()
          if (savedAt < cutoff) continue
          if (!s.actionNeeded && s.importance !== 'high' && s.urgency === 'low') continue
          const who = cleanName(s.chatName || s.contact || 'unknown')
          hits.push({ who, actionNeeded: s.actionNeeded, actionDescription: s.actionDescription, urgency: s.urgency })
        } catch {}
      }
    }
  } catch {}

  // Dedup by contact — keep highest urgency entry
  const byWho = new Map()
  for (const h of hits) {
    const existing = byWho.get(h.who)
    if (!existing || h.urgency === 'high') byWho.set(h.who, h)
  }
  return Array.from(byWho.values()).slice(0, 5)
}

// ── Section 5: Brief queue (deferred proactive items) ────────────────────────

// Drain and deduplicate by topicKey. Returns unique items, newest-first.
// Commitment entries are filtered out — they're already in Section 1/2.
function drainBriefQueue(skipPrefixes = ['commitment:']) {
  const byKey = new Map()
  try {
    const lines = fs.readFileSync(BRIEF_QUEUE_FILE, 'utf8').trim().split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const item = JSON.parse(line)
        if (item.topicKey) byKey.set(item.topicKey, item)  // last entry per key wins
      } catch {}
    }
    fs.writeFileSync(BRIEF_QUEUE_FILE, '')  // clear after drain
  } catch {}

  return Array.from(byKey.values()).filter(item => {
    const key = item.topicKey ?? ''
    return !skipPrefixes.some(p => key.startsWith(p))
  })
}

function formatDeferredKey(topicKey) {
  if (!topicKey) return null
  // contact_gap:amrit → "Haven't heard from Amrit lately"
  if (topicKey.startsWith('contact_gap:')) {
    const name = topicKey.replace('contact_gap:', '').replace(/_/g, ' ')
    return `Haven't heard from ${name} lately`
  }
  // health:hrv → "HRV check"
  if (topicKey.startsWith('health:')) return `Health: ${topicKey.replace('health:', '')}`
  if (topicKey.startsWith('life:'))   return `Life: ${topicKey.replace('life:', '')}`
  // fallback: clean up the key
  return topicKey.replace(/^[^:]+:/, '').replace(/_/g, ' ')
}

// ── Section 6: Low-confidence check-ins ──────────────────────────────────────

function checkInNeeded() {
  const questions = []
  try {
    const people = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'))
    for (const [key, person] of Object.entries(people)) {
      if (key.startsWith('_') || !person.relationship_strength) continue
      if (!['close_friend', 'family'].includes(person.relationship_strength)) continue
      if (!person.last_updated) continue

      const daysSince = (Date.now() - new Date(person.last_updated).getTime()) / 86400000
      if (daysSince < 7) continue

      const conf = claimConfidence(key)
      if (conf !== 'hedge') continue  // suppress = skip (invisible); confident = no question needed

      const name = cleanName(person.display_name || key.replace(/_/g, ' '))
      questions.push(`You and ${name} talk recently? Couldn't tell from what I can see.`)
      if (questions.length >= 2) break
    }
  } catch {}
  return questions
}

// ── Build ─────────────────────────────────────────────────────────────────────

// ── New-data sections (2026-07-17) — the brief upgraded from "calendar + chat summaries" to a
// real butler briefing: watch-measured sleep, money events with due dates, actually-captured
// notifications, and where he left off watching. Every helper is silent when it has nothing.

function sleepLine() {
  try {
    const hist = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'health_history.json'), 'utf8'))
    const nights = Object.values(hist).filter(d => d?.sleepEnd)
      .sort((a, b) => new Date(b.sleepEnd) - new Date(a.sleepEnd))
    const n = nights[0]
    if (!n) return null
    if (Date.now() - new Date(n.sleepEnd).getTime() > 20 * 3600000) return null   // stale night
    const clock = ts => new Date(ts).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })
    const hrs = Math.round((n.sleepMinutes ?? 0) / 6) / 10
    return `Slept ${n.sleepStart ? clock(n.sleepStart) : '?'} → ${clock(n.sleepEnd)} (${hrs}h, from the watch)`
  } catch { return null }
}

function moneyLines() {
  const out = []
  try {
    const cutoff = Date.now() - 24 * 3600000
    const rows = fs.readFileSync(path.join(JUNIOR_DIR, 'money_log.jsonl'), 'utf8')
      .trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)
    for (const e of rows.slice(-3)) {
      out.push(`₹${e.amount} ${e.direction === 'in' ? 'came in' : 'went out'} — ${String(e.text).replace(/\n/g, ' ').slice(0, 70)}`)
    }
  } catch {}
  // Upcoming auto-debits (e-mandate notices) from captured notifications, last 3 days
  try {
    const cutoff = Date.now() - 3 * 86400000
    const rows = fs.readFileSync(path.join(JUNIOR_DIR, 'notifications.jsonl'), 'utf8')
      .trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)
    for (const e of rows) {
      const m = `${e.title ?? ''} ${e.body ?? ''}`.match(/(?:E-Mandate|mandate|auto[- ]?debit).*?Rs\.?\s?([\d,.]+).*?(?:on|dated)\s+(\d{2}\/\d{2}\/\d{2,4})/is)
      if (m) out.push(`Auto-debit coming: ₹${m[1]} on ${m[2]}${/apple/i.test(e.body) ? ' (Apple subscription)' : ''}`)
    }
  } catch {}
  return [...new Set(out)].slice(0, 3)
}

function overnightNotifLine() {
  try {
    const cutoff = Date.now() - 10 * 3600000
    const rows = fs.readFileSync(path.join(JUNIOR_DIR, 'notifications.jsonl'), 'utf8')
      .trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && new Date(e.ts).getTime() > cutoff)
      .filter(e => !/xcode|dt\.Xcode/i.test(e.app ?? ''))   // build noise isn't news
    if (!rows.length) return null
    const byApp = {}
    for (const e of rows) {
      const app = (e.app ?? 'unknown').split('.').pop()
      byApp[app] = (byApp[app] ?? 0) + 1
    }
    const bits = Object.entries(byApp).sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([a, n]) => `${a} ×${n}`)
    return `${rows.length} notification${rows.length > 1 ? 's' : ''} while you slept: ${bits.join(', ')}`
  } catch { return null }
}

function watchNextLine() {
  try {
    const jm = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'junior_memory.json'), 'utf8'))
    const cur = jm?.preferences?.watching?.currentlyWatching
    if (!cur?.length) return null
    return `Currently watching: ${cur.slice(0, 2).join(' and ')} — next episode's there when you take a break`
  } catch { return null }
}

export async function buildBrief(opts = {}) {
  const late = opts.late ?? false

  const [{ mine, theirs }, calendar, deferred, checkIns] = await Promise.all([
    commitmentLines(),
    Promise.resolve(calendarToday()),
    Promise.resolve(drainBriefQueue()),
    Promise.resolve(checkInNeeded()),
  ])

  const overnight = overnightMessages()

  // ── Assemble text version (full, sectioned) ───────────────────────────────

  const sections = []

  if (mine.length > 0) {
    sections.push({ header: 'On you', items: mine.map(x => x.line) })
  }
  if (theirs.length > 0) {
    sections.push({ header: 'Waiting on', items: theirs.map(x => x.line) })
  }
  if (calendar.length > 0) {
    sections.push({ header: 'Today', items: calendar })
  }

  // New-data sections — sleep from the watch, money with due dates, captured notifications,
  // and continue-watching. Each is one line and silent when it has nothing to say.
  const _sleep = sleepLine()
  if (_sleep) sections.push({ header: 'Sleep', items: [_sleep] })
  const _money = moneyLines()
  if (_money.length) sections.push({ header: 'Money', items: _money })
  const _notifs = overnightNotifLine()
  if (_notifs) sections.push({ header: 'While you slept', items: [_notifs] })
  const _watch = watchNextLine()
  if (_watch) sections.push({ header: 'Downtime', items: [_watch] })

  if (overnight.length > 0) {
    const names = overnight.map(m => m.who.split('@')[0]).join(', ')
    const actionable = overnight.filter(m => m.actionNeeded).length
    const summary = actionable > 0
      ? `${overnight.length} worth seeing (${actionable} need action): ${names}`
      : `${overnight.length} worth seeing: ${names}`
    sections.push({ header: 'Overnight', items: [summary] })
  }
  if (deferred.length > 0) {
    const deferredItems = deferred.map(d => formatDeferredKey(d.topicKey)).filter(Boolean)
    if (deferredItems.length > 0) sections.push({ header: 'Also', items: deferredItems })
  }
  if (checkIns.length > 0) {
    sections.push({ header: 'Check-in', items: checkIns })
  }

  // System health — one honest line when any pipeline has gone stale (the July audit
  // found months of silent rot; the brief is where it can't be missed).
  try {
    const fsx = await import('fs')
    const { join } = await import('path')
    const os = await import('os')
    const hr = JSON.parse(fsx.readFileSync(join(os.homedir(), '.junior', 'data_health.json'), 'utf8'))
    if (hr?.stale?.length) {
      const worst = hr.stale.sort((a, b) => (b.critical ? 1 : 0) - (a.critical ? 1 : 0)).slice(0, 3)
      sections.push({
        header: 'System',
        items: [`${hr.stale.length} pipeline(s) stale: ${worst.map(s => `${s.name} (${Math.round(s.ageH)}h)`).join(', ')} — say "fix pipelines" and I'll dig in`],
      })
    }
  } catch {}

  // World — top validated developments Junior hasn't told him yet (marking them
  // surfaced so the midday world brief doesn't repeat them).
  try {
    const { getControl } = await import('../config/controls.js')
    if (!getControl('brief.world')) throw new Error('world section off')
    const { getRankedWorld, markWorldSurfaced } = await import('../observer/worldMonitor.js')
    const world = getRankedWorld({ max: 2 })
    if (world.length) {
      sections.push({ header: 'World', items: world.map(w => String(w.summary).slice(0, 200)) })
      markWorldSurfaced(world)
    }
  } catch {}

  // Yesterday in one line — from the day ledger (coding/watching/music/calls),
  // so the brief opens with "here's what your yesterday actually was".
  try {
    const { getControl } = await import('../config/controls.js')
    if (!getControl('brief.yesterday')) throw new Error('yesterday off')
    const { readDayLedger } = await import('../observer/dayLedger.js')
    const y = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    const led = readDayLedger(y)
    if (led?.totals) {
      const t = led.totals
      const bits = []
      const hm = m => m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? m % 60 + 'm' : ''}` : `${m}m`
      if ((t.coding || 0) + (t.ai_work || 0) >= 30) bits.push(`${hm((t.coding || 0) + (t.ai_work || 0))} building`)
      if (t.watching >= 30) bits.push(`${hm(t.watching)} watching${led.watching?.[0]?.title && led.watching[0].title !== '?' ? ` (${led.watching[0].title})` : ''}`)
      if (led.music?.plays >= 10) bits.push(`${led.music.plays} songs`)
      if (led.calls?.total >= 3) bits.push(`${led.calls.total} calls`)
      if (bits.length) sections.push({ header: 'Yesterday', items: [bits.join(' · ')] })
    }
  } catch {}

  const isEmpty = sections.length === 0

  const hi = greeting(late)

  const textLines = [hi]
  for (const s of sections) {
    textLines.push(`\n${s.header}:`)
    for (const item of s.items) textLines.push(`• ${item}`)
  }
  const textVersion = textLines.join('\n').trim()

  // ── Spoken version (short — max 4 items, no headers) ─────────────────────

  const spokenItems = []
  // Priority: overdue commitments, then calendar, then overnight, then waiting
  if (mine.length > 0) spokenItems.push(...mine.slice(0, 2).map(x => x.line))
  if (calendar.length > 0 && spokenItems.length < 3) spokenItems.push(calendar[0])
  if (overnight.length > 0 && spokenItems.length < 3) {
    const n = overnight[0]
    spokenItems.push(`${n.who.split('@')[0]}${n.actionNeeded ? ' needs a reply' : ' messaged overnight'}`)
  }
  if (theirs.length > 0 && spokenItems.length < 4) spokenItems.push(theirs[0].line)

  const cleanItems = spokenItems.slice(0, 4).map(s => s.replace(/[.!?]+$/, ''))
  const spokenVersion = isEmpty
    ? null
    : `${hi} ${cleanItems.join('. ')}.`

  return { sections, isEmpty, spokenVersion, textVersion }
}

// ── Deliver ───────────────────────────────────────────────────────────────────

export async function deliverBrief({ manual = false, late = false } = {}) {
  try { const { getControl } = await import('../config/controls.js'); if (!getControl('brief.morning') && !manual) return null } catch {}
  const brief = await buildBrief({ late })

  if (brief.isEmpty && !manual) {
    console.log('[brief] nothing to report — skipping delivery')
    return null
  }

  const text = brief.isEmpty ? 'Morning. Nothing pressing.' : brief.textVersion
  const via  = []

  // Pushover (always — primary channel for brief)
  try {
    const result = await sendPush({ title: 'Junior — Morning Brief', body: text.slice(0, 1024) })
    if (result?.ok) via.push('pushover')
    else console.warn('[brief] pushover failed:', result?.error)
  } catch (e) {
    console.warn('[brief] pushover error:', e.message)
  }

  // Mac app feed
  try {
    const { appendMessage } = await import('../dashboard/chatStore.js')
    appendMessage('proactive', text, { topic: 'morning_brief', priority: 'normal' })
    via.push('feed')
  } catch {}

  // Voice: only if Mac presence fresh + not in call + not DND
  try {
    const { getState, isFresh, FRESHNESS } = await import('../state/currentState.js')
    const st = getState()
    const activityFresh = isFresh('activity', FRESHNESS.activity)
    if (activityFresh && !st.activity?.inCall && !st.system?.doNotDisturb && brief.spokenVersion) {
      const { speak } = await import('../tools/tts.js')
      speak(brief.spokenVersion).catch(() => {})
      via.push('voice')
    }
  } catch {}

  logInteraction({
    type:        'morning_brief',
    triggerType: 'wake',
    topicKey:    'morning_brief',
    message:     text.slice(0, 120),
    deliveredVia: via,
    itemCount:   brief.sections.length,
  })

  console.log(`[brief] delivered via ${via.join('+') || 'none'} — ${brief.sections.length} sections`)
  return brief
}
