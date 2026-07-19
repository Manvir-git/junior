// features.js — Junior's OWN capabilities as toggleable CONNECTORS, each with a settings schema.
//
// Not everyone wants stocks, or job hunting, or market news. So every non-core capability is a
// FEATURE the user can switch on/off, and each carries its OWN nested settings (paper amount,
// halt/resume, keywords…) plus plain-language safety + how-to. The app renders the settings
// GENERICALLY from the schema below — adding a feature is a change HERE, no new app screen.
//
// enabled state → ~/.junior/features.json. Individual settings map to the controls registry
// (controls.js) or to feature-specific actions/config. isFeatureEnabled(id) gates the feature.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { getControl, setControl } from './controls.js'

const FILE = join(homedir(), '.junior', 'features.json')

function readState() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } }
function writeState(s) {
  try { fs.mkdirSync(join(homedir(), '.junior'), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(s, null, 2)) }
  catch (e) { console.error('[features] persist:', e.message) }
}

// A setting can be: 'toggle' (a controls.js key), 'text'/'number' (feature config), 'action'
// (a POST that does something — halt, reset), 'info' (read-only status), 'section' (a labelled group).
// control: the controls.js key a toggle reads/writes. cfg: a feature-config key (features.json[id].cfg).
// action: an id the /features/:id/action endpoint handles. danger:true → app shows a confirm + red.
export const FEATURES = [
  {
    id: 'stocks', name: 'Stocks & Trading', icon: 'chart.line.uptrend.xyaxis', category: 'money',
    blurb: 'Paper-trading cockpit: momentum tracker, positions, and a real-trading kill switch.',
    default: false,
    safety: 'Safe by default — everything is PAPER (pretend) money. Real trading stays LOCKED and can only be turned on after a track record, with your explicit confirmation. Junior never places a real-money order on its own; the halt switch stops everything instantly.',
    howTo: 'Turn it on to see the cockpit tab. Set your paper starting amount, watch the tracker, and use Halt/Resume as a kill switch. Unlocking real money needs the readiness gate AND your bank details — Junior will walk you through it and always asks before any real order.',
    settings: [
      { key: 'stocks.enabled', type: 'toggle-self', label: 'Show the Stocks tab' },
      { type: 'info', label: 'Mode', action: 'status' },
      { key: 'market', type: 'select', label: 'Your market', cfg: true, default: 'IN',
        options: [{ value: 'IN', label: 'India (NSE, ₹)' }, { value: 'US', label: 'United States (NYSE/NASDAQ, $)' }, { value: 'CA', label: 'Canada (TSX, C$)' }, { value: 'UK', label: 'United Kingdom (LSE, £)' }],
        help: 'Junior trades and prices in your market — currency, exchange and hours follow this.' },
      { key: 'paperCapital', type: 'number', label: 'Paper starting amount', cfg: true, default: 100000, help: 'Pretend capital for paper trades, in your market\'s currency. Changing it resets the paper account.' },
      { type: 'action', action: 'halt', label: 'Halt all trading', danger: true, help: 'Kill switch — stops every strategy immediately.' },
      { type: 'action', action: 'resume', label: 'Resume trading' },
      { type: 'action', action: 'reset', label: 'Reset paper account', danger: true, help: 'Wipe paper positions & P&L back to the starting amount.' },
      { type: 'section', label: 'Real money (advanced)' },
      { key: 'proactive.momentumAlert', type: 'toggle', label: 'Momentum alerts (market-beating moves)' },
      { type: 'action', action: 'unlock-real', label: 'Unlock real-money trading', danger: true, help: '⚠️ REAL MONEY. This lets Junior place orders with your actual funds — you can lose money. It stays LOCKED until you have a paper track record, and even then Junior asks you to confirm EVERY real order and never stores your login. Only enable this if you fully understand the risk. Off by default.' },
    ],
  },
  {
    id: 'jobs', name: 'Job Hunting', icon: 'briefcase', category: 'work',
    blurb: 'Nightly job discovery + a digest matched to your profile.',
    default: false,
    safety: 'Read-only. Junior searches job boards and summarises matches — it never applies or sends anything without you asking.',
    howTo: 'Turn it on and set your keywords and target sources. Each night Junior finds new matching roles and sends a digest.',
    settings: [
      { key: 'jobs.digest', type: 'toggle', label: 'Nightly job digest' },
      { key: 'jobKeywords', type: 'text', label: 'Keywords', cfg: true, default: '', help: 'e.g. "backend engineer, node, remote"' },
      { key: 'jobLocations', type: 'text', label: 'Locations', cfg: true, default: '', help: 'e.g. "Bangalore, remote"' },
    ],
  },
  {
    id: 'news', name: 'News & Briefings', icon: 'newspaper', category: 'info',
    blurb: 'Morning brief, world-news drops, and a weekly trend story.',
    default: true,
    safety: 'Read-only. Junior scans the news and summarises — nothing is shared or posted.',
    howTo: 'Pick which briefings you want. Turn off politics if you’d rather not see it.',
    settings: [
      { key: 'brief.morning', type: 'toggle', label: 'Morning brief' },
      { key: 'news.worldBrief', type: 'toggle', label: 'World-brief drops (9am / 2pm / 8pm)' },
      { key: 'brief.trends', type: 'toggle', label: 'Weekly Sunday trend story' },
      { key: 'news.politics', type: 'toggle', label: 'Include political news' },
      { key: 'news.scan', type: 'toggle', label: 'Scan news in the background' },
    ],
  },
  {
    id: 'proactivity', name: 'Proactive Nudges', icon: 'bell.badge', category: 'assist',
    blurb: 'Junior speaks up before you ask — reminders, heading-out checks, wellbeing.',
    default: true,
    safety: 'Junior only suggests; it never acts without permission. There is a master switch here, and everything is rate-limited so it never nags.',
    howTo: 'Keep the master switch on for a proactive assistant. Fine-tune which kinds of nudges you want below.',
    settings: [
      { key: 'proactive.all', type: 'toggle', label: 'All proactive nudges (master)' },
      { key: 'proactive.commitmentNudges', type: 'toggle', label: 'Reminders before commitments' },
      { key: 'proactive.goingOut', type: 'toggle', label: 'Heading-out checks' },
      { key: 'proactive.wellbeing', type: 'toggle', label: 'Wellbeing notes (hydration, breaks)' },
      { key: 'proactive.codingMusic', type: 'toggle', label: 'Focus-mix offer when coding' },
    ],
  },
  {
    id: 'meetingNotes', name: 'Meeting Notes', icon: 'text.badge.checkmark', category: 'work',
    blurb: 'Turn a meeting or call recording into notes, decisions and action items — locally.',
    default: true,
    safety: 'Fully local — the transcript is summarised on your Mac and never leaves it.',
    howTo: 'Record a meeting (or paste a transcript) and ask Junior to "summarize this meeting". You get a clean summary with decisions and action items.',
    settings: [
      { key: 'meetingNotes.enabled', type: 'toggle-self', label: 'Enable meeting notes' },
    ],
  },
  {
    id: 'capture', name: 'Learning from your day', icon: 'sparkles', category: 'assist',
    blurb: 'What Junior observes to know you — chats, calls, location, activity, watch history.',
    default: true,
    safety: 'All processing is on your Mac; nothing is uploaded. Each source is a separate switch, so you decide exactly what Junior learns from. Turn any off and it stops reading that source immediately.',
    howTo: 'Leave on what you’re comfortable with. Every source is optional and independent.',
    settings: [
      { key: 'capture.chats', type: 'toggle', label: 'Chats (WhatsApp, iMessage)' },
      { key: 'capture.calls', type: 'toggle', label: 'Call log' },
      { key: 'capture.location', type: 'toggle', label: 'Location history' },
      { key: 'capture.watch', type: 'toggle', label: 'Watch history (Netflix/YouTube)' },
      { key: 'capture.activity', type: 'toggle', label: 'Mac app/screen activity' },
      { key: 'capture.notifications', type: 'toggle', label: 'Notifications' },
      { key: 'memory.factExtraction', type: 'toggle', label: 'Learn facts about you from chat' },
    ],
  },
]

