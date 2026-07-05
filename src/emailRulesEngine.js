import fs from 'fs/promises'
import path from 'path'
import { homedir } from 'os'
import { MODELS } from './constants.js'
import { OLLAMA_URL } from './constants.js'

const QUEUE_PATH = path.join(homedir(), '.junior', 'draft_queue.json')

async function readQueue() {
  try { return JSON.parse(await fs.readFile(QUEUE_PATH, 'utf8')) } catch { return [] }
}

async function writeQueue(queue) {
  await fs.mkdir(path.dirname(QUEUE_PATH), { recursive: true })
  await fs.writeFile(QUEUE_PATH, JSON.stringify(queue, null, 2))
}

function findDraft(queue, id) {
  return queue.find(d => d.id === id)
}

// ── listPendingDrafts ──────────────────────────────────────────────────────────

export async function listPendingDrafts() {
  const queue = await readQueue()
  const pending = queue.filter(d => d.status === 'pending')
  if (pending.length === 0) return 'No pending drafts.'

  const lines = pending.map((d, i) => {
    const age = Math.round((Date.now() - new Date(d.createdAt).getTime()) / 60000)
    const ageStr = age < 60 ? `${age}min ago` : `${Math.round(age / 60)}h ago`
    return `${i + 1}. \`${d.id}\`\n   To: ${d.to}\n   Subject: ${d.subject}\n   Created: ${ageStr}`
  })
  return `📋 *${pending.length} pending draft(s):*\n\n${lines.join('\n\n')}\n\nReply: \`approve <id>\` · \`discard <id>\` · \`edit <id> <instruction>\``
}

// ── approveDraft ───────────────────────────────────────────────────────────────

export async function approveDraft(id) {
  const queue = await readQueue()
  const draft = findDraft(queue, id)
  if (!draft) return `❌ Draft \`${id}\` not found.`
  if (draft.status !== 'pending') return `❌ Draft \`${id}\` is already ${draft.status}.`

  try {
    const { sendEmail } = await import('./tools/email.js')
    await sendEmail({ to: draft.to, subject: draft.subject, body: draft.body })
    draft.status = 'sent'
    draft.sentAt = new Date().toISOString()
    await writeQueue(queue)
    return `✅ Sent to ${draft.to}\nSubject: ${draft.subject}`
  } catch (err) {
    return `❌ Send failed: ${err.message}`
  }
}

// ── discardDraft ───────────────────────────────────────────────────────────────

export async function discardDraft(id) {
  const queue = await readQueue()
  const idx = queue.findIndex(d => d.id === id)
  if (idx === -1) return `❌ Draft \`${id}\` not found.`
  const [removed] = queue.splice(idx, 1)
  await writeQueue(queue)
  return `🗑 Discarded: ${removed.subject}`
}

// ── editDraft ──────────────────────────────────────────────────────────────────

export async function editDraft(id, instruction, sendTelegram) {
  const queue = await readQueue()
  const draft = findDraft(queue, id)
  if (!draft) return sendTelegram(`❌ Draft \`${id}\` not found.`)
  if (draft.status !== 'pending') return sendTelegram(`❌ Draft \`${id}\` is already ${draft.status}.`)

  await sendTelegram('✏️ Editing draft...')

  try {
    const res = await fetch(OLLAMA_URL + '/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        prompt: `Apply this edit to the email body. Return ONLY the revised body, no explanation.\n\nInstruction: ${instruction}\n\nOriginal body:\n${draft.body}`,
        stream: false,
        options: { temperature: 0.3, num_predict: 500 },
      }),
      signal: AbortSignal.timeout(20000),
    })
    if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
    const data = await res.json()
    const revised = (data.response ?? '').trim()
    if (!revised) throw new Error('Empty response from LLM')

    draft.body = revised
    draft.editedAt = new Date().toISOString()
    await writeQueue(queue)

    const preview = revised.slice(0, 300)
    return sendTelegram(`✅ Draft updated.\n\n*Preview:*\n${preview}${revised.length > 300 ? '...' : ''}\n\nReply \`approve ${id}\` to send.`)
  } catch (err) {
    return sendTelegram(`❌ Edit failed: ${err.message}`)
  }
}
