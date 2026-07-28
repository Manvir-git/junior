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
import path from 'path'

let _counter = 0

// Write `data` (object → pretty JSON, or a raw string) to `target` atomically.
// Also keeps the PREVIOUS good version as `target.bak` — a 1-generation backup, so a corrupted or
// wrongly-overwritten store is always recoverable (2026-07-28 audit: "zero automated backups" was a
// confirmed critical; a silent {}-fallback + write-back could wipe months of memory with no undo).
// Returns true on success; throws only if the write itself fails (temp is cleaned up first).
export function writeJsonAtomic(target, data) {
  const tmp = `${target}.${process.pid}.${Date.now()}.${++_counter}.tmp`
  const body = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  try {
    fs.writeFileSync(tmp, body)
    try { if (fs.existsSync(target) && fs.statSync(target).size > 2) fs.copyFileSync(target, target + '.bak') } catch {}
    fs.renameSync(tmp, target)
    return true
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

// Read a JSON store SAFELY — the antidote to the silent-{}-fallback wipe (a parse failure treated as
// "empty store" followed by any write-back ERASES the store). Behavior:
//   • missing file → fallback (normal first-run)
//   • parse/IO failure → QUARANTINE the corrupt file (renamed .corrupt-<ts>, evidence kept), then
//     auto-restore from the .bak that writeJsonAtomic maintains; if the backup parses, it becomes the
//     live file again and is returned. Only if there is no readable backup does fallback come back.
// Read-modify-write cycles built on this can therefore never wipe a store from one bad read.
export function readJsonSafe(target, fallback = {}) {
  let raw
  try { raw = fs.readFileSync(target, 'utf8') } catch { return fallback }   // ENOENT → clean first-run
  try { return JSON.parse(raw) } catch {}
  // corrupt: quarantine + try the backup
  const quarantine = `${target}.corrupt-${Date.now()}`
  try { fs.renameSync(target, quarantine); console.error(`[memory] CORRUPT store quarantined: ${path.basename(target)} → ${path.basename(quarantine)}`) } catch {}
  try {
    const bak = JSON.parse(fs.readFileSync(target + '.bak', 'utf8'))
    fs.copyFileSync(target + '.bak', target)
    console.error(`[memory] restored ${path.basename(target)} from .bak`)
    return bak
  } catch { return fallback }
}

// Cross-process lock for read-modify-write cycles (mkdir is atomic across processes). Five pm2
// processes write the fact/people stores; without this, two concurrent read→modify→write cycles
// silently drop one side's changes (confirmed in the 2026-07-28 audit). Spin-waits up to timeoutMs;
// a lock older than staleMs is presumed dead (crashed holder) and taken over. Sync by design — the
// stores are sync and the hold time is microseconds.
export function withLockSync(target, fn, { timeoutMs = 1500, staleMs = 5000 } = {}) {
  const lockDir = `${target}.lock`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { fs.mkdirSync(lockDir); break } catch {
      try { if (Date.now() - fs.statSync(lockDir).mtimeMs > staleMs) { fs.rmdirSync(lockDir); continue } } catch {}
      if (Date.now() > deadline) break                       // don't deadlock — proceed unlocked, log
      const until = Date.now() + 25; while (Date.now() < until) {}   // brief spin; cycles are µs-short
    }
  }
  try { return fn() } finally { try { fs.rmdirSync(lockDir) } catch {} }
}
