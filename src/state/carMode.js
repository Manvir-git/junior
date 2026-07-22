// carMode.js — a DEFINITIVE "he's in the car" signal. Manvir sets an NFC tag in the car; tapping it runs
// an iOS Shortcut that POSTs to /car/enter (and /car/exit on the way out). This is far more reliable than
// guessing driving from GPS speed. When active, Junior switches to CAR MODE: hands-free, short speakable
// replies, offers navigation/music/calls, safety-first — and every "should I…" reasons with "he's driving".
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'car_mode.json')
const MAX_AGE_MS = 6 * 60 * 60 * 1000   // auto-expire after 6h, in case the exit tap is missed

export function enterCarMode(meta = {}) {
  const s = { active: true, since: new Date().toISOString(), ...meta }
  try { fs.writeFileSync(FILE, JSON.stringify(s)) } catch {}
  return s
}

export function exitCarMode() {
  const s = { active: false, since: new Date().toISOString() }
  try { fs.writeFileSync(FILE, JSON.stringify(s)) } catch {}
  return s
}

export function carMode() {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    if (!s.active) return { active: false }
    if (s.since && Date.now() - new Date(s.since).getTime() > MAX_AGE_MS) return { active: false, expired: true }
    return { active: true, since: s.since, minutes: s.since ? Math.round((Date.now() - new Date(s.since).getTime()) / 60000) : 0 }
  } catch { return { active: false } }
}
