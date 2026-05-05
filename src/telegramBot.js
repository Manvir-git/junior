import { getConfig, setConfig } from './config.js'
import { main, searchInbox, fetchEmailData, answerEmailQuestion, sendEmail } from './gmail.js'
import { createReminder } from './reminders.js'
import { findResumes } from './files.js'
import dotenv from 'dotenv'
import { store } from './store.js'
dotenv.config()

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN
let offset = 0
const sessions = {}

// Session timeout: 30 minutes
const SESSION_TIMEOUT_MS = 30 * 60 * 1000

const INTENT_KEYWORDS = {
    reply: ['reply to', 'respond to', 'reply back', 'send reply'],
    compose: ['compose','send email', 'compose email', 'write email', 'email to', 'send a mail', 'send mail','write a mail'],
  search:   ['find mail', 'search mail', 'find email', 'search email', 'look up', 'that mail', 'that email', 'search for'],
  run:      ['check emails', 'fetch emails', 'Junior run', 'run emails'],
  useapi:   ['use api', 'switch to api', 'use groq', 'groq'],
  uselocal: ['use local', 'switch to local', 'ollama', 'local model'],
  status:   ['status', 'what model', 'last run', 'how are you'],
  remind:   ['remind', 'reminder', 'alert me', 'notify me'],
  override: ['find for', 'look for', 'employee id', 'use credential', 'use reg'],
}

function getSession(chat_id) {
  const now = Date.now()
  if (!sessions[chat_id]) {
    sessions[chat_id] = { awaitingInput: null, context: {}, lastIntent: null, lastActivity: now }
  }
  // Timeout stale sessions
  if (sessions[chat_id].awaitingInput && now - sessions[chat_id].lastActivity > SESSION_TIMEOUT_MS) {
    sessions[chat_id] = { awaitingInput: null, context: {}, lastIntent: null, lastActivity: now }
  }
  sessions[chat_id].lastActivity = now
  return sessions[chat_id]
}

function detectIntent(text) {
  const lower = text.toLowerCase()
  for (const [intent, keywords] of Object.entries(INTENT_KEYWORDS)) {
    if (keywords.some(k => lower.includes(k))) return intent
  }
  return null
}

function extractReminderParts(text) {
  const lower = text.toLowerCase()
  const atPattern = /remind\s+me\s+(?:at\s+([\d:apm\s]+)\s+to\s+(.+)|to\s+(.+?)\s+at\s+([\d:apm\s]+))/i
  const match = lower.match(atPattern)
  if (match) {
    return match[1]
      ? { time: match[1].trim(), title: match[2].trim() }
      : { title: match[3].trim(), time: match[4].trim() }
  }
  const title = text
    .replace(/remind\s+me\s+(to\s+)?/i, '')
    .replace(/\s+at\s+[\d:apm]+$/i, '')
    .trim()
  return { title: title || null, time: null }
}

function parseTime(str) {
  const lower = str.trim().toLowerCase()
  const normalized = lower
    .replace(/(\d)\s+(am|pm)/gi, '$1$2')
    .replace(/(\d)\s*:\s*(\d)/g, '$1:$2')
  const now = new Date()

  if (normalized.includes('tomorrow morning')) {
    const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0); return d
  }
  if (normalized.includes('tomorrow evening')) {
    const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(18, 0, 0, 0); return d
  }
  if (normalized.includes('tomorrow night')) {
    const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(21, 0, 0, 0); return d
  }

  const tomorrowMatch = normalized.match(
    /(?:(\d{1,2})(?::(\d{2}))?(am|pm)?\s+tomorrow|tomorrow\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?(am|pm)?)/i
  )
  if (tomorrowMatch) {
    const h = tomorrowMatch[1] || tomorrowMatch[4]
    const m = tomorrowMatch[2] || tomorrowMatch[5] || '0'
    const mer = tomorrowMatch[3] || tomorrowMatch[6]
    let hours = parseInt(h)
    const mins = parseInt(m)
    if (mer === 'pm' && hours !== 12) hours += 12
    if (mer === 'am' && hours === 12) hours = 0
    const due = new Date()
    due.setDate(due.getDate() + 1)
    due.setHours(hours, mins, 0, 0)
    return due
  }

  const match = normalized.match(/^(\d{1,2})(?::(\d{2}))?(am|pm)?$/)
  if (match) {
    let hours = parseInt(match[1])
    const mins = parseInt(match[2] || '0')
    const meridiem = match[3]
    if (meridiem === 'pm' && hours !== 12) hours += 12
    if (meridiem === 'am' && hours === 12) hours = 0
    const due = new Date()
    due.setHours(hours, mins, 0, 0)
    if (due <= now) due.setDate(due.getDate() + 1)
    return due
  }

  return null
}

