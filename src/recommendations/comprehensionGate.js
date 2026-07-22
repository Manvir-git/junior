// comprehensionGate.js — the COMPREHENSION step Manvir asked for: "Junior doesn't understand things,
// he just does them." Every MECHANICAL gate in deliver() (dedup, fatigue, value-bar) asks "have I said
// this before / is this SHAPED like a nag" — none ask the human question: "given what Manvir is actually
// doing right now, is telling him THIS a thoughtful thing to do, or am I echoing his own work / something
// he already knows back at him?" That gap is what made Junior read my private 'Fable 5 limits - Claude'
// browser title as a topic to research and speak my own research back at me days later.
//
// This is ONE gemma judgment, fed the recent conversation as the "does he already know this" evidence,
// run ONLY on freeform proactive content that already passed the cheap mechanical gates. It is
// deliberately HIGH-PRECISION: it SUPPRESSES only on a confident "he already knows / it's his own work"
// verdict. Anything uncertain passes through — the mechanical gates already did the heavy filtering, and
// silently eating genuinely-useful content is the worse failure (the "why didn't Junior tell me" class).

import { callLLM } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'
import { loadHistory } from '../dashboard/chatStore.js'

const TIMEOUT_MS = 9000

function recentContext() {
  // Last handful of turns — what Manvir has been talking about and what he was already told. This is
  // the evidence for "does he already know this". Each turn is trimmed so the prompt stays cache-stable
  // and the call stays cheap.
  try {
    return loadHistory(10)
      .map(m => {
        const who = m.role === 'user' ? 'Manvir'
          : m.role === 'proactive' ? 'Junior(unprompted)'
          : 'Junior'
        return `${who}: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 160)}`
      })
      .join('\n')
  } catch { return '' }
}

const SYS = `You are the last check before Junior (Manvir's personal assistant) says something UNPROMPTED to him.
Decide if saying it right now is thoughtful, or if it would make Junior look like it doesn't understand.

Answer HOLD only if one of these is CLEARLY true; otherwise answer SPEAK:
- ALREADY KNOWS: it repeats something Manvir just said or was already told (check the recent conversation).
- HIS OWN WORK echoed back: a topic he was actively researching or writing himself — his own chat with
  another AI, his own notes/docs/code. That is never news to him.
- BARE OBSERVATION with no real value to him right now.

Do NOT hold genuinely useful, timely, NEW information just because it is unprompted — that is Junior's job.
When unsure, answer SPEAK.
Reply with STRICT JSON only, nothing else: {"verdict":"SPEAK"|"HOLD","why":"<max 6 words>"}`

// Returns { suppress: boolean, reason: string }. suppress=true ONLY on a confident HOLD verdict.
export async function comprehensionCheck(text, { topic = 'general' } = {}) {
  const clean = String(text || '').trim()
  if (!clean) return { suppress: false, reason: 'empty' }

  const convo = recentContext()
  const user = `RECENT CONVERSATION (most recent last):
${convo || '(none)'}

JUNIOR WANTS TO SAY (topic=${topic}):
"${clean}"

JSON:`

  let timer
  try {
    const res = await Promise.race([
      callLLM(
        [{ role: 'system', content: SYS }, { role: 'user', content: user }],
        null, MODELS.GEMMA, 0, null, { maxTokens: 60, think: false }
      ),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), TIMEOUT_MS) }),
    ])
    clearTimeout(timer)
    const raw = (res && res.content || '').trim()
    const m = raw.match(/\{[\s\S]*\}/)
    if (!m) return { suppress: false, reason: 'unparseable→pass' }
    const j = JSON.parse(m[0])
    const suppress = String(j.verdict || '').toUpperCase() === 'HOLD'
    return { suppress, reason: String(j.why || j.verdict || 'ok').slice(0, 40) }
  } catch (e) {
    clearTimeout(timer)
    // Fail-SAFE: an LLM hiccup must never silently eat real content. Pass through and log.
    return { suppress: false, reason: `gate-error:${e.message}` }
  }
}