// ── enabled state ────────────────────────────────────────────────────────────
export function isFeatureEnabled(id) {
  const f = FEATURES.find(x => x.id === id)
  if (!f) return false
  const st = readState()
  return st[id]?.enabled ?? f.default
}

export function setFeatureEnabled(id, on) {
  const f = FEATURES.find(x => x.id === id)
  if (!f) return { ok: false, error: 'unknown feature' }
  const st = readState()
  st[id] = { ...(st[id] || {}), enabled: !!on }
  // A 'toggle-self' setting mirrors the feature switch into a control key so existing gates see it.
  const selfKey = f.settings.find(s => s.type === 'toggle-self')?.key
  if (selfKey) { try { setControl(selfKey, !!on) } catch {} }
  writeState(st)
  return { ok: true, id, enabled: !!on }
}

// ── feature config (text/number settings) ─────────────────────────────────────
export function getFeatureConfig(id, key, dflt = null) {
  const st = readState()
  return st[id]?.cfg?.[key] ?? dflt
}
export function setFeatureConfig(id, key, value) {
  const st = readState()
  st[id] = st[id] || {}
  st[id].cfg = st[id].cfg || {}
  st[id].cfg[key] = value
  writeState(st)
  return { ok: true }
}

// ── render a feature (schema + live values) for the app ────────────────────────
export function featureView(f) {
  const enabled = isFeatureEnabled(f.id)
  const settings = f.settings.map(s => {
    const out = { ...s }
    if (s.type === 'toggle' && s.key) { try { out.value = !!getControl(s.key) } catch { out.value = false } }
    else if (s.type === 'toggle-self') out.value = enabled
    else if ((s.type === 'text' || s.type === 'number' || s.type === 'select') && s.cfg) out.value = getFeatureConfig(f.id, s.key, s.default ?? '')
    return out
  })
  return {
    id: f.id, name: f.name, icon: f.icon, category: f.category, blurb: f.blurb,
    safety: f.safety, howTo: f.howTo, enabled, settings,
  }
}

export function listFeatures() { return FEATURES.map(featureView) }
export function getFeature(id) { const f = FEATURES.find(x => x.id === id); return f ? featureView(f) : null }

// Save one setting (toggle control, or feature config). Actions go through /features/:id/action.
export function saveFeatureSetting(id, key, value) {
  const f = FEATURES.find(x => x.id === id)
  if (!f) return { ok: false, error: 'unknown feature' }
  const s = f.settings.find(x => x.key === key)
  if (!s) return { ok: false, error: 'unknown setting' }
  if (s.type === 'toggle') { try { setControl(key, !!value); return { ok: true } } catch (e) { return { ok: false, error: e.message } } }
  if (s.type === 'toggle-self') return setFeatureEnabled(id, !!value)
  if (s.type === 'text' || s.type === 'select') return setFeatureConfig(id, key, String(value))
  if (s.type === 'number') return setFeatureConfig(id, key, Number(value))
  return { ok: false, error: 'setting is not directly editable' }
}
