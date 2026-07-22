// workingContext.js — Junior's CONTINUOUS working memory (the "brain that holds state across turns").
//
// The old failure: every turn was handled on trigger, in isolation. Junior would OFFER something
// ("want me to pull that together?") or PROMISE something ("you'll have it in a bit") and then have
// no memory of it. When Manvir replied "yes do that" or "so what were the results?", nothing bound
// to the offer — the chat model just free-associated a hollow answer, and the work never happened.
//
// This module is the persistent spine read+written on EVERY turn:
//   • openLoops — offers/promises Junior made that are still open (from chat AND proactive messages)
//   • results   — things Junior actually delivered (so "what were the results?" has a real answer)
//   • focus     — the current topic, so replies stay on-thread
//
// The agent wrapper (agentLoop) BINDS an inbound message to these before routing, and WRITES new
// loops / closes fulfilled ones after replying. See agentLoop.js wrapper.

import fs from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'
import { getOpenCommitments } from '../memory/commitmentTracker.js'

const FILE = join(JUNIOR_DIR, 'working_context.json')
const LOOP_TTL_MS   = 3 * 24 * 3600 * 1000   // an unaccepted offer / open promise ages out after 3 days
const PROACTIVE_LOOP_TTL_MS = 24 * 3600 * 1000 // an ignored proactive nudge is dead within a day
const RESULT_TTL_MS = 30 * 24 * 3600 * 1000  // "what did you find last week?" must still have an answer
const FOCUS_TTL_MS  = 45 * 60 * 1000         // "current topic" decays — a payment thread must not tint a greeting hours later
const MAX_LOOPS = 40
const MAX_RESULTS = 80

const loopTtl = l => (l?.source === 'proactive' ? PROACTIVE_LOOP_TTL_MS : LOOP_TTL_MS)
const focusExpired = f => !f?.topic || !f?.ts || Date.now() - f.ts > FOCUS_TTL_MS

function blank() {
  return { focus: null, openLoops: [], results: [], updatedTs: Date.now() }
}

export function loadWC() {
  try {
    const wc = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    if (!Array.isArray(wc.openLoops)) wc.openLoops = []
    if (!Array.isArray(wc.results)) wc.results = []
    if (!Array.isArray(wc.statements)) wc.statements = []
    if (focusExpired(wc.focus)) wc.focus = null
    return wc
  } catch { return blank() }
}

// CONSCIOUSNESS: record the last things Junior actually SAID (its own replies + proactive nudges),
// so a bare "fix it / do it / that / yes" the next turn binds to what was just said — not "idk what
// you mean". Keeps the last 6, tags whether each is ACTIONABLE (a problem/finding/offer Manvir can
// tell Junior to act on). This is the working-memory the "fix it" failure was missing.
const ACTIONABLE_RE = /\b(found a problem|issue|error|failing|stale|broke|needs? (fixing|attention|you)|i can|want me to|should i|i'?ll|i noticed|detected|there'?s a|flag(ged)?|reminder|owe|pending|waiting)\b/i
export function recordStatement(wc, text, { kind = 'said' } = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean || clean.length < 8) return
  if (!Array.isArray(wc.statements)) wc.statements = []
  // de-dup consecutive identicals
  if (wc.statements[wc.statements.length - 1]?.text === clean) return
  wc.statements.push({ text: clean.slice(0, 400), kind, actionable: ACTIONABLE_RE.test(clean), ts: Date.now() })
  wc.statements = wc.statements.slice(-6)
}
// The most recent actionable thing Junior said (what "fix it/do it/handle it" refers to).
export function lastActionable(wc) {
  return [...(wc.statements || [])].reverse().find(s => s.actionable) || null
}

// Merge two id-keyed arrays; on conflict, `resolve(existing, incoming)` picks the survivor.
function mergeById(a = [], b = [], resolve = (_x, y) => y) {
  const map = new Map()
  for (const x of a) if (x?.id) map.set(x.id, x)
  for (const y of b) {
    if (!y?.id) { map.set(Symbol(), y); continue }
    map.set(y.id, map.has(y.id) ? resolve(map.get(y.id), y) : y)
  }
  return [...map.values()]
}

