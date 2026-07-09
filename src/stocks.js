// Phone-facing stocks payload — proxies the local tradebot API (127.0.0.1:4610, which is
// Mac-localhost-only). The phone calls Junior's /stocks; Junior (on the Mac) reaches the
// tradebot and returns a clean, flattened payload. The phone never touches the tradebot directly.

const BASE = process.env.TRADEBOT_URL || 'http://127.0.0.1:4610'
const TOKEN = process.env.TRADEBOT_API_TOKEN || ''   // halt/resume/order require a bearer only if set

async function get(path) {
  try {
    const r = await fetch(BASE + path, { signal: AbortSignal.timeout(6000) })
    return r.ok ? await r.json() : null
  } catch { return null }
}

// Control/order POSTs — forward the tradebot bearer (only enforced server-side when configured).
async function post(path, body) {
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`
    const r = await fetch(BASE + path, {
      method: 'POST', headers,
      body: body != null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(6000),
    })
    const json = await r.json().catch(() => ({}))
    return { ok: r.ok, status: r.status, ...json }
  } catch (e) { return { ok: false, error: String(e?.message || e) } }
}

export async function haltTradebot()   { return post('/api/halt') }
export async function resumeTradebot() { return post('/api/resume') }
export async function placeOrder(body) { return post('/api/order', body) }  // PAPER only; real is server-locked

export async function buildStocks() {
  const [status, fund, positions, deciding, backtests, trades, pnl] = await Promise.all([
    get('/api/status'), get('/api/paper-fund'), get('/api/positions'),
    get('/api/deciding-test'), get('/api/backtests'),
    get('/api/trades?limit=100'), get('/api/pnl'),
  ])

  const empty = { account: null, tracker: null, positions: [], decisions: [], trades: [], pnl: null }
  if (!status && !fund) return { online: false, message: 'tradebot API offline — start it (pm2 start ecosystem.config.cjs)', ...empty }

  let tracker = null
  if (fund?.history?.length) {
    const s = fund.history[fund.history.length - 1]
    const holdings = fund.holdings || []
    const benchName = holdings.find(h => h.role === 'benchmark')?.name || null
    const momNames = holdings.filter(h => h.role === 'momentum').map(h => h.name)
    // headline chart line = the momentum holding currently most ahead of the Nifty
    const primaryMom = momNames.slice().sort((a, b) => (s.edge_pct?.[b] ?? -1e9) - (s.edge_pct?.[a] ?? -1e9))[0] || null
    tracker = {
      inception: fund.inception, lastMark: s.date, navDate: s.nav_date, benchmark: fund.benchmark,
      benchName, momName: primaryMom,
      holdings: holdings.map(h => ({
        name: h.name, role: h.role,
        returnPct: s.returns_pct?.[h.name] ?? null,
        edgePct: s.edge_pct?.[h.name] ?? null,
      })),
      // full time-series for the native chart: primary-momentum return, Nifty return, and edge
      series: fund.history.map(p => ({
        date: p.date,
        ret: primaryMom ? (p.returns_pct?.[primaryMom] ?? null) : null,
        bench: benchName ? (p.returns_pct?.[benchName] ?? null) : null,
        edge: primaryMom ? (p.edge_pct?.[primaryMom] ?? null) : null,
      })),
    }
  }

  const decisions = []
  if (deciding) decisions.push({
    title: 'Strategy vs index (deciding test)',
    verdict: deciding.go ? 'GO' : 'NO-GO',
    detail: Object.entries(deciding.after_tax_alpha_pct || {})
      .map(([k, v]) => `${k}: ${v >= 0 ? '+' : ''}${v}%/yr`).join(' · ') || 'buy the index',
  })
  for (const b of (backtests?.backtests || []).slice(0, 5)) {
    decisions.push({
      title: b.strategy,
      verdict: b.metrics?.gate?.passed ? 'PASS' : 'FAIL',
      detail: `${b.kind} · ${b.start_date}→${b.end_date} · CAGR ${b.metrics?.cagr_pct ?? '—'}% · Sharpe ${b.metrics?.sharpe ?? '—'} · DD ${b.metrics?.max_drawdown_pct ?? '—'}%`,
    })
  }

  // "What Junior bought / sold, and why" — fills + rejections, newest first.
  const tradeRows = []
  for (const f of (trades?.fills || [])) tradeRows.push({
    ts: f.ts, symbol: f.symbol, side: f.side, qty: f.qty, price: f.price ?? null,
    costs: f.total_costs ?? null, realized: f.realized_pnl ?? null,
    strategy: f.strategy ?? null, status: 'filled', reason: null,
  })
  for (const r of (trades?.rejections || [])) tradeRows.push({
    ts: r.ts, symbol: r.symbol, side: r.side, qty: r.qty, price: null,
    costs: null, realized: null, strategy: r.strategy ?? null, status: 'rejected', reason: r.reason ?? null,
  })
  tradeRows.sort((a, b) => String(b.ts).localeCompare(String(a.ts)))

  return {
    online: true,
    account: status ? {
      mode: status.mode, realLocked: !!status.real_trading_locked, killSwitch: !!status.kill_switch,
      marketOpen: status.market?.open ?? null, marketMsg: status.market?.message ?? null,
      netPnl: status.net_pnl ?? null, equity: status.equity ?? null, cash: status.cash ?? null,
      realized: status.realized_pnl ?? null, unrealized: status.unrealized_pnl ?? null,
      initialCapital: status.initial_capital ?? null,
      openPositions: status.open_positions ?? 0,
    } : null,
    tracker,
    positions: (positions?.positions || []).map(p => ({
      symbol: p.symbol, qty: p.qty, avg: p.avg_price ?? null, ltp: p.ltp ?? null,
      ltpFresh: p.ltp_fresh ?? null, pnl: p.unrealized_pnl ?? null,
    })),
    trades: tradeRows.slice(0, 60),
    pnl: pnl ? { realizedTotal: pnl.realized_total ?? null, costsTotal: pnl.costs_total ?? null, byDay: pnl.by_day || [] } : null,
    decisions,
  }
}
