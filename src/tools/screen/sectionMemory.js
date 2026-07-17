// LEARN FROM MISTAKES + SUCCESSES (Manvir: "make Junior learn from its mistakes so it doesn't make the
// same mistake loop again"). Per host+target, Junior remembers:
//   wrong:  labels whose click PROVABLY navigated to the wrong place → pre-excluded next time (the
//           act→check→correct loop still catches anything new; this stops PAYING for the same correction
//           every run — gh "Pull requests" burned a 30s wrong-click round-trip on every single replay)
//   good:   the label that verified as the section → tried FIRST next time
//   opener: the menu/drawer the target was found inside → deep explore goes straight there
// Plain JSON on disk; memory is advisory (a stale `good` self-corrects and is dropped), never authority.
import fs from 'fs'
import { join } from 'path'

const FILE = () => join(process.cwd(), 'src', 'tools', 'screen', 'routes', '_memory.json')
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
const key = (host, target) => `${String(host || '').replace(/^www\./, '')}|${norm(target)}`

export function loadMem() { try { return JSON.parse(fs.readFileSync(FILE(), 'utf8')) } catch { return {} } }

export function recallSection(host, target) { return loadMem()[key(host, target)] || null }

export function rememberSection(host, target, { good, wrong, opener, dropGood } = {}) {
  const m = loadMem()
  const k = key(host, target)
  const e = m[k] || { wrong: [] }
  if (good) e.good = good
  if (dropGood) delete e.good                    // a remembered "good" that stopped working is forgotten
  if (opener) e.opener = opener
  if (wrong) { const w = norm(wrong); if (w && !e.wrong.map(norm).includes(w)) e.wrong.push(wrong); e.wrong = e.wrong.slice(-8) }
  e.at = new Date().toISOString()
  m[k] = e
  try { fs.mkdirSync(join(process.cwd(), 'src', 'tools', 'screen', 'routes'), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(m, null, 2)) } catch {}
  return e
}
