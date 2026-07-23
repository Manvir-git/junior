// reliabilityMetric.js — turn "is Junior reliable?" into a NUMBER, per capability, from real usage.
//
// For every real command we log: what the semantic router classified it as (accuracy signal) AND whether
// the reply looks like a success or a failure (reliability signal) + latency. reliabilitySummary() rolls
// it up per capability so we can SEE where Junior is solid vs flaky — the thing you can't improve without
// measuring. Fire-and-forget (never blocks a reply); classification reuses the intent router.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { classifyIntent } from './intentRouter.js'

const LOG = path.join(homedir(), '.junior', 'reliability.jsonl')

// A reply that STARTS like an apology/couldn't-do is a likely failure even though it's non-empty.
const FAIL_RE = /^(?:sorry\b|i couldn'?t\b|i can'?t\b|couldn'?t\b|can'?t\b|i'?m not sure\b|not sure\b|i don'?t have\b|no idea\b|unable to\b|i failed\b|failed to\b|i wasn'?t able\b|hmm,? i (?:couldn|can|don))/i

export function recordCommandOutcome({ cmd, reply, ms = null, errored = false }) {
  if (!cmd || cmd.trim().length < 2) return
  ;(async () => {
    try {
      const r = await classifyIntent(cmd)
      const text = String(reply || '').trim()
      const ok = !errored && text.length > 0 && !FAIL_RE.test(text)
      const rec = { ts: new Date().toISOString(), cmd: cmd.slice(0, 200), capability: r.capability, confidence: r.confidence, params: r.params, ok, errored, ms }
      fs.appendFileSync(LOG, JSON.stringify(rec) + '\n')
    } catch {}
  })()
}

// Roll up per-capability: volume, success-rate, low-confidence rate, avg latency. The reliability dashboard.
export function reliabilitySummary({ sinceDays = null } = {}) {
  let lines
  try { lines = fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean) } catch { return { total: 0, byCapability: [] } }
  const cutoff = sinceDays ? Date.now() - sinceDays * 864e5 : 0
  const by = {}
  let total = 0, okAll = 0, lowAll = 0
  for (const l of lines) {
    let o; try { o = JSON.parse(l) } catch { continue }
    if (cutoff && new Date(o.ts).getTime() < cutoff) continue
    const c = o.capability || '?'
    by[c] = by[c] || { n: 0, ok: 0, low: 0, ms: 0, msN: 0 }
    by[c].n++; total++
    if (o.ok) { by[c].ok++; okAll++ }
    if ((o.confidence ?? 1) < 0.6) { by[c].low++; lowAll++ }
    if (typeof o.ms === 'number') { by[c].ms += o.ms; by[c].msN++ }
  }
  const byCapability = Object.entries(by).map(([cap, s]) => ({
    cap, n: s.n,
    successRate: Math.round((s.ok / s.n) * 100),
    lowConfRate: Math.round((s.low / s.n) * 100),
    avgMs: s.msN ? Math.round(s.ms / s.msN) : null,
  })).sort((a, b) => b.n - a.n)
  return {
    total,
    overallSuccess: total ? Math.round((okAll / total) * 100) : 0,
    lowConfOverall: total ? Math.round((lowAll / total) * 100) : 0,
    byCapability,
  }
}
