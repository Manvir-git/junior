// Wake gate — the boundary that decides whether a voice transcript is actually FOR Junior, or just
// ambient sound the always-on mic happened to pick up (TV, a podcast, someone else talking). This
// is the fix for the "I never said play music but it played" class of bug: a mis-heard TV line
// ("...next episode of The Bachelorette") containing the word "music" used to sail straight into the
// agent and force-play a playlist. Nothing reaches the agent through here unless we're confident.
//
// Capture modes (the caller passes one based on HOW the audio was captured):
//   'ptt'        — user deliberately held a button / PTT. Always trusted (they chose to speak).
//   'always_on'  — continuous passive mic. REQUIRES a wake word ("Junior") — the Siri/Alexa model.
//   'auto'       — unknown/legacy (phone not yet sending a mode). We can't prove intent, so we
//                  accept normal input but REJECT clearly-ambient transcripts (broadcast/narration).
//
// A wake word ALWAYS accepts (and is stripped), regardless of mode — saying "Junior, …" is the
// user's reliable manual override on any device.

const WAKE_RE = /^\s*(hey\s+|ok\s+|yo\s+)?(junior|jr|juniour|jarvis)\b[\s,:-]*/i

// Strong markers that a transcript is broadcast/narration, not someone addressing an assistant.
const AMBIENT_RE = /\b(next episode|this episode|last episode|stay tuned|don'?t forget to|like and subscribe|you'?re watching|welcome back|brought to you by|coming up (next|after)|previously on|season \d|episode \d|new episode|the bachelor|tonight on|we'?ll be right back)\b/i

// If a transcript starts like a command or a question, it's plausibly meant for Junior.
const COMMAND_START_RE = /^\s*(play|pause|stop|skip|next|previous|resume|set|turn|open|close|launch|start|send|text|message|call|email|remind|add|create|delete|remove|find|search|show|tell|give|read|check|what|what'?s|when|where|who|why|how|which|is|are|can|could|would|should|do|does|did|lock|unlock|mute|unmute|volume|brightness|switch|connect|kill|band|kar|karo|chala|laga|sab|dikha|bata|yaad)\b/i

export function extractWake(text) {
  const m = String(text || '').match(WAKE_RE)
  if (!m) return { hasWake: false, cleaned: String(text || '').trim() }
  return { hasWake: true, cleaned: String(text).replace(WAKE_RE, '').trim() }
}

// → { accept:boolean, transcript:string, reason:string }
import { isEcho } from './echoGuard.js'

export function gateVoiceInput(rawText, { mode = 'auto', conversationOpen = false } = {}) {
  const text = String(rawText || '').trim()
  if (!text) return { accept: false, transcript: '', reason: 'empty' }

  // Drop Junior hearing its OWN voice (proactive speech the phone mic picked up) — the feedback loop.
  if (isEcho(text)) return { accept: false, transcript: '', reason: 'echo of Junior\'s own speech' }

  // 'phone_verified' = the phone already passed its on-device wake gate and stripped "Junior", so
  // it's a verified command — treat it as trusted (same as a deliberate PTT press).
  if (mode === 'phone_verified') mode = 'ptt'

  // 1) Wake word present → trusted on any device. Strip it and pass the real command through.
  const { hasWake, cleaned } = extractWake(text)
  if (hasWake) {
    if (!cleaned) return { accept: false, transcript: '', reason: 'wake-word only, no command' }
    return { accept: true, transcript: cleaned, reason: 'wake-word' }
  }

  // 2) Deliberate push-to-talk → user chose to speak, trust it.
  if (mode === 'ptt') return { accept: true, transcript: text, reason: 'ptt' }

  // 2.5) CONVERSATION FOLLOW-UP — Junior just spoke and is awaiting a reply. A natural reply
  //      ("but I feel fine, I slept earlier…") isn't a "command", so without this it was dropped
  //      as ambient and Junior went silent mid-convo. But the window must not swallow the user
  //      TALKING TO SOMEONE ELSE in the room (Manvir: "I may be talking in the background — it
  //      takes unintended commands"). An answer to Junior's question is SHORT ("the second one",
  //      "haan kar de") or starts like a command/question; multi-sentence room conversation is
  //      neither — reject it and let the window expire.
  if (conversationOpen && !AMBIENT_RE.test(text)) {
    const w = text.split(/\s+/).filter(Boolean)
    const readsLikeReply = w.length <= 12 || COMMAND_START_RE.test(text)
    const multiSentence = (text.match(/[.!?]\s+\p{L}/gu) || []).length >= 2
    if (readsLikeReply && !multiSentence) {
      return { accept: true, transcript: text, reason: 'conversation follow-up' }
    }
    return { accept: false, transcript: '', reason: 'window open but reads like background talk' }
  }

  // 3) Always-on with no wake word → reject. This is the hard gate that stops ambient audio.
  if (mode === 'always_on') return { accept: false, transcript: '', reason: 'always-on without wake word' }

  // 4) Unknown/legacy source: accept normal input, but reject anything that reads like
  //    broadcast/narration or a long non-command ramble (the egregious ambient cases).
  const words = text.split(/\s+/).filter(Boolean)
  if (AMBIENT_RE.test(text)) return { accept: false, transcript: '', reason: 'ambient: broadcast marker' }
  if (words.length > 9 && !COMMAND_START_RE.test(text)) return { accept: false, transcript: '', reason: 'ambient: long non-command' }
  return { accept: true, transcript: text, reason: 'auto-pass' }
}

// Map a transport's source label to a capture mode. Extend as the phone learns to send modes.
export function modeFromSource(source) {
  const s = String(source || '').toLowerCase()
  if (['keyboard', 'ptt', 'button', 'volume_button', 'tap', 'hold'].includes(s)) return 'ptt'
  if (['always_on', 'ambient', 'continuous', 'passive', 'wake'].includes(s)) return 'always_on'
  return 'auto'
}
