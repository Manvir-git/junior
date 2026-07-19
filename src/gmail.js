import { google } from 'googleapis'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { saveEmail, updateEmailAnalysis } from './saveEmail.js'
import { classifyEmail } from './classifier.js'
import { analyzeEmail } from './ollama.js'
import { buildAndSendSummary, sendAttachmentSlices, sendTelegramMessage } from './telegram.js'
import { extractBody, detectAttachments } from './extractBody.js'
import { extractDocumentText } from './extractDocument.js'
import { searchCredentials, searchWithOverride } from './credentials.js'
import { generateRowPdf } from './generatePdf.js'
import { analyzeEmailWithGemini } from './gemini.js'
import { getConfig } from './config.js'
import { store } from './store.js'

dotenv.config()

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const TOKEN_PATH = path.join(__dirname, '..', 'token.json')

const oauth2Client = new google.auth.OAuth2(
  process.env.CLIENT_ID,
  process.env.CLIENT_SECRET,
  process.env.REDIRECT_URI
)

function loadSavedTokens() {
  if (fs.existsSync(TOKEN_PATH)) {
    const tokens = JSON.parse(fs.readFileSync(TOKEN_PATH))
    oauth2Client.setCredentials(tokens)
    return true
  }
  return false
}

async function getNewTokens() {
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: ['https://www.googleapis.com/auth/gmail.modify'],
  })
  console.log('Open this URL in your browser:\n', authUrl)
}

async function saveTokens(code) {
  const { tokens } = await oauth2Client.getToken(code)
  oauth2Client.setCredentials(tokens)
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens))
  console.log('Tokens saved to token.json')
}

// AUTO MODE — credential search + PDF + LLM analysis
async function processAttachmentsAuto(msgId, payload, body) {
  const attachments = detectAttachments(payload)
  const attachmentTexts = []
  const attachmentBuffers = []

  for (const att of attachments) {
    let rawText
    try {
      const buffer = await downloadAttachment(msgId, att.attachmentId)
      rawText = await extractDocumentText(buffer, att.mimeType)
    } catch (err) {
      if (err.message?.toLowerCase().includes('password')) {
        await sendTelegramMessage(`Attachment "${att.filename}" is password protected.`)
      } else {
        console.error(`Attachment failed for ${att.filename}:`, err.message)
      }
      continue
    }

    if (!rawText) continue

    const relevant = searchCredentials(rawText)
    if (relevant) {
      attachmentTexts.push(relevant.markdown)
      if (relevant.headers.length > 0) {
        const pdfBuffer = await generateRowPdf(relevant.headers, relevant.row, body)
        const baseName = att.filename.replace(/\.[^.]+$/, '')
        attachmentBuffers.push({ buffer: pdfBuffer, filename: `${baseName}_extracted.pdf` })
      }
    } else {
      attachmentTexts.push(rawText.slice(0, 1000))
    }
  }

  if (attachmentTexts.length > 0) {
    body = body + '\n\n' + attachmentTexts.join('\n\n')
  }

  return { body, attachmentTexts, attachmentBuffers }
}

// INTERACTIVE MODE — raw text only, no credential search, no PDF
async function extractRawAttachments(msgId, payload) {
  const attachments = detectAttachments(payload)
  const results = []

  for (const att of attachments) {
    let rawText
    try {
      const buffer = await downloadAttachment(msgId, att.attachmentId)
      rawText = await extractDocumentText(buffer, att.mimeType)
    } catch (err) {
      if (err.message?.toLowerCase().includes('password')) {
        await sendTelegramMessage(`Attachment "${att.filename}" is password protected.`)
      } else {
        console.error(`Failed to extract ${att.filename}:`, err.message)
      }
      continue
    }

    if (rawText) {
      console.log(`EXTRACTED [${att.filename}] first 200 chars:\n`, rawText.slice(0, 200))
      results.push({ filename: att.filename, mimeType: att.mimeType, rawText })
    }
  }

  return results
}

