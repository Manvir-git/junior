import path from 'path'
import os from 'os'
import fss from 'fs'

export async function getPersonStyle(personKey) {
  const cacheFile = path.join(os.homedir(), '.junior', 'style_cache', personKey + '.json')

  try {
    const cached = JSON.parse(fss.readFileSync(cacheFile, 'utf8'))
    if (Date.now() - new Date(cached.updatedAt) < 86400000) return cached
  } catch {}

  const sessionFile = path.join(os.homedir(), '.junior', 'sessions', personKey + '.json')

  let myMessages = []

  // From session (most recent, most accurate)
  try {
    const session = JSON.parse(fss.readFileSync(sessionFile, 'utf8'))
    const sessionMsgs = session.messages
      .filter(m => m.isFromMe && m.text?.trim().length > 1)
      .map(m => m.text)
    myMessages.push(...sessionMsgs)
  } catch {}

  // From x_messages.jsonl (broader history)
  try {
    const xMessages = fss.readFileSync(
      path.join(os.homedir(), '.junior', 'x_messages.jsonl'), 'utf8')
    const lines = xMessages.split('\n').slice(-2000)

    for (const line of lines) {
      try {
        const m = JSON.parse(line)
        if (m.isFromMe &&
            m.chatName?.toLowerCase().includes(personKey.replace(/_/g, ' ').toLowerCase()) &&
            m.text?.trim().length > 1) {
          myMessages.push(m.text)
        }
      } catch {}
    }
  } catch {}

  // Deduplicate and take last 50
  myMessages = [...new Set(myMessages)].slice(-50)

  if (myMessages.length === 0) {
    return { personKey, examples: [], language: 'mixed', avgLength: 10 }
  }

  const avgLength = Math.round(
    myMessages.reduce((sum, m) => sum + m.length, 0) / myMessages.length)

  const punjabi = myMessages.filter(m =>
    /[ਅ-ਹ]|bhai|yaar|yr|paji|kro|kra|aa\b|ni\b|ha\b/i.test(m)).length
  const hindi = myMessages.filter(m =>
    /[अ-ह]|bhai|yaar|haan|nahi|kar|karo/i.test(m)).length
  const english = myMessages.filter(m =>
    /^[a-zA-Z0-9\s.,!?'"]+$/.test(m)).length

  const dominant = punjabi > hindi && punjabi > english ? 'punjabi_hinglish'
    : hindi > english ? 'hindi_hinglish'
    : 'english'

  const examples = myMessages
    .filter(m => m.length < 100)
    .slice(-15)

  const style = {
    personKey,
    examples,
    language: dominant,
    avgLength,
    updatedAt: new Date().toISOString(),
  }

  try {
    fss.mkdirSync(path.join(os.homedir(), '.junior', 'style_cache'), { recursive: true })
    fss.writeFileSync(cacheFile, JSON.stringify(style, null, 2))
  } catch {}

  return style
}
