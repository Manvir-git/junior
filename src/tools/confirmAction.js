// confirmAction.js — the generic "sure? (yes/no)" gate for DESTRUCTIVE tool actions.
//
// The butler rule says irreversible things get one plain confirmation: overwriting an existing
// file, forgetting a whole memory entry, clearing every reminder. The tool executor calls
// setPendingConfirm() and returns the question; the agent loop's confirm gate owns the very next
// yes/no (5-min TTL so a stale ask can never hijack an unrelated "yes" days later — the
// draft-loop-trap lesson). Anything that isn't yes/no leaves the ask pending until it expires.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const FILE = join(homedir(), '.junior', 'pending_confirm_action.json')
const TTL_MS = 5 * 60000

export function setPendingConfirm({ kind, args, question }) {
  try { fs.writeFileSync(FILE, JSON.stringify({ kind, args, question, ts: Date.now() })) } catch {}
}

export function getPendingConfirm() {
  try {
    const p = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    if (Date.now() - (p.ts || 0) > TTL_MS) { clearPendingConfirm(); return null }
    return p
  } catch { return null }
}

export function clearPendingConfirm() { try { fs.unlinkSync(FILE) } catch {} }

// Execute a confirmed action. Returns the plain-language result string.
export async function executeConfirmed(p) {
  if (p.kind === 'writeFile') {
    const { writeFile } = await import('./files.js')
    await writeFile({ ...p.args, overwrite: true })
    return `Done — replaced ${String(p.args.path).split('/').pop()}.`
  }
  if (p.kind === 'deleteMemory') {
    const { deleteMemory } = await import('../agent/memory.js')
    await deleteMemory(p.args.category, p.args.key, null)
    return `Forgotten — "${p.args.key}" is gone from my memory.`
  }
  if (p.kind === 'dismissAllReminders') {
    const { completeReminders } = await import('../features/reminders/reminderTools.js')
    const r = await completeReminders({ all: true })
    return typeof r === 'string' ? r : `Done — cleared them all.`
  }
  return `Hmm — that confirmation was for something I no longer recognize. Nothing was changed.`
}
