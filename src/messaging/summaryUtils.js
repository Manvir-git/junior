'use strict'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const PEOPLE_FILE = path.join(process.cwd(), 'src', 'memory', 'people.json')

// ── Person key normalisation ──────────────────────────────────────────────────

export function toPersonKey(name) {
  return (name || 'unknown')
    .replace(/@[a-z0-9._-]+/gi, '')   // strip @s.whatsapp.net, @g.us, @c.us etc.
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    || 'unknown'
}

// Build name→key map from people.json at runtime
export function buildPersonNameMap() {
  const map = {}
  try {
    const people = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8'))
    for (const [key, person] of Object.entries(people)) {
      const name = (person.name || key).toLowerCase()
      map[name] = key
      // Also map first name alone
      const first = name.split(/[\s_]/)[0]
      if (first && first.length > 2) map[first] = key
    }
  } catch {}
  return map
}

// ── Tag assignment ────────────────────────────────────────────────────────────

export function assignTags(summary) {
  const tags = []
  const parts = [
    summary.topic || '',
    summary.summary || '',
    Array.isArray(summary.keyInfo) ? summary.keyInfo.join(' ') : '',
  ]
  const text = parts.join(' ').toLowerCase()

  if (/\d+k|\d+ lakh|payment|transaction|borrow|credit|debit|money|rupee|₹|rs\.?/i.test(text))
    tags.push('financial')
  if (/mcp|claude|ai|model|code|junior|api|server|tool|github|node|python|ollama/i.test(text))
    tags.push('technical')
  if (/placement|job|juspay|microsoft|referral|lpa|salary|interview|offer/i.test(text))
    tags.push('career')
  if (/feel|anxious|stress|family|personal|relationship|love|miss|emotional/i.test(text))
    tags.push('personal')
  if (/meet|plan|schedule|call|pickup|arrive|come|bring|time|location/i.test(text))
    tags.push('logistics')

  return tags.length ? tags : ['casual']
}

// ── Keyword extraction ────────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  'the','and','is','to','a','an','in','of','for','that','this','with',
  'was','are','be','been','have','has','had','he','she','they','we',
  'his','her','their','our','it','its','at','on','by','as','from',
  'but','not','or','so','if','about','just','will','also','get','got',
  'did','do','does','said','says','would','could','should','may','might',
])

export function extractKeywords(summary) {
  const text = [
    summary.topic || '',
    summary.summary || '',
    Array.isArray(summary.keyInfo) ? summary.keyInfo.join(' ') : '',
  ].join(' ')

  const tokens = text.match(/\b[\w₹]+\b/g) || []
  const seen = new Set()
  const kw = []

  for (const t of tokens) {
    const lower = t.toLowerCase()
    if (STOP_WORDS.has(lower)) continue
    if (lower.length < 2) continue
    if (seen.has(lower)) continue
    seen.add(lower)
    kw.push(lower)
    if (kw.length >= 15) break
  }
  return kw
}

// ── Entity extraction ─────────────────────────────────────────────────────────

export function extractEntities(summary, personNameMap = {}) {
  const text = [
    summary.topic || '',
    summary.summary || '',
    Array.isArray(summary.keyInfo) ? summary.keyInfo.join(' ') : '',
  ].join(' ')

  const entities = new Set()

  // Match known person names
  for (const name of Object.keys(personNameMap)) {
    if (text.toLowerCase().includes(name)) entities.add(personNameMap[name])
  }

  // Capitalised multi-word phrases (possible names/companies)
  const capMatches = text.match(/\b[A-Z][a-z]+(?: [A-Z][a-z]+)+\b/g) || []
  for (const m of capMatches) entities.add(m)

  // Single known tech/org names
  const knownTerms = ['Juspay', 'Microsoft', 'Claude', 'Ollama', 'Junior', 'LPU', 'GitHub', 'Telegram', 'WhatsApp']
  for (const term of knownTerms) {
    if (text.includes(term)) entities.add(term)
  }

  return [...entities].slice(0, 10)
}

// ── Importance scoring ────────────────────────────────────────────────────────

export function scoreImportance(summary) {
  let score = 0
  const keyText = Array.isArray(summary.keyInfo) ? summary.keyInfo.join(' ') : ''

  if (/\d+k|\d+ lakh|payment/i.test(keyText)) score += 3
  if (summary.actionNeeded) score += 2
  if (summary.urgency === 'high') score += 3
  if (summary.urgency === 'medium') score += 1
  if (/deadline|urgent|asap|today|tomorrow/i.test(summary.topic || '')) score += 2
  if (summary.relationshipSignal) score += 1

  if (score >= 5) return 'high'
  if (score >= 2) return 'medium'
  return 'low'
}

// ── Open loop detection ───────────────────────────────────────────────────────

export function detectOpenLoops(summary) {
  const loops = []
  const text = [summary.summary || '', Array.isArray(summary.keyInfo) ? summary.keyInfo.join(' ') : ''].join(' ')

  const commitmentByThem = /will (call|message|send|schedule|come|bring|pay|let you know)|going to (call|send|schedule)|(call|message|send) you (later|tomorrow|tonight|soon)/i
  const commitmentByManvir = /manvir (said|will|going to|promised)|i will|i'll|i'm going to/i
  const followUpNeeded = /mentioned|considering|thinking about|planning to/i

  if (commitmentByThem.test(text)) {
    loops.push({
      type: 'commitment_by_them',
      description: summary.actionDescription || summary.topic || 'follow up',
    })
  } else if (commitmentByManvir.test(text)) {
    loops.push({
      type: 'commitment_by_manvir',
      description: summary.actionDescription || summary.topic || 'follow up',
    })
  } else if (summary.actionNeeded && followUpNeeded.test(text)) {
    loops.push({
      type: 'follow_up_needed',
      description: summary.actionDescription || summary.topic || 'follow up',
    })
  }

  return loops
}

// ── Thread detection ──────────────────────────────────────────────────────────

export function detectThreads(summaries) {
  // summaries sorted by startedAt ascending
  const sorted = [...summaries].sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt))
  const threads = []
  let currentThread = null
  let threadCounter = 0

  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]
    const topicWords = new Set((s.topic || '').toLowerCase().split(/\s+/).filter(w => w.length > 3 && !STOP_WORDS.has(w)))

    if (!currentThread) {
      threadCounter++
      currentThread = { id: `thread_${threadCounter}`, items: [s], topicWords }
      continue
    }

    const last = currentThread.items[currentThread.items.length - 1]
    const dayGap = (new Date(s.startedAt) - new Date(last.startedAt)) / 86400000
    const overlap = [...topicWords].filter(w => currentThread.topicWords.has(w)).length

    if (dayGap <= 7 && overlap >= 2) {
      currentThread.items.push(s)
      for (const w of topicWords) currentThread.topicWords.add(w)
    } else {
      threads.push(currentThread)
      threadCounter++
      currentThread = { id: `thread_${threadCounter}`, items: [s], topicWords }
    }
  }
  if (currentThread) threads.push(currentThread)

  return threads.filter(t => t.items.length > 1)
}