function cleanKeyword(text) {
  return text
    .replace(/^search\s+/i, '')
    .replace(/^find\s+/i, '')
    .replace(/^look\s+up\s+/i, '')
    .replace(/\b(mail|email|emails|mails|for|i got|yesterday|today|that|the|a|an)\b/gi, '')
    .replace(/\bme\b/gi, process.env.USER_FULL_NAME || '')
    .replace(/\s+/g, ' ')
    .trim()
}

async function showSearchResults(chat_id, results) {
  let msg = `Found ${results.length} email(s):\n\n`
  results.forEach((r, i) => {
    const date = r.date ? new Date(r.date).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : ''
    const senderName = r.sender.replace(/<.*>/, '').trim() || r.sender
    msg += `${i + 1}. ${r.subject}\n   ${senderName}\n   ${date}\n\n`
  })
  msg += `Which one? (number, new keyword, or "cancel")`
  await sendMessage(chat_id, msg)
}

async function getUpdates() {
  const res = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?offset=${offset}&timeout=10`
  )
  const data = await res.json()
  return data.result || []
}

async function sendMessage(chat_id, text, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, text, parse_mode: 'Markdown' }),
      })
      const data = await res.json()
      if (data.ok) return
      console.error('Telegram sendMessage error:', data.description)
    } catch (err) {
      console.error(`sendMessage attempt ${i + 1} failed:`, err.message)
      if (i < retries - 1) await new Promise(r => setTimeout(r, 2000))
    }
  }
}

async function llmDetectIntent(text) {
  const prompt = `You are Jarvis, a personal AI assistant. Classify this message and extract details.

Intents:
- run: user wants to check/fetch emails
- remind: user wants to set a reminder
- status: user wants system status
- useapi: user wants to switch to Groq API model
- uselocal: user wants to switch to local Ollama model
- search: user wants to find a specific email by company/person/topic
- unknown: none of the above
- reply: user wants to reply to a specific email

Message: "${text}"

Rules for remind intent:
- title: ONLY what to be reminded about, no time information
- time: when to remind, exactly as mentioned

Rules for search intent:
- keyword: the main search term only (company name, person name, topic). Strip words like "mail", "email", "yesterday", "i got", "search for", "find", "that", "the"

Return ONLY valid JSON:
{"intent": "...", "title": "", "time": "", "keyword": ""}`

  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        response_format: { type: 'json_object' },
      }),
    })
    const data = await res.json()
    const parsed = JSON.parse(data.choices?.[0]?.message?.content || '{}')
    return parsed
  } catch {
    return { intent: 'unknown' }
  }
}

async function handleIntent(intent, msg, session) {
  const chat_id = msg.chat.id
  const text = msg.text || ''

  if (intent === 'run') {
    await sendMessage(chat_id, 'Running now...')
    setConfig({ last_run: new Date().toISOString() })
    const result = await main()
    await sendMessage(chat_id, `Done: ${result}`)

  } else if (intent === 'useapi') {
    setConfig({ model: 'api' })
    await sendMessage(chat_id, 'Switched to Groq API.')

  } else if (intent === 'uselocal') {
    setConfig({ model: 'local' })
    await sendMessage(chat_id, 'Switched to Ollama 3B.')

  } else if (intent === 'status') {
    const config = getConfig()
    const lastRun = config.last_run
      ? new Date(config.last_run).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
      : 'never'
    await sendMessage(chat_id, `Model: ${config.model}\nLast run: ${lastRun}`)

  }  else if (intent === 'reply') {
    // Check if referring to recently fetched emails
    const recent = store.lastFetchedEmails
    if (recent && recent.length > 0) {
      session.context.replyMode = true
      session.context.replyOptions = recent
      session.awaitingInput = 'reply_select'
      let msg = `Which email would you like to reply to?\n\n`
      recent.forEach((e, i) => {
        msg += `${i + 1}. ${e.subject}\n   ${e.sender.replace(/<.*>/, '').trim()}\n\n`
      })
      msg += `Or say "search" to find a different email.`
      await sendMessage(chat_id, msg)
    } else {
      // No recent emails — go to search
      session.awaitingInput = 'search_keyword'
      await sendMessage(chat_id, 'No recent emails in memory. What email would you like to search for?')
    }
  
    }else if (intent === 'search') {
    const keyword = (session.context.llmKeyword || cleanKeyword(text))
    session.context.llmKeyword = null
    if (!keyword) {
      session.awaitingInput = 'search_keyword'
      await sendMessage(chat_id, 'What would you like to search for?')
      return
    }
    await sendMessage(chat_id, `Searching for "${keyword}"...`)
    const results = await searchInbox(keyword)
    if (results.length === 0) {
      await sendMessage(chat_id, `No emails found for "${keyword}". Try a different keyword.`)
      session.awaitingInput = 'search_keyword'
      return
    }
    session.context.searchResults = results
    session.awaitingInput = 'search_confirm'
    await showSearchResults(chat_id, results)

  } else if (intent === 'compose') {
    const extractPrompt = `Extract email details from this message.

Owner identity:
- Name: ${process.env.USER_FULL_NAME}
- Email: ${process.env.USER_EMAIL_PERSONAL}
- College: Lovely Professional University, final year B.Tech CSE
- Registration: ${process.env.USER_REG_NUMBER}

Message: "${text}"

Rules:
- If "to" is "myself/me/my email" use: ${process.env.USER_EMAIL_PERSONAL}
- Use owner's real name and details in body/signature
- Generate appropriate professional subject and body
- Never use placeholders like "John Doe" or "Your Name"

Return ONLY valid JSON:
{"to": "", "subject": "", "body": ""}`

    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model: 'llama-3.1-8b-instant',
          messages: [{ role: 'user', content: extractPrompt }],
          temperature: 0.1,
          response_format: { type: 'json_object' },
        }),
      })
      const data = await res.json()
      const parsed = JSON.parse(data.choices?.[0]?.message?.content || '{}')

      if (!parsed.to || parsed.to.toLowerCase().includes('myself') || parsed.to.toLowerCase() === 'me') {
        parsed.to = process.env.USER_EMAIL_PERSONAL
      }

      session.context.composeDraft = { to: parsed.to, subject: parsed.subject, body: parsed.body, attachmentPath: null }
      session.awaitingInput = 'compose_attach'
      await sendMessage(chat_id, `Draft ready:\n\nTo: ${parsed.to}\nSubject: ${parsed.subject}\n\n${parsed.body}\n\nAttach resume? (yes / no)`)
    } catch (err) {
      await sendMessage(chat_id, `Error preparing email: ${err.message}`)
    }
  
}else if (intent === 'remind') {
    const { title, time } = extractReminderParts(text)
    if (title && time) {
      const dueDate = parseTime(time)
      if (dueDate) {
        createReminder({ title, dueDate, listName: 'Reminders' })
        await sendMessage(chat_id, `Reminder set: "${title}" at ${time}`)
      }
      else {
        session.awaitingInput = 'remind_time'
        session.context.reminderTitle = title
        await sendMessage(chat_id, `When should I remind you? (e.g. 9pm, tomorrow 10am)`)
      }
    } else if (title) {
      session.awaitingInput = 'remind_time'
      session.context.reminderTitle = title
      await sendMessage(chat_id, `When should I remind you about "${title}"?`)
    } else {
      session.awaitingInput = 'remind_title'
      await sendMessage(chat_id, 'What should I remind you about?')
    }

  } else if (intent === 'override') {
    session.awaitingInput = 'override'
    await sendMessage(chat_id, 'What credential should I search for?')

  } else {
    await handleChat(chat_id, text, session)
  }

  session.lastIntent = intent
}

async function handleContinuation(msg, session) {
  const chat_id = msg.chat.id
  const text = msg.text || ''
  const lower = text.toLowerCase().trim()

  // Global cancel
  if (['cancel', 'nevermind', 'stop', 'quit'].includes(lower)) {
    session.awaitingInput = null
    session.context = {}
    await sendMessage(chat_id, 'Cancelled.')
    return
  }

  // Remind title
  if (session.awaitingInput === 'remind_title') {
    session.context.reminderTitle = text
    session.awaitingInput = 'remind_time'
    await sendMessage(chat_id, `When should I remind you? (e.g. 9pm, tomorrow 10am)`)

  // Remind time
  } else if (session.awaitingInput === 'remind_time') {
    const dueDate = parseTime(text)
    if (dueDate) {
      createReminder({ title: session.context.reminderTitle, dueDate, listName: 'Reminders' })
      await sendMessage(chat_id, `Reminder set: "${session.context.reminderTitle}"`)
      session.context = {}
      session.awaitingInput = null
    } else {
      await sendMessage(chat_id, `Couldn't parse that time. Try: 9pm, 10:30am, tomorrow 8am`)
    }

  // Override credential
  } else if (session.awaitingInput === 'override') {
    session.context.overrideCredential = text
    session.awaitingInput = null
    await sendMessage(chat_id, `Got it. Using "${text}" for next search.`)

  // Search keyword input
  } else if (session.awaitingInput === 'search_keyword') {
    const keyword = cleanKeyword(text)
    if (!keyword) {
      await sendMessage(chat_id, 'Please provide a keyword to search for.')
      return
    }
    await sendMessage(chat_id, `Searching for "${keyword}"...`)
    const results = await searchInbox(keyword)
    if (results.length === 0) {
      await sendMessage(chat_id, `No emails found for "${keyword}". Try a different keyword or say "cancel".`)
      return
    }
    session.context.searchResults = results
    session.awaitingInput = 'search_confirm'
    await showSearchResults(chat_id, results)


    //compose mail 
    } else if (session.awaitingInput === 'compose_attach') {
    if (lower === 'yes' || lower === 'y') {
      const resumes = findResumes(5)
      if (resumes.length === 0) {
        await sendMessage(chat_id, 'No resume files found. Proceeding without attachment.')
        session.awaitingInput = 'compose_confirm'
        const d = session.context.composeDraft
        await sendMessage(chat_id, `Ready to send:\n\nTo: ${d.to}\nSubject: ${d.subject}\n\n${d.body}\n\nSend / Edit / Cancel`)
        return
      }
      session.context.resumeOptions = resumes
      session.awaitingInput = 'compose_resume'
      let msg = `Which resume?\n\n`
      resumes.forEach((r, i) => { msg += `${i + 1}. ${r.name.replace(/_/g, ' ')} (${r.date})\n` })
      await sendMessage(chat_id, msg)
    } else {
      session.awaitingInput = 'compose_confirm'
      const d = session.context.composeDraft
      await sendMessage(chat_id, `Ready to send:\n\nTo: ${d.to}\nSubject: ${d.subject}\n\n${d.body}\n\nSend / Edit / Cancel`)
    }


    } else if (session.awaitingInput === 'reply_select') {
    if (lower === 'search') {
      session.awaitingInput = 'search_keyword'
      await sendMessage(chat_id, 'What email would you like to search for?')
      return
    }
    const num = parseInt(text.trim()) - 1
    const options = session.context.replyOptions
    if (!isNaN(num) && num >= 0 && num < options.length) {
      const selected = options[num]
      session.context.replyEmail = selected
      session.awaitingInput = 'reply_compose'
      await sendMessage(chat_id, `Replying to: "${selected.subject}"\n\nWhat should I say? (or say "auto" to let me draft it)`)
    } else {
      await sendMessage(chat_id, `Please reply with a number between 1 and ${options.length}.`)
    }

  } else if (session.awaitingInput === 'reply_compose') {
    const email = session.context.replyEmail
    let instruction = text

    if (lower === 'auto') {
      instruction = `Write a professional reply to this email. Subject: ${email.subject}. Summary: ${email.summary}. Use my real name ${process.env.USER_FULL_NAME}.`
    }

    const replyPrompt = `Compose a reply email based on this instruction.

Original email:
Subject: ${email.subject}
From: ${email.sender}
Summary: ${email.summary}

Owner identity:
- Name: ${process.env.USER_FULL_NAME}
- Email: ${process.env.USER_EMAIL_PERSONAL}
- College: Lovely Professional University, final year B.Tech CSE

Instruction: "${instruction}"

Rules:
- Write only the body of the reply
- ALWAYS use "${process.env.USER_FULL_NAME}" as the name, never "Your Name" or any placeholder
- Sign off with "Best regards,\n${process.env.USER_FULL_NAME}"
- Be professional and concise

Return ONLY valid JSON:
{"subject": "Re: ${email.subject}", "body": ""}`

    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model: 'llama-3.1-8b-instant',
          messages: [{ role: 'user', content: replyPrompt }],
          temperature: 0.3,
          response_format: { type: 'json_object' },
        }),
      })
      const data = await res.json()
      const parsed = JSON.parse(data.choices?.[0]?.message?.content || '{}')

      const replyTo = email.sender.match(/<(.+)>/)?.[1] || email.sender
      session.context.composeDraft = {
        to: replyTo,
        subject: parsed.subject || `Re: ${email.subject}`,
        body: parsed.body || '',
        attachmentPath: null,
        threadId: email.thread_id,
        inReplyTo: email.gmail_id,
      }
      session.awaitingInput = 'compose_attach'
      await sendMessage(chat_id, `Draft reply:\n\nTo: ${replyTo}\nSubject: ${parsed.subject}\n\n${parsed.body}\n\nAttach resume? (yes / no)`)
    } catch (err) {
      await sendMessage(chat_id, `Error composing reply: ${err.message}`)
    }

  } else if (session.awaitingInput === 'compose_resume') {
    if (['no', 'skip', 'none', 'cancel attachment'].includes(lower)) {
      session.awaitingInput = 'compose_confirm'
      const d = session.context.composeDraft
      await sendMessage(chat_id, `Ready to send:\n\nTo: ${d.to}\nSubject: ${d.subject}\n\n${d.body}\n\nSend / Edit / Cancel`)
      return
    }
    const num = parseInt(text.trim()) - 1
    const resumes = session.context.resumeOptions
    if (!isNaN(num) && num >= 0 && num < resumes.length) {
      session.context.composeDraft.attachmentPath = resumes[num].path
      session.awaitingInput = 'compose_confirm'
      const d = session.context.composeDraft
      await sendMessage(chat_id, `Ready to send:\n\nTo: ${d.to}\nSubject: ${d.subject}\n\n${d.body}\n\nAttachment: ${resumes[num].name}\n\nSend / Edit / Cancel`)
    } else {
      await sendMessage(chat_id, `Please reply with a number between 1 and ${resumes.length}.`)
    }

  } else if (session.awaitingInput === 'compose_confirm') {
    if (['yes', 'send', 'confirm', 'ok'].includes(lower)) {
      const draft = session.context.composeDraft
      try {
        console.log('Sending email with draft:', JSON.stringify({ to: draft.to, subject: draft.subject, attachmentPath: draft.attachmentPath }))
        await sendEmail(draft)
        session.awaitingInput = null
        session.context.composeDraft = null
        session.context.resumeOptions = null
        await sendMessage(chat_id, `Email sent to ${draft.to}.${draft.attachmentPath ? ' Resume attached.' : ''}`)
      } catch (err) {
        console.error('Send failed:', err)
        await sendMessage(chat_id, `Failed to send: ${err.message}`)
      }
    } else if (['cancel', 'no'].includes(lower)) {
      session.awaitingInput = null
      session.context.composeDraft = null
      await sendMessage(chat_id, 'Cancelled.')
    } else {
      session.context.composeDraft.editInstruction = text
      session.awaitingInput = 'compose_edit'
      await sendMessage(chat_id, 'What would you like to change?')
    }

  } else if (session.awaitingInput === 'compose_edit') {
    const draft = session.context.composeDraft
    const editPrompt = `Update this email draft based on the user's instruction.

Owner identity (use these real values, never placeholders):
- Name: ${process.env.USER_FULL_NAME}
- Email: ${process.env.USER_EMAIL_PERSONAL}
- College: Lovely Professional University, final year B.Tech CSE
- Registration: ${process.env.USER_REG_NUMBER}

Current draft:
To: ${draft.to}
Subject: ${draft.subject}
Body: ${draft.body}

User instruction: "${text}"

Rules:
- Use owner's real name and details, never placeholders
- Apply the instruction and update relevant fields
- Keep unchanged fields exactly as they are

Return ONLY valid JSON:
{"to": "${draft.to}", "subject": "${draft.subject}", "body": ""}`

    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model: 'llama-3.1-8b-instant',
          messages: [{ role: 'user', content: editPrompt }],
          temperature: 0.1,
          response_format: { type: 'json_object' },
        }),
      })
      const data = await res.json()
      const updated = JSON.parse(data.choices?.[0]?.message?.content || '{}')
      session.context.composeDraft = { ...draft, ...updated }
      session.awaitingInput = 'compose_confirm'
      const d = session.context.composeDraft
      const attachLine = d.attachmentPath ? `\nAttachment: ${d.attachmentPath.split('/').pop()}` : ''
      await sendMessage(chat_id, `Updated draft:\n\nTo: ${d.to}\nSubject: ${d.subject}\n\n${d.body}${attachLine}\n\nSend / Edit / Cancel`)
    } catch (err) {
      await sendMessage(chat_id, `Error updating draft: ${err.message}`)
    }
    

  // Search confirm — pick from list or refine
  } else if (session.awaitingInput === 'search_confirm') {
    const num = parseInt(text.trim()) - 1
    const results = session.context.searchResults

    // Valid number selected
   if (!isNaN(num) && num >= 0 && num < results.length) {
      const selected = results[num]
      session.context.searchResults = null
      await sendMessage(chat_id, `Fetching "${selected.subject}"...`)
      try {
        const emailData = await fetchEmailData(selected.id)
        session.context.emailData = emailData
        session.awaitingInput = 'email_active'
        const hasAttachments = emailData.attachments.length > 0
        let msg = `Got it — "${emailData.subject}"\n\n`
        msg += `From: ${emailData.sender.replace(/<.*>/, '').trim()}\n`
        if (hasAttachments) {
          msg += `Attachments: ${emailData.attachments.map(a => a.filename).join(', ')}\n`
        }
        msg += `\nWhat would you like to know?`
        await sendMessage(chat_id, msg)
      } catch (err) {
        await sendMessage(chat_id, `Error fetching email: ${err.message}`)
      }
      return
    }

    // Free text — refine search
    const newKeyword = cleanKeyword(text)
    if (!newKeyword) {
      await sendMessage(chat_id, `Please reply with a number (1-${results.length}), a new keyword, or "cancel".`)
      return
    }
    await sendMessage(chat_id, `Searching for "${newKeyword}"...`)
    const newResults = await searchInbox(newKeyword)
    if (newResults.length === 0) {
      await sendMessage(chat_id, `No emails found for "${newKeyword}". Try another keyword or say "cancel".`)
      return
    }
    session.context.searchResults = newResults
    await showSearchResults(chat_id, newResults)

  // Email active session
  } else if (session.awaitingInput === 'email_active') {
    const emailData = session.context.emailData

    if (['done', 'nothing', 'thanks', 'close', 'no', 'nope', 'nah'].includes(lower)) {
      session.awaitingInput = null
      session.context = {}
      await sendMessage(chat_id, 'Session closed.')
      return
    }
    // Detect reply intent inside email session
    if (lower.includes('reply') || lower.includes('respond') || lower.includes('send reply')) {
      const email = session.context.emailData
      session.context.replyEmail = {
        subject: email.subject,
        sender: email.sender,
        summary: email.snippet || email.subject,
        thread_id: email.thread_id,
        gmail_id: email.gmail_id,
      }
      session.awaitingInput = 'reply_compose'
      await sendMessage(chat_id, `Replying to: "${email.subject}"\n\nWhat should I say? (or say "auto" to let me draft it)`)
      return
    }

    try {
      if (!session.context.history) session.context.history = []
      const answer = await answerEmailQuestion(emailData, text, session.context.history)
      if (answer === null) {
        session.awaitingInput = null
        session.context = {}
        await sendMessage(chat_id, 'Session closed.')
        return
      }
      session.context.history.push({ role: 'user', content: text })
      session.context.history.push({ role: 'assistant', content: answer })
      if (session.context.history.length > 20) {
        session.context.history = session.context.history.slice(-20)
      }
      await sendMessage(chat_id, answer)
      await sendMessage(chat_id, 'Anything else?')
    } catch (err) {
      await sendMessage(chat_id, `Error: ${err.message}`)
    }
  }
}

