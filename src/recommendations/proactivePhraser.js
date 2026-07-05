// CODE computes all facts → MODEL phrases one natural sentence → CODE validates output.
// Model failure NEVER produces a wrong date — fallback is always deterministically correct.

import { callLLM } from '../agent/callLLM.js'
import { MODELS } from '../constants.js'

const MODEL = MODELS.GEMMA

// Always-correct fallback — built purely from the fact packet, no model
function deterministic(fp) {
  // morningBrief factPackets use you_owe_to/task/status; proactiveEngine uses person/what/statusPhrase
  if (fp.you_owe_to && fp.task) {
    const t = fp.task.charAt(0).toUpperCase() + fp.task.slice(1)
    return `${t} for ${fp.you_owe_to}${fp.status ? ' — ' + fp.status : ''}`
  }
  if (fp.they_owe_you && fp.task) {
    return `Still waiting on ${fp.they_owe_you} for ${fp.task}${fp.status ? ' — ' + fp.status : ''}`
  }
  const parts = []
  if (fp.person) parts.push(`${fp.person}:`)
  if (fp.what) parts.push(fp.what)
  if (fp.statusPhrase) parts.push('—', fp.statusPhrase)
  return parts.filter(Boolean).join(' ')
}

// VALIDATION GATE (code) — all rules deterministic, no LLM involvement
function validate(text, fp) {
  if (!text || typeof text !== 'string') return false
  const t = text.trim()
  if (t.length < 5 || t.length > 200) return false
  // No label prefixes, markdown, or name-addressing
  if (/^(reminder:|draft:|here is[^:]*:)/i.test(t)) return false
  if (/\*\*|#{1,6}|```/.test(t)) return false
  if (/^manvir[,. ]/i.test(t)) return false  // greeting is separate; items must not re-address

  // If daysOverdue > 0, the number must appear (or 'yesterday' for 1)
  if (fp.daysOverdue && fp.daysOverdue > 0) {
    const n = fp.daysOverdue
    const hasNum      = t.includes(String(n))
    const hasYesterday = n === 1 && /yesterday/i.test(t)
    if (!hasNum && !hasYesterday) return false
  }

  // If a time was given, it must appear in the output
  if (fp.dueTimePhrase) {
    if (!t.toLowerCase().includes(fp.dueTimePhrase.toLowerCase())) return false
  }

  // No 4-digit year that wasn't in the fact packet (hallucinated date check)
  const packetStr  = JSON.stringify(fp)
  const yearTokens = t.match(/\b(20\d{2})\b/g) || []
  for (const yr of yearTokens) {
    if (!packetStr.includes(yr)) return false
  }

  return true
}

export async function phrase(factPacket) {
  const prompt = `Turn these facts into ONE tight reminder sentence, like a sharp personal assistant.
Facts: ${JSON.stringify(factPacket)}
Rules:
- Use ONLY the given facts. Do not invent dates, times, or details.
- One clause. State the thing and its status. Don't explain twice — if it's overdue, don't also say when it was committed.
- Do NOT start with or include "Manvir". The greeting is handled separately; just state the reminder.
- No labels, no markdown, no "Hey", no "Just a heads up".
Reminder:`

  async function ask(messages) {
    try {
      let r = await callLLM(messages, null, MODEL, 0.4)
      if (typeof r !== 'string') r = r?.content ?? ''
      return r
        .replace(/^(reminder:|draft:|here is[^:]*:)\s*/i, '')
        .replace(/```[\s\S]*?```/g, '')
        // Strip leading "Manvir," or "Manvir " if model still snuck it in
        .replace(/^Manvir[,.]?\s*/i, '')
        .trim()
    } catch { return '' }
  }

  let result = await ask([{ role: 'user', content: prompt }])

  if (!validate(result, factPacket)) {
    result = await ask([
      { role: 'user', content: prompt },
      { role: 'assistant', content: result },
      { role: 'user', content: 'Invalid — missing a required number or time, too long, or added invented details. ONE tight sentence, no name, only the facts.' },
    ])

    if (!validate(result, factPacket)) {
      result = deterministic(factPacket)
    }
  }

  return result.trim()
}
