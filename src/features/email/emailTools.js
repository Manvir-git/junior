import { google } from 'googleapis'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { extractBody, detectAttachments } from '../../extractBody.js'
import { extractDocumentText } from '../../tools/files.js'

dotenv.config()

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
// This file lives at src/features/email/, so the repo-root token.json is THREE levels up — the
// earlier '..','..' resolved to src/token.json (nonexistent) → every email tool threw "token.json
// missing" even though auth was fine. (token.json holds a valid refresh_token; no re-auth needed.)
const TOKEN_PATH = path.join(__dirname, '..', '..', '..', 'token.json')

const oauth2Client = new google.auth.OAuth2(
  process.env.CLIENT_ID,
  process.env.CLIENT_SECRET,
  process.env.REDIRECT_URI
)

// Persist silently-refreshed access tokens (googleapis refreshes in-memory via refresh_token but
// never writes the file — so every process restart started from a long-expired access token).
let _tokensListener = false
function ensureAuth() {
  if (fs.existsSync(TOKEN_PATH)) {
    const tokens = JSON.parse(fs.readFileSync(TOKEN_PATH))
    oauth2Client.setCredentials(tokens)
    if (!_tokensListener) {
      _tokensListener = true
      oauth2Client.on('tokens', (t) => {
        try {
          const cur = JSON.parse(fs.readFileSync(TOKEN_PATH))
          fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...cur, ...t }, null, 2))
        } catch {}
      })
    }
  } else {
    throw new Error('Gmail not authenticated. token.json missing.')
  }
}

const MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.txt': 'text/plain',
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
      userId: 'me', id: msg.id, format: 'metadata',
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
    message_id_header: headers.find(h => h.name === 'Message-ID')?.value ?? '',
    snippet: msgRes.data.snippet ?? '',
    body,
    ...(attachments.length ? { attachments } : {}),
  }
}

async function sendEmail({ to, subject, body, attachmentPaths = [], threadId = null, inReplyTo = null }) {
  if (!to?.trim() || !to.includes('@')) throw new Error('Recipient email address is required and must be valid.')
  if (!subject?.trim()) throw new Error('Email subject is required.')
  if (!body?.trim()) throw new Error('Email body cannot be empty.')

  ensureAuth()
  const gmail = google.gmail({ version: 'v1', auth: oauth2Client })

  const baseHeaders = [`To: ${to}`, `Subject: ${subject}`]
  if (inReplyTo) baseHeaders.push(`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`)

  let raw
  if (attachmentPaths.length > 0) {
    const boundary = `boundary_${Date.now()}`
    const parts = attachmentPaths.map(p => {
      const buf = fs.readFileSync(p)
      const name = path.basename(p)
      const mime = MIME_TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream'
      return [`--${boundary}`, `Content-Type: ${mime}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, `Content-Transfer-Encoding: base64`, ``, buf.toString('base64')].join('\n')
    })
    raw = [
      ...baseHeaders,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset=utf-8`,
      ``,
      body,
      ``,
      ...parts,
      `--${boundary}--`,
    ].join('\n')
  } else {
    raw = [...baseHeaders, `Content-Type: text/plain; charset=utf-8`, ``, body].join('\n')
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
    userId: 'me', q: `after:${after} before:${before} is:unread`, maxResults: 20,
  })
  const messages = listRes.data.messages
  if (!messages || messages.length === 0) return { text: `0 unread emails.`, emails: [] }

  const emails = []
  for (const msg of messages) {
    const msgRes = await gmail.users.messages.get({
      userId: 'me', id: msg.id, format: 'metadata',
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

  return {
    text: `${emails.length} unread emails:\n${formatted}\n\nReply with a number to act on it, or say "summarize 2", "full content 3", "reply to 1".`,
    emails: emails.map(e => ({ id: e.id, subject: e.subject, sender: e.sender })),
  }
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