async function handleChat(chat_id, text, session) {
  if (!session.context.chatHistory) session.context.chatHistory = []

  const systemPrompt = `You are Junior, a personal AI assistant for ${process.env.USER_FULL_NAME}.

Your owner's details:
- Name: ${process.env.USER_FULL_NAME}
- Registration: ${process.env.USER_REG_NUMBER}
- Email: ${process.env.USER_EMAIL_PERSONAL}
- College: Lovely Professional University, final year B.Tech CSE

Your capabilities:
- Check and analyze emails (say "check emails")
- Search inbox for specific emails
- Read and answer questions about email attachments
- Compose and send emails on your behalf via Gmail
- Set reminders in Apple Reminders
- Switch between local (Ollama 3B) and API (Groq) models
- Show system status

Keep responses concise and conversational. You're running on a Mac, accessible via Telegram.
IMPORTANT: Never pretend to send emails, set reminders, or perform actions. If user asks you to do something actionable, tell them to use the specific command instead.`

  session.context.chatHistory.push({ role: 'user', content: text })
  if (session.context.chatHistory.length > 20) {
    session.context.chatHistory = session.context.chatHistory.slice(-20)
  }

  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant',
        messages: [
          { role: 'system', content: systemPrompt },
          ...session.context.chatHistory,
        ],
        temperature: 0.7,
      }),
    })
    const data = await res.json()
    const reply = data.choices?.[0]?.message?.content?.trim() || "I'm not sure how to respond to that."
    session.context.chatHistory.push({ role: 'assistant', content: reply })
    await sendMessage(chat_id, reply)
  } catch (err) {
    await sendMessage(chat_id, "Something went wrong. Try again.")
  }
}


