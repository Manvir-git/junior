import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const JUNIOR_DIR      = path.join(homedir(), '.junior')
const CONTACTS_FILE   = path.join(JUNIOR_DIR, 'memory', 'contacts.json')
const REL_FILE_PATH   = path.join(homedir(), 'Documents', 'junior', 'src', 'memory', 'relationships.json')
const PEOPLE_FILE     = path.join(homedir(), 'Documents', 'junior', 'src', 'memory', 'people.json')

const APPLESCRIPT = `
tell application "Contacts"
  set pNames to name of every person
  set output to ""
  repeat with n in pNames
    set output to output & n & "||\\n"
  end repeat
  return output
end tell`

export async function importContacts() {
  let raw
  try {
    raw = execSync(`osascript -e '${APPLESCRIPT.replace(/'/g, "'\\''")}'`, {
      encoding: 'utf8',
      timeout:  60000,
      stdio:    'pipe',
    })
  } catch (err) {
    throw new Error(`AppleScript contacts failed: ${err.message}`)
  }

  const contacts = raw.trim().split('\n')
    .filter(Boolean)
    .map(line => {
      const parts = line.split('|')
      return {
        name:  (parts[0] ?? '').trim(),
        phone: (parts[1] ?? '').trim() || null,
        email: (parts[2] ?? '').trim() || null,
      }
    })
    .filter(c => c.name.length > 0)

  // Load relationships and people for matching
  let rels = {}
  try { rels = JSON.parse(fs.readFileSync(REL_FILE_PATH, 'utf8')) } catch {}

  let people = []
  try {
    const p = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'))
    people = Array.isArray(p) ? p : (p.people ?? [])
  } catch {}

  // Build name index from relationships and people
  const knownNames = new Map()  // lowercase name → id
  for (const [id, rel] of Object.entries(rels)) {
    const n = (rel.displayName ?? id).toLowerCase()
    knownNames.set(n, id)
  }
  for (const p of people) {
    if (p.name) knownNames.set(p.name.toLowerCase(), p.id ?? p.name)
  }

  let matched = 0
  const enrichedContacts = contacts.map(c => {
    const nameLower = c.name.toLowerCase()
    // Fuzzy match: check if any known name is contained in the contact name or vice versa
    let matchId = null
    for (const [kn, kid] of knownNames) {
      if (nameLower.includes(kn) || kn.includes(nameLower)) {
        matchId = kid
        break
      }
    }

    if (matchId) {
      matched++
      // Enrich the relationship with phone/email if missing
      if (rels[matchId]) {
        if (c.phone && !rels[matchId].phone) rels[matchId].phone = c.phone
        if (c.email && !rels[matchId].email) rels[matchId].email = c.email
      }
    }

    return { ...c, inJunior: !!matchId, juniorId: matchId }
  })

  // Save enriched relationships
  if (matched > 0) {
    fs.writeFileSync(REL_FILE_PATH, JSON.stringify(rels, null, 2), 'utf8')
  }

  // Save contacts list
  if (!fs.existsSync(path.join(JUNIOR_DIR, 'memory'))) {
    fs.mkdirSync(path.join(JUNIOR_DIR, 'memory'), { recursive: true })
  }

  const result = {
    contacts:      enrichedContacts,
    totalContacts: enrichedContacts.length,
    matched,
    importedAt:    new Date().toISOString(),
  }
  fs.writeFileSync(CONTACTS_FILE, JSON.stringify(result, null, 2), 'utf8')

  console.log(`[contacts] imported ${enrichedContacts.length} contacts, ${matched} matched to known people`)
  return result
}
