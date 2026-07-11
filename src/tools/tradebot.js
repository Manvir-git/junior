// Deterministic bridge to the local tradebot (HTTP API on 127.0.0.1:4610).
//
// This is the 'code' lane's hands: portfolio, P&L, positions, backtests and the live
// momentum-vs-Nifty tracker are REAL numbers computed by the tradebot's Python engine —
// the model calls this and relays the result, it never computes or guesses them.

const BASE = process.env.TRADEBOT_URL || 'http://127.0.0.1:4610'
const ROUTES = {
  status: '/api/status',
  positions: '/api/positions',
  pnl: '/api/pnl',
  trades: '/api/trades',
  backtests: '/api/backtests',
  'deciding-test': '/api/deciding-test',
  'paper-fund': '/api/paper-fund',
}

export async function tradebot({ resource = 'status', id } = {}) {
  let path = ROUTES[resource]
  if (!path) return `Unknown tradebot resource "${resource}". Options: ${Object.keys(ROUTES).join(', ')}.`
  if (resource === 'backtests' && id != null) path = `/api/backtests/${id}`

  let res
  try {
    res = await fetch(BASE + path, { signal: AbortSignal.timeout(8000) })
  } catch (e) {
    return `Tradebot API is not reachable at ${BASE} — is the tradebot-api service running (pm2)? (${e.message})`
  }
  if (res.status === 404) return `Tradebot: "${resource}" has no data yet (not run or not initialised).`
  if (!res.ok) return `Tradebot "${resource}" error: HTTP ${res.status}.`

  const data = await res.json()

  // paper-fund carries the full daily history — summarise to the latest standing so the
  // model relays a clean answer, not a dump.
  if (resource === 'paper-fund' && Array.isArray(data.history) && data.history.length) {
    const s = data.history[data.history.length - 1]
    return JSON.stringify({
      inception: data.inception, last_mark: s.date, nav_date: s.nav_date,
      benchmark: data.benchmark, returns_pct: s.returns_pct, edge_vs_nifty_pct: s.edge_pct,
    })
  }
  if (resource === 'backtests' && Array.isArray(data.backtests) && id == null) {
    return JSON.stringify(data.backtests.map(b => ({
      id: b.id, strategy: b.strategy, kind: b.kind,
      window: `${b.start_date}→${b.end_date}`,
      cagr_pct: b.metrics?.cagr_pct, sharpe: b.metrics?.sharpe,
      max_dd_pct: b.metrics?.max_drawdown_pct, gate_passed: b.metrics?.gate?.passed,
    })))
  }
  return JSON.stringify(data)
}