export function saveWC(wc) {
  try {
    // RACE-SAFE: background proactive delivery (deliver.js) also writes this file. Re-read the disk
    // copy and MERGE by id so a concurrent write can't clobber a just-closed loop or a new result.
    // A 'closed' status always wins over 'open' (a fulfilled loop must never resurrect).
    let disk = {}
    try { disk = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch {}
    const now = Date.now()
    let openLoops = mergeById(disk.openLoops, wc.openLoops,
      (x, y) => (x.status === 'closed' || y.status === 'closed') ? { ...x, ...y, status: 'closed' } : y)
    let results = mergeById(disk.results, wc.results)
    // focus: keep whichever is newer; an expired focus is dead either way
    let focus = wc.focus
    if (disk.focus?.ts && (!focus?.ts || disk.focus.ts > focus.ts)) focus = disk.focus
    if (focusExpired(focus)) focus = null

    // statements = the last things Junior/Manvir said (consciousness); keep the freshest 6 within 2h.
    const statements = [...(disk.statements || []), ...(wc.statements || [])]
      .filter((s, i, arr) => s && (i === 0 || s.text !== arr[i - 1]?.text))
      .filter(s => now - (s.ts || 0) < 2 * 3600 * 1000)
      .sort((a, b) => (a.ts || 0) - (b.ts || 0)).slice(-6)
    const merged = {
      focus,
      openLoops: openLoops.filter(l => l.status === 'open' && now - (l.ts || 0) < loopTtl(l)).slice(-MAX_LOOPS),
      results:   results.filter(r => now - (r.ts || 0) < RESULT_TTL_MS).slice(-MAX_RESULTS),
      statements,
      updatedTs: now,
    }
    if (!fs.existsSync(JUNIOR_DIR)) fs.mkdirSync(JUNIOR_DIR, { recursive: true })
    // atomic write (unique tmp + rename) so a reader never sees a half-written file
    const tmp = `${FILE}.${process.pid}.${now}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2))
    fs.renameSync(tmp, FILE)
    // reflect the pruned/merged view back to the caller's object
    wc.openLoops = merged.openLoops; wc.results = merged.results; wc.focus = merged.focus; wc.statements = merged.statements
  } catch (e) { console.error('[wc] save failed:', e.message) }
}

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

// ── Permanent task ledger ──────────────────────────────────────────────────────
// openLoops/results are a WORKING set (TTL-pruned). This is the "what has Manvir ever asked me"
// record: append-only JSONL, never pruned, one line per task promised / result delivered.
const LEDGER_FILE = join(JUNIOR_DIR, 'task_ledger.jsonl')
const LEDGER_CAP = 10000        // ~years of tasks — a bound against pathological growth, not real trimming
let _ledgerAppends = 0
function appendLedger(entry) {
  try {
    if (!fs.existsSync(JUNIOR_DIR)) fs.mkdirSync(JUNIOR_DIR, { recursive: true })
    fs.appendFileSync(LEDGER_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n')
    // Every ~200 appends, keep the file from growing without limit: if it's over the cap, rewrite
    // it atomically with the most-recent LEDGER_CAP lines. Cheap (rare) and preserves ~all history.
    if (++_ledgerAppends % 200 === 0) {
      const lines = fs.readFileSync(LEDGER_FILE, 'utf8').split('\n').filter(Boolean)
      if (lines.length > LEDGER_CAP) {
        const tmp = `${LEDGER_FILE}.${process.pid}.${Date.now()}.tmp`
        fs.writeFileSync(tmp, lines.slice(-LEDGER_CAP).join('\n') + '\n')
        fs.renameSync(tmp, LEDGER_FILE)
      }
    }
  } catch (e) { console.error('[wc] ledger append failed:', e.message) }
}
export function readTaskLedger({ limit = 30 } = {}) {
  try {
    const lines = fs.readFileSync(LEDGER_FILE, 'utf8').trim().split('\n')
    const out = []
    for (const line of lines.slice(-500)) {
      try { out.push(JSON.parse(line)) } catch {}
    }
    return out.slice(-limit)
  } catch { return [] }
}

// ── Recording ────────────────────────────────────────────────────────────────

// Junior offered to do something ("want me to X?"). Deduped by action so a repeated nudge doesn't stack.
export function recordOffer(wc, { text, action, topic, source = 'chat' }) {
  if (!action) return
  const norm = action.toLowerCase().trim()
  if (wc.openLoops.some(l => l.status === 'open' && l.action?.toLowerCase().trim() === norm)) return
  wc.openLoops.push({ id: uid(), kind: 'offer', text, action, topic: topic || topicOf(action), ts: Date.now(), source, status: 'open' })
}

// Junior committed to deliver something ("on it", "you'll have it"). Should be backed by a real task.
export function recordPromise(wc, { text, action, topic, taskId = null }) {
  if (!action) return
  const norm = action.toLowerCase().trim()
  // Dedup by action like recordOffer does — repeating the same promise must REFRESH, not stack (why
  // "researching which gym do I go to" piled up 5× and polluted the open-loop list the model reads).
  const dup = wc.openLoops.find(l => l.status === 'open' && l.kind === 'promise' && l.action?.toLowerCase().trim() === norm)
  if (dup) { dup.ts = Date.now(); if (taskId) dup.taskId = taskId; return }
  wc.openLoops.push({ id: uid(), kind: 'promise', text, action, topic: topic || topicOf(action), ts: Date.now(), taskId, status: 'open' })
  appendLedger({ kind: 'task', action, topic: topic || topicOf(action) })
}

export function closeLoop(wc, id) {
  const l = wc.openLoops.find(x => x.id === id)
  if (l) l.status = 'closed'
}

// Junior actually delivered something — store it so a later "what did you find?" is answerable.
export function recordResult(wc, { topic, action, summary }) {
  if (!summary) return
  wc.results.push({ id: uid(), topic: topic || topicOf(action || ''), action, summary: String(summary).slice(0, 1200), ts: Date.now() })
  appendLedger({ kind: 'delivered', action, topic: topic || topicOf(action || ''), summary: String(summary).slice(0, 300) })
  // any open loop on this topic is now fulfilled
  for (const l of wc.openLoops) {
    if (l.status === 'open' && sameTopic(l.topic, topic || topicOf(action || ''))) l.status = 'closed'
  }
}

export function setFocus(wc, topic) {
  if (topic) wc.focus = { topic, ts: Date.now() }
}

// A recently-delivered result matching this topic (used to answer instantly from a prefetch instead
// of re-researching). maxAgeMs defaults to 1h — fresh enough to be current, old enough to be useful.
export function getFreshResult(wc, topic, maxAgeMs = 3600 * 1000) {
  if (!topic) return null
  const now = Date.now()
  return [...(wc.results || [])].reverse().find(r => now - (r.ts || 0) < maxAgeMs && sameTopic(r.topic, topic)) || null
}

export function openLoops(wc) {
  const now = Date.now()
  return (wc.openLoops || []).filter(l => l.status === 'open' && now - (l.ts || 0) < loopTtl(l))
}

// ── Classification (cheap, deterministic — no LLM in the hot path) ─────────────

const AFFIRM_RE = /^(y|ya|yes|yep|yeah|yup|sure|ok(ay)?|do it|do that|go ahead|go for it|please( do)?|yes please|sounds good|pull it up|get it|fetch it|let'?s do it|go|👍)\b/i
const DECLINE_RE = /^(no|nope|nah|don'?t|leave it|forget it|drop it|not now|skip it|never ?mind)\b/i
const STATUS_RE = /(what (were|are|was|about|of|happened (to|with))|what did you (find|get|see|dig)|hows? (that|it) (going|coming)|any (update|luck|news|results|progress)|did you (find|get|do|pull|check|look)|where('?s| is| are)? (that|the|my|those)|the results?\b|update on|status (on|of)|so\b.{0,20}\bresults?)/i

// A bare acceptance ("yes", "do that", "go ahead") — short and affirmative with no new command content.
export function isAffirmation(msg) {
  const m = msg.trim().toLowerCase().replace(/[.!?]+$/, '')
  if (m.split(/\s+/).length > 6) return false
  return AFFIRM_RE.test(m)
}
export function isDecline(msg) {
  return DECLINE_RE.test(msg.trim().toLowerCase())
}
export function isStatusQuery(msg) {
  return STATUS_RE.test(msg.trim())
}

// Junior's reply OFFERED to do something → extract the action so we can record it as an open loop.
// The clause that FOLLOWS one of these lead-ins is the offered action; trailing "…so you don't have
// to / if you want / for you" is stripped, and the action must start with a real doing-verb (so
// "I can see why…" / "I can imagine…" aren't mistaken for offers).
const OFFER_LEADS = [
  /\bdo you want me to\s+(.+?)(?:[?.!]|$)/i,
  /\bwant me to\s+(.+?)(?:[?.!]|$)/i,
  /\bshould i\s+(.+?)(?:[?.!]|$)/i,
  /\blet me know if you want me to\s+(.+?)(?:[?.!]|$)/i,
  /\bi(?:'| a)?m happy to\s+(.+?)(?:[?.!]|$)/i,
  /\bhappy to\s+(.+?)(?:[?.!]|$)/i,
  /\bi can\s+(.+?)(?:[?.!]|$)/i,
  /\bi could\s+(.+?)(?:[?.!]|$)/i,
  /\bi'?ll\s+(.+?)(?:[?.!]|$)/i,
]
const DOING_VERB = /^(pull|put|get|find|search|look|send|draft|compile|make|build|summar|write|check|set|order|create|dig|gather|price|compare|prepare|throw|round\s*up|line\s*up|generate|fetch|list|research|scan|track)\b/i
const TRAIL = /\s*(?:so (?:you|we) (?:don'?t|do not|won'?t).*|if you (?:want|like|need).*|whenever you.*|for you\b.*|just (?:say|let me know|ask).*|right now\b.*)$/i
export function detectOffer(reply) {
  if (typeof reply !== 'string') return null
  for (const re of OFFER_LEADS) {
    const m = reply.match(re)
    if (!m || !m[1]) continue
    let action = normalizeAction(m[1].replace(TRAIL, ''))
    if (DOING_VERB.test(action) && action.length >= 4) {
      return { action, topic: topicOf(action) }
    }
  }
  return null
}

// Junior's reply is a HOLLOW deferral — it narrates future/ongoing work but delivers nothing.
// (A real delivered answer contains the actual content and won't match this.)
const HOLLOW_RE = /\b(i'?m (looking|searching|finding|pulling|getting|checking|gathering|compiling|putting|working|digging)|let me (search|look|find|check|pull|dig|get)|give me a? ?(sec|second|moment|minute|min)|one (sec|second|moment)|hang on|just a (sec|second|moment)|\bon it\b|fetching|i'?ll (find|look|search|get|check|pull|have|send|put)|you'?ll have it|have (it|that) (for you |ready )?(in a bit|shortly|soon)|(putting|pulling|getting)\b.{0,30}\btogether|in a (bit|moment|sec)|coming (right )?up|right now\b.{0,20}\b(pull|get|find))/i
export function isHollowDeferral(reply) {
  if (typeof reply !== 'string' || reply.length > 400) return false
  return HOLLOW_RE.test(reply)
}

// Turn an offered/accepted clause into an executable request the research/tool gates will act on.
export function toActionRequest(action) {
  // Strip internal task LABELS first — these tag already-dispatched work, not something to research.
  // Wrapping "web task: On zee5.com, find the movie…" into "look up … give me the answer" turned a
  // running play-task into a web search (seen live 2026-07-05).
  const a = action.trim().replace(/^(web task|play task|pilot)\s*:\s*/i, '')
  if (/^(look up|research|find|search|get|check|pull|compare|summar)/i.test(a)) return a
  // ACTION verbs pass through untouched — wrapping "draft a reply" produced nonsense like
  // "look up draft a reply and give me the answer" (seen live 2026-07-03).
  if (/^(draft|message|send|write|reply|create|remind|set|order|book|play|open|schedule|email|make|call|watch|stream)/i.test(a)) return a
  // A web/streaming goal ("On zee5.com, find the movie X and play it") — pass through so it re-runs
  // the action, never becomes a research query.
  if (/\b(find the movie|play it|press play|search for it|on\s+[a-z0-9.-]+\.(com|in|net|org)\b)/i.test(a)) return a
  return `look up ${a} and give me the answer`
}

// ── Reference binding ──────────────────────────────────────────────────────────

// Given an inbound message, find the open loop it refers to (for "yes do that" / "what were the results").
export function bindReference(wc, msg) {
  const loops = openLoops(wc)
  if (!loops.length && !wc.results?.length) return null

  // Explicit topic mention wins (e.g. "what about the NFC thing"). Meta-words that ASK about
  // results aren't topics themselves — "any results?" must read as a bare query, not topic "results".
  const META = new Set(['result', 'results', 'update', 'updates', 'status', 'progress', 'luck', 'find', 'found', 'happened', 'research', 'search',
    'were', 'does', 'did', 'have', 'has', 'been', 'they', 'them', 'those', 'these', 'there', 'then', 'when', 'will', 'would', 'should', 'give', 'show', 'tell', 'earlier', 'before', 'again', 'anything'])
  const kw = keywords(msg).filter(k => !META.has(k))
  const byTopic = loops.find(l => kw.some(k => (l.topic || '').includes(k) || (l.action || '').toLowerCase().includes(k)))

  if (isAffirmation(msg)) {
    // Bind "yes / do that" ONLY to an offer that is FRESH (this turn / the last few minutes) or that
    // matches the topic he named — NEVER a stale open loop. Falling back to any old offer made "yes do
    // that as well" hijack an hour-old "send whatsapp" thread and shift the whole conversation
    // (Manvir: "junior shifts convo context itself — he should not"). No fresh/on-topic offer → return
    // null so the affirmation is read in the CURRENT conversation, not bound to a dead thread.
    const AFFIRM_WINDOW = 4 * 60 * 1000   // 4 min
    const freshOffer = [...loops].reverse().find(l => l.kind === 'offer' && (Date.now() - (l.ts || 0)) < AFFIRM_WINDOW)
    const offer = byTopic || freshOffer
    if (offer) { touch(offer); return { type: 'accept', loop: offer } }
    return null
  }
  if (isStatusQuery(msg)) {
    // Prefer a delivered result MATCHING the topic he named; if he named a topic and nothing matches,
    // do NOT serve an unrelated result (the old `|| byTopic` bug answered "what about the flights?"
    // with the restaurant summary). A bare "any results?" with no topic → most recent delivery.
    const list = [...(wc.results || [])].reverse()
    const matches = list.filter(r => kw.some(k => (r.topic || '').includes(k) || (r.action || '').toLowerCase().includes(k)))
    let res = matches[0]
    if (!res && byTopic) res = list.find(r => sameTopic(r.topic, byTopic.topic))
    if (!res && !kw.length) res = list[0]
    // Keywords matched results on DIFFERENT topics → deterministic pick may be wrong. Surface the
    // candidates so the caller can resolve with one cheap LLM referent-pick (only when ambiguous).
    const distinctTopics = [...new Set(matches.map(r => r.topic))]
    const candidates = distinctTopics.length > 1 ? matches.slice(0, 4) : null
    // He NAMED a topic ("what are my reminders") and nothing matched → this is NOT a status query
    // about our open loops; falling back to the latest promise hijacked a reminders-list request
    // with a stale research delivery (seen live 2026-07-05). Bare "any results?" still falls back.
    const promise = byTopic || (!kw.length ? ([...loops].reverse().find(l => l.kind === 'promise') || loops[loops.length - 1]) : null)
    if (!res && !promise && kw.length) return null
    if (promise) touch(promise)
    return { type: 'status', result: res || null, loop: promise || null, candidates }
  }
  // Even a plain on-topic mention keeps the thread ALIVE — "never forget what's going on": an active
  // thread you keep referring to must not age out just because it was first opened a few days ago.
  if (byTopic) touch(byTopic)
  return null
}

// Refresh a loop's timestamp so an actively-engaged thread never expires under the TTL prune.
function touch(loop) { if (loop) loop.ts = Date.now() }

// ── Context rendering (what the model sees) ────────────────────────────────────

export function renderForPrompt(wc) {
  const loops = openLoops(wc)
  const parts = []
  // CONSCIOUS FOCUS first and prominent — the last thing Junior said, so a reference resolves.
  const recentSaid = (wc.statements || []).slice(-3)
  if (recentSaid.length) {
    const last = recentSaid[recentSaid.length - 1]
    parts.push(`⟵ THE LAST THING YOU SAID to Manvir: "${last.text}"`)
    const act = lastActionable(wc)
    if (act) parts.push(`If Manvir replies with a reference ("fix it", "do it", "handle it", "yes", "that one"), he means THIS: "${act.text}". Act on it directly — never ask "what do you mean".`)
  }
  if (wc.focus?.topic) parts.push(`Current topic: ${wc.focus.topic}`)
  if (loops.length) {
    parts.push('Open threads (things you offered/promised Manvir that are NOT yet done):')
    for (const l of loops.slice(-8)) parts.push(`  • [${l.kind}] ${l.action}`)
  }
  const recent = (wc.results || []).slice(-5)
  if (recent.length) {
    parts.push('Recently delivered (you can refer back to these; he may ask follow-ups):')
    for (const r of recent) {
      const days = Math.floor((Date.now() - (r.ts || 0)) / 86400000)
      const when = days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days}d ago`
      parts.push(`  • [${when}] ${r.topic}: ${r.summary.slice(0, 240)}`)
    }
  }
  // Manvir's own open commitments to people (extracted from his conversations) — so Junior can
  // nudge/answer "what do I owe people" without a memory lookup. Never let a tracker failure
  // break the render.
  try {
    let commits = getOpenCommitments(14).slice(0, 3)
    // FALLBACK: the commitment tracker's store is often empty (commitments.jsonl unwritten), yet
    // personEnricher records real "still open with them" items as per-person openLoops. Surface those
    // so "what do I owe people" is never empty when there IS genuinely something pending — Manvir's
    // stated #1 ("remembering commitments").
    if (!commits.length) {
      try {
        const people = JSON.parse(fs.readFileSync(join(JUNIOR_DIR, 'memory', 'people.json'), 'utf8'))
        const loops = []
        for (const [k, e] of Object.entries(people)) {
          const lp = e?.openLoops?.[0]
          if (lp && !/no (immediate )?(open )?loops?|none identified/i.test(lp)) {
            loops.push({ what: lp, person: e.name || e.displayName || k })
            if (loops.length >= 3) break
          }
        }
        commits = loops
      } catch {}
    }
    if (commits.length) {
      parts.push('Pending with people (things still open / he owes — gently track):')
      for (const c of commits) parts.push(`  • ${c.what || '(unknown)'}${c.person ? ` (with ${c.person})` : ''}${c.dueDate ? ` — due ${c.dueDate}` : ''}`)
    }
  } catch {}
  return parts.length ? `[Working memory — your live state across this conversation]\n${parts.join('\n')}` : ''
}

// ── helpers ────────────────────────────────────────────────────────────────────

const STOP = new Set(['the','a','an','to','for','of','and','or','me','my','you','your','it','that','this','with','on','in','about','how','what','some','please','junior','want','can','could'])
function keywords(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 3 && !STOP.has(w))
}
function topicOf(s) {
  return keywords(s).slice(0, 4).join(' ')
}
function sameTopic(a, b) {
  if (!a || !b) return false
  const ka = new Set(keywords(a)), kb = keywords(b)
  return kb.some(k => ka.has(k))
}
function normalizeAction(s) {
  return s.trim().replace(/\s+/g, ' ').replace(/[,;:]+$/, '')
}
