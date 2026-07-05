import { readFileSync } from 'fs'
import { homedir } from 'os'
import path from 'path'

const CACHE_FILE = path.join(homedir(), '.junior', 'contacts_cache.json')
let contactMap = {}

export async function initContactsResolver() {
  try {
    const cached = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    contactMap = cached.map || {}
    console.log(`[contacts] loaded ${Object.keys(contactMap).length} contacts from cache`)
  } catch {
    console.log('[contacts] no cache found — using WhatsApp names')
  }
  // NO osascript. NO refresh intervals. NO applescript. Done.
}

export function resolveContactName(jid) {
  if (!jid) return null
  const digits = jid.split('@')[0].replace(/\D/g, '').slice(-10)
  return contactMap[digits] || null
}

export function getContactMap() { return contactMap }
