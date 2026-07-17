// Conversation window — tracks "did Junior just speak, and is he awaiting a reply?"
//
// The wake gate (wakeGate.js) treats every voice transcript as an isolated command and drops
// anything that doesn't look like one (a >9-word non-command = "ambient"). That's correct for
// random room audio — but WRONG mid-conversation: when Junior just said something and you reply
// naturally ("but I feel fine, I slept earlier…"), that reply isn't a "command" and was getting
// thrown away, so Junior went silent. This module records when Junior last spoke so the gate can
// keep a short follow-up window open and accept conversational replies during it.
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const FILE = join(homedir(), '.junior', 'conversation_window.json')

// TWO clocks, per Manvir's design ("wake word opens the window for a FIXED time"):
//   • FOLLOWUP_MS — a natural reply comes within ~25s of Junior speaking. The old 2-minute
//     window was TV territory.
//   • HARD_CAP_MS — however the back-and-forth flows, the window DIES 90s after the command
//     that opened it. Every reply used to RENEW a 2-minute window, so one command chained into
//     an ever-open mic that "kept hearing after executing" and accepted ambient speech as
//     wakeless commands.
const FOLLOWUP_MS = 25 * 1000
const HARD_CAP_MS = 90 * 1000

// A REAL command (wake-word or typed) anchors the window. Replies never move the anchor.
export function markWakeAnchor() {
  try {
    writeFileSync(FILE, JSON.stringify({ anchorTs: Date.now(), ts: Date.now() }))
  } catch {}
}

// Call whenever Junior says something TO the user (a reply or a proactive message) — extends
// the short follow-up clock only; the hard cap keeps counting from the anchor.
export function markJuniorSpoke(meta = {}) {
  try {
    let cur = {}
    try { cur = JSON.parse(readFileSync(FILE, 'utf8')) } catch {}
    writeFileSync(FILE, JSON.stringify({ anchorTs: cur.anchorTs ?? Date.now(), ...meta, ts: Date.now() }))
  } catch {}
}

// MUSIC VETO: while music is playing, the wakeless window NEVER opens — the mic hears the
// SONG, and lyrics were being accepted as follow-up commands ("play music → it takes commands
// from the music"). With music on, every command needs the wake word.
function musicPlaying() {
  try {
    const raw = readFileSync(join(homedir(), '.junior', 'nowplaying_events.jsonl'), 'utf8')
    const tail = raw.slice(-4096)
    const last = tail.slice(tail.lastIndexOf('\n', tail.length - 2) + 1).trim()
    if (!last) return false
    const ev = JSON.parse(last)
    return !!ev.isPlaying && (Date.now() - new Date(ev.ts).getTime()) < 4 * 3600 * 1000
  } catch { return false }
}

// True if a follow-up is plausibly meant for Junior: within 25s of him speaking AND within
// 90s of the command that started this exchange — and never while music plays.
let _ctlCW = null
import('../config/controls.js').then(m => { _ctlCW = m }).catch(() => {})
export function isConversationOpen() {
  try { if (_ctlCW && !_ctlCW.getControl('voice.followUp')) return false } catch {}
  if (musicPlaying()) return false
  try {
    const { ts, anchorTs } = JSON.parse(readFileSync(FILE, 'utf8'))
    const now = Date.now()
    return (now - (ts || 0) < FOLLOWUP_MS) && (now - (anchorTs || 0) < HARD_CAP_MS)
  } catch { return false }
}

// Explicitly close the window (e.g. user said "stop" / left). Best-effort.
export function closeConversation() {
  try { writeFileSync(FILE, JSON.stringify({ ts: 0, anchorTs: 0 })) } catch {}
}
