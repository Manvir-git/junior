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

// Junior runs THREE paper systems, each its own account: long-term (portfolio momentum,
// EOD), swing (signals, EOD), intraday (minute-bar breakout, squared off daily). The phone
// selects one; long-term uses the rich /api/status + momentum tracker, swing/intraday read
// their own account via ?system= on report/track-record/gate + (intraday) the candle feed.
export async function buildStocks(system = 'longterm', symbol = null) {
  system = ['longterm', 'swing', 'intraday'].includes(system) ? system : 'longterm'
  if (system !== 'longterm') return buildSystemStocks(system, symbol)

  const [status, fund, positions, deciding, backtests, trades, pnl, track, gate] = await Promise.all([
    get('/api/status'), get('/api/paper-fund'), get('/api/positions'),
    get('/api/deciding-test'), get('/api/backtests'),
    get('/api/trades?limit=100'), get('/api/pnl'),
    get('/api/track-record'), get('/api/paper-gate'),
  ])

  const empty = { account: null, tracker: null, positions: [], decisions: [], trades: [], pnl: null }
  if (!status && !fund) return { online: false, system, message: 'tradebot API offline — start it (pm2 start ecosystem.config.cjs)', ...empty }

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

  // Long-term hero: the broker account can sit at ₹100,000 with ZERO fills for months (the
  // regime filter holds cash), which reads as "nothing ever moves". Until real fills exist,
  // drive the hero numbers from the live NAV tracker instead (paper_fund total vs start) and
  // label the source; once the broker actually trades, its equity takes over. Response shape
  // stays backward-compatible — heroSource/heroNote/returnPct are additive.
  const brokerTraded = (trades?.fills?.length || 0) > 0 || (positions?.positions?.length || 0) > 0
    || (status?.open_positions || 0) > 0 || !!status?.realized_pnl
  let hero = null
  if (!brokerTraded && fund?.history?.length) {
    const start = (fund.holdings || []).reduce((s, h) => s + (h.amount || 0), 0)
      || (fund.history[0]?.total ?? null)
    const cur = fund.history[fund.history.length - 1]?.total ?? null
    if (start && cur != null) {
      const r2 = v => Math.round(v * 100) / 100
      hero = { netPnl: r2(cur - start), equity: r2(cur), initialCapital: start,
               returnPct: r2((cur / start - 1) * 100) }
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
    system,
    account: status ? {
      mode: status.mode, realLocked: !!status.real_trading_locked, killSwitch: !!status.kill_switch,
      marketOpen: status.market?.open ?? null, marketMsg: status.market?.message ?? null,
      netPnl: hero ? hero.netPnl : (status.net_pnl ?? null),
      equity: hero ? hero.equity : (status.equity ?? null),
      cash: hero ? null : (status.cash ?? null),            // tracker money is fully invested
      realized: hero ? null : (status.realized_pnl ?? null),
      unrealized: hero ? hero.netPnl : (status.unrealized_pnl ?? null),  // open fund holdings
      initialCapital: hero ? hero.initialCapital : (status.initial_capital ?? null),
      openPositions: status.open_positions ?? 0,
      heroSource: hero ? 'tracker' : 'broker',   // additive — where the hero numbers come from
      heroNote: hero ? 'NAV tracker (momentum funds vs Nifty) — broker account has no fills yet' : null,
      returnPct: hero ? hero.returnPct : null,
    } : null,
    tracker,
    positions: (positions?.positions || []).map(p => ({
      symbol: p.symbol, qty: p.qty, avg: p.avg_price ?? null, ltp: p.ltp ?? null,
      ltpFresh: p.ltp_fresh ?? null, pnl: p.unrealized_pnl ?? null,
    })),
    trades: tradeRows.slice(0, 60),
    pnl: pnl ? { realizedTotal: pnl.realized_total ?? null, costsTotal: pnl.costs_total ?? null, byDay: pnl.by_day || [] } : null,
    // the phase-5 paper-engine track record + real-money readiness gate
    trackRecord: track ? {
      days: track.days ?? 0, startEquity: track.start_equity ?? null,
      currentEquity: track.current_equity ?? null, returnPct: track.return_pct ?? null,
      points: (track.points || []).map(p => ({ date: p.day, equity: p.equity })),
    } : null,
    gate: gate ? {
      ready: !!gate.ready, realTradingLocked: !!gate.real_trading_locked, trackDays: gate.track_days ?? 0,
      checks: (gate.checks || []).map(c => ({ name: c.name, passed: !!c.passed, value: String(c.value) })),
    } : null,
    decisions,
  }
}

// Swing / intraday: each reads its OWN paper account via ?system=. No momentum tracker
// (that's long-term only). For intraday we also pull the session's candle chart so the phone
// can render candlesticks with the engine's entries/exits marked.
async function buildSystemStocks(system, symbol) {
  const sys = `?system=${system}`
  const [status, report, track, gate] = await Promise.all([
    get('/api/status'),               // global chips (mode / market / kill switch) only
    get(`/api/report${sys}`),
    get(`/api/track-record${sys}`),
    get(`/api/paper-gate${sys}`),
  ])
  const empty = { account: null, tracker: null, positions: [], decisions: [], trades: [], pnl: null }
  if (!status && !report) return { online: false, system, message: 'tradebot API offline — start it (pm2 start ecosystem.config.cjs)', ...empty }

  const cap = report?.equity != null ? 100000 : null
  const account = {
    mode: status?.mode || 'paper', realLocked: status ? !!status.real_trading_locked : true,
    killSwitch: !!status?.kill_switch, marketOpen: status?.market?.open ?? null,
    marketMsg: status?.market?.message ?? null,
    // per-system hero from that account's report: net = equity − initial, plus today's move
    netPnl: report?.equity != null ? Math.round((report.equity - 100000) * 100) / 100 : null,
    equity: report?.equity ?? null, cash: report?.cash ?? null,
    realized: report?.positions_value ?? null,   // "In positions" slot for non-longterm
    unrealized: report?.day_change ?? null,        // "Today" slot
    initialCapital: cap, openPositions: (report?.positions || []).length,
  }
  const positions = (report?.positions || []).map(p => ({
    symbol: p.symbol, qty: p.qty, avg: p.avg_price ?? null, ltp: null, ltpFresh: null, pnl: null,
  }))
  // ts must never be null: the phone's Identifiable id is (ts+symbol+side+qty+status), so two
  // same-day fills of the same trade collided and vanished from the list. Use the fill's own
  // timestamp when the report carries one; otherwise a deterministic seq index keeps ids unique.
  const trades = (report?.trades || []).map((t, i) => ({
    ts: t.ts ?? t.time ?? t.timestamp ?? t.date ?? `seq-${i}`,
    symbol: t.symbol, side: t.side, qty: t.qty, price: t.price ?? null,
    costs: null, realized: t.realized_pnl ?? null, strategy: system, status: 'filled', reason: null,
  }))
  // the engine's own journal messages = "Junior's decisions" for this system
  const decisions = (report?.decisions || []).map(d => ({
    title: d.kind?.replace(/_/g, ' ') || 'decision',
    verdict: d.level === 'WARN' ? 'NOTE' : 'DONE',
    detail: d.message || '',
  }))
  const trackRecord = track ? {
    days: track.days ?? 0, startEquity: track.start_equity ?? null,
    currentEquity: track.current_equity ?? null, returnPct: track.return_pct ?? null,
    points: (track.points || []).map(p => ({ date: p.day, equity: p.equity })),
  } : null
  const gateOut = gate ? {
    ready: !!gate.ready, realTradingLocked: !!gate.real_trading_locked, trackDays: gate.track_days ?? 0,
    checks: (gate.checks || []).map(c => ({ name: c.name, passed: !!c.passed, value: String(c.value) })),
  } : null

  let intraday = null
  if (system === 'intraday') {
    const session = await get('/api/intraday/session')
    const symbols = session?.universe || ['RELIANCE']
    const sym = (symbol && symbols.includes(symbol.toUpperCase())) ? symbol.toUpperCase() : symbols[0]
    const cd = await get(`/api/intraday/candles?symbol=${sym}&interval=5m`)
    intraday = {
      flat: session?.flat ?? true, symbol: sym, symbols, day: cd?.day ?? null,
      candles: (cd?.candles || []).map(k => ({ t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v })),
      marks: (cd?.marks || []).map(m => ({ ts: m.ts, side: m.side, price: m.price, qty: m.qty })),
    }
  }

  return { online: true, system, account, tracker: null, positions, trades, decisions,
           trackRecord, gate: gateOut, pnl: null, intraday }
}
