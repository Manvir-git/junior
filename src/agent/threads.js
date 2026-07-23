// threads.js — parkable conversation topics. Junior stays on the CURRENT topic (the live
// state.conversation already accumulates every turn), and you can PARK several topics and return to
// any of them with the pre-loaded context + a "where we left off" recap — like a person juggling
// several conversations. Capped at 50 threads; over that, the lowest-priority ones decay out.
//
// A thread is just a named SNAPSHOT of the conversation array (role/content turns) + a summary. Park =
// save the live conversation into a thread and clear the slate; resume = restore that thread's turns
// into the live conversation (so the agent's normal context-injection carries the whole history back).
//
// ROBUSTNESS (2026-07-19): resume RANKS by relevance (not first-inserted), ASKS when ambiguous, is
// UNDOABLE ("wrong one"), never injects malformed turns, and the store is written ATOMICALLY with a
// .bak/.corrupt safety net so a bad byte can't silently erase every parked conversation.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const FILE = path.join(homedir(), '.junior', 'threads.json')
const BAK  = `${FILE}.bak`
const MAX_THREADS = 50

// Read the store. NEVER silently nuke parked conversations on a bad parse: stash the corrupt file,
// then fall back to the last-known-good .bak (state.js does the same for state.json). Only a truly
// unrecoverable situation returns the empty store.
function read() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'))
  } catch (e) {
    if (fs.existsSync(FILE)) {
      try { fs.copyFileSync(FILE, `${FILE}.corrupt`) } catch {}
      console.error('[threads] threads.json unreadable — trying .bak (corrupt copy saved):', e.message)
      try {
        const bak = JSON.parse(fs.readFileSync(BAK, 'utf8'))
        console.error('[threads] recovered parked conversations from .bak')
        return bak
      } catch {}
    }
    return { threads: {}, activeId: null }
  }
}
// Write the store ATOMICALLY (temp + rename — a crash mid-write can't leave truncated JSON), rotating
// the current VALID file to .bak first so one bad write can never erase history. Errors are logged,
// not swallowed, so the behavior monitor's error-burst scan can see a persistent write failure.
function write(s) {
  try {
    try {
      if (fs.existsSync(FILE)) {
        JSON.parse(fs.readFileSync(FILE, 'utf8'))   // only back up a VALID current file
        fs.copyFileSync(FILE, BAK)
      }
    } catch {}
    writeJsonAtomic(FILE, s)
  } catch (e) { console.error('[threads] write failed:', e.message) }
}
function uid() { return `th_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}` }
const iso = () => new Date().toISOString()

// A live conversation is [{role, content}]. Restoring garbage (wrong shape / non-string content) into
// state.conversation would poison the LLM context — so every restore path filters through this.
function validTurns(arr) {
  if (!Array.isArray(arr)) return []
  return arr.filter(m => m && typeof m === 'object'
    && (m.role === 'user' || m.role === 'assistant' || m.role === 'system')
    && typeof m.content === 'string')
}

function titleFrom(turns, hint) {
  if (hint) return hint.replace(/\s+/g, ' ').trim().slice(0, 60)
  // the FIRST substantive user turn is the topic-opener — the best handle for "back to <X>".
  const u = turns.find(m => m.role === 'user' && (m.content || '').trim().length > 3)
  return (u ? u.content : 'our chat').replace(/\s+/g, ' ').trim().slice(0, 60)
}
function summaryFrom(turns) {
  const firstU = turns.find(m => m.role === 'user' && m.content)
  const lastA  = [...turns].reverse().find(m => m.role === 'assistant' && m.content)
  const lastU  = [...turns].reverse().find(m => m.role === 'user' && m.content)
  const clip = s => s.replace(/\s+/g, ' ').trim().slice(0, 75)
  const parts = []
  if (firstU) parts.push(`started with "${clip(firstU.content)}"`)
  if (lastA && lastA !== firstU) parts.push(`I'd just said "${clip(lastA.content)}"`)
  else if (lastU && lastU !== firstU) parts.push(`you last said "${clip(lastU.content)}"`)
  return parts.join('; ')
}

// ── Relevance ranking (fixes "picked the wrong / oldest-inserted convo") ─────────────────────────
const STOP = new Set(['the', 'our', 'that', 'this', 'my', 'a', 'an', 'to', 'on', 'about', 'of', 'with',
  'conversation', 'conversations', 'chat', 'topic', 'thread', 'back', 'return', 'go', 'we', 'were', 'was'])