async function fetchTodayEmails() {
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const today = new Date()
  const after = today.toISOString().split('T')[0].replace(/-/g, '/')
  const tomorrow = new Date(today)
  tomorrow.setDate(tomorrow.getDate() + 1)
  const before = tomorrow.toISOString().split('T')[0].replace(/-/g, '/')
  const query = `after:${after} before:${before} is:unread`

  const listRes = await gmail.users.messages.list({ userId: 'me', q: query })
  const messages = listRes.data.messages

  if (!messages || messages.length === 0) {
    console.log('No unread emails today.')
    return 'No unread emails right now.'
  }

  const processedEmails = []
  console.log(`Found ${messages.length} unread emails\n`)

  for (const msg of messages) {
    const msgRes = await gmail.users.messages.get({ userId: 'me', id: msg.id, format: 'full' })
    const headers = msgRes.data.payload.headers
    const subject = headers.find(h => h.name === 'Subject')?.value ?? '(no subject)'
    const sender = headers.find(h => h.name === 'From')?.value ?? '(unknown)'
    const snippet = msgRes.data.snippet ?? ''

    let body = extractBody(msgRes.data.payload)
    const { body: processedBody, attachmentTexts, attachmentBuffers } = await processAttachmentsAuto(
      msg.id, msgRes.data.payload, body
    )
    body = processedBody

    const emailMatch = sender.match(/<(.+)>/)
    const email = emailMatch ? emailMatch[1] : sender
    const domain = email.split('@')[1]
    const category = classifyEmail(sender, subject, snippet)

    try {
      await saveEmail({ gmail_id: msg.id, sender, domain, subject, body, category, received_at: new Date() })
    } catch (err) {
      console.error('Save failed:', err.message)
    }

    const config = getConfig()
    let analysis
    const skipOllama = ['Promotions', 'Orders'].includes(category)

    if (skipOllama) {
      analysis = { category, summary: snippet || subject, action: 'none', deadline: 'none', link: 'none', importance: 'low' }
    } else if (config.model === 'api') {
      analysis = await analyzeEmailWithGemini({ sender, subject, body: body.slice(0, 3000), category, snippet })
    } else {
      analysis = await analyzeEmail({ sender, subject, body: body.slice(0, 3000), category, snippet })
    }

    await updateEmailAnalysis({ gmail_id: msg.id, category: analysis.category.trim(), summary: analysis.summary })

    processedEmails.push({
      gmail_id: msg.id,
      thread_id: msgRes.data.threadId,
      subject,
      sender,
      category: analysis.category.trim(),
      summary: analysis.summary,
      action: analysis.action || 'none',
      deadline: analysis.deadline || 'none',
      link: analysis.link || 'none',
      importance: analysis.importance || 'low',
      attachmentData: attachmentTexts.length > 0 ? attachmentTexts : [],
      attachmentBuffers: attachmentBuffers.length > 0 ? attachmentBuffers : [],
    })

    await gmail.users.messages.modify({
      userId: 'me',
      id: msg.id,
      requestBody: { removeLabelIds: ['UNREAD'] },
    })
  }

  await new Promise(r => setTimeout(r, 2000))
await buildAndSendSummary(processedEmails)
  await sendAttachmentSlices(processedEmails)


  // Store for follow-up replies
  const { store } = await import('./store.js')
  store.lastFetchedEmails = processedEmails
  store.lastFetchTime = new Date()

  console.log('Telegram notification sent!')
  return `Processed ${messages.length} emails.`
}

async function searchInbox(keyword) {
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: keyword,
    maxResults: 5,
  })

  const messages = listRes.data.messages
  if (!messages || messages.length === 0) return []

  const results = []
  for (const msg of messages) {
    const msgRes = await gmail.users.messages.get({
      userId: 'me',
      id: msg.id,
      format: 'metadata',
      metadataHeaders: ['Subject', 'From', 'Date'],
    })
    const headers = msgRes.data.payload.headers
    const subject = headers.find(h => h.name === 'Subject')?.value ?? '(no subject)'
    const sender = headers.find(h => h.name === 'From')?.value ?? '(unknown)'
    const date = headers.find(h => h.name === 'Date')?.value ?? ''
    results.push({ id: msg.id, subject, sender, date })
  }

  return results
}

// Fetch once, store in session
async function fetchEmailData(messageId) {
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const msgRes = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' })
  const headers = msgRes.data.payload.headers
  const subject = headers.find(h => h.name === 'Subject')?.value ?? '(no subject)'
  const sender = headers.find(h => h.name === 'From')?.value ?? '(unknown)'
  const snippet = msgRes.data.snippet ?? ''
  const body = extractBody(msgRes.data.payload)
  const attachments = await extractRawAttachments(messageId, msgRes.data.payload)

  return { 
    subject, 
    sender, 
    snippet, 
    body, 
    attachments,
    gmail_id: messageId,
    thread_id: msgRes.data.threadId,
  }
}

