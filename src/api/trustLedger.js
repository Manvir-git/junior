// trustLedger.js — "what Junior actually did today, and why". Feeds the app's Ledger screen.
// Read-only, local-only. The old version read ONLY the proactive interaction ledger, so the
// screen was nothing but (duplicated) morning briefings. This version pulls the REAL action
// trail — tool calls, web tasks, refusals — dedupes it, and drops the low-signal proactive noise.
import fs from 'fs'
import path from 'path'
import os from 'os'

const HOME = os.homedir()
const F = {
  tools:   path.join(HOME, '.junior', 'tool_trajectory.jsonl'),   // the real action log {ts,tool,args,result,ms}
  tasks:   path.join(HOME, '.junior', 'task_ledger.jsonl'),       // web tasks / deep-research / logins / payments
  blocks:  path.join(HOME, '.junior', 'security_blocks.jsonl'),   // firewall refusals {ts,tool,source}
  ledger:  path.join(HOME, '.junior', 'interaction_ledger.jsonl'),// proactive/nudge log (kept, but capped + deduped)
}

function readJsonl(file, cap = 800) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    const out = []
    for (const l of lines.slice(-cap)) { try { out.push(JSON.parse(l)) } catch {} }
    return out
  } catch { return [] }
}
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim()
function tsMs(v) { const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) ? n : NaN }
function hhmm(ms) { const d = new Date(ms); return isNaN(d) ? '' : d.toTimeString().slice(0, 5) }

// Internal/noisy tools that aren't "things Junior did FOR you" — never surfaced on the ledger.
const SKIP_TOOLS = new Set([
  'loadContext', 'checkSystemHealth', 'getCurrentTrack', 'getState', 'listAudioOutputs',
  'readFile', 'getWeather', 'getMusicProfile', 'recall', 'searchMemory', 'noop',
  'getBatteryStatus', 'getBattery', 'getSystemInfo', 'getSystemStatus', 'getStatus',
])

// tool name → { verb template, icon (SF Symbol), palette colour }. Keyword-matched so we cover
// families without listing every tool. Falls back to a humanised tool name.
function decorateTool(entry) {
  const tool = String(entry.tool || '')
  const t = tool.toLowerCase()
  const a = entry.args || {}
  const res = oneLine(entry.result).slice(0, 90)
  const pick = (what, icon, color) => ({ what, why: res || `via ${tool}`, icon, color })

  if (t.includes('like') || t.includes('love') || t === 'ratecurrenttrack')
    return pick(`Kept${a.song ? ` “${a.song}”` : ' a song'}`, 'heart.fill', 'pink')
  if (t.includes('playmusic') || t.includes('playcatalog') || t.includes('playspotify') || t.includes('queue'))
    return pick(`Played music${a.query ? ` — ${a.query}` : ''}`, 'music.note', 'pink')
  if (t.includes('controlmusic') || t.includes('volume') || t.includes('shuffle') || t.includes('repeat'))
    return pick('Adjusted playback', 'slider.horizontal.3', 'muted')
  if (t.includes('websearch') || t.includes('search')) {
    const q = oneLine(a.query || a.q)
    return q ? pick(`Searched “${q.slice(0, 60)}”`, 'magnifyingglass', 'cyan')
             : pick('Looked something up', 'magnifyingglass', 'cyan')
  }
  if (t.includes('research'))
    return pick(`Researched ${oneLine(a.topic || a.query).slice(0, 60)}`, 'doc.text.magnifyingglass', 'cyan')
  if (t.includes('email') || t.includes('draft') || t.includes('mail'))
    return pick(`Handled email${a.to ? ` · ${a.to}` : ''}`, 'envelope.fill', 'cyan')
  if (t.includes('whatsapp') || t.includes('imessage') || t.includes('sendmessage') || t.includes('message'))
    return pick('Messaged on your behalf', 'message.fill', 'violet')
  if (t.includes('remind'))
    return pick(`Set a reminder${a.text ? ` — ${oneLine(a.text).slice(0, 50)}` : ''}`, 'bell.badge.fill', 'cyan')
  if (t.includes('calendar') || t.includes('event'))
    return pick('Touched your calendar', 'calendar', 'yellow')
  if (t.includes('order') || t.includes('checkout') || t.includes('pay') || t.includes('buy'))
    return pick('Prepared an order (stopped before paying)', 'indianrupeesign.circle.fill', 'green')
  if (t.includes('login') || t.includes('signin') || t.includes('auth'))
    return pick('Logged in as you', 'person.crop.circle.badge.checkmark', 'pink')
  if (t.includes('shell') || t.includes('command') || t.includes('write') || t.includes('file'))
    return pick('Ran a system action', 'terminal', 'muted')
  if (t.includes('web') || t.includes('browse') || t.includes('open'))
    return pick(`Web task${a.url ? ` · ${a.url}` : ''}`, 'globe', 'cyan')
  // Generic: humanise camelCase → words.
  const nice = tool.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase())
  return pick(nice || 'Action taken', 'sparkle', 'violet')
}

