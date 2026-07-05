import fs from 'fs'
import path from 'path'
import dotenv from 'dotenv'
dotenv.config()

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN

async function downloadTelegramFile(fileId) {
  const infoRes = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${fileId}`)
  const info = await infoRes.json()
  const filePath = info.result?.file_path
  if (!filePath) throw new Error('Could not get file path from Telegram')
  const fileRes = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`)
  const buffer = Buffer.from(await fileRes.arrayBuffer())
  return { buffer, filePath }
}

async function sendFileTelegram({ filePath, chatId }) {
  if (!BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN not set')
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`)

  const fileBuffer = fs.readFileSync(filePath)
  const fileName = path.basename(filePath)

  const formData = new FormData()
  formData.append('chat_id', String(chatId))
  formData.append('document', new Blob([fileBuffer]), fileName)

  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, {
    method: 'POST',
    body: formData,
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(`Telegram API error: ${err.description || res.status}`)
  }
  return `📎 Sent *${fileName}* to your Telegram.`
}

export { downloadTelegramFile, sendFileTelegram }