// Answer any question about the email using conversation history
async function answerEmailQuestion(emailData, question, history = []) {
  const { subject, body, attachments } = emailData

  const myName = process.env.USER_FULL_NAME || ''
  const myReg = process.env.USER_REG_NUMBER || ''
  const recentHistory = history.slice(-6).map(h => `${h.role}: ${h.content}`).join('\n')

  // Step 1 — extract search keyword from question
  const intentPrompt = `Extract search parameters from this question about a document.

Recent conversation:
${recentHistory || 'none'}

Current question: "${question}"

Rules:
- searchFor: ONLY the person's name or registration/ID number. Nothing else. No descriptive words.
- context: additional qualifying info that helps identify the right person among duplicates (department, program, year, role, company). Empty if none mentioned. This is NOT the search term — it narrows results.
- focus: what specific information is being asked about (seat, room, skills, salary, deadline, name, details). Empty if general question.
- action: "search" to find specific data, "summarize" for overview, "count" for how many, "done" to close session

Pronoun resolution:
- "my/I/me/mine" → searchFor: "${myName}"
- "his/her/their" → find the person's FULL NAME from recent conversation. NEVER return "his" or "her" as searchFor.

Examples:
- "where is my seat" → {"searchFor": "${myName}", "context": "", "focus": "seat", "action": "search"}
- "find archita from mca" → {"searchFor": "archita", "context": "mca", "focus": "", "action": "search"}
- "where is his room" (after talking about Ayush) → {"searchFor": "Ayush Tiwari", "context": "", "focus": "room", "action": "search"}
- "how many students" → {"searchFor": "", "context": "", "focus": "", "action": "count"}
- "summarize this" → {"searchFor": "", "context": "", "focus": "", "action": "summarize"}

Return ONLY valid JSON:
{"searchFor": "", "context": "", "focus": "", "action": "search"}`
  let intent = { searchFor: '', focus: '', action: 'search' }
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant',
        messages: [{ role: 'user', content: intentPrompt }],
        temperature: 0.1,
        response_format: { type: 'json_object' },
      }),
    })
    const data = await res.json()
    intent = JSON.parse(data.choices?.[0]?.message?.content || '{}')
  } catch (err) {
    console.error('Intent extraction failed:', err.message)
  }

  if (intent.action === 'done') return null

  // Resolve "my/I/me" to actual credentials — don't rely on LLM
  if (!intent.searchFor || 
      intent.searchFor.toLowerCase().includes('my ') || 
      intent.searchFor === 'my' || 
      intent.searchFor.toLowerCase() === 'i' || 
      intent.searchFor.toLowerCase() === 'me' ||
      intent.searchFor.toLowerCase() === 'self' ||
      intent.searchFor.toLowerCase().includes('my seat') ||
      intent.searchFor.toLowerCase().includes('my room') ||
      intent.searchFor.toLowerCase().includes('my data')) {
    intent.searchFor = myName
  }
  // Clean searchFor — strip noise words
  if (intent.searchFor) {
    intent.searchFor = intent.searchFor
      .replace(/\b(from|in|at|the|department|program|dept|class|again|please|room|seat|byod)\b/gi, '')
      .replace(/['"]s?\b/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  // Step 2 — search document for relevant lines
  // Step 2 — search document for relevant lines
  let relevantContent = ''

  if (attachments.length > 0) {
    for (const att of attachments) {
      const lines = att.rawText.split('\n').filter(l => l.trim())
      const headerLine = lines[0] || ''

      if (intent.searchFor) {
        const searchTerm = intent.searchFor.toLowerCase()
        let matchingLines = lines.filter(l => l.toLowerCase().includes(searchTerm))

        // Narrow with context if multiple matches
        if (matchingLines.length > 1 && intent.context) {
          const contextFiltered = matchingLines.filter(l =>
            l.toLowerCase().includes(intent.context.toLowerCase())
          )
          if (contextFiltered.length > 0) matchingLines = contextFiltered
        }

        if (matchingLines.length === 0) {
          relevantContent += `[${att.filename}]: No entry found for "${intent.searchFor}"${intent.context ? ` in ${intent.context}` : ''}.\n`
        } else {
          relevantContent += `[${att.filename}]\nHeaders: ${headerLine}\n${matchingLines.join('\n')}\n\n`
        }

      } else if (intent.action === 'count') {
        relevantContent += `[${att.filename}]\nTotal entries: ${lines.length - 1}\n`

      } else if (intent.action === 'summarize') {
        relevantContent += `[${att.filename}]\nHeaders: ${headerLine}\nTotal entries: ${lines.length - 1}\nFirst 5:\n${lines.slice(1, 6).join('\n')}\nLast 5:\n${lines.slice(-5).join('\n')}\n\n`

      } else if (intent.focus) {
        const focusLines = lines.filter(l =>
          l.toLowerCase().includes(intent.focus.toLowerCase())
        )
        if (focusLines.length > 0) {
          relevantContent += `[${att.filename}]\nHeaders: ${headerLine}\n${focusLines.slice(0, 10).join('\n')}\n\n`
        } else {
          relevantContent += `[${att.filename}]\nHeaders: ${headerLine}\n${lines.slice(0, 20).join('\n')}\n\n`
        }

      } else {
        relevantContent += `[${att.filename}]\nHeaders: ${headerLine}\n${lines.slice(0, 20).join('\n')}\n\n`
      }
    }
  }

  // Step 3 — answer with filtered content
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
          {
            role: 'system',
            content: `You are Junior, a personal assistant. Answer ONLY from the provided content. Never make up data. If information is not found, say clearly it was not found.

User identity: ${myName} (Registration: ${myReg})
When user says "my/I/me" they refer to ${myName}.

Email Subject: ${subject}
${relevantContent ? `Document Content:\n${relevantContent}` : `Email Body:\n${body.slice(0, 1000)}`}`
          },
          ...history,
          { role: 'user', content: question }
        ],
        temperature: 0.1,
      }),
    })
    const data = await res.json()
    return data.choices?.[0]?.message?.content?.trim() || 'No answer found.'
  } catch (err) {
    return `Error: ${err.message}`
  }
}


