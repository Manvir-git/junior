// lifecycleSweep.js — the STALENESS KILLER. Manvir's core memory complaint (2026-07-28): "junior keeps
// things stale — 'Karam's still waiting to hear how your OA went' months later. Things get written and
// never closed." Facts accrete, nothing resolves them, and the prompt quotes dead loops as if current.
//
// This sweep gives memory a LIFECYCLE:
//   • Per-person open loops (memory/people.json openLoops[]) get birth-stamped in a sibling
//     openLoopsMeta map. A loop can't be newer than the last real contact with that person, so on first
//     stamping we backdate to their last-contact time — which retires genuinely dead loops the FIRST
//     night, not 21 days from now. Aged-out loops move to closedLoops (provenance kept, prompt stops
//     quoting them).
//   • Stale projects (untouched ≥10d, src/memory/projects.js) become a Decisions-Center ask — "still on
//     this?" — instead of silently rotting. Asked at most once a week per project.
// Deterministic by design: no model judgment in the sweep (a 4B can't be trusted to notice staleness);
// timestamps + recency evidence do the work. Runs nightly from scheduler.js.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { writeJsonAtomic, readJsonSafe, withLockSync } from '../utils/atomicWrite.js'

const J = p => path.join(homedir(), '.junior', p)
const PEOPLE_FILE = J('memory/people.json')
const RECENCY_FILE = J('contact_recency.json')
const SUMMARIES_DIR = J('summaries/people')
const STATE_FILE = J('memory/lifecycle_state.json')

// 30 — matched to the enricher's "loops need evidence from the last 30 days" window. A tighter sweep
// (21) flip-flopped loops evidenced 21-30 days ago: enricher re-derived them, sweep closed them,
// nightly, forever (audit finding).
const LOOP_MAX_AGE_DAYS = 30
const PROJECT_ASK_COOLDOWN_DAYS = 7

const now = () => new Date().toISOString()
const daysSince = iso => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? (Date.now() - t) / 86400000 : Infinity }
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')

const loadJson = (f, fallback) => readJsonSafe(f, fallback)   // corrupt → quarantine + .bak restore
const saveJson = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); writeJsonAtomic(f, d) }  // unique tmp — the fixed '.tmp' raced with 3 other people.json writers (audit #15)

// Every key this person is known by — canonical + all raw alias keys (audit #14: recency lives under
// the key the CHANNEL used, summaries under the alias filename; matching only the canonical missed
// both, so live people got backdated to "unknown" and dead ones to their file's recent mtime).
function keysFor(personKey) {
  const keys = new Set([norm(personKey)])
  const aliases = loadJson(J('memory/person_aliases.json'), {})
  for (const [raw, canonical] of Object.entries(aliases)) {
    if (norm(canonical) === norm(personKey)) keys.add(norm(raw))
    if (norm(raw) === norm(personKey)) keys.add(norm(canonical))
  }
  return keys
}

// Best evidence for "when did we last actually hear from/about this person?" — checked across ALL their
// keys: contact-recency ledger first, then the newest dated summary LINE (not file mtime — a process
// touching the file is not a conversation), else null (treated as old, so unknowns age out rather than
// getting a fresh lease).
function lastContactISO(personKey) {
  const keys = keysFor(personKey)
  let best = null
  const rec = loadJson(RECENCY_FILE, {})
  for (const [key, v] of Object.entries(rec)) {
    if (keys.has(norm(key)) || keys.has(norm(v?.name))) {
      const t = v?.lastContactAt || v?.lastInboundAt
      const iso = t ? (typeof t === 'number' ? new Date(t).toISOString() : String(t)) : null
      if (iso && (!best || iso > best)) best = iso
    }
  }
  for (const k of keys) {
    try {
      const lines = fs.readFileSync(path.join(SUMMARIES_DIR, `${k}.jsonl`), 'utf8').trim().split('\n')
      for (let i = lines.length - 1; i >= 0 && i >= lines.length - 5; i--) {
        try { const s = JSON.parse(lines[i]); const d = s.startedAt || s.savedAt; if (d && (!best || d > best)) best = d } catch {}
      }
    } catch {}
  }
  return best
}

