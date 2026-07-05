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

// Default: a reply is expected within ~2 min of Junior speaking. Generous enough for a real
// back-and-forth, short enough that the TV an hour later doesn't sneak in.
const DEFAULT_WINDOW_MS = 2 * 60 * 1000

// Call whenever Junior says something TO the user (a reply or a proactive message) — it opens
// the follow-up window so the user's next utterance is treated as a conversational turn.
export function markJuniorSpoke(meta = {}) {
  try { writeFileSync(FILE, JSON.stringify({ ts: Date.now(), ...meta })) } catch {}
}

// True if Junior spoke within the window (i.e. a reply is plausibly meant for him).
let _ctlCW = null
import('../config/controls.js').then(m => { _ctlCW = m }).catch(() => {})
export function isConversationOpen(windowMs = DEFAULT_WINDOW_MS) {
  try { if (_ctlCW && !_ctlCW.getControl('voice.followUp')) return false } catch {}
  try {
    const { ts } = JSON.parse(readFileSync(FILE, 'utf8'))
    return Date.now() - (ts || 0) < windowMs
  } catch { return false }
}

// Explicitly close the window (e.g. user said "stop" / left). Best-effort.
export function closeConversation() {
  try { writeFileSync(FILE, JSON.stringify({ ts: 0 })) } catch {}
}
