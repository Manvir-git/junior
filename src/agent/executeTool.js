import { searchEmails, fetchEmail, sendEmail, summarizeEmails, getLatestEmails } from '../tools/email.js'
import { createReminder } from '../tools/reminders.js'
import { readFile, writeFile } from '../tools/files.js'
import { addMemory, updateMemory, deleteMemory, loadContext } from './memory.js'

async function executeTool(toolCall) {
  const name = toolCall.function?.name || toolCall.name
  let args = toolCall.function?.arguments || toolCall.arguments || {}
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = {} }
  }

  try {
    switch (name) {
      case 'searchEmails':
        return JSON.stringify(await searchEmails(args))

      case 'fetchEmail':
        return JSON.stringify(await fetchEmail(args))

      case 'sendEmail': {
        const { to, subject, body, threadId, replyToId, attachmentPath } = args
        const replyLine = threadId ? `\n Thread: ${threadId}` : ''
        const attachLine = attachmentPath ? `\n Attachment: ${attachmentPath}` : ''
        return `📧 Ready to send:\n To: ${to}\n Subject: ${subject}${replyLine}${attachLine}\n---\n${body}\n---\nReply 'yes' to send.`
      }

      case 'getLatestEmails':
        return JSON.stringify(await getLatestEmails(args))

      case 'summarizeEmails':
        return await summarizeEmails(args)

      case 'createReminder':
        return createReminder(args)

      case 'readFile':
        return await readFile(args)

      case 'writeFile':
        await writeFile(args)
        return `File written to ${args.path}`

      case 'addMemory':
        return await addMemory(args.category, args.key, args.field, args.value)

      case 'updateMemory':
        return await updateMemory(args.category, args.key, args.field, args.value)

      case 'deleteMemory':
        return await deleteMemory(args.category, args.key, args.field || null)

      case 'loadContext':
        return JSON.stringify(await loadContext(args.categories || [], args.query || ''))

      default:
        return `Unknown tool: ${name}`
    }
  } catch (err) {
    throw err
  }
}

export { executeTool }
