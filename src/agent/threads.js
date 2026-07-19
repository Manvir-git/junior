// threads.js — parkable conversation topics. Junior stays on the CURRENT topic (the live
// state.conversation already accumulates every turn), and you can PARK several topics and return to
// any of them with the pre-loaded context + a "where we left off" recap — like a person juggling
// several conversations. Capped at 50 threads; over that, the lowest-priority ones decay out.
//
// A thread is just a named SNAPSHOT of the conversation array (role/content turns) + a summary. Park =
// save the live conversation into a thread and clear the slate; resume = restore that thread's turns
// into the live conversation (so the agent's normal context-injection carries the whole history back).

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'threads.json')
const MAX_THREADS = 50

function read() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return { threads: {}, activeId: null } } }
function write(s) { try { fs.writeFileSync(FILE, JSON.stringify(s, null, 1)) } catch {} }
function uid() { return `th_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}` }
const iso = () => new Date().toISOString()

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
  const turns = (st.conversation || []).slice(-40)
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
  saveState(st)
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

// Resume a parked topic by fuzzy title/summary match (or the most recent if no query). Parks the
// current topic first so nothing is lost. Returns the resumed thread (with .recap) or null.
export async function resumeConversation(query) {
  const store = read()
  const list = Object.values(store.threads)
  if (!list.length) return null
  const q = String(query || '').toLowerCase().trim()
  let t = null
  if (q) {
    const words = q.split(/\s+/).filter(w => w.length > 3)
    t = list.find(x => x.title.toLowerCase().includes(q))
      || list.find(x => (x.summary || '').toLowerCase().includes(q))
      || list.find(x => words.some(w => x.title.toLowerCase().includes(w) || (x.summary || '').toLowerCase().includes(w)))
  } else {
    t = list.sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive))[0]
  }
  if (!t) return null
  await parkConversation()                          // stash the current topic before switching
  const { loadState, saveState } = await import('./state.js')
  const st = loadState()
  st.conversation = t.turns || []
  saveState(st)
  const s2 = read()
  s2.threads[t.id] = { ...t, lastActive: iso(), accessCount: (t.accessCount || 0) + 1 }
  s2.activeId = t.id
  write(s2)
  return { ...t, recap: summaryFrom(t.turns || []) }
}

export function listThreads() {
  const store = read()
  return Object.values(store.threads)
    .sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive))
    .map(t => ({ id: t.id, title: t.title, summary: t.summary, turns: t.turns?.length || 0, lastActive: t.lastActive }))
}

export async function recapActive() {
  const turns = await liveTurns()
  return turns.length ? summaryFrom(turns) : null
}
