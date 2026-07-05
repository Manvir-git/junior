'use strict'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const SUMMARIES_FILE = path.join(homedir(), '.junior', 'message_summaries.jsonl')

export async function processGroupMessages(conversations) {
  const results = []
  for (const conv of conversations) {
    if (!conv.isGroup) continue

    const activeParticipants = [...new Set(
      conv.messages
        .filter(m => !m.isFromMe)
        .map(m => m.senderName || m.senderJid || 'unknown')
        .filter(n => n !== 'unknown')
    )]

    const entry = {
      savedAt:             new Date().toISOString(),
      type:                'group',
      contact:             conv.contact,
      chatName:            conv.chatName,
      source:              conv.source,
      startedAt:           conv.startedAt,
      endedAt:             conv.endedAt,
      messageCount:        conv.messageCount,
      activeParticipants,
      manvirParticipated:  conv.messages.some(m => m.isFromMe),
      summary:             null,
    }

    fs.appendFileSync(SUMMARIES_FILE, JSON.stringify(entry) + '\n')
    results.push(entry)
  }
  return results
}