async function sendEmail({ to, subject, body, attachmentPath = null, threadId = null, inReplyTo = null }) {
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const boundary = `boundary_${Date.now()}`
  let raw

  const threadHeaders = []
  if (inReplyTo) threadHeaders.push(`In-Reply-To: ${inReplyTo}`)
  if (inReplyTo) threadHeaders.push(`References: ${inReplyTo}`)

  if (attachmentPath) {
    const fs = await import('fs')
    const path = await import('path')
    const fileBuffer = fs.default.readFileSync(attachmentPath)
    const fileName = path.default.basename(attachmentPath)
    const fileBase64 = fileBuffer.toString('base64')
    const mimeType = fileName.endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

    raw = [
      `To: ${to}`,
      `Subject: ${subject}`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset=utf-8`,
      ``,
      body,
      ``,
      `--${boundary}`,
      `Content-Type: ${mimeType}; name="${fileName}"`,
      `Content-Disposition: attachment; filename="${fileName}"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      fileBase64,
      `--${boundary}--`,
    ].join('\n')
  } else {
    raw = [
      `To: ${to}`,
      `Subject: ${subject}`,
      ...threadHeaders,
      `Content-Type: text/plain; charset=utf-8`,
      ``,
      body,
    ].join('\n')
  }

  const encoded = Buffer.from(raw).toString('base64url')
 await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw: encoded, ...(threadId && { threadId }) },
  })
}


async function main({ searchId = null } = {}) {
  const tokensLoaded = loadSavedTokens()

  if (!tokensLoaded) {
    await getNewTokens()
    const code = await new Promise(resolve => {
      process.stdin.resume()
      process.stdin.once('data', data => {
        process.stdin.pause()
        resolve(data.toString().trim())
      })
    })
    await saveTokens(code)
  }

  if (searchId) {
    return await fetchEmailData(searchId)
  }

  return await fetchTodayEmails()
}

async function downloadAttachment(messageId, attachmentId) {
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })
  const res = await gmail.users.messages.attachments.get({
    userId: 'me',
    messageId,
    id: attachmentId,
  })
  return Buffer.from(res.data.data, 'base64url')
}

// CLI-only: `node src/gmail.js`. Running main() at IMPORT was a latent hazard — with token.json
// missing it printed an auth URL and blocked forever on process.stdin inside a server process.
// The interactive flow is superseded by features/email/googleAuth.js (the real "fix email" flow).
if (import.meta.url === `file://${process.argv[1]}`) main().catch(console.error)
export { main, searchInbox, downloadAttachment, fetchEmailData, answerEmailQuestion, sendEmail }