async function handleMessage(msg) {
  const text = msg.text || ''
  const chat_id = msg.chat.id
  const session = getSession(chat_id)

  if (text.startsWith('/')) {
    const cmd = text.split(' ')[0]
    const intentMap = {
      '/run': 'run',
      '/useapi': 'useapi',
      '/uselocal': 'uselocal',
      '/status': 'status',
    }
    const intent = intentMap[cmd]
    if (intent) return handleIntent(intent, msg, session)
    return
  }

  if (session.awaitingInput) {
    return handleContinuation(msg, session)
  }

  const intent = detectIntent(text)
  if (intent) {
    return handleIntent(intent, msg, session)
  }

  const llmResult = await llmDetectIntent(text)
  if (llmResult.intent && llmResult.intent !== 'unknown') {
    if (llmResult.intent === 'remind') {
      if (llmResult.title && llmResult.time) {
        const dueDate = parseTime(llmResult.time)
        if (dueDate) {
          createReminder({ title: llmResult.title, dueDate, listName: 'Reminders' })
          await sendMessage(chat_id, `Reminder set: "${llmResult.title}" at ${llmResult.time}`)
          return
        }
      }
      if (llmResult.title) {
        session.context.reminderTitle = llmResult.title
        session.awaitingInput = 'remind_time'
        await sendMessage(chat_id, `When should I remind you about "${llmResult.title}"?`)
        return
      }
    }
    if (llmResult.intent === 'search' && llmResult.keyword) {
      session.context.llmKeyword = llmResult.keyword
    }
    return handleIntent(llmResult.intent, msg, session)
  }

  await handleChat(chat_id, text, session)
    return
}

async function startBot() {
  console.log('Telegram bot listening...')
  while (true) {
    try {
      const updates = await getUpdates()
      for (const update of updates) {
        offset = update.update_id + 1
        if (update.message) {
          await handleMessage(update.message)
        }
      }
    } catch (err) {
      console.error('Bot error, retrying in 5s:', err.message)
      await new Promise(r => setTimeout(r, 5000))
    }
  }
}

export { startBot, sendMessage }