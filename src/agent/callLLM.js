import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'
// Global in-flight counter — lets background tasks back off when the LLM is busy
let _ollamaInFlight = 0
export function ollamaInFlight() { return _ollamaInFlight }
// NOTE: we intentionally do NOT pass num_ctx. For gemma-4B the KV cache is tiny (weights dominate),
// so capping context saves only ~100MB — and mixing num_ctx across the ~25 direct Ollama callers
// makes Ollama reload the model on every mismatch (RSS thrash). Consistency > the 100MB.

function stripThinking(content) {
  if (!content) return content
  if (content.includes('</think>')) return content.split('</think>').pop().trim()
  return content.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
}

function sanitiseMessages(messages) {
  return messages.map(m => {
    let content = m.content
    if (typeof content !== 'string') {
      if (content == null) {
        content = ''
      } else if (Array.isArray(content)) {
        content = content.map(c => (typeof c === 'string' ? c : (c?.text ?? JSON.stringify(c)))).join('\n')
      } else {
        content = JSON.stringify(content)
      }
    }
    return {
      ...m,
      content: content
        .replace(/\x00/g, '')
        .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        .slice(0, 32000),
    }
  })
}

// keepAlive '10m' (was -1=forever) so an idle local model unloads and frees ~5.5GB RAM
// instead of sitting resident permanently. ~1-2s reload cost on the next call is fine.
async function callOllamaModel(model, messages, tools = null, temperature = 0, keepAlive = '10m', maxTokens = null, think = undefined) {
  const clean = sanitiseMessages(messages)
  const options = { temperature }
  if (maxTokens) options.num_predict = maxTokens   // hard cap for classifier-shaped calls
  const body = { model, messages: clean, stream: false, keep_alive: keepAlive, options }
  // think:false disables the model's hidden thinking channel. CRITICAL with num_predict: the E4B brain
  // otherwise spends the ENTIRE capped budget inside its thinking channel and returns EMPTY content
  // (found live 2026-07-16: toolSelector rerank silently no-op'd every turn, DM compose empty). So a
  // capped call DEFAULTS to no-thinking — a small-answer call never wants CoT. opts.think overrides.
  if (think === false || (maxTokens && think !== true)) body.think = false
  if (tools?.length > 0) body.tools = tools

  console.log(`[ollama] model: ${model} | tools: ${tools?.length ?? 0}`)

  _ollamaInFlight++
  try {
    let res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    })
    if (!res.ok && body.think !== undefined) {
      // A configured brain that predates/rejects the think param → strip it and retry once.
      const errText = await res.text().catch(() => '')
      if (/think/i.test(errText)) {
        delete body.think
        res = await fetch(OLLAMA_URL + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) })
      } else {
        throw new Error(`Ollama error: ${res.status}${errText ? ` — ${errText.slice(0, 120)}` : ''}`)
      }
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`Ollama error: ${res.status}${errText ? ` — ${errText.slice(0, 120)}` : ''}`)
    }
    const data = await res.json()
    const msg = data.message || {}
    const content = stripThinking(msg.content || '')

    console.log(`[ollama] tool_calls: ${msg.tool_calls?.length ?? 0} | content: "${content.slice(0, 120)}"`)
    // Cache forensics: prompt_eval_count = tokens NOT served from KV cache. A stable prefix
    // should make this small on repeat turns; a big number means something broke the prefix.
    if (data.prompt_eval_count != null) console.log(`[ollama] timings: prefill ${data.prompt_eval_count}tok/${Math.round((data.prompt_eval_duration || 0) / 1e6)}ms | gen ${data.eval_count}tok/${Math.round((data.eval_duration || 0) / 1e6)}ms`)

    return {
      content,
      tool_calls: msg.tool_calls,
      finish_reason: msg.tool_calls?.length ? 'tool_calls' : 'stop',
    }
  } finally {
    _ollamaInFlight = Math.max(0, _ollamaInFlight - 1)
  }
}

