import { onMessage, injectDraft } from './whatsappClient.js'

// ── State ─────────────────────────────────────────────────────────────────────
let assistMode  = false
let activeChat  = null
let lastMessages = []

export function enableAssist(chatId) {
  assistMode = true
  activeChat = chatId
  lastMessages = []
  console.log('[assist] enabled for', chatId)
}

export function disableAssist() {
  assistMode = false
  activeChat = null
  lastMessages = []
  console.log('[assist] disabled')
}

export function getAssistState() {
  return { assistMode, activeChat, messageCount: lastMessages.length }
}

// ── Incoming message handler ──────────────────────────────────────────────────
onMessage(async (message) => {
  if (!assistMode) return
  if (message.from !== activeChat) return

  lastMessages.push({
    from: message._data?.notifyName || 'them',
    text: message.body,
    time: new Date().toISOString(),
  })
  if (lastMessages.length > 10) lastMessages.shift()

  const intent = detectIntent(message.body)
  console.log(`[assist] intent: ${intent.type} — "${message.body.slice(0, 40)}"`)

  if (intent.type === 'product_search') {
    await handleProductSearch(intent.query, message)
  } else if (intent.type === 'needs_reply') {
    await handleDraftReply(message, intent.subtype)
  }
})

// ── Intent detection ──────────────────────────────────────────────────────────
function detectIntent(text) {
  if (/new iphone|iphone \d+|samsung|laptop|phone|buy|price|cost|cheap|deal/i.test(text))
    return { type: 'product_search', query: text }

  if (/\?/.test(text) || /kya|what|when|where|how|why|kithe|kado|kadon/i.test(text))
    return { type: 'needs_reply', subtype: 'question' }

  if (/feel|upset|sad|happy|excited|anxious|stress|worried/i.test(text))
    return { type: 'needs_reply', subtype: 'emotional' }

  return { type: 'observe' }
}

// ── Handlers ──────────────────────────────────────────────────────────────────
async function handleProductSearch(query, message) {
  console.log('[assist] product search:', query)
  await injectDraft(message.from, `Let me check the best deals for you...`)
}

async function handleDraftReply(message, subtype) {
  const context = lastMessages.map(m => `${m.from}: ${m.text}`).join('\n')
  console.log(`[assist] drafting ${subtype} reply for:`, message.from)
  // TODO: call Ollama with context → inject draft via injectDraft()
}
