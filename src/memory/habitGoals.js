// habitGoals.js — the self-improvement intents Manvir declares in his OWN words ("I wanna fix my sleep
// schedule", "change my food habits", "keep my room clean", "wake up earlier", "go gym daily").
//
// Manvir's design (2026-07-23): NOT a global "coach mode" toggle. When he SAYS he wants to change or
// build a habit, that statement IS the consent — Junior captures it here and then ADAPTS to help with
// THAT specific thing: references it so it never undermines it, reminds/checks in, adjusts, and marks it
// done or dropped. Coaching scoped to exactly what he chose, nothing he didn't.
//
// Store: ~/.junior/memory/habit_goals.json  { goals: [ {id, goal, domain, target, status, startedAt,
// lastTouched, progress:[{ts,note}]} ] }

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'memory', 'habit_goals.json')
export const HABIT_DOMAINS = ['sleep', 'food', 'fitness', 'room', 'study', 'screen', 'money', 'social', 'other']

function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return { goals: [] } } }
function save(d) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(d, null, 2))
    fs.renameSync(FILE + '.tmp', FILE)
  } catch {}
}
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

// Capture (or refresh) a habit Manvir said he wants to work on. Idempotent per domain / similar goal so
// re-stating it doesn't create duplicates — it just refreshes the target and keeps it active.
export function addHabitGoal({ goal, domain = 'other', target = null } = {}) {
  const g = String(goal || '').trim()
  if (!g) return null
  const dom = HABIT_DOMAINS.includes(domain) ? domain : 'other'
  const d = load()
  const existing = d.goals.find(x => x.status === 'active' && (x.domain === dom || norm(x.goal) === norm(g)))
  if (existing) {
    existing.goal = g
    if (target) existing.target = target
    existing.domain = dom
    existing.lastTouched = new Date().toISOString()
    save(d)
    return existing
  }
  const entry = {
    id: `${dom}-${norm(g).split(' ').slice(0, 3).join('-') || 'goal'}`,
    goal: g, domain: dom, target: target || null,
    status: 'active',
    startedAt: new Date().toISOString(),
    lastTouched: new Date().toISOString(),
    progress: [],
  }
  d.goals.push(entry)
  save(d)
  return entry
}

export function getActiveHabitGoals() { return load().goals.filter(g => g.status === 'active') }
export function getAllHabitGoals() { return load().goals }

function findGoal(d, idOrDomain) {
  const q = norm(idOrDomain)
  return d.goals.find(g => g.status === 'active' && (norm(g.id) === q || g.domain === idOrDomain || norm(g.goal).includes(q)))
}

export function noteHabitProgress(idOrDomain, note) {
  const d = load(); const g = findGoal(d, idOrDomain)
  if (!g) return null
  g.progress.push({ ts: new Date().toISOString(), note: String(note || '').slice(0, 200) })
  g.progress = g.progress.slice(-20)
  g.lastTouched = new Date().toISOString()
  save(d); return g
}

export function completeHabitGoal(idOrDomain) {
  const d = load(); const g = findGoal(d, idOrDomain)
  if (!g) return null
  g.status = 'done'; g.doneAt = new Date().toISOString(); save(d); return g
}

export function dropHabitGoal(idOrDomain) {
  const d = load(); const g = findGoal(d, idOrDomain)
  if (!g) return null
  g.status = 'dropped'; g.droppedAt = new Date().toISOString(); save(d); return g
}

// One-line rendering for prompts. Includes the latest adherence note (from real data) so Junior can
// reference how he's ACTUALLY doing — "fix sleep (target: by 12:30) — latest: in bed ~1:10, 40min late".
export function renderHabitGoals(goals = getActiveHabitGoals()) {
  return goals.map(g => {
    const last = g.progress?.[g.progress.length - 1]?.note
    return `${g.goal}${g.target ? ` (target: ${g.target})` : ''}${last ? ` — latest: ${last}` : ''} [${g.domain}]`
  })
}
