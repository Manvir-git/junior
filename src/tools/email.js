import { google } from 'googleapis'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { extractBody, detectAttachments } from '../extractBody.js'
import { extractDocumentText } from './files.js'

dotenv.config()

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const TOKEN_PATH = path.join(__dirname, '..', '..', 'token.json')

const oauth2Client = new google.auth.OAuth2(
  process.env.CLIENT_ID,
  process.env.CLIENT_SECRET,
  process.env.REDIRECT_URI
)

function ensureAuth() {
  if (fs.existsSync(TOKEN_PATH)) {
    const tokens = JSON.parse(fs.readFileSync(TOKEN_PATH))
    oauth2Client.setCredentials(tokens)
  } else {
    throw new Error('Gmail not authenticated. token.json missing.')
  }
}

async function searchEmails({ query, maxResults = 5 }) {
  ensureAuth()
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const listRes = await gmail.users.messages.list({ userId: 'me', q: query, maxResults })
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
    results.push({
      id: msg.id,
      subject: headers.find(h => h.name === 'Subject')?.value ?? '(no subject)',
      sender: headers.find(h => h.name === 'From')?.value ?? '(unknown)',
      date: headers.find(h => h.name === 'Date')?.value ?? '',
    })
  }
  return results
}

async function downloadAttachment(messageId, attachmentId) {
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })
  const res = await gmail.users.messages.attachments.get({ userId: 'me', messageId, id: attachmentId })
  return Buffer.from(res.data.data, 'base64url')
}

async function fetchEmail({ messageId }) {
  ensureAuth()
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const msgRes = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' })
  const headers = msgRes.data.payload.headers
  const body = extractBody(msgRes.data.payload)

  // extract attachments
  const attMeta = detectAttachments(msgRes.data.payload)
  const attachments = []
  for (const att of attMeta) {
    try {
      const buffer = await downloadAttachment(messageId, att.attachmentId)
      const text = await extractDocumentText(buffer, att.mimeType)
      if (text) attachments.push({ filename: att.filename, text })
    } catch (err) {
      console.error(`[email] failed to extract ${att.filename}:`, err.message)
    }
  }

  return {
    id: messageId,
    thread_id: msgRes.data.threadId,
    subject: headers.find(h => h.name === 'Subject')?.value ?? '(no subject)',
    sender: headers.find(h => h.name === 'From')?.value ?? '(unknown)',
    snippet: msgRes.data.snippet ?? '',
    body,
    ...(attachments.length ? { attachments } : {}),
  }
}

async function sendEmail({ to, subject, body, attachmentPath = null, threadId = null, inReplyTo = null }) {
  if (!to || !to.trim() || !to.includes('@')) {
    throw new Error('Recipient email address is required and must be a valid email.')
  }
  if (!subject || !subject.trim()) {
    throw new Error('Email subject is required.')
  }
  if (!body || !body.trim()) {
    throw new Error('Email body cannot be empty.')
  }
  ensureAuth()
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const boundary = `boundary_${Date.now()}`
  const threadHeaders = []
  if (inReplyTo) threadHeaders.push(`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`)

  let raw
  if (attachmentPath) {
    const fileBuffer = fs.readFileSync(attachmentPath)
    const fileName = path.basename(attachmentPath)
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

async function summarizeEmails({ date } = {}) {
  ensureAuth()
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const targetDate = date ? new Date(date) : new Date()
  const after = targetDate.toISOString().split('T')[0].replace(/-/g, '/')
  const next = new Date(targetDate)
  next.setDate(next.getDate() + 1)
  const before = next.toISOString().split('T')[0].replace(/-/g, '/')

  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: `after:${after} before:${before} is:unread`,
    maxResults: 20,
  })

  const messages = listRes.data.messages
  if (!messages || messages.length === 0) return `0 emails on ${after}.`

  const emails = []
  for (const msg of messages) {
    const msgRes = await gmail.users.messages.get({
      userId: 'me',
      id: msg.id,
      format: 'metadata',
      metadataHeaders: ['Subject', 'From', 'Date'],
    })
    const headers = msgRes.data.payload.headers
    emails.push({
      id: msg.id,
      subject: headers.find(h => h.name === 'Subject')?.value ?? '(no subject)',
      sender: headers.find(h => h.name === 'From')?.value ?? '(unknown)',
      snippet: msgRes.data.snippet ?? '',
    })
  }

  const formatted = emails.map((e, i) =>
    `${i + 1}. [id:${e.id}] ${e.sender} — "${e.subject}"\n   ${e.snippet?.slice(0, 100)}`
  ).join('\n')

  return `${emails.length} unread emails:\n${formatted}\n\nReply with a number to act on that email, or say "summarize 2", "full content 3", or "reply to 1".`
}

async function getLatestEmails({ count = 1, from = null } = {}) {
  ensureAuth()
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const q = from ? `from:${from}` : 'in:inbox'
  const listRes = await gmail.users.messages.list({ userId: 'me', q, maxResults: count })
  const messages = listRes.data.messages
  if (!messages || messages.length === 0) return []

  const results = []
  for (const msg of messages) {
    const msgRes = await gmail.users.messages.get({ userId: 'me', id: msg.id, format: 'full' })
    const headers = msgRes.data.payload.headers
    results.push({
      id: msg.id,
      thread_id: msgRes.data.threadId,
      subject: headers.find(h => h.name === 'Subject')?.value ?? '(no subject)',
      sender: headers.find(h => h.name === 'From')?.value ?? '(unknown)',
      date: headers.find(h => h.name === 'Date')?.value ?? '',
      message_id_header: headers.find(h => h.name === 'Message-ID')?.value ?? '',
      snippet: msgRes.data.snippet ?? '',
      body: extractBody(msgRes.data.payload),
    })
  }
  return results
}

export { searchEmails, fetchEmail, sendEmail, summarizeEmails, getLatestEmails }
