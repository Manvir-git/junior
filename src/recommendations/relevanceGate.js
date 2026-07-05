import { lastEntry, ignoreRate, lastProactiveTs, GLOBAL_SPACING_MS } from '../memory/interactionLedger.js'
import { callLLM } from '../agent/callLLM.js'
import { isFresh, FRESHNESS } from '../state/currentState.js'
import { MODELS } from '../constants.js'

// Round continuous values so trivial drift doesn't look like a state change
function stable(fp) {
  if (!fp || typeof fp !== 'object') return fp
  const out = { ...fp }
  if (typeof out.gapDays  === 'number') out.gapDays  = Math.floor(out.gapDays)
  if (typeof out.value    === 'number') out.value    = Math.round(out.value)
  if (typeof out.temp_C   === 'number') out.temp_C   = Math.round(out.temp_C)
  if (typeof out.sessionMin === 'number') out.sessionMin = Math.round(out.sessionMin / 5) * 5
  return out
}

export async function shouldFire({ topicKey, triggerType, stateFingerprint, contextNow, sourceSections = [], confidenceLevel }) {
  // GATE 1 (code): global spacing — any proactive in last 30 min?
  const lastPro = lastProactiveTs()
  if (lastPro && (Date.now() - new Date(lastPro).getTime()) < GLOBAL_SPACING_MS) {
    return { fire: false, reason: 'spacing' }
  }

  // GATE 2 (code): quiet hours / context
  const hour = contextNow?.hour ?? new Date().getHours()
  if (hour < 8 || hour >= 23) return { fire: false, reason: 'quiet' }
  if (contextNow?.inCall)       return { fire: false, reason: 'in_call' }
  if (contextNow?.doNotDisturb) return { fire: false, reason: 'dnd' }

  // GATE 2.5 (code): stale source data — decision depends on data that's too old to trust
  for (const section of sourceSections) {
    const limit = FRESHNESS[section] ?? 15 * 60 * 1000
    if (!isFresh(section, limit)) {
      return { fire: false, reason: `stale_source:${section}` }
    }
  }

  // When activity data is stale, inCall state is unknown — tag fire results to prefer
  // notification channel over voice so we don't interrupt an undetected call
  const activityStale = !contextNow?.activityFresh

  const maybeNotif  = activityStale ? { preferChannel: 'notification' } : {}
  // Hedge-confidence triggers prefer softer delivery channel (notification over voice)
  const hedgeNotif  = (confidenceLevel === 'hedge') ? { preferChannel: 'notification' } : {}
  const channelHint = { ...maybeNotif, ...hedgeNotif }

  // GATE 3 (code): never told before?
  const last = lastEntry(topicKey)
  if (!last) return { fire: true, reason: 'first_time', ...channelHint }

  // GATE 4 (code): resolution check via timestamp/status comparison only
  const cur  = stateFingerprint
  const prev = last.stateFingerprint
  if (triggerType === 'contact_gap' && prev?.lastContactTs && cur?.lastContactTs) {
    if (new Date(cur.lastContactTs).getTime() > new Date(prev.lastContactTs).getTime()) {
      return { fire: false, reason: 'resolved', suppressForever: true }
    }
  }
  if (triggerType === 'commitment' && cur?.status === 'closed') {
    return { fire: false, reason: 'resolved', suppressForever: true }
  }

  // GATE 5 (code): feedback learning — if user ignores this type >60% of the time, defer to morning brief
  const rate = ignoreRate(triggerType)
  if (rate > 0.6) {
    return { fire: false, reason: 'user_ignores_type', routeTo: 'morning_brief' }
  }

  // GATE 6 (code): exact same state after rounding?
  if (JSON.stringify(stable(cur)) === JSON.stringify(stable(prev))) {
    return { fire: false, reason: 'unchanged' }
  }

  // GATE 7 (model): only reached when state genuinely changed
  const escalation = await judgeEscalation(topicKey, prev, cur)
  if (escalation.fire) return { ...escalation, ...channelHint }
  return escalation
}

async function judgeEscalation(topicKey, lastFingerprint, currentFingerprint) {
  const prompt = `You compare two states of a reminder topic and classify the change.
Topic: ${topicKey}
When last mentioned: ${JSON.stringify(lastFingerprint)}
Now: ${JSON.stringify(currentFingerprint)}

Reply with EXACTLY one letter:
A = the situation became MORE urgent or important
B = the situation is roughly the same
C = the situation resolved itself or became less relevant

Letter:`

  async function ask(messages) {
    try {
      let r = await callLLM(messages, null, MODELS.GEMMA, 0)
      if (typeof r !== 'string') r = r?.content ?? ''
      return r.trim().toUpperCase()
    } catch {
      return ''
    }
  }

  let response = await ask([{ role: 'user', content: prompt }])

  if (!['A', 'B', 'C'].includes(response[0])) {
    // One retry with the violation named
    response = await ask([
      { role: 'user', content: prompt },
      { role: 'assistant', content: response },
      { role: 'user', content: 'Your last answer was invalid. Reply with only the letter A, B, or C.' },
    ])
  }

  // Still invalid → safe default: don't fire
  if (!['A', 'B', 'C'].includes(response[0])) {
    return { fire: false, reason: 'llm_invalid' }
  }

  if (response[0] === 'A') return { fire: true,  reason: 'escalation' }
  if (response[0] === 'C') return { fire: false, reason: 'resolved' }
  return { fire: false, reason: 'unchanged' }
}
