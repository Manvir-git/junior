import dotenv from 'dotenv'
dotenv.config()

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN
const CHAT_ID = process.env.TELEGRAM_CHAT_ID

async function sendTelegramMessage(text, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: CHAT_ID,
          text: text,
          parse_mode: 'HTML',
        }),
      })
      const data = await res.json()
      if (!data.ok) console.error('Telegram error:', data.description)
      return
    } catch (err) {
      console.error(`Telegram attempt ${i + 1} failed:`, err.message)
      if (i < retries - 1) await new Promise(r => setTimeout(r, 3000))
    }
  }
}

async function sendTelegramDocument(buffer, filename) {
  const formData = new FormData()
  formData.append('chat_id', CHAT_ID)
  formData.append('document', new Blob([buffer], { type: 'application/pdf' }), filename)
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, {
    method: 'POST',
    body: formData,
  })
}

async function buildAndSendSummary(emails) {
  const PRIORITY = ['Recruiter', 'Bank', 'College', 'Orders', 'Promotions', 'Personal', 'Uncategorized']

  const CATEGORY_LABEL = {
    Recruiter: 'Recruiter',
    Bank: 'Bank',
    College: 'College',
    Orders: 'Orders',
    Promotions: 'Promotions',
    Personal: 'Personal',
    Uncategorized: 'Other',
  }

  const IMPORTANCE_LABEL = {
    urgent: '[ URGENT ]',
    important: '[ Important ]',
    low: '',
  }

  const SKIP_VALUES = ['none', 'not specified', 'not mentioned', '', 'null', 'n/a', 'click here']

  const categories = {}
  for (const email of emails) {
    const cat = email.category || 'Uncategorized'
    if (!categories[cat]) categories[cat] = []
    categories[cat].push(email)
  }

  const date = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
  let message = `<b>Jarvis — Email Digest</b>\n<i>${date}</i>\n`
  message += `━━━━━━━━━━━━━━━━━━━\n\n`

  for (const cat of PRIORITY) {
    if (!categories[cat]) continue

    message += `<b>${CATEGORY_LABEL[cat].toUpperCase()}</b>\n\n`

    for (const mail of categories[cat]) {
      const importance = IMPORTANCE_LABEL[mail.importance] || ''
      const summary = SKIP_VALUES.includes((mail.summary || '').toLowerCase()) ? mail.subject : mail.summary

      if (importance) message += `<b>${importance}</b>\n`
      message += `<b>${mail.subject}</b>\n`
      message += `<i>From: ${mail.sender.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</i>\n`
      message += `${summary}\n`

      if (mail.action && !SKIP_VALUES.includes(mail.action.toLowerCase()))
        message += `Action — ${mail.action}\n`
      if (mail.deadline && !SKIP_VALUES.includes(mail.deadline.toLowerCase()))
        message += `Deadline — ${mail.deadline}\n`
      if (mail.link && !SKIP_VALUES.includes(mail.link.toLowerCase()))
        message += `Link — ${mail.link}\n`

      message += `\n`
    }

    message += `━━━━━━━━━━━━━━━━\n\n`
  }

  await sendTelegramMessage(message)
}

async function sendAttachmentSlices(emails) {
  for (const email of emails) {
    if (!email.attachmentBuffers || email.attachmentBuffers.length === 0) continue
    for (const att of email.attachmentBuffers) {
      await sendTelegramDocument(att.buffer, att.filename)
    }
  }
}

export { sendTelegramMessage, buildAndSendSummary, sendAttachmentSlices }