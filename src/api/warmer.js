// warmer.js — the KNOWLEDGE WARMER: Junior gathers world knowledge WHEN IT'S FREE and keeps the
// latest pre-computed, so the common asks land instantly (a warm larder hit) instead of a live fetch.
//
// Governed so it never intrudes: it works only when Junior is IDLE (no recent command) and NOT on a
// draining battery, and it warms ONE topic per tick (gentle, no bursts). Topics = a small always-on
// seed (top news) + the user's OWN recurring interests, mined from the intent-router shadow log — so
// the larder fills with what THIS user actually asks about, and decays on its own (see larder.js).
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'
import { larderHas, larderPut } from './larder.js'

const SHADOW_LOG = path.join(homedir(), '.junior', 'intent_shadow.jsonl')
const WARM_INTERVAL = 5 * 60e3     // consider warming every 5 min
const IDLE_MS = 3 * 60e3           // ...but only if no command in the last 3 min
let running = false

const norm = s => String(s).toLowerCase().trim().replace(/[?.!]+$/, '').replace(/\s+/g, ' ')

// Junior is idle if no command has been handled recently. The command handlers stamp global._lastCmdAt.
function idle() { return Date.now() - (global._lastCmdAt || 0) > IDLE_MS }

// Don't gather on a draining battery (this is a "when free AND not costing the user" governor). Missing
// pmset / desktop → treat as fine to run.
function onPower() {
  try {
    const out = execSync('pmset -g batt', { timeout: 2500 }).toString()
    if (!/Battery Power/i.test(out)) return true          // AC power (or no battery) → go
    const m = out.match(/(\d+)%/)
    return m ? parseInt(m[1], 10) >= 45 : true            // on battery: only if comfortably charged
  } catch { return true }
}

// The topics to keep warm: an always-on seed (top news) + the user's recurring news/explainer asks,
// mined by frequency from the router shadow log (recency-weighted to the last ~1000 turns).
const GENERIC_TOPIC = /^(news|latest|today|update|updates|current|now|world|general|stuff|things|info|it|this|that)$/i

function warmTopics() {
  const cmdTally = new Map()     // recurring EXACT content commands → re-warm what he actually asks
  const topicTally = new Map()   // INTEREST topics (from the router's extracted params) → ambient learning
  try {
    const lines = fs.readFileSync(SHADOW_LOG, 'utf8').trim().split('\n').slice(-1000)
    for (const ln of lines) {
      let r; try { r = JSON.parse(ln) } catch { continue }
      const contenty = r.capability === 'news' || r.capability === 'explainer' || r.capability === 'shop' || r.capability === 'research'
      if (!contenty || (r.confidence ?? 0) < 0.6) continue
      if (r.cmd) cmdTally.set(`${r.capability}|${norm(r.cmd)}`, (cmdTally.get(`${r.capability}|${norm(r.cmd)}`) || 0) + 1)
      // What is he actually INTERESTED in? The router extracts it (topic/query/product) — that's the seed of
      // Junior's world-knowledge: tech, a team, a place, a product category, whatever he keeps circling back to.
      const topic = norm(r.params?.topic || r.params?.query || r.params?.product || '')
      if (topic && topic.length > 2 && topic.length < 40 && !GENERIC_TOPIC.test(topic)) {
        topicTally.set(topic, (topicTally.get(topic) || 0) + 1)
      }
    }
  } catch {}
  const topics = [{ category: 'news', cmd: 'news' }]   // top news always kept fresh
  // recurring exact commands (proven, re-warm verbatim)
  for (const [key, n] of [...cmdTally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    if (n < 2) continue
    const i = key.indexOf('|'); topics.push({ category: key.slice(0, i), cmd: key.slice(i + 1) })
  }
  // AMBIENT WORLD-LEARNING: keep FRESH NEWS on every topic he's shown interest in — so Junior stays current
  // on his whole world (not just headlines), and always has the latest, never something stale, on his tips.
  for (const [topic, n] of [...topicTally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) {
    if (n >= 2) topics.push({ category: 'news', cmd: `news about ${topic}` })
  }
  // de-dupe by key, cap the working set so the larder never overfills
  const seen = new Set(), out = []
  for (const t of topics) { const k = `${t.category}|${t.cmd}`; if (!seen.has(k)) { seen.add(k); out.push(t) } }
  return out.slice(0, 10)
}

// Only tag a result "warm/high-quality" if it actually has substance — never store a thin/empty card.
function passesQuality(category, card) {
  if (!card) return false
  if (category === 'news') return Array.isArray(card.news) && card.news.length >= 3
  if (category === 'explainer' || category === 'research' || category === 'shop')
    return Array.isArray(card.story) && card.story.length >= 2
  return false
}

async function tick() {
  if (running || !idle() || !onPower()) return
  running = true
  try {
    const topic = warmTopics().find(t => !larderHas(t.category, t.cmd))   // first missing/stale one
    if (!topic) return                                                    // everything already warm
    const { buildCard } = await import('./cards.js')
    const card = await buildCard(topic.category, topic.cmd, '', [])
    if (passesQuality(topic.category, card)) {
      larderPut(topic.category, topic.cmd, { card, reply: '' })
      console.log(`[warmer] warmed ${topic.category}: "${topic.cmd}" (${topic.category === 'news' ? card.news.length + ' stories' : 'briefing'})`)
    }
  } catch (e) { console.warn('[warmer]', e.message) } finally { running = false }
}

export function startWarmer() {
  setInterval(() => { tick().catch(() => {}) }, WARM_INTERVAL)
  setTimeout(() => { tick().catch(() => {}) }, 45e3)   // one warm-up pass shortly after boot
  console.log('[warmer] knowledge warmer armed (idle + on-power gated)')
}
