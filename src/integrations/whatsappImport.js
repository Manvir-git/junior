import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { createRequire } from 'module'

const require  = createRequire(import.meta.url)
const AdmZip   = require('adm-zip')

const JUNIOR_DIR      = path.join(homedir(), '.junior')
const WHATSAPP_DIR    = path.join(homedir(), 'Downloads', 'whatsapp')
const VOICE_SAMPLES   = path.join(JUNIOR_DIR, 'voice_samples')
const REL_FILE        = path.join(JUNIOR_DIR, 'memory', 'facts', 'relationships.json')   // runtime store — repo copy purged (PII, audit 2026-07-28)
const VOICE_PROFILE   = path.join(JUNIOR_DIR, 'memory', 'voice_profile.json')

function __dirname_from_meta() {
  // ESM-compatible __dirname equivalent
  return path.join(homedir(), 'Documents', 'junior')
}

const REL_FILE_PATH   = path.join(homedir(), 'Documents', 'junior', 'src', 'memory', 'relationships.json')

const CONTACT_MAP = {
  'Karam Chd':       'karam',
  'Harmander Bhaji': 'harmander_bhaji',
  'Harmander 2':     'harmander_2',
  'Baldeep Bhabi':   'baldeep_bhabi',
  'Baldeep Bhabi ':  'baldeep_bhabi',
  'Bebe Ji':         'bebe_ji',
  'harjot Paji':     'harjot_paji',
  'Amrit Kharar':    'amrit',
  'Kushagar':        'kushagra',
  'Kushagar ':       'kushagra',
  'Manjot':          'manjot',
  'Zunaid':          'zunaid',
}

// Punjabi word markers for language detection
const PUNJABI_MARKERS = /\b(paji|bhai|bebe|ji|nahi|haan|karo|karda|kardi|teri|tenu|menu|oye|yaar|dost|sahi|galat|chal|jaa|aa|ho|hai|tha|thi|the|de|da|di|nu|ton|wala|wali|wale|naal|nale|ik|ek|koi|kuch|sab|lok|banda|munda|bandi|mundey|hlo)\b/gi

// ── Date/time parsing ─────────────────────────────────────────────────────────

// Handles: "[M/D/YY, HH:MM:SS AM/PM]" and "[DD/MM/YYYY, HH:MM:SS]"
const LINE_RE = /^\[(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?)\]\s+(.+?):\s+([\s\S]*)$/i

function parseDate(dateStr, timeStr) {
  try {
    const parts = dateStr.split('/')
    let m, d, y
    const p0 = parseInt(parts[0]), p1 = parseInt(parts[1])
    if (p1 > 12) {
      // Second element can't be a month → M/D/YY
      ;[m, d, y] = parts.map(Number)
    } else if (p0 > 12) {
      // First element can't be a month → DD/MM/YY
      ;[d, m, y] = parts.map(Number)
    } else {
      // Ambiguous: default M/D/YY (US locale iPhones)
      ;[m, d, y] = parts.map(Number)
    }
    if (y < 100) y += 2000

    const tmatch = timeStr.match(/(\d{1,2}):(\d{2}):(\d{2})(?:\s*([AP]M))?/i)
    if (!tmatch) return null
    let h = parseInt(tmatch[1])
    const min = parseInt(tmatch[2])
    const sec = parseInt(tmatch[3])
    const ampm = tmatch[4]?.toUpperCase()
    if (ampm === 'AM' && h === 12) h = 0
    if (ampm === 'PM' && h !== 12) h += 12

    return new Date(y, m - 1, d, h, min, sec)
  } catch { return null }
}

// ── Chat parser ───────────────────────────────────────────────────────────────

