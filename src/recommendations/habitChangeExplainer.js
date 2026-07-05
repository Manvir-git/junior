// habitChangeExplainer — the "knows WHY my habits change" layer.
//
// habit_trends.json already detects THAT a habit changed (avg7 vs avg30 + trend). behavioral_model
// knows the current habits. What was missing: an explanation of WHY a change happened, and a
// suggestion. This reads the detected changes, gathers the other signals from the SAME period
// (concurrent metric shifts, recent life events, schedule, world context), and has Junior reason
// about the likely cause + one concrete suggestion. Output feeds the proactive reasoner.
//
// Bulletproofing: pure deterministic change-detection (tested in isolation); gracefully ignores
// metrics with no/stale data (so dead sensors never produce bogus "explanations"); never invents
// numbers — the LLM only interprets the real deltas passed to it.

import fs from 'fs'
import { join } from 'path'
import { JUNIOR_DIR, MODELS } from '../constants.js'
import { callLLM } from '../agent/callLLM.js'

const TRENDS_FILE   = join(JUNIOR_DIR, 'habit_trends.json')
const MODEL_FILE    = join(JUNIOR_DIR, 'memory', 'behavioral_model.json')
const LIFELOG_FILE  = join(JUNIOR_DIR, 'life_log.jsonl')
const WORLDFEED_FILE = join(JUNIOR_DIR, 'world_feed.json')
const OUT_FILE      = join(JUNIOR_DIR, 'habit_insights.json')
const LLM_MODEL = MODELS.GEMMA

// % change (avg7 vs baseline) needed for a metric to count as a real shift. Per-metric because a
// 10% HRV move matters more than a 10% steps move.
const THRESHOLDS = { focus: 25, hrv: 12, steps: 25, sleep: 12, hr: 8 }
// Data freshness: a metric whose latest value is older than this many days is treated as DEAD
// (no explanation attempted) so a stale sensor can't generate a fake insight.
const MAX_STALE_DAYS = 4

function readJson(p, fb = null) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }

// Days since the most recent non-null value for a metric (Infinity if no data) — used to skip
// dead/stale sensors so they can't generate fake insights.
function freshDays(values) {
  const withData = (values || []).filter(v => v && v.v != null)
  if (!withData.length) return Infinity
  const last = withData[withData.length - 1].date
  const ageMs = Date.now() - new Date(last).getTime()
  return ageMs / 86400000
}

// PURE: from a habit_trends object, return the metrics that changed meaningfully AND have fresh data.
export function detectSignificantChanges(trends) {
  const out = []
  const metrics = trends?.metrics || {}
  for (const [metric, m] of Object.entries(metrics)) {
    const cur = m.avg7
    const base = (m.avg30 != null ? m.avg30 : m.allTime)
    if (cur == null || base == null || base === 0) continue
    if (freshDays(m.values) > MAX_STALE_DAYS) continue            // dead/stale sensor → skip
    const pct = ((cur - base) / base) * 100
    const thr = THRESHOLDS[metric] ?? 25
    if (Math.abs(pct) >= thr) {
      out.push({
        metric,
        current: Math.round(cur),
        baseline: Math.round(base),
        pctChange: Math.round(pct),
        direction: pct > 0 ? 'up' : 'down',
      })
    }
  }
  return out
}

// Concurrent context for the explanation: other metrics' recent values + recent life events.
function gatherContext(trends, model) {
  const lines = []
  const m = trends?.metrics || {}
  for (const [k, v] of Object.entries(m)) {
    if (v.avg7 != null && freshDays(v.values) <= MAX_STALE_DAYS) lines.push(`${k}: 7-day avg ${Math.round(v.avg7)} (vs 30-day ${v.avg30 != null ? Math.round(v.avg30) : '?'})`)
  }
  if (model?.work?.typicalStartTime) lines.push(`Typical work start ${model.work.typicalStartTime}, end ${model.work.typicalEndTime}`)
  if (model?.sleep?.typicalWakeTime) lines.push(`Typical wake ${model.sleep.typicalWakeTime}`)
  if (model?.currentPhase) lines.push(`Current phase: ${String(model.currentPhase).slice(0, 200)}`)
  // recent life events
  try {
    const events = fs.readFileSync(LIFELOG_FILE, 'utf8').trim().split('\n').slice(-8)
      .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const recent = events.map(e => e.summary || e.text || e.event).filter(Boolean).slice(-5)
    if (recent.length) lines.push(`Recent life events: ${recent.join('; ')}`)
  } catch {}
  return lines.join('\n')
}

// Ask Junior to reason about WHY each change happened + one suggestion. Returns insights[].
export async function explainChanges(changes, context) {
  if (!changes.length) return []
  const sys = `You are Junior, analysing how Manvir's habits are shifting. For each metric change you're given, reason about the LIKELY cause using the concurrent context, and give ONE concrete, caring suggestion. Be honest: if the cause is genuinely unclear, say so rather than inventing one. Never invent numbers — only interpret the deltas given.`
  const user = `Changes detected (real data):
${changes.map(c => `- ${c.metric} is ${c.direction} ${Math.abs(c.pctChange)}% (now ${c.current} vs usual ${c.baseline})`).join('\n')}

Concurrent context:
${context || '(limited)'}

For EACH change output an object. Output ONLY JSON:
{"insights":[{"metric":"focus","summary":"one sentence on what changed","why":"the most likely reason given the context, or 'unclear'","suggestion":"one concrete helpful suggestion"}]}`
  let raw
  try { raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: user }], null, LLM_MODEL, 0.3) }
  catch (e) { return [] }
  const text = typeof raw === 'string' ? raw : (raw?.content || '')
  let parsed
  try { const mt = text.match(/\{[\s\S]*\}/); parsed = mt ? JSON.parse(mt[0]) : null } catch { parsed = null }
  const insights = parsed?.insights
  if (!Array.isArray(insights)) return []
  // attach the hard numbers back so nothing is fabricated downstream
  return insights.map(i => {
    const c = changes.find(x => x.metric === i.metric) || {}
    return { metric: i.metric, direction: c.direction, pctChange: c.pctChange, current: c.current, baseline: c.baseline,
             summary: i.summary || '', why: i.why || 'unclear', suggestion: i.suggestion || '' }
  })
}

// Orchestrate: detect → explain → persist. Returns { changes, insights }.
export async function runHabitChangeAnalysis() {
  const trends = readJson(TRENDS_FILE)
  const model = readJson(MODEL_FILE)
  if (!trends) return { changes: [], insights: [] }
  const changes = detectSignificantChanges(trends)
  if (!changes.length) {
    try { fs.writeFileSync(OUT_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), changes: [], insights: [] }, null, 2)) } catch {}
    return { changes: [], insights: [] }
  }
  const context = gatherContext(trends, model)
  const insights = await explainChanges(changes, context)
  try { fs.writeFileSync(OUT_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), changes, insights }, null, 2)) } catch {}
  return { changes, insights }
}

// For the proactive reasoner: the freshest insights Junior could mention.
export function getHabitInsights({ max = 3 } = {}) {
  const data = readJson(OUT_FILE)
  return (data?.insights || []).slice(0, max)
}
