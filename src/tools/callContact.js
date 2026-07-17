// Junior places real phone calls — via the Mac's FaceTime iPhone relay (Continuity).
//
// Flow: resolve WHO (user's AddressBook + family model, saved names first) → open tel:// which
// raises FaceTime's call-confirm dialog → press its Call button through the AX helper.
//
// SAFETY: a call is outward-facing and unrecallable. This tool NEVER fires proactively —
// only from an explicit user command ("call my brother") or a genuine emergency escalation
// (accident detection → emergency_contact), and the emergency path announces itself first.

import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { addressBookEntries } from '../utils/addressBook.js'

const FACTS = path.join(homedir(), '.junior', 'memory', 'facts', 'relationships.json')

// "my brother" / "harmander" / "mum" → { name, number } from family model + AddressBook
export function resolveCallee(who) {
  const q = String(who || '').toLowerCase().trim()
  if (!q) return null

  let rels = {}
  try { rels = JSON.parse(fs.readFileSync(FACTS, 'utf8')) } catch {}

  // 1) relation words → confirmed family ("brother", "mum", "bhabi", "massi"…)
  const REL_WORDS = { brother: /brother/i, bro: /brother/i, mum: /mother/i, mom: /mother/i, mother: /mother/i,
    bhabi: /sister-in-law/i, bhabhi: /sister-in-law/i, nani: /maternal/i, massi: /massi/i, mami: /mami/i }
  for (const [word, relRe] of Object.entries(REL_WORDS)) {
    if (!q.includes(word)) continue
    const hit = Object.values(rels).find(r => r?.confirmed_by_user && r?.phone && relRe.test(r.relation || ''))
    if (hit) return { name: hit.displayName, number: hit.phone, via: `family model (${hit.relation})` }
  }

  // 2) direct name match — family model first, then the whole AddressBook
  const famHit = Object.values(rels).find(r => r?.phone && r?.displayName && r.displayName.toLowerCase().includes(q))
  if (famHit) return { name: famHit.displayName, number: famHit.phone, via: 'family model' }
  const ab = addressBookEntries()
  const exact = ab.find(e => e.name.toLowerCase() === q)
  const partial = exact ?? ab.find(e => e.name.toLowerCase().includes(q))
  if (partial) return { name: partial.name, number: partial.number, via: 'address book' }
  return null
}

// Emergency contact (confirmed only — a proposed one is not authority to auto-call)
export function emergencyContact() {
  try {
    const rels = JSON.parse(fs.readFileSync(FACTS, 'utf8'))
    const ec = rels.emergency_contact
    if (ec?.confirmed_by_user && ec?.phone) return { name: ec.name, number: ec.phone }
  } catch {}
  return null
}

// Place the call. Opens FaceTime's confirm dialog via tel:// then presses "Call" with the AX
// helper. dryRun=true stops after resolution (used by tests and previews).
export async function callContact(who, { dryRun = false } = {}) {
  const callee = resolveCallee(who)
  if (!callee) return { ok: false, error: `no contact found for "${who}"` }
  if (dryRun) return { ok: true, dryRun: true, ...callee }

  const telUrl = 'tel://' + String(callee.number).replace(/[^\d+]/g, '')
  execFileSync('open', [telUrl], { timeout: 5000 })
  // FaceTime raises a notification-style confirm — press its Call button by label.
  await new Promise(r => setTimeout(r, 1500))
  try {
    const helper = path.join(path.dirname(new URL(import.meta.url).pathname), '../../bin/mac_control')
    execFileSync(helper, ['press', 'Call'], { timeout: 8000 })
  } catch (e) {
    return { ok: true, placed: 'dialog-open', note: 'FaceTime confirm dialog is open — press Call to connect (auto-press failed: ' + e.message + ')', ...callee }
  }
  return { ok: true, placed: true, ...callee }
}
