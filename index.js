import dotenv from 'dotenv'
dotenv.config()

import fs from 'fs'
import path from 'path'
import { agentLoop } from './src/agent/agentLoop.js'
import { loadState, saveState } from './src/agent/state.js'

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

async function downloadTelegramFile(fileId) {
  const infoRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${fileId}`)
  const info = await infoRes.json()
  const filePath = info.result?.file_path
  if (!filePath) throw new Error('Could not get file path from Telegram')
  const fileRes = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`)
  const buffer = Buffer.from(await fileRes.arrayBuffer())
  return { buffer, filePath }
}

async function handleMessage(msg) {
  const text = msg.text
  const chatId = msg.chat.id
  const userId = String(msg.from?.id || chatId)

  // handle file/document attachment
  if (msg.document || msg.photo) {
    try {
      let fileId, fileName
      if (msg.document) {
        fileId = msg.document.file_id
        fileName = msg.document.file_name || `file_${Date.now()}`
      } else {
        // photo: pick highest resolution (last in array)
        const photo = msg.photo[msg.photo.length - 1]
        fileId = photo.file_id
        fileName = `photo_${Date.now()}.jpg`
      }

      const { buffer, filePath } = await downloadTelegramFile(fileId)
      const ext = path.extname(filePath) || path.extname(fileName) || ''
      const savePath = `/tmp/junior_${Date.now()}${ext}`
      fs.writeFileSync(savePath, buffer)

      const state = loadState()
      if (!state.pendingAttachments) state.pendingAttachments = {}
      state.pendingAttachments[userId] = savePath
      saveState(state)

      await sendMessage(chatId, `Got your file *${fileName}* — it'll be attached to your next email.`)
    } catch (err) {
      console.error('[junior] file download error:', err)
      await sendMessage(chatId, `❌ Couldn't save your file: ${err.message}`)
    }
    return
  }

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
