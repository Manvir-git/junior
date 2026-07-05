// research.js — one shared "actually look it up and explain it" helper.
// Used by the agent's honesty guard (do-it-now instead of a hollow promise) AND by the anticipatory
// auto-explorer (prefetch what Manvir is researching). Web search → synthesize a real teacher-style
// answer. Returns a string, or null if nothing usable came back.

import { callLLM } from './callLLM.js'
import { MODEL_MAP } from './router.js'

export async function runResearchNow(query) {
  try {
    const { webSearch } = await import('../tools/webSearch.js')
    const results = await webSearch(query)
    if (!results?.length) return null
    const ctx = results.slice(0, 8).map((r, i) => `${i + 1}. ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n')
    const answer = await callLLM([
      { role: 'system', content: 'You are Junior, explaining things to Manvir like a sharp, warm teacher. Using ONLY the live web results below, give the direct answer first, then the WHY and the context that matters, in plain conversational language. Use real names, numbers, dates from the results. Never invent facts.' },
      { role: 'user', content: `Question: ${query}\n\nLive web results:\n${ctx}` },
    ], null, MODEL_MAP.normal, 0.4)
    const text = typeof answer === 'string' ? answer : (answer?.content || '')
    return text?.trim() ? text.trim() : null
  } catch (e) { console.error('[research] runResearchNow error:', e.message); return null }
}
