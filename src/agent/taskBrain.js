// taskBrain — Junior's working-memory "plate": a pool of tasks he juggles like a person. Something that
// can't be done now is PARKED (with a reason) instead of dropped; focus moves to the next actionable
// thing; parked work RESUMES the moment its blocker clears (an approval given, a resource freed, a
// scheduled time reached, a dependency finished). A few things run at once (concurrency limit = focus +
// what's in the back of his head), the rest queue.
//
//   enqueueTask({ goal, priority, blocker, source })  → add work
//   parkTask(id, blocker)                             → set aside with a reason
//   completeTask(id, { ok, result })                  → done
//   plate()                                           → { active, queued, parked } for display
//   tick(runner)                                      → the worker heartbeat (called on an interval)
//
// State lives in ~/.junior/task_pool.json. Execution is done by `runner(task)` passed into tick() (the
// API process wires agentLoop), so this module stays pure/testable and never imports the agent.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'task_pool.json')
const MAX_CONCURRENT = 3          // focus + a couple in the back of the head
const MAX_ATTEMPTS = 3            // a task that keeps failing is shelved, not looped forever
const DONE_TTL_MS = 10 * 60000    // finished tasks linger 10 min (for "what did you just do") then prune

function read() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return { tasks: [] } }
}
function write(p) { try { fs.writeFileSync(FILE, JSON.stringify(p, null, 1)) } catch {} }
function uid() { return `tsk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}` }
const now = () => Date.now()

// A blocker: { type, ref?, until? }. type ∈ approval | time | resource | dependency | event.
export function enqueueTask({ goal, priority = 5, blocker = null, source = 'user', note = '' }) {
  const p = read()
  // dedupe: same goal already live (queued/active/parked) → don't double-add
  const norm = String(goal).trim().toLowerCase()
  if (p.tasks.some(t => ['queued', 'active', 'parked'].includes(t.state) && t.goal.trim().toLowerCase() === norm)) {
    return null
  }
  const t = {
    id: uid(), goal: String(goal).trim(), priority, source, note,
    state: blocker ? 'parked' : 'queued', blocker,
    attempts: 0, createdAt: now(), updatedAt: now(), result: null,
  }
  p.tasks.push(t)
  write(p)
  return t
}

export function parkTask(id, blocker) {
  const p = read(); const t = p.tasks.find(x => x.id === id); if (!t) return
  t.state = 'parked'; t.blocker = blocker; t.updatedAt = now()
  write(p)
}
export function completeTask(id, { ok = true, result = '' } = {}) {
  const p = read(); const t = p.tasks.find(x => x.id === id); if (!t) return
  t.state = ok ? 'done' : 'failed'; t.result = result; t.updatedAt = now()
  write(p)
}
export function cancelTask(id) {
  const p = read(); const t = p.tasks.find(x => x.id === id); if (!t) return false
  t.state = 'cancelled'; t.updatedAt = now(); write(p); return true
}

// Has a parked task's blocker cleared? (isFree/isDone are injected so this module imports nothing.)
function blockerCleared(blocker, ctx) {
  if (!blocker) return true
  switch (blocker.type) {
    case 'time':       return now() >= (blocker.until || 0)
    case 'approval':   return ctx.approvalDone?.(blocker.ref) ?? false
    case 'dependency': return ctx.taskDone?.(blocker.ref) ?? false
    case 'resource':   return ctx.resourceFree?.(blocker.ref) ?? true
    case 'event':      return ctx.eventFired?.(blocker.ref) ?? false
    default:           return true
  }
}

export function plate() {
  const p = read()
  const by = s => p.tasks.filter(t => t.state === s)
  return { active: by('active'), queued: by('queued'), parked: by('parked'),
           done: by('done').concat(by('failed')).slice(-5) }
}

// The heartbeat. ctx: { approvalDone, taskDone, resourceFree, eventFired, resourceForGoal }.
// runner(task): starts execution (async, NOT awaited here). It must call completeTask/parkTask itself.
export async function tick(runner, ctx = {}) {
  const p = read()
  let changed = false
  // prune old finished tasks
  const before = p.tasks.length
  p.tasks = p.tasks.filter(t => !(['done', 'failed', 'cancelled'].includes(t.state) && now() - t.updatedAt > DONE_TTL_MS))
  if (p.tasks.length !== before) changed = true
  // 1. resume parked tasks whose blocker has cleared → back to the queue (highest priority first later)
  for (const t of p.tasks) {
    if (t.state === 'parked' && blockerCleared(t.blocker, ctx)) {
      t.state = 'queued'; t.blocker = null; t.updatedAt = now(); changed = true
    }
  }
  if (changed) write(p)
  // 2. fill the focus slots — start the top-priority queued tasks (respecting concurrency + resources)
  const active = p.tasks.filter(t => t.state === 'active')
  const inUse = new Set(active.map(t => t.resource).filter(Boolean))
  const queued = p.tasks.filter(t => t.state === 'queued')
    .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)
  let slots = MAX_CONCURRENT - active.length
  for (const t of queued) {
    if (slots <= 0) break
    const res = ctx.resourceForGoal?.(t.goal) || null   // e.g. 'browser' — one heavy task per resource
    if (res && inUse.has(res)) continue                 // resource busy → leave queued (tries next tick)
    // mark active + run
    const fresh = read(); const rt = fresh.tasks.find(x => x.id === t.id); if (!rt || rt.state !== 'queued') continue
    rt.state = 'active'; rt.resource = res; rt.attempts = (rt.attempts || 0) + 1; rt.updatedAt = now()
    write(fresh)
    if (res) inUse.add(res)
    slots--
    Promise.resolve().then(() => runner(rt)).catch(() => parkTask(rt.id, { type: 'event', ref: 'error', note: 'runner threw' }))
  }
}