/// Sweep per-person open loops: stamp births (backdated to last contact), retire the aged.
/// LOCKED read-modify-write — people.json has 4+ writers across 3 processes (audit #15).
export function sweepOpenLoops() {
  return withLockSync(PEOPLE_FILE, () => {
  const people = loadJson(PEOPLE_FILE, null)
  if (!people || typeof people !== 'object') return { swept: 0, closed: 0 }
  let closed = 0, swept = 0
  for (const [key, p] of Object.entries(people)) {
    if (!Array.isArray(p?.openLoops) || !p.openLoops.length) continue
    swept++
    p.openLoopsMeta = p.openLoopsMeta || {}
    // No contact evidence at all → treat as ALREADY OLD (ages out), never "born today" — a fresh
    // lease for unknowns was how dead loops kept earning 21 more days (audit #14).
    const birthDefault = lastContactISO(key) || new Date(Date.now() - (LOOP_MAX_AGE_DAYS + 1) * 86400000).toISOString()
    for (const loop of p.openLoops) if (!p.openLoopsMeta[loop]) p.openLoopsMeta[loop] = birthDefault
    const keep = [], retire = []
    for (const loop of p.openLoops) (daysSince(p.openLoopsMeta[loop]) > LOOP_MAX_AGE_DAYS ? retire : keep).push(loop)
    if (retire.length) {
      p.closedLoops = [...(p.closedLoops || []), ...retire.map(l => ({ loop: l, closedAt: now(), reason: 'aged-out', bornAt: p.openLoopsMeta[l] }))].slice(-20)
      for (const l of retire) delete p.openLoopsMeta[l]
      p.openLoops = keep
      closed += retire.length
    }
    // meta hygiene: drop stamps for loops that no longer exist (enricher rewrote the list)
    for (const l of Object.keys(p.openLoopsMeta)) if (!p.openLoops.includes(l)) delete p.openLoopsMeta[l]
  }
  saveJson(PEOPLE_FILE, people)
  return { swept, closed }
  })
}

/// Sweep stale projects → a Decisions-Center "still on this?" ask (≤1/week per project).
export async function sweepProjects() {
  let asked = 0
  try {
    const { staleProjects } = await import('./projects.js')
    const stale = staleProjects()
    if (!stale.length) return { stale: 0, asked: 0 }
    const state = loadJson(STATE_FILE, { askedProjects: {} })
    const { recordDecision } = await import('../utils/decisions.js')
    for (const p of stale) {
      if (daysSince(state.askedProjects[p.id]) < PROJECT_ASK_COOLDOWN_DAYS) continue
      // persist the cooldown BEFORE minting the card — if the write fails after minting, every sweep
      // re-asks forever (decision-spam path from the audit)
      state.askedProjects[p.id] = now()
      saveJson(STATE_FILE, state)
      recordDecision({
        title: 'Project check-in',
        question: `"${p.name}" hasn't moved in ${Math.round(daysSince(p.lastTouched))} days — still on it?`,
        topic: 'projects',
        options: [
          { label: 'Still on it', command: `update project ${p.name}: still active` },
          { label: 'Done ✓', command: `mark project ${p.name} done` },
          { label: 'Dropped', command: `drop project ${p.name}` },
        ],
      })
      asked++
    }
    return { stale: stale.length, asked }
  } catch (e) { console.warn('[lifecycle] projects sweep:', e.message); return { stale: 0, asked } }
}

export async function runLifecycleSweep() {
  const loops = sweepOpenLoops()
  const projects = await sweepProjects()
  console.log(`[lifecycle] swept ${loops.swept} people → closed ${loops.closed} dead loops; ${projects.stale} stale projects → ${projects.asked} check-ins asked`)
  return { loops, projects }
}
