const VALID_TIERS = ['normal', 'thinking', 'complex']

const MODEL_MAP = {
  normal: 'llama3.2:3b',
  thinking: 'llama3.1:8b',
  complex: 'groq',
}

const COMPLEX_KEYWORDS = [
  'analyze', 'analyse', 'pattern', 'trend', 'compare', 'comparison',
  'investigate', 'cross-reference', 'suspicious', 'anomaly', 'anomalies',
  'what should i', 'should i', 'advise', 'recommend', 'across multiple',
  'over the past', 'over the last', 'this month vs', 'this week vs',
  // memory delete ops need multi-step load→delete, require Groq
  'forget', 'remove from memory', 'delete from memory', 'remove it from memory',
  // email reply needs fetch→reply two steps
  'reply to', 'reply back', 'respond to',
]

async function classifyMessage(userMessage) {
  const t0 = Date.now()
  const preview = userMessage.slice(0, 40)
  const lower = userMessage.toLowerCase()

  if (userMessage.length < 15) {
    console.log(`[router] "${preview}" → normal (${Date.now() - t0}ms)`)
    return 'normal'
  }

  if (COMPLEX_KEYWORDS.some(kw => lower.includes(kw))) {
    console.log(`[router] "${preview}" → complex (keyword match, ${Date.now() - t0}ms)`)
    return 'complex'
  }

  const messages = [
    {
      role: 'system',
      content: 'You are a message classifier. Reply with exactly one word.',
    },
    {
      role: 'user',
      content: `Classify this message into exactly one tier:

- normal: ONLY greetings and simple confirmations. Examples: "hey", "hi", "yes", "no", "ok", "thanks", "send it", "go ahead", "confirm"

- thinking: A single action or lookup — fetch emails, set a reminder, read a file, search, summarize today's emails, compose a message, look up memory

- complex: Requires reasoning across multiple sources or steps. Examples: "analyze patterns across my emails", "compare X and Y", "what should I do about...", "find trends in...", "cross-reference...", "investigate whether..."

When in doubt between thinking and complex, pick complex.
When in doubt between normal and thinking, pick thinking.

Message: "${userMessage}"

Reply with exactly one word: normal, thinking, or complex`,
    },
  ]

  try {
    const res = await fetch('http://localhost:11434/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'llama3.1:8b', messages, stream: false }),
    })
    if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
    const data = await res.json()
    const tier = data.message.content.trim().toLowerCase()
    const result = VALID_TIERS.includes(tier) ? tier : 'thinking'
    console.log(`[router] "${preview}" → ${result} (${Date.now() - t0}ms)`)
    return result
  } catch (err) {
    console.warn('[router] classification failed, defaulting to thinking:', err.message)
    return 'thinking'
  }
}

export { classifyMessage, MODEL_MAP }
