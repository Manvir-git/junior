/**
 * contactTracker.js
 * Updates lastContactAt in people.json whenever Junior sees Manvir
 * talking to someone — regardless of platform (WhatsApp, iMessage,
 * Telegram, Instagram web, etc.).
 *
 * Called from events.js when AX fires deepContext.contact.
 * Called from index.js when a Telegram message arrives.
 */

import fs from 'fs'
import { MEMORY_FILES, FIELDS } from '../constants.js'

function loadPeople() {
  try { return JSON.parse(fs.readFileSync(MEMORY_FILES.PEOPLE, 'utf8')) } catch { return {} }
}

function savePeople(people) {
  const tmp = MEMORY_FILES.PEOPLE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(people, null, 2))
  fs.renameSync(tmp, MEMORY_FILES.PEOPLE)
}

// Normalise a name string for comparison — lowercase, strip punctuation
function norm(s) {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * Find the key in people.json that best matches a contact name.
 * Checks (in order): display_name, how_addressed, key itself, phone number.
 * Returns the key string or null if no match is confident enough.
 */
function findPersonKey(people, contactName, phone = null) {
  const n = norm(contactName)
  if (!n) return null

  // Exact phone match — most reliable
  if (phone) {
    const cleaned = phone.replace(/\D/g, '').slice(-10)
    for (const [key, p] of Object.entries(people)) {
      if (key.startsWith('_')) continue
      const pPhone = (p.phone ?? '').replace(/\D/g, '').slice(-10)
      if (pPhone && pPhone === cleaned) return key
    }
  }

  // Score each person — pick highest
  let bestKey = null
  let bestScore = 0

  for (const [key, p] of Object.entries(people)) {
    if (key.startsWith('_')) continue
    let score = 0

    const candidates = [
      p.display_name,
      p.how_addressed,
      key.replace(/_/g, ' '),
      p.relation,
    ].map(norm).filter(Boolean)

    for (const c of candidates) {
      if (c === n) { score = Math.max(score, 100); break }
      // Partial: contact name is a substring of candidate or vice versa
      if (c.includes(n) || n.includes(c)) score = Math.max(score, 60)
      // First name match (first word of key vs first word of contactName)
      const cFirst = c.split(/\s/)[0]
      const nFirst = n.split(/\s/)[0]
      if (cFirst.length >= 3 && cFirst === nFirst) score = Math.max(score, 50)
    }

    if (score > bestScore) { bestScore = score; bestKey = key }
  }

  return bestScore >= 50 ? bestKey : null
}

/**
 * Main entry point. Call whenever Junior sees Manvir talking to someone.
 *
 * @param {string} contactName  - Display name from AX / Telegram / etc.
 * @param {string} app          - App name ("WhatsApp", "Messages", "Telegram", etc.)
 * @param {object} opts         - { phone, messagePreview, platform }
 */
export function updateContactSeen(contactName, app = 'unknown', opts = {}) {
  if (!contactName?.trim()) return

  try {
    const people = loadPeople()
    const key    = findPersonKey(people, contactName, opts.phone)

    if (!key) {
      // Unknown person — don't auto-create, just log
      console.log(`[contacts] no match for "${contactName}" (${app}) — not in people.json`)
      return
    }

    const now = new Date().toISOString()
    people[key][FIELDS.LAST_CONTACT_AT] = now
    people[key].platform = app

    if (opts.messagePreview) {
      people[key].last_message_preview = opts.messagePreview.slice(0, 80)
    }

    savePeople(people)
    console.log(`[contacts] updated ${key} → lastContactAt=${now} via ${app}`)
  } catch (e) {
    console.error('[contacts] updateContactSeen error:', e.message)
  }
}
