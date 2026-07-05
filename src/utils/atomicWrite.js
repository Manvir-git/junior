// Canonical atomic JSON writer.
//
// The whole codebase writes state files with `writeFileSync(target + '.tmp')` then
// `renameSync(tmp, target)`. A FIXED ".tmp" name is a race: when two writers (often two
// different PM2 processes — e.g. junior-api and junior-nowplaying both touch current_state.json)
// write the same target at the same time, they share one temp path. The first rename consumes
// it; the second's rename hits ENOENT and the write FAILS. That silent failure is what left
// world_state / current_state stale for hours (and drove the self-healer's restart storm).
//
// The fix is a UNIQUE temp per write (pid + time + counter), so concurrent writers never touch
// each other's temp file. Each write stays atomic (rename is atomic on the same filesystem) and
// independent — last writer wins cleanly instead of one failing. Use this everywhere instead of
// hand-rolling the racy version.

import fs from 'fs'

let _counter = 0

// Write `data` (object → pretty JSON, or a raw string) to `target` atomically.
// Returns true on success; throws only if the write itself fails (temp is cleaned up first).
export function writeJsonAtomic(target, data) {
  const tmp = `${target}.${process.pid}.${Date.now()}.${++_counter}.tmp`
  const body = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  try {
    fs.writeFileSync(tmp, body)
    fs.renameSync(tmp, target)
    return true
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}
