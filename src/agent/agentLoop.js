import { loadState, saveState } from './state.js'
import { getMemoryIndex, extractAndSaveMemory } from './memory.js'
import { buildSystemPrompt } from './systemPrompt.js'
import { callLLM } from './callLLM.js'
import { executeTool } from './executeTool.js'
import { tools } from '../tools/index.js'
import { classifyMessage, MODEL_MAP } from './router.js'
import { sendEmail } from '../tools/email.js'

async function agentLoop(userMessage, userId) {
  const t0 = Date.now()
  console.log(`\n[agent] ── new message: "${userMessage}"`)

  // Step 1
  const state = loadState()
  console.log(`[agent] loadState: ${Date.now() - t0}ms | history: ${state.conversation.length} messages`)

  // Step 2 — classify message to pick model
  const tier = await classifyMessage(userMessage)
  const model = MODEL_MAP[tier]
  console.log(`[agent] tier: ${tier} | model: ${model}`)

  // Step 3 — extract and save memory ops from user message (blocking)
  const t3 = Date.now()
  const actionsThisTurn = await extractAndSaveMemory(userMessage)
  console.log(`[agent] memory extraction: ${Date.now() - t3}ms | ops: ${actionsThisTurn.length}`)

  // Step 4 — load memory index (skipped for normal tier — greetings don't need it)
  const HISTORY_LIMIT = { normal: 0, thinking: 6, complex: 14 }
  const historyLimit = HISTORY_LIMIT[tier] ?? 6
  const memoryIndex = tier !== 'normal' ? await getMemoryIndex() : ''
  const memoryContext = null

  // Step 5 — build system prompt with actions taken
  const systemPrompt = buildSystemPrompt(memoryContext, memoryIndex, actionsThisTurn, tier)
  const systemMessage = { role: 'system', content: systemPrompt }
  console.log(`[agent] system prompt length: ${systemPrompt.length} chars`)

  // Step 6 — build messages with tiered history
  const trimmedHistory = state.conversation.slice(-historyLimit)
  const messages = [
    systemMessage,
    ...trimmedHistory,
    { role: 'user', content: userMessage },
  ]
  console.log(`[agent] total messages: ${messages.length} (history: ${trimmedHistory.length}/${historyLimit})`)

  // Step 7 — confirmation intercept for pending email
  const MAX_ITERATIONS = 10
  let iterations = 0
  let finalResponse = null
  let lastCallWasError = false
  const calledTools = new Set()

  const pendingEmail = state.pendingEmails?.[userId] ?? null
  const pendingAttachmentList = state.pendingAttachmentList?.[userId] ?? null
  const confirmations = ['yes', 'send', 'send it', 'go ahead', 'confirm', 'ok send']
  const msgNorm = userMessage.trim().toLowerCase()
  const isConfirmation = confirmations.some(c => msgNorm === c || msgNorm.startsWith(c))

  // intercept file selection (user replies with a number after findFile)
  if (pendingAttachmentList) {
    const num = parseInt(userMessage.trim(), 10)
    if (!isNaN(num) && num >= 1 && num <= pendingAttachmentList.length) {
      const chosen = pendingAttachmentList[num - 1]
      if (!state.pendingAttachments) state.pendingAttachments = {}
      state.pendingAttachments[userId] = chosen
      delete state.pendingAttachmentList[userId]
      saveState(state)
      return `Got it — I'll attach \`${chosen.split('/').pop()}\` to your next email.`
    }
  }

  if (pendingEmail && isConfirmation) {
    console.log('[agent] confirmation intercepted — sending pending email')
    try {
      await sendEmail({
        to: pendingEmail.to,
        subject: pendingEmail.subject,
        body: pendingEmail.body,
        threadId: pendingEmail.threadId || null,
        attachmentPath: pendingEmail.attachmentPath || null,
      })
      finalResponse = '✅ Email sent to ' + pendingEmail.to
    } catch (err) {
      finalResponse = `❌ Failed to send email: ${err.message}`
    }
    if (!state.pendingEmails) state.pendingEmails = {}
    delete state.pendingEmails[userId]
    iterations = MAX_ITERATIONS
  }

  while (iterations < MAX_ITERATIONS) {
    const tLLM = Date.now()
    console.log(`[agent] calling LLM (iteration ${iterations})...`)
    let response
    try {
      const activeTools = model === 'llama3.2:3b' ? [] : (lastCallWasError ? [] : tools)
      response = await callLLM(messages, activeTools, model)
      lastCallWasError = false
    } catch (err) {
      console.error('[agent] callLLM error:', err.message)
      finalResponse = 'Sorry, I ran into an error reaching the model. Please try again.'
      break
    }
    console.log(`[agent] LLM responded in ${Date.now() - tLLM}ms`)
    console.log(`[agent] content preview: "${(response.content || '').slice(0, 80)}"`)
    console.log(`[agent] tool_calls: ${response.tool_calls?.length ?? 0}`)

    if (!response.tool_calls || response.tool_calls.length === 0) {
      const content = (response.content || '').trim()
      const looksLikeToolCall = content.startsWith('{') && content.includes('"name"')
      if (looksLikeToolCall) {
        try {
          const parsed = JSON.parse(content)
          if (parsed.name && typeof parsed.name === 'string') {
            console.log(`[agent] rescued text-as-JSON tool call: ${parsed.name}`)
            const syntheticCall = {
              id: `rescued_${Date.now()}`,
              function: { name: parsed.name, arguments: JSON.stringify(parsed.parameters || parsed.arguments || {}) },
            }
            response.tool_calls = [syntheticCall]
          }
        } catch (_) {
          // not valid JSON — fall through to treat as plain text
        }
      }
      if (!response.tool_calls || response.tool_calls.length === 0) {
        finalResponse = content
        break
      }
    }

    // deduplicate tool calls — same name + args = skip duplicate
    const seen = new Set()
    const uniqueToolCalls = response.tool_calls.filter(tc => {
      const sig = tc.function.name + tc.function.arguments
      if (seen.has(sig)) return false
      seen.add(sig)
      return true
    })

    messages.push({
      role: 'assistant',
      content: response.content || null,
      tool_calls: uniqueToolCalls,
    })

    const toolResults = []
    for (const toolCall of uniqueToolCalls) {
      const name = toolCall.function?.name || toolCall.name
      const callSig = `${name}:${JSON.stringify(toolCall.function.arguments)}`
      const tTool = Date.now()
      console.log(`[agent] executing tool: ${name} | args: ${JSON.stringify(toolCall.function.arguments).slice(0, 120)}`)
      let toolResult
      if (calledTools.has(callSig)) {
        toolResult = 'Already completed this action. Stop calling tools and respond to the user.'
        lastCallWasError = true
      } else {
        calledTools.add(callSig)
        try {
          toolResult = await executeTool(toolCall)
        } catch (err) {
          finalResponse = `Sorry, the ${name} tool failed: ${err.message}`
          lastCallWasError = true
          iterations = MAX_ITERATIONS
          break
        }
      }
      console.log(`[agent] tool ${name} done in ${Date.now() - tTool}ms`)
      console.log(`[agent] tool result preview: "${String(toolResult).slice(0, 200)}"`)

      toolResults.push(toolResult)
      const truncated = String(toolResult).slice(0, 3000)
      messages.push({ role: 'tool', tool_call_id: toolCall.id, content: truncated })
    }

    // capture findFile result → save as pendingAttachmentList
    for (const tc of uniqueToolCalls) {
      if ((tc.function?.name || tc.name) === 'findFile') {
        const r = toolResults[uniqueToolCalls.indexOf(tc)]
        const paths = String(r).split('\n').filter(l => /^\d+\./.test(l)).map(l => l.replace(/^\d+\.\s*/, '').trim())
        if (paths.length) {
          if (!state.pendingAttachmentList) state.pendingAttachmentList = {}
          state.pendingAttachmentList[userId] = paths
        }
      }
    }

    const previewResult = toolResults.find(r => String(r).includes('📧 Ready to send:'))
    if (previewResult) {
      const lines = String(previewResult).split('\n')
      const to = lines.find(l => l.trim().startsWith('To:'))?.replace(/.*To:\s*/, '').trim()
      const subject = lines.find(l => l.trim().startsWith('Subject:'))?.replace(/.*Subject:\s*/, '').trim()
      const threadId = lines.find(l => l.trim().startsWith('Thread:'))?.replace(/.*Thread:\s*/, '').trim() || null
      // use pendingAttachment from file selection if not already set by LLM
      const attachmentFromState = state.pendingAttachments?.[userId] ?? null
      const attachmentPath = lines.find(l => l.trim().startsWith('Attachment:'))?.replace(/.*Attachment:\s*/, '').trim() || attachmentFromState || null
      const dashes = lines.reduce((acc, l, i) => l.trim() === '---' ? [...acc, i] : acc, [])
      const body = dashes.length >= 2 ? lines.slice(dashes[0]+1, dashes[1]).join('\n').trim() : ''
      if (!state.pendingEmails) state.pendingEmails = {}
      state.pendingEmails[userId] = { to, subject, body, threadId, attachmentPath }
      // clear pending attachment once consumed
      if (attachmentFromState && state.pendingAttachments) delete state.pendingAttachments[userId]
      console.log('[agent] pending email saved for', userId, ':', to, '| attachment:', attachmentPath)
      finalResponse = String(previewResult)
      iterations = MAX_ITERATIONS
      break
    }

    iterations++
  }

  if (!finalResponse) {
    finalResponse = "I wasn't able to complete that. Please try again."
  }

  state.conversation.push({ role: 'user', content: userMessage })
  state.conversation.push({ role: 'assistant', content: finalResponse })
  state.conversation = state.conversation.slice(-20)
  saveState(state)

  console.log(`[agent] total time: ${Date.now() - t0}ms`)
  return finalResponse
}

export { agentLoop }
