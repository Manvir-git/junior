// The user's macOS AddressBook — GROUND TRUTH for who a number belongs to.
// Read-only sqlite over every Sources/*/AddressBook-v22.abcddb.

import { execFileSync } from 'child_process'
import { homedir } from 'os'

let _entries = null

// [{ name, first, last, number }] — one row per phone number
export function addressBookEntries() {
  if (_entries) return _entries
  _entries = []
  try {
    const dbs = execFileSync('sh', ['-c',
      `ls "${homedir()}/Library/Application Support/AddressBook/Sources/"*/AddressBook-v22.abcddb 2>/dev/null`],
      { encoding: 'utf8', timeout: 5000 }).trim().split('\n').filter(Boolean)
    for (const db of dbs) {
      const out = execFileSync('sqlite3', ['-readonly', '-separator', '\t', db,
        `SELECT COALESCE(r.ZFIRSTNAME,''), COALESCE(r.ZLASTNAME,''), p.ZFULLNUMBER
         FROM ZABCDPHONENUMBER p JOIN ZABCDRECORD r ON p.ZOWNER = r.Z_PK`],
        { encoding: 'utf8', timeout: 10000 })
      for (const line of out.split('\n')) {
        const [first, last, num] = line.split('\t')
        const name = `${(first || '').trim()} ${(last || '').trim()}`.trim()
        if (!name || !num) continue
        _entries.push({ name, first: (first || '').trim(), last: (last || '').trim(), number: num.trim() })
      }
    }
  } catch {}
  return _entries
}
