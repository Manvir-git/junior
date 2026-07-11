// Trading task router — the ONE rule that governs where trading work runs.
//
// Hard-won lesson (see tradebot research): the trading EDGE is a modest, deterministic
// factor premium. A bigger model does NOT trade better — blind tests showed LLM reasoning
// on top of the strategy SUBTRACTS alpha. So the model only matters for the *supporting*
// work, never for the money decision. Three lanes:
//
//   'code'   — money/strategy/execution (backtest, rebalance, sizing, place order, P&L,
//              tax, Sharpe). MUST be deterministic tradebot code, NEVER model reasoning.
//              model = null: the model may only *call* the deterministic tool, never do the math.
//   'gemma'  — simple lookups (quote, price, NAV, "what's my portfolio doing"). Local, free,
//              private, good enough. Never escalate these.
//   'claude' — qualitative judgement (why did it move, interpret a filing/event, research a
//              fund, is this reshuffle material). gemma-4B is weak + hallucinates here and a
//              subtle misread is costly; these calls are rare so API cost stays bounded.
//              Degrades to local gemma when ANTHROPIC_API_KEY is absent.
//
// Regex-first (0ms, no LLM) to match Junior's fast-path philosophy. Precedence is safety-first:
// execution → interpret → compute → lookup.

import { MODELS } from '../constants.js'

// A message is "trading" at all only on clearly-financial tokens (keeps "buy milk" out).
// Everyday-verb traps fixed here (each hijacked a non-trading command into this route):
//   shares?   → plural-only \bshares\b       ("share this file with karam", "share my screen")
//   stocks?   → \bstocks\b or "stock market/price/exchange"  ("stock up on groceries", "out of stock")
//   holdings? → plural-only \bholdings\b     ("what's holding it up", "holding the door")
//   nav       → not followed by bar/menu/item/link  (UI work: "fix the nav bar")
//   invest…   → not followed by time/effort/energy  ("invest more time in the project")
//
// TWO-TIER signal ("analyze my portfolio website" must NOT be trading):
//   STRONG terms are unambiguously financial — any one suffices.
//   WEAK terms (portfolio, shares, equity, holdings, invest…) show up in web/dev/everyday talk,
//   so a weak term only counts alongside a strong term or a SECOND distinct weak term.
//   "portfolio" followed by website/site/page/design/resume is his dev portfolio, never counts.
const STRONG_RE = /\b(stocks|stock ?(?:market|price|exchange)|nifty|sensex|backtest|rebalanc\w*|sharpe|sortino|calmar|drawdown|cagr|turnover|momentum (?:fund|strateg|portfolio|tilt)|mutual ?fund|index ?fund|etf|nav(?!\s*(?:bar|menu|item|link)s?\b)|tradebot|zerodha|kite|demat|broker(?:age)?|ticker|f&o|option ?(?:flow|chain)|dividend|large.?cap|mid.?cap|small.?cap|p&l|pnl|market (?:order|price|open|close|cap))\b|\b(?:buy|sell)\b[^.]*\b\d+\b[^.]*\b(?:shares?|units?|qty)\b/i

const WEAK_RES = [
  /\bportfolio\b(?!\s+(?:website|site|page|design|resume)s?\b)/i,
  /\bshares\b/i,
  /\bequit(?:y|ies)\b/i,
  /\bholdings\b/i,
  /\binvest(?:ing|ment)?(?!\s+(?:more\s+|some\s+)?(?:time|effort|energy)\b)\b/i,
]

// Possessive "my portfolio/holdings/investments" (not his dev portfolio) is a finance ask even
// alone — "how's my portfolio doing" must reach the trading lane, not gemma-with-no-tools.
const MY_PORTFOLIO_RE = /\bmy\s+(?:portfolio(?!\s+(?:website|site|page|design|resume)s?\b)|holdings|investments)\b/i

export function isTradingSignal(message) {
  const m = String(message || '')
  if (STRONG_RE.test(m)) return true
  if (MY_PORTFOLIO_RE.test(m)) return true
  return WEAK_RES.filter(re => re.test(m)).length >= 2
}

// 1) EXECUTION — real money moves. Highest priority; always deterministic code.
const EXEC_RE = /\b(?:place|execute|submit|fire|send)\b[^.]*\b(?:order|trade|buy|sell)\b|\b(?:rebalance|liquidate|square[- ]?off|exit (?:the )?position|book (?:profit|loss))\b|\b(?:buy|sell)\b[^.]*\b\d+\b[^.]*\b(?:shares?|units?|qty)\b/i

// 2) INTERPRET — qualitative judgement / research. Claude lane.
const INTERPRET_RE = /\b(?:why|explain|analy[sz]e|interpret|research|summari[sz]e|thesis|rationale|opinion|recommend|evaluate|assess|reconstitution|reshuffle|earnings|filing|news|sentiment|outlook|material)\b|\bshould i\b|\bis it (?:a )?(?:good|worth|safe|smart)\b|\bworth (?:buying|investing|holding|selling)\b|\bwhat (?:happened|drove|caused)\b|\bdeep[- ]?dive\b/i

// 3) COMPUTE — deterministic numbers. Code lane (model may call the tool, not do the math).
const COMPUTE_RE = /\b(?:backtest|back-test|run (?:the )?(?:strateg|gauntlet|backtest)|compute|calculate|position siz\w*|\bsize (?:the|my|a) (?:position|trade|order)|walk[- ]?forward|profit factor|max ?drawdown|after[- ]?tax|stcg|ltcg)\b|\b(?:sharpe|sortino|calmar|cagr|turnover|p&l|pnl)\b/i

// Heavier research/analysis inside the claude lane → stronger model; light qualitative → cheap.
const RESEARCH_RE = /\b(?:research|analy[sz]e|thesis|deep[- ]?dive|compare|evaluate|assess|reconstitution|strategy design|backtest.*(?:why|explain))\b/i

const CLAUDE_RESEARCH = 'claude-sonnet-5'
const CLAUDE_LIGHT = 'claude-haiku-4-5-20251001'

/**
 * Classify a trading task into a lane and resolve the model that will actually run.
 * @param {string} message
 * @param {{ hasApiKey?: boolean }} [opts]
 * @returns {{ lane:'code'|'gemma'|'claude', model:string|null, reason:string, degraded?:boolean }}
 */
export function tradingRoute(message) {
  const m = String(message || '')

  if (EXEC_RE.test(m)) {
    return { lane: 'code', model: null, reason: 'execution/order — deterministic tradebot only, never a model' }
  }
  if (INTERPRET_RE.test(m)) {
    // Runs on the Max subscription via the Claude Code CLI (callLLM viaCLI) — no API cost.
    const model = RESEARCH_RE.test(m) ? CLAUDE_RESEARCH : CLAUDE_LIGHT
    return { lane: 'claude', model, reason: `qualitative/research → ${model} (subscription)` }
  }
  if (COMPUTE_RE.test(m)) {
    return { lane: 'code', model: null, reason: 'numeric/backtest — deterministic tradebot math, not model reasoning' }
  }
  return { lane: 'gemma', model: MODELS.GEMMA, reason: 'simple lookup/status → local gemma' }
}