function tokens(s) { return String(s || '').toLowerCase().match(/[a-z0-9]+/g) || [] }

// Score how well thread t answers query q. 0 = no match. Whole-word title hits dominate; summary hits
// count weakly (the summary bakes in Junior's OWN replies, which contaminate substring matching); a
// small recency nudge breaks ties among genuine matches — NEVER insertion order.
function scoreThread(t, q) {
  const ql = String(q || '').toLowerCase().trim()
  if (!ql) return 0
  const title = (t.title || '').toLowerCase()
  const summary = (t.summary || '').toLowerCase()
  let score = 0
  if (title === ql) score += 100
  else if (title.includes(ql)) score += 40
  const qWords = tokens(ql).filter(w => !STOP.has(w))
  const tWords = new Set(tokens(title))
  const sWords = new Set(tokens(summary))
  for (const w of qWords) {
    if (tWords.has(w)) score += 12          // whole-word title hit (strong)
    else if (title.includes(w)) score += 5  // substring title hit (weaker — 'car' in 'carnival')
    if (sWords.has(w)) score += 3           // summary word hit (low weight — contaminated)
  }
  if (score > 0) {
    const ageDays = (Date.now() - new Date(t.lastActive || t.createdAt).getTime()) / 86400000
    score += Math.max(0, 3 - ageDays * 0.1)
  }
  return score
}

// higher = keep. rewards use (accessCount), depth (turns), recency; penalises age.
function priorityOf(t) {
  const ageDays = (Date.now() - new Date(t.lastActive || t.createdAt).getTime()) / 86400000
  return (t.accessCount || 1) * 2 + (t.turns?.length || 0) * 0.2 - ageDays
}
function decay(store) {
  const ids = Object.keys(store.threads)
  if (ids.length <= MAX_THREADS) return
  const sorted = ids.map(id => store.threads[id]).sort((a, b) => priorityOf(a) - priorityOf(b))
  for (const t of sorted.slice(0, ids.length - MAX_THREADS)) delete store.threads[t.id]
}

async function liveTurns() {
  const { loadState } = await import('./state.js')
  return (loadState().conversation || [])
}

// Park the live conversation into a thread (updates the active one if there is one, else a new one),
// then clear the slate for a fresh topic. Returns the parked thread (or null if nothing to park).
export async function parkConversation({ title = null } = {}) {
  const { loadState, saveState } = await import('./state.js')
  const st = loadState()
  const turns = validTurns((st.conversation || []).slice(-40))
  if (!turns.length) return null
  const store = read()
  const existing = store.activeId && store.threads[store.activeId]
  const t = existing || { id: uid(), createdAt: iso(), accessCount: 1 }
  t.title = titleFrom(turns, title || t.title)
  t.summary = summaryFrom(turns)
  t.turns = turns
  t.lastActive = iso()
  store.threads[t.id] = t
  store.activeId = null
  decay(store); write(store)
  st.conversation = []
  saveState(st, null, { clearingConversation: true })   // intentional clear — don't resurrect from disk
  return t
}

// Start a brand-new topic: park whatever's live, then a clean slate (optionally titled).
export async function startTopic(title = null) {
  await parkConversation()
  if (title) {
    const store = read(); store._pendingTitle = title.slice(0, 60); write(store)
  }
  return title
}

// Actually switch to a thread: park the current live topic (recording where we came FROM so the switch
// is undoable), then load the target's turns into the live conversation. Self-switch (already active)
// is a no-op so we never drop the newest turns. Returns { ...thread, recap } or null.
async function switchTo(id) {
  const { loadState, saveState } = await import('./state.js')
  const pre = read()
  const target = pre.threads[id]
  if (!target) return null
  if (pre.activeId === id) {                             // already on this one — keep the live turns
    return { ...target, recap: summaryFrom(validTurns(target.turns || [])), alreadyActive: true }
  }
  // remember exactly what we're leaving (raw turns) so "wrong one / undo" restores it verbatim
  const leavingTurns = validTurns(loadState().conversation || [])
  const parked = await parkConversation()               // stash current live topic into a thread
  const st = loadState()
  st.conversation = validTurns(target.turns || [])
  saveState(st, null, { clearingConversation: true })
  const s2 = read()
  s2.threads[id] = { ...target, lastActive: iso(), accessCount: (target.accessCount || 0) + 1 }
  s2.activeId = id
  s2._lastSwitchedFrom = leavingTurns.length
    ? { turns: leavingTurns, title: titleFrom(leavingTurns), parkedId: parked?.id || null, ts: Date.now() }
    : null
  delete s2._pendingDisambig
  write(s2)
  return { ...target, recap: summaryFrom(validTurns(target.turns || [])) }
}

