import dotenv from 'dotenv'
dotenv.config()

import { agentLoop } from './src/agent/agentLoop.js'

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN
let offset = 0

async function getUpdates() {
  const res = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?offset=${offset}&timeout=10`
  )
  const data = await res.json()
  return data.result || []
}

async function sendMessage(chatId, text) {
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
  })
}

async function handleMessage(msg) {
  const text = msg.text
  const chatId = msg.chat.id
  const userId = String(msg.from?.id || chatId)

  if (!text) return

  try {
    const response = await agentLoop(text, userId)
    await sendMessage(chatId, response)
  } catch (err) {
    console.error('[junior] agentLoop error:', err)
    await sendMessage(chatId, `❌ Junior crashed: ${err.message}`)
  }
}

async function startBot() {
  console.log('Junior is running')
  while (true) {
    try {
      const updates = await getUpdates()
      for (const update of updates) {
        offset = update.update_id + 1
        if (update.message) await handleMessage(update.message)
      }
    } catch (err) {
      console.error('[junior] poll error, retrying in 5s:', err.message)
      await new Promise(r => setTimeout(r, 5000))
    }
  }
}

startBot()