export function buildTrustLedger({ limit = 40 } = {}) {
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  const since = dayStart.getTime()
  const rows = []

  // 1) The real action log — the heart of "what Junior did".
  for (const e of readJsonl(F.tools)) {
    const ms = tsMs(e.ts); if (!(ms >= since)) continue
    if (!e.tool || SKIP_TOOLS.has(e.tool)) continue
    const d = decorateTool(e)
    rows.push({ ms, kind: 'action', what: d.what, why: d.why, time: hhmm(ms), icon: d.icon, color: d.color })
  }

  // 2) Web tasks / deep-research deliveries / logins / payment steps.
  for (const e of readJsonl(F.tasks)) {
    const ms = tsMs(e.ts); if (!(ms >= since)) continue
    const action = oneLine(e.action || e.topic)
    if (!action) continue
    rows.push({
      ms, kind: 'action',
      what: action.length > 90 ? action.slice(0, 90) + '…' : action,
      why: e.kind === 'delivered' ? 'Finished — result delivered to you' : `Task · ${oneLine(e.topic)}`.slice(0, 100),
      time: hhmm(ms), icon: 'checkmark.seal.fill', color: e.kind === 'delivered' ? 'green' : 'violet',
    })
  }

  // 3) Firewall refusals — trust-positive ("Junior refused X from an untrusted source").
  for (const b of readJsonl(F.blocks)) {
    const ms = tsMs(b.ts); if (!(ms >= since)) continue
    rows.push({
      ms, kind: 'refusal',
      what: `Refused ${b.tool || 'a risky action'} from an untrusted source`,
      why: `Firewall — ${b.source || 'external'} content can't run privileged tools`,
      time: hhmm(ms), icon: 'shield.lefthalf.filled', color: 'coral',
    })
  }

  // 4) A little proactive context — but ONLY genuine nudges, capped, never the feedback/closure junk.
  const briefs = []
  for (const e of readJsonl(F.ledger)) {
    const ms = tsMs(e.ts); if (!(ms >= since)) continue
    if (!['proactive', 'morning_brief'].includes(e.type)) continue   // drop feedback/closure/test/help/draft
    const msg = oneLine(e.message)
    if (!msg) continue
    briefs.push({
      ms, kind: 'nudge', what: msg.slice(0, 90) + (msg.length > 90 ? '…' : ''),
      why: e.type === 'morning_brief' ? 'Morning brief' : 'Proactive nudge',
      time: hhmm(ms), icon: e.type === 'morning_brief' ? 'sunrise.fill' : 'sparkles', color: 'yellow',
    })
  }
  // At most 2 nudges, so the ledger reads as actions-first, not a wall of briefings.
  rows.push(...briefs.slice(-2))

  // Dedupe: same surface text within the same minute is one event (kills the double-fired brief).
  const seen = new Set()
  const deduped = rows.filter(r => {
    const key = r.what.toLowerCase() + '|' + r.time
    if (seen.has(key)) return false
    seen.add(key); return true
  })

  deduped.sort((a, b) => b.ms - a.ms)
  const entries = deduped.slice(0, limit).map(({ ms, kind, ...rest }) => rest)

  const actionsTaken = deduped.filter(r => r.kind === 'action').length
  const approvalsAsked = deduped.filter(r => /approv|permission|confirm|before pay/i.test(r.what + r.why)).length

  return {
    stats: { actionsTaken, approvalsAsked, sentToCloud: 0 },
    entries,
    generatedAt: new Date().toISOString(),
  }
}