// Resume a parked topic. Ranks by relevance (best match wins, recency breaks ties — never insertion
// order). Returns:
//   { ambiguous:true, candidates:[{id,title}] }  when 2+ matches are close & none decisive — NO switch
//   { ...thread, recap }                          on a confident pick (current topic parked first)
//   null                                          when there are no threads / nothing matches
// force:true skips the ambiguity check (used when the user has just picked from a disambiguation list).
export async function resumeConversation(query, { force = false } = {}) {
  const store = read()
  const list = Object.values(store.threads)
  if (!list.length) return null
  const q = String(query || '').trim()

  let picked = null
  if (q) {
    const scored = list.map(t => ({ t, s: scoreThread(t, q) }))
      .filter(x => x.s > 0)
      .sort((a, b) => b.s - a.s || new Date(b.t.lastActive) - new Date(a.t.lastActive))
    if (!scored.length) return null                       // no match → caller starts fresh, never a dead-end
    // ambiguous when the runner-up is within 80% of the top — UNLESS the top is an exact full-title
    // match (score ≥ 100), which is decisive. Two threads that both contain the query word ("amazon")
    // land here and get asked about, instead of silently grabbing whichever was created first.
    if (!force && scored.length > 1 && scored[0].s < 100 && scored[1].s >= scored[0].s * 0.8) {
      const candidates = scored.slice(0, 3).filter(x => x.s >= scored[0].s * 0.8).map(x => ({ id: x.t.id, title: x.t.title }))
      const s2 = read(); s2._pendingDisambig = { candidates, ts: Date.now() }; write(s2)
      return { ambiguous: true, candidates }
    }
    picked = scored[0].t
  } else {
    picked = list.sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive))[0]
  }
  return await switchTo(picked.id)
}

// Reverse the last resume/switch: put the user back on the topic they were on before, and keep the
// wrongly-loaded thread parked (nothing lost). Returns { title } of the restored topic or null.
export async function undoResume() {
  const store = read()
  const snap = store._lastSwitchedFrom
  if (!snap || !Array.isArray(snap.turns) || !snap.turns.length) return null
  const { loadState, saveState } = await import('./state.js')
  await parkConversation()                                // park the wrong topic so it's not lost either
  const st = loadState()
  st.conversation = validTurns(snap.turns)
  saveState(st, null, { clearingConversation: true })
  const s2 = read()
  s2.activeId = null                                      // restored topic is the live (unparked) slate
  if (snap.parkedId && s2.threads[snap.parkedId]) delete s2.threads[snap.parkedId]  // it's live again → drop the dupe
  s2._lastSwitchedFrom = null                             // one level of undo
  write(s2)
  return { title: snap.title || 'your previous topic' }
}

// A pending "did you mean 1/2/3?" (set by resumeConversation when ambiguous), or null if none/stale.
export function pendingDisambig() {
  const store = read()
  const p = store._pendingDisambig
  if (!p || Date.now() - (p.ts || 0) > 5 * 60000) return null
  return p
}
export function clearDisambig() { const s = read(); if (s._pendingDisambig) { delete s._pendingDisambig; write(s) } }

// Resolve a pending disambiguation — pick is a 1-based number ("1"/"2"), "first"/"second"/"third",
// or a word matching one of the candidate titles. Returns the resumed thread, or null if unresolvable.
export async function resolveDisambig(pick) {
  const pend = pendingDisambig()
  if (!pend) { clearDisambig(); return null }
  const raw = String(pick || '').toLowerCase().trim()
  // "wrong one / neither / none / not that" is a REJECTION, not a pick — 'one' must not read as ordinal.
  if (/\b(wrong|neither|none|not|nope|nvm|never\s*mind|forget)\b/.test(raw)) return null
  const cands = pend.candidates
  const toks = tokens(raw)
  const ord = { first: 1, second: 2, third: 3 }          // NOT one/two/three (collide with "which one")
  let n = null
  for (const t of toks) { if (/^\d+$/.test(t)) { n = +t; break } if (ord[t]) { n = ord[t]; break } }
  let chosen = null
  if (n && n >= 1 && n <= cands.length) chosen = cands[n - 1]
  else chosen = cands.find(c => c.title.toLowerCase().includes(raw) && raw.length > 2)
      || cands.find(c => tokens(c.title).some(w => w.length > 2 && toks.includes(w)))
  if (!chosen) return null
  clearDisambig()
  return await switchTo(chosen.id)
}

