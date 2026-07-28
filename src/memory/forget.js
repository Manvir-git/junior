// forget.js — CROSS-STORE FORGET. "Forget X" used to delete from exactly one facts file while the
// person lived on in the rich people store, conversation summaries, aliases, DM memory and the
// semantic store — and kept being injected into every system prompt (2026-07-28 audit: fragmented
// forget = privacy bug, confirmed twice independently). This sweeps ALL person-bearing stores.
//
// Raw evidence files (summaries, DM memory) are RENAMED to *.forgotten-<ts>, not unlinked — every
// reader globs *.jsonl / exact names so they vanish from Junior's view immediately, while remaining
// recoverable if the user asks to undo. Stores are rewritten atomically (with .bak).

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { writeJsonAtomic, readJsonSafe, withLockSync } from '../utils/atomicWrite.js'

const J = p => path.join(homedir(), '.junior', p)
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')

function hideFile(p) { try { fs.renameSync(p, `${p}.forgotten-${Date.now()}`); return true } catch { return false } }

export function forgetPersonEverywhere(personKey) {
  const key = norm(personKey)
  if (!key) return { ok: false, reason: 'empty key' }
  const done = []

  // 1. alias map — collect every raw key that points at this person, then drop those entries
  const aliasFile = J('memory/person_aliases.json')
  const aliases = readJsonSafe(aliasFile, {})
  const allKeys = new Set([key])
  for (const [raw, canonical] of Object.entries(aliases)) {
    if (norm(canonical) === key || norm(raw) === key) { allKeys.add(norm(raw)); allKeys.add(norm(canonical)); delete aliases[raw] }
  }
  try { writeJsonAtomic(aliasFile, aliases); done.push('aliases') } catch {}

  // 2. structured stores keyed by person
  for (const rel of ['memory/people.json', 'memory/facts/people.json', 'memory/facts/relationships.json', 'contact_recency.json']) {
    const f = J(rel)
    try {
      withLockSync(f, () => {
        const d = readJsonSafe(f, null)
        if (!d || typeof d !== 'object') return
        let hit = false
        for (const k of Object.keys(d)) if (allKeys.has(norm(k)) || norm(d[k]?.name) === key) { delete d[k]; hit = true }
        if (hit) { writeJsonAtomic(f, d); done.push(rel) }
      })
    } catch {}
  }

  // 3. raw evidence files — summaries + DM memory + DM style (renamed out of every reader's view)
  for (const k of allKeys) {
    if (hideFile(J(`summaries/people/${k}.jsonl`))) done.push(`summaries/${k}`)
    if (hideFile(J(`dm_memory/${k}.json`))) done.push(`dm_memory/${k}`)
    if (hideFile(J(`dm_style/chat/${k}.json`))) done.push(`dm_style/${k}`)
  }

  // 4. semantic store — drop remembered lines that mention the person by any of their keys/names
  try {
    const semFile = J('memory/semantic.jsonl')
    const nameTokens = [...allKeys].flatMap(k => k.split('_')).filter(w => w.length > 2)
    if (nameTokens.length) {
      const rx = new RegExp(`\\b(${nameTokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i')
      const lines = fs.readFileSync(semFile, 'utf8').split('\n')
      const kept = lines.filter(l => l.trim() && !rx.test(l))
      if (kept.length < lines.filter(l => l.trim()).length) {
        writeJsonAtomic(semFile, kept.join('\n') + '\n')
        done.push(`semantic (${lines.filter(l => l.trim()).length - kept.length} lines)`)
      }
    }
  } catch {}

  // 5. projects — unlink the person from any project they were attached to
  try {
    const pf = J('memory/projects.json')
    const d = readJsonSafe(pf, null)
    if (d?.projects) {
      let hit = false
      for (const p of d.projects) {
        const before = (p.people || []).length
        p.people = (p.people || []).filter(x => !allKeys.has(norm(x)))
        if (p.people.length !== before) hit = true
      }
      if (hit) { writeJsonAtomic(pf, d); done.push('projects') }
    }
  } catch {}

  // 6. entity index cache — the forgotten person must stop being detected immediately
  try { import('./entityIndex.js').then(m => m.invalidateIndex?.()) } catch {}

  console.log(`[forget] "${personKey}" removed from: ${done.join(', ') || 'nothing found'}`)
  return { ok: true, removedFrom: done, keys: [...allKeys] }
}