// Streaming variant — calls onChunk(text) for each token as it arrives.
// Returns the same shape as callOllamaModel so callers are interchangeable.
async function callOllamaStream(model, messages, tools = null, onChunk = null, temperature = 0, think = undefined) {
  const clean = sanitiseMessages(messages)
  const body = { model, messages: clean, stream: true, keep_alive: '10m', options: { temperature } }
  // think:false kills the hidden CoT channel. The stream path never supported this, so the MAIN
  // conversational call was silently generating 140–550 thinking tokens (~2.5–10s at ~55 t/s)
  // before every one-sentence answer. Callers opt out per-call; default keeps model behavior.
  if (think === false) body.think = false
  if (tools?.length > 0) body.tools = tools

  console.log(`[ollama] stream | model: ${model} | tools: ${tools?.length ?? 0}`)

  let res = await fetch(OLLAMA_URL + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  })

  if (!res.ok && body.think !== undefined) {
    // A configured brain that predates/rejects the think param → strip it and retry once.
    const errText = await res.text().catch(() => '')
    if (/think/i.test(errText)) {
      delete body.think
      res = await fetch(OLLAMA_URL + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) })
    } else {
      throw new Error(`Ollama error: ${res.status}${errText ? ` — ${errText.slice(0, 120)}` : ''}`)
    }
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Ollama error: ${res.status}${errText ? ` — ${errText.slice(0, 120)}` : ''}`)
  }

  let fullContent = ''
  let toolCalls = null
  let finalStats = null
  const decoder = new TextDecoder()

  // AUDIT FIX: NDJSON lines SPAN network chunks — decoding each chunk independently split
  // JSON mid-line, the parse threw, and the catch silently DROPPED tokens (words missing from
  // replies). Buffer across chunks; only parse complete lines; keep the tail for the next chunk.
  let buf = ''
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''            // last segment may be partial — hold it back
    for (const line of lines) {
      if (!line) continue
      try {
        const data = JSON.parse(line)
        const msg = data.message || {}
        if (msg.content) {
          fullContent += msg.content
          if (onChunk) onChunk(msg.content)
        }
        if (msg.tool_calls?.length) toolCalls = msg.tool_calls
        if (data.done) finalStats = data
      } catch (e) { console.warn(`[ollama] stream line unparseable (${line.length}b): ${e.message}`) }
    }
  }
  if (buf.trim()) {
    try {
      const data = JSON.parse(buf)
      if (data.message?.content) { fullContent += data.message.content; if (onChunk) onChunk(data.message.content) }
      if (data.done) finalStats = data
    } catch {}
  }

  // AUDIT FIX: a stream that ends WITHOUT the done marker means Ollama died/restarted mid-
  // reply — returning the partial as if complete produced half-answers presented as whole.
  if (!finalStats) throw new Error('Ollama stream ended without done marker (model died mid-reply)')

  const content = stripThinking(fullContent)
  console.log(`[ollama] stream done | tool_calls: ${toolCalls?.length ?? 0} | content: "${content.slice(0, 120)}"`)
  // Cache forensics — see callOllamaModel note.
  if (finalStats?.prompt_eval_count != null) console.log(`[ollama] timings: prefill ${finalStats.prompt_eval_count}tok/${Math.round((finalStats.prompt_eval_duration || 0) / 1e6)}ms | gen ${finalStats.eval_count}tok/${Math.round((finalStats.eval_duration || 0) / 1e6)}ms`)

  return {
    content,
    tool_calls: toolCalls,
    finish_reason: toolCalls?.length ? 'tool_calls' : 'stop',
  }
}

// Claude API — used when ANTHROPIC_API_KEY is set and claude model is requested
async function callClaudeModel(model, messages, temperature = 0.7) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

  const system = messages.find(m => m.role === 'system')?.content ?? ''
  const userMessages = messages.filter(m => m.role !== 'system')

  console.log(`[claude] model: ${model} | messages: ${userMessages.length}`)

  const res = await client.messages.create({
    model,
    max_tokens: 1024,
    temperature,
    system,
    messages: userMessages,
  })

  const content = res.content?.[0]?.text ?? ''
  console.log(`[claude] content: "${content.slice(0, 120)}"`)
  return { content, tool_calls: null, finish_reason: 'stop' }
}

// onChunk: if provided, uses streaming variant; otherwise uses standard blocking call.
// opts.maxTokens caps generation (ollama num_predict) — essential for classifier-shaped calls:
// gemma pads tiny JSON answers with hundreds of thinking tokens at ~57 t/s (a ["toolName"] rerank
// generated 362 tokens = 6+ wasted seconds per agent iteration, measured 2026-07-06).
async function callLLM(messages, tools = null, model = MODELS.GEMMA, temperature = 0, onChunk = null, opts = {}) {
  // Subscription path: run Claude through the Claude Code CLI (Max plan, no per-token API cost).
  // Used by the trading 'claude' lane. Flattens the messages to one prompt; CLI returns text only.
  if (opts.viaCLI && model.startsWith('claude-')) {
    const { claudeCLI } = await import('./claudeCLI.js')
    // ALL system messages, in order — the agent loop appends extra system blocks after the main
    // prompt (live trading data, working-memory notes); taking only the first silently dropped them.
    const system = messages.filter(m => m.role === 'system')
      .map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
      .join('\n\n')
    const convo = messages.filter(m => m.role !== 'system')
      .map(m => `${String(m.role).toUpperCase()}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`)
      .join('\n\n')
    const r = await claudeCLI((system ? system + '\n\n' : '') + convo, { model })
    return {
      content: r.ok ? r.text : `I couldn't reach Claude via your subscription (${r.error}) — answering locally instead may help; try again or check the claude CLI.`,
      tool_calls: null, finish_reason: 'stop',
    }
  }
  if (model.startsWith('claude-') && process.env.ANTHROPIC_API_KEY) {
    return callClaudeModel(model, messages, temperature)
  }
  if (onChunk) {
    return callOllamaStream(model, messages, tools, onChunk, temperature, opts.think)
  }
  return callOllamaModel(model, messages, tools, temperature, '10m', opts.maxTokens, opts.think)
}

export { callLLM, callOllamaStream }