// IMPLICIT resume — the real-user path. Nobody says "back to the tax planning conversation";
// they just ask "how much tax did you calculate?" — Junior should find the parked context itself.
// Deterministic word-overlap scoring (no LLM, no embeddings — this runs on EVERY turn, must be
// ~0ms): a message matches a parked thread only on ≥2 distinctive-word hits in its title/summary
// (or a very strong single hit on the title), and the LIVE conversation must NOT already be about
// those words (if it is, there's nothing to restore). Returns the thread id or null.
export function matchParkedTopic(message) {
  const store = read()
  const list = Object.values(store.threads).filter(t => t.id !== store.activeId)
  if (!list.length) return null
  const words = tokens(message).filter(w => w.length > 3 && !STOP.has(w))
  if (words.length < 1) return null
  let best = null, bestScore = 0
  for (const t of list) {
    const tWords = new Set(tokens(t.title))
    const sWords = new Set(tokens(t.summary || ''))
    let titleHits = 0, sumHits = 0
    for (const w of words) { if (tWords.has(w)) titleHits++; else if (sWords.has(w)) sumHits++ }
    // ≥2 title hits, or 1 title + 1 summary, or a single hit that IS most of a short title
    const strongSingle = titleHits === 1 && tWords.size <= 3 && words.length <= 8
    const score = titleHits * 10 + sumHits * 3 + (strongSingle ? 8 : 0)
    if ((titleHits >= 2 || (titleHits >= 1 && sumHits >= 1) || strongSingle) && score > bestScore) { best = t; bestScore = score }
  }
  return best ? { id: best.id, title: best.title, score: bestScore } : null
}

// Restore a matched thread as the live conversation WITHOUT losing the current one (parks it).
// Used by the implicit-resume hook; separate from resumeConversation so no disambiguation UI.
export async function restoreThreadById(id) {
  return await switchTo(id)
}

// ── AUTO-THREADING on CONTEXT SHIFT ──────────────────────────────────────────────────────────────
// Junior threads by CONTEXT, not on a command. Before answering, decide whether the new message opens a
// NEW topic vs continues the live one; on NEW, park the old topic (resumable) and start fresh. The
// DECISION is the local model's — words can't tell context ("carry an umbrella" ⊃ "weather") — and it's
// ALWAYS fed Junior's own last message so "yes"/"her"/"it" resolve. A wrong call self-heals: the old
// topic is parked (never lost) and matchParkedTopic() restores it the instant it's referenced again.

// A bare answer to Junior's question is ALWAYS a continuation — never park, and skip the model.
function isShortAnswer(msg) {
  const m = String(msg || '').toLowerCase().replace(/[.!?,]+/g, '').trim()
  if (!m || m.split(/\s+/).length > 3) return false
  return /^(yes|yeah|yep|yup|ya|sure|ok|okay|okey|k|fine|alright|alrighty|right|correct|of course|no|nope|nah|na|not really|idk|i dont know|dunno|maybe|perhaps|possibly|whatever|whatever you think|either|both|neither|first|second|third|the (first|second|third|last) one|that one|this one|do it|go ahead|please do|yes please|cancel|stop|nvm|never mind|thanks|thank you|cool|great|nice|perfect|sounds good)$/.test(m)
}

// Cheap CONTINUE signals that let us SKIP the ~500ms model call (a false "continue" is cheap + self-heals):
// a short answer, a deictic/follow-up opener, or ANY distinctive-word overlap with the recent turns. This
// is NOT word-matching to DETECT a shift (which fails on no-overlap follow-ups) — it only fast-paths the
// obvious-continue case; genuinely NO-overlap messages still go to the model, which is where the semantic
// judgment actually matters (both real shifts and word-free follow-ups land there).
function likelyContinuation(msg, priorTurns) {
  if (isShortAnswer(msg)) return true
  if (/^(?:and|also|but|so|then|what about|how about|why|how|more|another|the same|same|instead|actually|it|that|this|they|them|those|these|wait|continue|go on|explain|plus|too|again|he|she|her|him|his|its|their)\b/i.test(String(msg).trim())) return true
  const rWords = new Set(tokens(priorTurns.slice(-4).map(m => m.content).join(' ')).filter(w => w.length > 3 && !STOP.has(w)))
  const mWords = tokens(msg).filter(w => w.length > 3 && !STOP.has(w))
  return mWords.some(w => rWords.has(w))
}

