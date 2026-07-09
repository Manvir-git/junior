/**
 * momentumWatch.js — proactive lane: "midcap momentum +X% vs the Nifty".
 *
 * The "+X% vs Nifty" is already computed daily by the tradebot paper-fund tracker
 * (edge_pct per momentum holding = its return since inception minus the Nifty's). This lane
 * just reads GET /api/paper-fund, and when a momentum line beats the Nifty by the configured
 * threshold, pushes ONE unprompted nudge — on a NEW/improved crossing (per-fund, once/day),
 * not every day. Controlled by proactive.momentumAlert; threshold via momentum.edgeThresholdPct
 * (default 3%). Master proactive.all still gates. No return math here — the numbers exist.
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'momentum_alert_state.json')
const TRADEBOT = process.env.TRADEBOT_URL || 'http://127.0.0.1:4610'

function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } }
function save(d) {
  try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(d, null, 2)); fs.renameSync(FILE + '.tmp', FILE) } catch {}
}
function todayStr() { return new Date().toISOString().slice(0, 10) }

export async function checkMomentumAlert() {
  let getControl
  try {
    ({ getControl } = await import('../config/controls.js'))
    if (!getControl('proactive.all') || !getControl('proactive.momentumAlert')) return
  } catch { return }

  // Read the already-computed edge-vs-Nifty snapshot (same source the phone Stocks screen uses).
  let fund
  try {
    const r = await fetch(`${TRADEBOT}/api/paper-fund`, { signal: AbortSignal.timeout(6000) })
    if (!r.ok) return
    fund = await r.json()
  } catch { return }
  const snap = fund?.history?.[fund.history.length - 1]
  const edges = snap?.edge_pct || {}
  if (!Object.keys(edges).length) return

  const threshold = Number(getControl('momentum.edgeThresholdPct') ?? 3)
  const st = load()
  const today = todayStr()

  // Announce the single STRONGEST fresh crossing (one nudge, not a burst).
  let best = null
  for (const [name, edgeRaw] of Object.entries(edges)) {
    const edge = Number(edgeRaw)
    if (!Number.isFinite(edge) || edge < threshold) continue
    const prev = st[name]
    if (prev?.date === today) continue          // already alerted today
    if (prev && prev.edge >= edge) continue      // only on a new / improved crossing
    if (!best || edge > best.edge) best = { name, edge }
  }
  if (!best) { save(st); return }

  const { deliver } = await import('../utils/deliver.js')
  await deliver(
    `${best.name} is beating the Nifty by +${best.edge.toFixed(1)}% since inception (as of ${snap.date}). ` +
    `That clears your ${threshold}% momentum mark — the tracker's holding the lead.`,
    { topic: 'market momentum', title: 'Junior · markets', transactional: true }
  )
  st[best.name] = { date: today, edge: best.edge }
  save(st)
}
