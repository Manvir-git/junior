// Conversation learner — after EVERY exchange, Junior asks itself the question Manvir framed:
// "do I have the data he just gave me? If not, save it." Not regex — the model reads the
// message against what's already known and extracts anything durable. Runs ASYNC after the
// reply (never adds latency), on statements (deterministic commands carry their signals
// through the music/behavior pipelines instead).
//
// Everything also lands in semantic memory raw, so even when extraction judges "nothing
// durable", the utterance itself remains findable later.

import { OLLAMA_URL, MODELS } from '../constants.js'

const EXTRACT_PROMPT = (message, knownGist) => `You maintain a personal memory for the user's assistant.

USER JUST SAID: "${message}"

ALREADY KNOWN (gist): ${knownGist}

Does the message contain DURABLE personal information not already known — facts (birthday, names, places, dates), preferences (likes/dislikes), relationships, corrections to known data, plans/commitments? Commands ("play X") and small talk contain nothing durable.

Reply ONLY with JSON, no prose:
{"facts":[{"category":"personal|people|preferences|relationships|schedule|goals","key":"snake_case_key","value":"the fact, concise, CLEAN VALUE ONLY (no meta-notes)"}]}
or {"facts":[]}`

export async function learnFromMessage(message, { source = 'user' } = {}) {
  const msg = String(message ?? '').trim()
  if (msg.length < 12) return
  // Deterministic control commands don't need the extractor (their signals flow elsewhere)
  if (/^(play|pause|stop|next|skip|previous|resume|volume|mute|shuffle|laga|chala|baja|suna)\b/i.test(msg)) {
    return
  }

  // Questions/commands are NOT facts about him — remembering "He said: fetch my birthday" made the
  // recall for "birthday" return the QUESTION instead of the answer (audit #17, empirically broken).
  const isQueryShaped = /^(what|what's|whats|who|when|where|why|how|is|are|do|does|did|can|could|will|would|should|tell me|show me|fetch|get|find|check|kya|kaun|kab|kahan|kyun|kaise|kitna|ki )\b/i.test(msg)
    || /\?\s*$/.test(msg)

  // 1) Raw utterance → semantic memory (always findable later, whatever extraction decides)
  try {
    if (!isQueryShaped) {
      const { remember } = await import('./semanticMemory.js')
      await remember(`He said: ${msg}`, { kind: 'utterance' })
    }
  } catch (e) { console.warn('[learner] semantic remember failed:', e.message) }

  // 2) Model decides what's durable vs already known
  try {
    // Read the known-facts gist straight from disk — importing agent/memory.js from inside
    // the API process hit a module cycle ("getMemoryIndex is not a function").
    const fsMod = await import('fs')
    const osMod = await import('os')
    let gist = ''
    try {
      const dir = `${osMod.homedir()}/.junior/memory/facts`
      const parts = []
      for (const f of fsMod.readdirSync(dir).filter(x => x.endsWith('.json') && x !== 'index.json')) {
        try {
          const obj = JSON.parse(fsMod.readFileSync(`${dir}/${f}`, 'utf8'))
          const kv = Object.entries(obj).slice(0, 30).map(([k, v]) =>
            `${k}=${String(typeof v === 'object' && v ? (v.value ?? v.displayName ?? '') : v).slice(0, 60)}`)
          parts.push(`${f.replace('.json', '')}: ${kv.join('; ')}`)
        } catch {}
      }
      gist = parts.join('\n').slice(0, 1800)
    } catch {}
    const r = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        model: MODELS.FAST ?? MODELS.DEFAULT,
        messages: [{ role: 'user', content: EXTRACT_PROMPT(msg, gist || '(nothing yet)') }],
        stream: false,
        options: { temperature: 0.1, num_predict: 300 },
      }),
      signal: AbortSignal.timeout(30000),
    })
    const j = await r.json()
    const text = j?.message?.content ?? ''
    const m = text.match(/\{[\s\S]*\}/)
    if (!m) return
    const out = JSON.parse(m[0])
    if (!Array.isArray(out.facts) || !out.facts.length) return

    const { writeFact, validateFact } = await import('./factMemory.js')
    const { remember } = await import('./semanticMemory.js')
    for (const f of out.facts.slice(0, 4)) {
      if (!f.category || !f.key || !f.value) continue
      if (!validateFact(f.key, f.value)) continue          // command artifacts/episodic logs never become facts
      const cat = String(f.category).toLowerCase()
      if (!['personal', 'people', 'preferences', 'relationships', 'schedule', 'goals'].includes(cat)) continue
      // 'extracted', not 'user' — a gemma guess must never carry (or bypass) user-level trust.
      writeFact(cat, String(f.key).slice(0, 40), String(f.value).slice(0, 200), { source: 'extracted', confidence: 0.9 })
      try { await remember(`${cat}.${f.key}: ${f.value}`, { kind: 'fact', source: 'learner' }) } catch {}
      console.log(`[learner] saved ${cat}.${f.key} = "${String(f.value).slice(0, 60)}"`)
    }
  } catch (e) { console.warn('[learner] extraction failed:', e.message) }
}