// The model judge: CONTINUE vs NEW. Semantic; think:false (E4B silently burns its token cap otherwise).
// Defaults to 'continue' on any doubt/error — better to miss a split than wrongly break a live topic.
export async function classifyContextShift(message, priorTurns) {
  if (isShortAnswer(message)) return 'continue'
  const ctx = validTurns(priorTurns || []).slice(-6)
    .map(m => `${m.role === 'user' ? 'User' : 'Junior'}: ${String(m.content).replace(/\s+/g, ' ').slice(0, 200)}`).join('\n')
  if (!ctx) return 'continue'
  const prompt = `Recent conversation:\n${ctx}\n\nNew message from User: "${String(message).trim()}"\n\n` +
    `Is the new message a CONTINUATION of the recent conversation (a follow-up, clarification, an answer to ` +
    `Junior's question, or a related request — even if it uses different words or pronouns like he/she/it/they), ` +
    `or a NEW, unrelated topic or task?\nReply with exactly one word: CONTINUE or NEW.`
  try {
    const { MODELS, OLLAMA_URL } = await import('../constants.js')
    const r = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      body: JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m',
        options: { temperature: 0, num_predict: 10 } }),
      signal: AbortSignal.timeout(4000),
    })
    const raw = ((await r.json())?.response ?? '').trim()
    return (/\bnew\b/i.test(raw) && !/\bcontinu/i.test(raw)) ? 'new' : 'continue'
  } catch { return 'continue' }
}

// Called AFTER the user message is in state.conversation but BEFORE the agent answers. On a topic shift,
// parks the PRIOR turns as a thread and resets the slate to just this message (so the new topic gets a
// clean context). Returns { shifted, title }. Gated so most turns pay nothing.
export async function maybeAutoThread(message) {
  try {
    const { loadState, saveState } = await import('./state.js')
    const st = loadState()
    const conv = validTurns(st.conversation || [])
    const last = conv[conv.length - 1]
    const currentIsLast = last && last.role === 'user' && String(last.content).trim() === String(message || '').trim()
    const prior = currentIsLast ? conv.slice(0, -1) : conv
    if (prior.filter(m => String(m.content || '').trim().length > 3).length < 2) return { shifted: false }  // nothing to park
    if (likelyContinuation(message, prior)) return { shifted: false }                                        // cheap continue → no model
    if ((await classifyContextShift(message, prior)) !== 'new') return { shifted: false }
    // Park the prior topic; keep the current message as the new slate's opener.
    const store = read()
    const parkTurns = validTurns(prior.slice(-40))
    const t = { id: uid(), createdAt: iso(), accessCount: 1, title: titleFrom(parkTurns), summary: summaryFrom(parkTurns), turns: parkTurns, lastActive: iso() }
    store.threads[t.id] = t; store.activeId = null; decay(store); write(store)
    // EMPTY the slate — saveState only honors the intentional clear on an empty write (a non-empty write
    // gets union-merged with disk and resurrects the parked turns). The current message is passed to the
    // agent as its argument, and the next syncChatContext re-adds it to the fresh thread from the chat log.
    st.conversation = []
    saveState(st, null, { clearingConversation: true })
    console.log(`[threads] auto-park on context shift → "${t.title}"; fresh slate for "${String(message).slice(0, 40)}"`)
    return { shifted: true, title: t.title }
  } catch (e) { console.warn('[threads] maybeAutoThread failed:', e.message); return { shifted: false } }
}

export function listThreads() {
  const store = read()
  return Object.values(store.threads)
    .sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive))
    .map(t => ({ id: t.id, title: t.title, summary: t.summary, turns: t.turns?.length || 0, lastActive: t.lastActive }))
}

// Full thread (all turns) for the in-app "read this parked conversation" view.
export function getThread(id) {
  const store = read()
  const t = store.threads[id]
  return t ? { id: t.id, title: t.title, summary: t.summary, lastActive: t.lastActive, turns: validTurns(t.turns || []) } : null
}
// Drop a parked thread (user swiped it away in the list).
export function deleteThread(id) {
  const store = read()
  if (!store.threads[id]) return false
  delete store.threads[id]
  if (store.activeId === id) store.activeId = null
  write(store)
  return true
}

export async function recapActive() {
  const turns = await liveTurns()
  return turns.length ? summaryFrom(turns) : null
}