export async function parseWhatsAppChat(zipPath) {
  // Extract contact name from filename
  const filename = path.basename(zipPath, '.zip').replace('WhatsApp Chat - ', '').trim()
  const contactId = CONTACT_MAP[filename] ?? filename.toLowerCase().replace(/\s+/g, '_')

  // Extract txt from zip
  const zip = new AdmZip(zipPath)
  const entries = zip.getEntries()
  const txtEntry = entries.find(e => e.entryName.endsWith('.txt'))
  if (!txtEntry) throw new Error(`No .txt in ${zipPath}`)

  const rawText = zip.readAsText(txtEntry)
  const lines = rawText.split('\n')

  // Parse messages
  const messages = []
  let currentMsg = null

  for (const line of lines) {
    const match = line.match(LINE_RE)
    if (match) {
      if (currentMsg) messages.push(currentMsg)
      const ts = parseDate(match[1], match[2])
      currentMsg = {
        ts,
        sender: match[3].trim(),
        text:   match[4].trim(),
      }
    } else if (currentMsg && line.trim()) {
      // Continuation of previous message
      currentMsg.text += ' ' + line.trim()
    }
  }
  if (currentMsg) messages.push(currentMsg)

  // Filter valid messages (has timestamp, not system)
  const valid = messages.filter(m =>
    m.ts && !isNaN(m.ts.getTime()) &&
    !m.text.includes('Messages and calls are end-to-end encrypted') &&
    !m.text.includes('image omitted') || (m.ts && m.sender)
  )

  if (!valid.length) return null

  // Determine Manvir's name as it appears in the chat
  const senderCounts = {}
  for (const m of valid) senderCounts[m.sender] = (senderCounts[m.sender] || 0) + 1
  // Manvir Singh or similar
  const manvirName = Object.keys(senderCounts).find(s => /manvir/i.test(s)) ?? 'Manvir Singh'

  const manvirMsgs  = valid.filter(m => m.sender === manvirName)
  const contactMsgs = valid.filter(m => m.sender !== manvirName)

  if (!contactMsgs.length && !manvirMsgs.length) return null

  // ── Stats ─────────────────────────────────────────────────────────────────

  const firstMsg = valid[0]?.ts
  const lastMsg  = valid[valid.length - 1]?.ts
  const daysDiff = firstMsg && lastMsg ? Math.max(1, (lastMsg - firstMsg) / 86400000) : 1
  const monthsDiff = daysDiff / 30

  // Response time: contact sends, then Manvir replies within 4h
  const responseTimes = []
  for (let i = 0; i < valid.length - 1; i++) {
    const cur  = valid[i]
    const next = valid[i + 1]
    if (cur.sender !== manvirName && next.sender === manvirName && cur.ts && next.ts) {
      const gap = (next.ts - cur.ts) / 60000  // minutes
      if (gap > 0 && gap < 240) responseTimes.push(gap)
    }
  }
  const avgResponseMinutes = responseTimes.length
    ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length)
    : null

  // Conversation initiation: gap > 6h = new conversation
  let manvirInitiated = 0, contactInitiated = 0
  for (let i = 1; i < valid.length; i++) {
    const prev = valid[i - 1]
    const cur  = valid[i]
    if (!prev.ts || !cur.ts) continue
    const gapH = (cur.ts - prev.ts) / 3600000
    if (gapH >= 6) {
      if (cur.sender === manvirName) manvirInitiated++
      else contactInitiated++
    }
  }
  const totalConvos    = manvirInitiated + contactInitiated || 1
  const initiatedRatio = Math.round((manvirInitiated / totalConvos) * 100) / 100

  // Message length average
  const avgLength = manvirMsgs.length
    ? Math.round(manvirMsgs.reduce((s, m) => s + m.text.length, 0) / manvirMsgs.length)
    : 0

  // Language detection (on Manvir's messages)
  const sampleText = manvirMsgs.slice(0, 200).map(m => m.text).join(' ')
  const punjWords  = (sampleText.match(PUNJABI_MARKERS) || []).length
  const totalWords = sampleText.split(/\s+/).length
  const punjRatio  = punjWords / Math.max(1, totalWords)
  const languageMix = punjRatio > 0.2 ? 'punjabi' : punjRatio > 0.05 ? 'mixed' : 'english'

  // Emoji usage
  const emojiRe   = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu
  const emojiCount = (sampleText.match(emojiRe) || []).length
  const emojiUsage = emojiCount > 50 ? 'high' : emojiCount > 15 ? 'medium' : 'low'

  // Peak hour
  const hourCounts = {}
  for (const m of valid) {
    if (m.ts) {
      const h = m.ts.getHours()
      hourCounts[h] = (hourCounts[h] || 0) + 1
    }
  }
  const peakHour = Object.entries(hourCounts).sort((a, b) => b[1] - a[1])[0]?.[0]
    ? parseInt(Object.entries(hourCounts).sort((a, b) => b[1] - a[1])[0][0])
    : null

  // Relationship strength
  const msgsPerMonth  = valid.length / Math.max(1, monthsDiff)
  const daysSinceLast = lastMsg ? Math.floor((Date.now() - lastMsg.getTime()) / 86400000) : 999
  const strength      = msgsPerMonth > 100 ? 'close' : msgsPerMonth > 20 ? 'regular' : 'distant'
  const priority      = strength === 'close' ? 'highest' : strength === 'regular' ? 'high' : 'medium'

  const profile = {
    id:          contactId,
    displayName: filename,
    chatSource:  'whatsapp',
    stats: {
      totalMessages:       valid.length,
      manvirMessages:      manvirMsgs.length,
      contactMessages:     contactMsgs.length,
      initiatedByManvir:   initiatedRatio,
      avgResponseMinutes,
      firstMessageDate:    firstMsg?.toISOString() ?? null,
      lastMessageDate:     lastMsg?.toISOString()  ?? null,
      messagesPerMonth:    Math.round(msgsPerMonth),
      avgMessageLength:    avgLength,
      languageMix,
      peakHour,
      emojiUsage,
    },
    inferred: {
      relationshipStrength:  strength,
      communicationStyle:    `${languageMix}, ${avgLength < 40 ? 'brief' : avgLength < 100 ? 'medium' : 'detailed'}`,
      priority,
      lastInteractionDaysAgo: daysSinceLast,
    },
  }

  // ── Save voice samples ────────────────────────────────────────────────────
  if (!fs.existsSync(VOICE_SAMPLES)) fs.mkdirSync(VOICE_SAMPLES, { recursive: true })
  const voiceSample = manvirMsgs
    .filter(m => m.text.length > 3 && !m.text.includes('omitted'))
    .slice(0, 100)
    .map(m => m.text)
    .join('\n')
  if (voiceSample) {
    fs.writeFileSync(path.join(VOICE_SAMPLES, `${contactId}.txt`), voiceSample, 'utf8')
  }

  // ── Merge into relationships.json ─────────────────────────────────────────
  let rels = {}
  try { rels = JSON.parse(fs.readFileSync(REL_FILE_PATH, 'utf8')) } catch {}

  const existing = rels[contactId] ?? {}
  rels[contactId] = {
    ...existing,
    id:          contactId,
    displayName: filename,
    chatSource:  'whatsapp',
    stats:       profile.stats,
    inferred: {
      ...(existing.inferred ?? {}),
      ...profile.inferred,
    },
    lastUpdated: new Date().toISOString(),
  }

  fs.writeFileSync(REL_FILE_PATH, JSON.stringify(rels, null, 2), 'utf8')

  console.log(
    `[whatsapp] ${filename} (${contactId}): ` +
    `${valid.length} msgs | last ${daysSinceLast}d ago | ` +
    `strength: ${strength} | lang: ${languageMix}`
  )

  return profile
}

