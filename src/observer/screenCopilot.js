// screenCopilot.js — the missing ambient piece. Junior SEES the screen (ax_helper) and remembers
// media history, but never used either to actually show up: no "I can see that error — want a
// hand?", no "third movie tonight — you asked me to remind you about X". Manvir 2026-07-19:
// "junior doesn't speak about what I'm doing on screen to help me out… there are so many pieces
// missing."
//
// DISCIPLINE (this is what keeps it from becoming the nagging bug of July): this module NEVER
// speaks. It only drops typed CANDIDATES into the proactive queue — the ONE reasoner brain drains
// them and every existing gate applies untouched (value bar, theme fatigue, ignore-learning,
// immersion auto-quiet, dedup). On top of that it self-limits: one error-offer per app per 2h,
// one binge nudge per day, and it respects the screen reading permissions at all times.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const J = join(homedir(), '.junior')
const STATE_FILE   = join(J, 'screen_copilot_state.json')
const WATCH_FILE   = join(J, 'watch_history.jsonl')

const ERROR_RX = /\b(error|exception|traceback|failed to|cannot find|undefined is not|is not a function|segmentation fault|module not found|no such file|command not found|syntax ?error|npm err!)\b/i

function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return { errorOffers: {}, lastBinge: 0 } } }
function saveState(s) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(s)) } catch {} }

// Today's watch sessions from watch_history.jsonl ({platform, title, minutes, startedAt, endedAt}).
function todayWatch() {
  try {
    const today = new Date().toISOString().slice(0, 10)
    return fs.readFileSync(WATCH_FILE, 'utf8').trim().split('\n')
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(w => w && (w.endedAt || w.startedAt || '').slice(0, 10) === today)
  } catch { return [] }
}

// Called from activitySynthesizer.processScreenFile on every fresh screen capture. sc =
// { app, bundleId, windowTitle, content, contentType, focusedText }. Cheap, deterministic, no LLM.
export async function screenCopilotCheck(sc) {
  try {
    const { getControl } = await import('../config/controls.js')
    if (getControl('proactive.screenCopilot') === false) return
  } catch {}
  try {
    const { canRead } = await import('./readingPermissions.js')
    if (sc?.app && !canRead(sc.app)) return          // defense-in-depth; ax_helper already gates capture
  } catch {}
  if (!sc || !sc.content) return

  const state = loadState()
  const now = Date.now()
  let dirty = false
  let enqueue = null
  try { ({ enqueueCandidate: enqueue } = await import('../recommendations/proactiveQueue.js')) } catch { return }

  // ── 1. Error on screen → offer a hand (code/terminal only — a news page saying "error" isn't his).
  if ((sc.contentType === 'code' || sc.contentType === 'terminal') && ERROR_RX.test(sc.content)) {
    const last = state.errorOffers?.[sc.app] || 0
    if (now - last > 2 * 3600_000) {
      state.errorOffers = state.errorOffers || {}
      state.errorOffers[sc.app] = now; dirty = true
      const line = (sc.content.split('\n').find(l => ERROR_RX.test(l)) || '').trim().slice(0, 140)
      enqueue({
        type: 'screen', source: 'screenCopilot', salience: 0.65,
        subject: `error on screen in ${sc.app}`,
        text: `He's hitting an error in ${sc.app}${sc.windowTitle ? ` (${sc.windowTitle})` : ''}: "${line}". Offer concretely: I can look at it, search the fix, or explain what it means — his call.`,
        evidence: `screen_context ${sc.contentType}`,
      })
    }
  }

  // ── 1.5 Draft assist — he's composing a substantial chat reply → offer a polish, once per app
  // per 2h. (Replaces the watchDraftContext placeholder that silently did nothing for months.)
  if (sc.contentType === 'chat' && typeof sc.focusedText === 'string' && sc.focusedText.trim().length > 80) {
    const last = state.draftOffers?.[sc.app] || 0
    if (now - last > 2 * 3600_000) {
      state.draftOffers = state.draftOffers || {}
      state.draftOffers[sc.app] = now; dirty = true
      enqueue({
        type: 'screen', source: 'screenCopilot', salience: 0.55,
        subject: `composing a long reply in ${sc.app}`,
        text: `He's writing a longer message in ${sc.app}${sc.contact ? ` to ${sc.contact}` : ''} (~${sc.focusedText.trim().length} chars). If it seems laboured, offer once: want me to tighten it or suggest a cleaner version? Otherwise stay quiet.`,
        evidence: 'screen_context focusedText (chat)',
      })
    }
  }

  // ── 2. Binge check → one GENTLE nudge a day, only when it's actually a lot (3+ sessions or 2.5h+).
  // The candidate hands the reasoner the numbers + anything he's committed to; the value bar demands
  // the final message carry a concrete offer, and theme fatigue stops any repeat.
  if (now - (state.lastBinge || 0) > 24 * 3600_000) {
    const w = todayWatch()
    const totalMin = Math.round(w.reduce((s, x) => s + (x.minutes || 0), 0))
    if (w.length >= 3 || totalMin >= 150) {
      state.lastBinge = now; dirty = true
      const platforms = [...new Set(w.map(x => x.platform).filter(Boolean))].join(', ')
      enqueue({
        type: 'habit', source: 'screenCopilot', salience: 0.5,
        subject: 'long watch day',
        text: `He's watched ${w.length} sessions (~${totalMin} min) today${platforms ? ` on ${platforms}` : ''}. If he has an open commitment, a task on the plate, or it's late, gently surface ONE of those with an offer (queue it, set a reminder, wrap-up nudge). If nothing's pending, stay quiet — watching a lot isn't a crime.`,
        evidence: `watch_history: ${w.length} sessions / ${totalMin} min today`,
      })
    }
  }

  if (dirty) saveState(state)
}
