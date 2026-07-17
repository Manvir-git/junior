// Echo guard — stop Junior from acting on its OWN voice. When Junior speaks (especially proactively
// on the Mac), the phone's always-on mic can hear "junior …" and post it straight back as a
// command — a self-triggering feedback loop. We record what Junior just said and drop any incoming
// voice transcript whose words mostly come from that recent speech.
//
// State is a small FILE, not memory: Junior speaks in one process (junior-scheduler / Mac TTS) but
// voice commands are gated in another (junior-api / voice-watcher), so an in-memory ring wouldn't
// be visible across them.
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const FILE = join(homedir(), '.junior', 'spoken_recent.json')
const WINDOW_MS = 45_000   // only suppress echoes heard within 45s of Junior speaking
const MAX = 10

const norm = (s) => (String(s || '').toLowerCase().match(/[a-z0-9]+/g) || [])
const load = () => { try { return JSON.parse(readFileSync(FILE, 'utf8')) } catch { return [] } }

// Call whenever Junior emits speech (deliver / TTS).
export function recordSpoken(text) {
  const w = norm(text)
  if (w.length < 2) return
  const now = Date.now()
  const list = load().filter(e => now - e.ts < WINDOW_MS)
  list.push({ words: w, ts: now })
  try { writeFileSync(FILE, JSON.stringify(list.slice(-MAX))) } catch {}
}

// True if `transcript` is substantially Junior's own recent words (an echo of its speech).
export function isEcho(transcript) {
  const tw = norm(transcript)
  if (tw.length < 2) return false
  const now = Date.now()
  for (const e of load()) {
    if (now - e.ts > WINDOW_MS) continue
    const set = new Set(e.words)
    let hit = 0
    for (const w of tw) if (set.has(w)) hit++
    // AUDIT FIX: never call a CONFIRMATION an echo — "yes send it" overlaps Junior's own
    // "should I send it?" almost fully, and the answer was being eaten as an echo of the question.
    const startsAffirm = /^(yes|yeah|yep|haan|ha|no|nahi|nope|ok|okay|sure|send|cancel|approve|deny|karo|kar de|theek|done|confirm)\b/i.test(transcript.trim())
    if (!startsAffirm && hit / tw.length >= 0.6) return true   // mostly Junior's own words → echo
  }
  return false
}