export async function importAllWhatsAppChats() {
  if (!fs.existsSync(WHATSAPP_DIR)) throw new Error(`${WHATSAPP_DIR} not found`)

  const zips = fs.readdirSync(WHATSAPP_DIR)
    .filter(f => f.endsWith('.zip'))
    .map(f => path.join(WHATSAPP_DIR, f))

  if (!zips.length) throw new Error('No .zip files found in ~/Downloads/whatsapp/')

  const results = []
  for (const zipPath of zips) {
    try {
      const profile = await parseWhatsAppChat(zipPath)
      if (profile) results.push(profile)
    } catch (err) {
      console.warn(`[whatsapp] skipping ${path.basename(zipPath)}: ${err.message}`)
    }
  }

  console.log(`[whatsapp] imported ${results.length} chats`)
  return results
}

export async function buildVoiceProfile() {
  if (!fs.existsSync(VOICE_SAMPLES)) return {}

  const files = fs.readdirSync(VOICE_SAMPLES).filter(f => f.endsWith('.txt'))
  const profile = {}

  for (const file of files) {
    const contactId = file.replace('.txt', '')
    const text = fs.readFileSync(path.join(VOICE_SAMPLES, file), 'utf8')
    const lines = text.split('\n').filter(l => l.trim().length > 2)
    if (!lines.length) continue

    // Greetings: first words of messages
    const greetWords = lines
      .map(l => l.trim().split(/\s+/)[0].toLowerCase())
      .filter(w => w.length > 1)
    const greetCounts = {}
    for (const w of greetWords) greetCounts[w] = (greetCounts[w] || 0) + 1
    const greetings = Object.entries(greetCounts)
      .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => w)

    const avgLen = Math.round(lines.reduce((s, l) => s + l.length, 0) / lines.length)

    const punjabi = (text.match(PUNJABI_MARKERS) || []).length
    const totalW  = text.split(/\s+/).length
    const punjRatio = punjabi / Math.max(1, totalW)
    const language  = punjRatio > 0.2 ? 'punjabi' : punjRatio > 0.05 ? 'mixed' : 'english'

    const emojiCount = (text.match(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}]/gu) || []).length
    const humor      = emojiCount / lines.length > 0.3 ? 'frequent' : emojiCount > 5 ? 'occasional' : 'rare'

    const formality = avgLen < 20 ? 'casual' : avgLen < 60 ? 'semi-formal' : 'formal'

    profile[contactId] = {
      greetings,
      style:     `${language}, ${formality}`,
      formality,
      language,
      humor,
      avgLength: avgLen < 40 ? 'short' : avgLen < 100 ? 'medium' : 'long',
    }
  }

  if (!fs.existsSync(path.join(JUNIOR_DIR, 'memory'))) {
    fs.mkdirSync(path.join(JUNIOR_DIR, 'memory'), { recursive: true })
  }
  fs.writeFileSync(VOICE_PROFILE, JSON.stringify(profile, null, 2), 'utf8')
  console.log(`[voice] profile built for ${Object.keys(profile).length} contacts`)
  return profile
}
