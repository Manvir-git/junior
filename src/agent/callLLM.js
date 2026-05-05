import dotenv from 'dotenv'
dotenv.config()

const GROQ_API_KEY = process.env.GROQ_API_KEY
const GROQ_FALLBACK = process.env.GROQ_FALLBACK === 'true'

function stripThinking(content) {
  if (!content) return content
  if (content.includes('</think>')) {
    return content.split('</think>').pop().trim()
  }
  return content.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
}

async function callOllama(messages, tools = null) {
  // qwen3 reads /no_think from the last human turn only
  const modified = messages.map((m, i) => {
    if (i === messages.length - 1 && m.role === 'user') {
      return { ...m, content: `/no_think\n${m.content}` }
    }
    return m
  })
  const body = {
    model: 'llama3.1:8b',
    messages: modified,
    stream: false,
    think: false,
  }
  if (tools && tools.length > 0) body.tools = tools

  console.log('[ollama] tools being sent:', tools?.length ?? 0)
  console.log('[ollama] first tool:', JSON.stringify(tools?.[0]?.function?.name))
  const res = await fetch('http://localhost:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
  const data = await res.json()
  const message = data.message
  console.log(`[ollama] thinking field present: ${!!data.message?.thinking}`)
  console.log(`[ollama] raw content (first 120): "${(message.content || '').slice(0, 120)}"`)
  message.content = stripThinking(message.content)
  return message
}

async function callGroq(messages, tools = null) {
  const body = {
    model: 'llama-3.3-70b-versatile',
    messages,
    temperature: 0.3,
    tool_choice: 'auto',
  }
  if (tools && tools.length > 0) body.tools = tools

  console.log('[groq] sending tools count:', tools?.length ?? 0)
  console.log('[groq] messages count:', messages.length)

  const delays = [2000, 4000, 8000]
  let lastErr

  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${GROQ_API_KEY}`,
        },
        body: JSON.stringify(body),
      })

      if (!res.ok) throw new Error(`Groq error: ${res.status}`)
      const data = await res.json()
      console.log('[groq] response finish_reason:', data.choices?.[0]?.finish_reason)
      console.log('[groq] response tool_calls:', JSON.stringify(data.choices?.[0]?.message?.tool_calls))
      return data.choices?.[0]?.message
    } catch (err) {
      lastErr = err
      if (err.message.includes('429') && attempt < 3) {
        const wait = delays[attempt]
        console.log(`[groq] 429 rate limit, retrying in ${wait / 1000}s... (attempt ${attempt + 1}/3)`)
        await new Promise(r => setTimeout(r, wait))
        continue
      }
      throw err
    }
  }

  if (lastErr.message.includes('429')) {
    console.log('[groq] all retries exhausted, falling back to llama3.1:8b')
    return callOllamaModel('llama3.1:8b', messages, tools)
  }

  throw lastErr
}

async function callOllamaModel(model, messages, tools = null) {
  const body = { model, messages, stream: false }
  if (tools && tools.length > 0) body.tools = tools

  console.log(`[ollama] model: ${model} | tools count: ${tools?.length ?? 0}`)

  const res = await fetch('http://localhost:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
  const data = await res.json()
  const msg = data.message || {}
  return {
    content: stripThinking(msg.content || ''),
    tool_calls: msg.tool_calls,
    finish_reason: msg.tool_calls?.length ? 'tool_calls' : 'stop',
  }
}

async function callLLM(messages, tools = null, model = 'groq') {
  if (model === 'groq') {
    if (GROQ_FALLBACK) return callGroq(messages, tools)
    try {
      return await callOllama(messages, tools)
    } catch (err) {
      console.warn('Ollama failed, falling back to Groq:', err.message)
      return callGroq(messages, tools)
    }
  }

  console.log(`[ollama] routing to model: ${model}`)
  return callOllamaModel(model, messages, tools)
}

export { callLLM, callOllama, callGroq }
