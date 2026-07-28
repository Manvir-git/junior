// projects.js — the PROJECTS & GOALS Manvir is actually working on: "I'm building Junior", "shipping the
// shop deck", "prepping for the Amazon OA", "learning Rust". The "employee who tracks your work" store.
//
// Built deliberately as the FIRST LIFECYCLE-AWARE memory (the fix for Manvir's #1 complaint: memory goes
// STALE because facts get written and never closed). Every project carries a status + lastTouched + a
// resolution condition, and reviewStale() surfaces active work that hasn't moved — so Junior ASKS "still
// on it?" and closes/ages it, instead of quoting a months-dead loop like "Karam's still waiting on your
// OA". It also links the PEOPLE involved (people[] keys) — the seed of the cross-store entity index that
// eventually unifies the 138 isolated drawers. Store: ~/.junior/memory/projects.json.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'memory', 'projects.json')
const STALE_DAYS = 10           // an active project untouched this long wants a "still a thing?" check
const DONE_KEEP_DAYS = 30       // finished/dropped projects linger this long (recency), then prune

export const PROJECT_STATUS = ['active', 'blocked', 'done', 'dropped']

import { writeJsonAtomic, readJsonSafe } from '../utils/atomicWrite.js'
function load() { return readJsonSafe(FILE, { projects: [] }) }
function save(d) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    writeJsonAtomic(FILE, d)   // unique tmp + .bak
  } catch (e) { console.error('[projects] save FAILED:', e.message) }   // never swallow a lost update silently
}
const norm = s => String(s || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()   // unicode-aware — Punjabi/Hindi names must not collapse to '' and merge (audit #34)
const now = () => new Date().toISOString()
const daysSince = iso => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? (Date.now() - t) / 86400000 : Infinity }
const idFor = name => norm(name).split(' ').slice(0, 4).join('-') || 'project'

// Prune long-finished projects on every load-modify cycle so the store stays a picture of NOW, not a pile.
function prune(d) {
  d.projects = d.projects.filter(p => (p.status === 'active' || p.status === 'blocked') || daysSince(p.doneAt || p.droppedAt) < DONE_KEEP_DAYS)
  return d
}

// Capture (or refresh) a project/goal. Idempotent by fuzzy name so re-mentioning it updates rather than
// duplicates — and touching it clears any stale flag (the anti-staleness heartbeat).
export function trackProject({ name, kind = 'project', why = null, nextAction = null, people = [], resolveWhen = null, status = null } = {}) {
  const cap = (s, n) => (s == null ? null : String(s).slice(0, n))   // model-supplied text is capped — it flows into the prompt
  const nm = String(name || '').trim().slice(0, 80)
  if (nm.length < 2) return null
  const d = load()
  const existing = d.projects.find(p => p.status !== 'done' && p.status !== 'dropped' && norm(p.name) === norm(nm))
  const linkPeople = arr => [...new Set([...(arr || [])].map(x => norm(x).replace(/\s+/g, '_')).filter(Boolean))].slice(0, 8)
  if (existing) {
    existing.name = nm
    if (why) existing.why = cap(why, 200)
    if (nextAction) existing.nextAction = cap(nextAction, 200)
    if (resolveWhen) existing.resolveWhen = cap(resolveWhen, 160)
    if (people?.length) existing.people = [...new Set([...(existing.people || []), ...linkPeople(people)])]
    // status changes ONLY when explicitly passed — re-mentioning a blocked project must not silently
    // reactivate it (audit #16). And a done/dropped set stamps its timestamp so prune keeps it 30d.
    if (status && PROJECT_STATUS.includes(status)) {
      existing.status = status
      if (status === 'done') existing.doneAt = now()
      if (status === 'dropped') existing.droppedAt = now()
    }
    existing.lastTouched = now()
    save(prune(d)); return existing
  }
  const st = (status && PROJECT_STATUS.includes(status)) ? status : 'active'
  const entry = {
    id: idFor(nm), name: nm, kind,
    status: st,
    why: cap(why, 200), nextAction: cap(nextAction, 200), resolveWhen: cap(resolveWhen, 160),
    people: linkPeople(people),
    startedAt: now(), lastTouched: now(), updates: [],
  }
  if (st === 'done') entry.doneAt = now()
  if (st === 'dropped') entry.droppedAt = now()
  d.projects.push(entry)
  save(prune(d)); return entry
}

function find(d, idOrName) {
  const q = norm(idOrName)
  if (!q) return null   // find('') matched the FIRST project — updateProject with a missing name marked the wrong work done (audit)
  return d.projects.find(p => norm(p.id) === q || norm(p.name) === q || norm(p.name).includes(q))
}

// Log a concrete movement on a project (also its anti-staleness heartbeat).
export function noteProjectUpdate(idOrName, note) {
  const d = load(); const p = find(d, idOrName); if (!p) return null
  p.updates = [...(p.updates || []), { ts: now(), note: String(note || '').slice(0, 240) }].slice(-30)
  if (note) p.nextAction = null   // a fresh update supersedes the old "next action" until a new one is set
  p.lastTouched = now()
  save(d); return p
}

// Close the lifecycle — THE thing that stops staleness.
export function setProjectStatus(idOrName, status) {
  if (!PROJECT_STATUS.includes(status)) return null
  const d = load(); const p = find(d, idOrName); if (!p) return null
  p.status = status; p.lastTouched = now()
  if (status === 'done') p.doneAt = now()
  if (status === 'dropped') p.droppedAt = now()
  save(prune(d)); return p
}
export function setNextAction(idOrName, action) {
  const d = load(); const p = find(d, idOrName); if (!p) return null
  p.nextAction = String(action || '').slice(0, 200) || null; p.lastTouched = now()
  save(d); return p
}

export function activeProjects() { return load().projects.filter(p => p.status === 'active' || p.status === 'blocked') }
export function allProjects() { return load().projects }
/// Active work that hasn't moved in STALE_DAYS — the list Junior should proactively ask "still on this?"
export function staleProjects() { return activeProjects().filter(p => daysSince(p.lastTouched) >= STALE_DAYS) }
/// Entity-index seed: which projects a given person is attached to (alias-aware, audit #26).
export function projectsForPerson(personKey) {
  const keys = new Set([norm(personKey).replace(/\s+/g, '_')])
  try {
    const aliases = JSON.parse(fs.readFileSync(path.join(homedir(), '.junior', 'memory', 'person_aliases.json'), 'utf8'))
    for (const [raw, canon] of Object.entries(aliases)) {
      if (keys.has(norm(canon).replace(/\s+/g, '_'))) keys.add(norm(raw).replace(/\s+/g, '_'))
      if (keys.has(norm(raw).replace(/\s+/g, '_'))) keys.add(norm(canon).replace(/\s+/g, '_'))
    }
  } catch {}
  return load().projects.filter(p => (p.people || []).some(x => keys.has(x)))
}

// One-line-per-project rendering for the system prompt, so Junior is AWARE of in-flight work every turn
// (attacks the "aware of only a tiny slice" problem for this store). Stale items are marked so Junior can
// raise them instead of assuming they're still live.
export function renderProjects(projects = activeProjects()) {
  return projects.map(p => {
    const stale = daysSince(p.lastTouched) >= STALE_DAYS
    const bits = [
      p.status === 'blocked' ? '⛔ blocked' : '',
      p.nextAction ? `next: ${p.nextAction}` : '',
      stale ? `⚠️ untouched ${Math.round(daysSince(p.lastTouched))}d — confirm still active` : '',
    ].filter(Boolean)
    return `${p.name}${bits.length ? ` (${bits.join('; ')})` : ''}`
  })
}
