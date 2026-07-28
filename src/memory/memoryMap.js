// memoryMap.js — Junior's SELF-KNOWLEDGE of its own memory: one compact, always-computable map of
// WHAT it knows, HOW MUCH, and HOW FRESH — per store. The fix for Manvir's "junior doesn't know if X
// is known or unknown; it's unaware of its own context" (2026-07-28). Modeled on the coding agent's
// MEMORY.md index: a curated one-line-per-store map that makes known-vs-unknown a LOOKUP, not a guess.
// Deterministic (fs stats + counts, no model), cheap (<10ms), safe (read-only).

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const J = p => path.join(homedir(), '.junior', p)
const ago = ms => {
  if (!ms) return 'never'
  const d = (Date.now() - ms) / 86400000
  return d < 1 / 24 ? 'now' : d < 1 ? `${Math.round(d * 24)}h ago` : `${Math.round(d)}d ago`
}
const stat = p => { try { return fs.statSync(p) } catch { return null } }
const readJ = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }
const lineCount = p => { try { return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length } catch { return 0 } }

/// One line per knowledge domain: what's in it, how much, how fresh. The model (or the user via
/// "what do you know?") reads THIS instead of guessing at its own coverage.
export function buildMemoryMap() {
  const lines = []
  const add = (label, detail, file) => {
    const s = file ? stat(file) : null
    lines.push(`${label}: ${detail}${s ? ` (updated ${ago(s.mtimeMs)})` : ''}`)
  }

  // facts by category
  const factsDir = J('memory/facts')
  try {
    for (const f of fs.readdirSync(factsDir).filter(f => f.endsWith('.json') && f !== 'index.json' && !f.includes('.corrupt') && !f.endsWith('.bak'))) {
      const d = readJ(path.join(factsDir, f))
      if (!d) continue
      const n = Object.keys(d).length
      if (n) add(`facts/${f.replace('.json', '')}`, `${n} facts`, path.join(factsDir, f))
    }
  } catch {}

  const people = readJ(J('memory/people.json'))
  if (people) {
    const keys = Object.keys(people)
    const withLoops = keys.filter(k => (people[k]?.openLoops || []).length).length
    add('people (rich profiles)', `${keys.length} people, ${withLoops} with open loops`, J('memory/people.json'))
  }
  const projects = readJ(J('memory/projects.json'))
  if (projects?.projects?.length) {
    const act = projects.projects.filter(p => p.status === 'active' || p.status === 'blocked')
    add('projects/goals', `${act.length} in flight of ${projects.projects.length}`, J('memory/projects.json'))
  }
  const habits = readJ(J('memory/habit_goals.json'))
  if (habits?.goals?.length) add('habit goals', `${habits.goals.filter(g => g.status === 'active').length} active`, J('memory/habit_goals.json'))

  const sem = lineCount(J('memory/semantic.jsonl'))
  if (sem) add('semantic recall', `${sem} remembered lines`, J('memory/semantic.jsonl'))
  const topics = readJ(J('memory/topic_knowledge.json'))
  if (topics) add('studied topics', `${Object.keys(topics).length} topics tracked`, J('memory/topic_knowledge.json'))
  const kb = readJ(J('knowledge/index.json'))
  if (kb?.chunks?.length) add('personal documents (RAG)', `${kb.chunks.length} chunks from ${new Set(kb.chunks.map(c => c.source)).size} sources`, J('knowledge/index.json'))

  const money = lineCount(J('money_ledger.jsonl'))
  if (money) add('money ledger', `${money} transactions`, J('money_ledger.jsonl'))
  const health = readJ(J('health_history.json'))
  if (health) add('health history', `${Object.keys(health).length} days`, J('health_history.json'))
  const screen = stat(J('screen_memory.jsonl'))
  if (screen) add('screen memory', `${Math.round(screen.size / 1e6)}MB observed`, J('screen_memory.jsonl'))
  const larder = (() => { try { return fs.readdirSync(J('larder')).filter(f => f.endsWith('.json')).length } catch { return 0 } })()
  if (larder) add('knowledge larder', `${larder} pre-computed results warm`, null)

  return lines
}

/// Answer "do I know about <thing>?" honestly: which stores mention it, or an explicit "nothing".
export async function whereIsKnown(query) {
  const q = String(query || '').toLowerCase().trim()
  if (q.length < 2) return { found: [], answer: 'nothing to look up' }
  const found = []
  try {
    const { entitiesInText } = await import('./entityIndex.js')
    for (const e of entitiesInText(q)) found.push(`${e.kind} "${e.key}" (entity index)`)
  } catch {}
  const factsDir = J('memory/facts')
  try {
    for (const f of fs.readdirSync(factsDir).filter(f => f.endsWith('.json') && f !== 'index.json' && !f.includes('.corrupt') && !f.endsWith('.bak'))) {
      const d = readJ(path.join(factsDir, f)) || {}
      for (const k of Object.keys(d)) if (k.includes(q.replace(/\s+/g, '_')) || q.includes(k.replace(/_/g, ' '))) { found.push(`facts/${f.replace('.json', '')}.${k}`); break }
    }
  } catch {}
  return { found, answer: found.length ? `known — see: ${found.join('; ')}` : `NO stored knowledge about "${query}" — say so rather than guessing.` }
}
