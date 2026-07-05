'use strict'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { homedir } from 'os'
import { buildPersonNameMap } from './summaryUtils.js'

const JUNIOR_HOME     = path.join(homedir(), '.junior')
const SUMMARIES_DIR   = path.join(JUNIOR_HOME, 'summaries')
const PEOPLE_DIR      = path.join(SUMMARIES_DIR, 'people')
const OPEN_LOOPS_FILE = path.join(SUMMARIES_DIR, '_open_loops.jsonl')
const MOOD_TIMELINE   = path.join(SUMMARIES_DIR, '_mood_timeline.jsonl')

// ── File helpers ──────────────────────────────────────────────────────────────

function readJsonl(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8')
      .split('\n').filter(l => l.trim())
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch {
    return []
  }
}

function writeJsonl(filePath, entries) {
  const tmp = filePath + '.tmp'
  fs.writeFileSync(tmp, entries.map(e => JSON.stringify(e)).join('\n') + '\n')
  fs.renameSync(tmp, filePath)
}

function allPersonFiles() {
  try {
    return fs.readdirSync(PEOPLE_DIR)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => path.join(PEOPLE_DIR, f))
  } catch { return [] }
}

// ── Main retrieval ────────────────────────────────────────────────────────────

export function retrieveSummaries(query = {}) {
  const { person, keywords = [], tags = [], limit = 5, since = null, importance = null } = query

  let entries = []
  if (person) {
    // FIX 3: try exact match first, then prefix match
    const exactFile = path.join(PEOPLE_DIR, `${person}.jsonl`)
    if (fs.existsSync(exactFile)) {
      entries = readJsonl(exactFile)
    } else {
      // prefix match: "karam" finds "karam_chd.jsonl"
      const allFiles = fs.readdirSync(PEOPLE_DIR).filter(f => f.endsWith('.jsonl'))
      const matched = allFiles.filter(f => f.startsWith(person + '_') || f.startsWith(person + '.'))
      for (const f of matched) entries.push(...readJsonl(path.join(PEOPLE_DIR, f)))
    }
  } else {
    for (const file of allPersonFiles()) {
      entries.push(...readJsonl(file))
    }
  }

  // Filter
  if (tags.length > 0)
    entries = entries.filter(e => Array.isArray(e.tags) && tags.some(t => e.tags.includes(t)))
  if (since)
    entries = entries.filter(e => new Date(e.savedAt) >= since)
  if (importance)
    entries = entries.filter(e => e.importance === importance)

  const importanceScore = { high: 1.0, medium: 0.6, low: 0.2 }
  const now = Date.now()

  const scored = entries.map(e => {
    const daysSince = (now - new Date(e.savedAt).getTime()) / 86400000
    const recencyScore = 1 / (1 + daysSince / 30)

    let keywordScore = 0
    if (keywords.length > 0) {
      const text = [e.topic, e.summary, ...(e.keyInfo || []), ...(e.keywords || [])].join(' ').toLowerCase()
      const matched = keywords.filter(k => text.includes(k.toLowerCase())).length
      keywordScore = matched / keywords.length
    }

    const impScore = importanceScore[e.importance] ?? 0.2
    const final = keywords.length
      ? keywordScore * 0.5 + recencyScore * 0.3 + impScore * 0.2
      : recencyScore * 0.6 + impScore * 0.4

    return { entry: e, score: final }
  })

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(s => s.entry)
}

// ── Person summaries ──────────────────────────────────────────────────────────

export function getPersonSummaries(personKey, limit = 10) {
  return readJsonl(path.join(PEOPLE_DIR, `${personKey}.jsonl`))
    .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
    .slice(0, limit)
}

// ── Open loops ────────────────────────────────────────────────────────────────

export function getOpenLoops(personKey = null) {
  const now = Date.now()
  const ninetyDaysAgo = now - 90 * 86400000

  // FIX 2: recalculate days_pending at read time, filter to last 90 days only
  let loops = readJsonl(OPEN_LOOPS_FILE)
    .filter(l => l.status === 'pending')
    .filter(l => new Date(l.detectedAt || l.savedAt).getTime() >= ninetyDaysAgo)
    .map(l => ({
      ...l,
      days_pending: Math.floor((now - new Date(l.detectedAt || l.savedAt).getTime()) / 86400000),
    }))

  if (personKey) loops = loops.filter(l => l.contact === personKey)

  return loops.sort((a, b) => b.days_pending - a.days_pending)
}

export function resolveLoop(loopId, resolution = 'done') {
  const loops = readJsonl(OPEN_LOOPS_FILE)
  const idx = loops.findIndex(l => l.id === loopId)
  if (idx === -1) return null
  loops[idx] = { ...loops[idx], status: resolution, resolvedAt: new Date().toISOString() }
  writeJsonl(OPEN_LOOPS_FILE, loops)
  return loops[idx]
}

// ── Mood timeline ─────────────────────────────────────────────────────────────

export function getMoodTimeline(since = null) {
  let entries = readJsonl(MOOD_TIMELINE)
  if (since) entries = entries.filter(e => new Date(e.savedAt) >= since)
  return entries.sort((a, b) => new Date(a.savedAt) - new Date(b.savedAt))
}

// ── FIX 1: Person map built from actual files on disk ─────────────────────────

function buildFilePersonMap() {
  const map = {}
  try {
    const files = fs.readdirSync(PEOPLE_DIR).filter(f => f.endsWith('.jsonl'))
    for (const f of files) {
      const key = f.replace(/\.jsonl$/, '')
      // full key maps to itself
      map[key] = key
      // first segment before first underscore maps to full key
      const first = key.split('_')[0]
      if (first && first.length > 2 && !map[first]) map[first] = key
    }
  } catch {}
  return map
}

// ── Natural language query parser ─────────────────────────────────────────────

export function parseQuery(naturalLanguage) {
  const text    = naturalLanguage.toLowerCase()
  const fileMap = buildFilePersonMap()   // "karam" → "karam_chd", etc.

  let person = null
  // Try longest match first to avoid "har" matching before "harmander_bhaji"
  const sorted = Object.keys(fileMap).sort((a, b) => b.length - a.length)
  for (const name of sorted) {
    if (text.includes(name)) { person = fileMap[name]; break }
  }

  const stopWords = new Set(['remember','when','what','did','say','about','ever','mention','happened','with','told','me'])
  const keywords = text
    .split(/\s+/)
    .filter(w => w.length > 2 && !stopWords.has(w) && !/^[^a-z]/.test(w))
    .filter(w => !person?.startsWith(w) && w !== person)

  const tags = []
  if (/money|pay|lakh|₹|rs|transaction/.test(text)) tags.push('financial')
  if (/code|ai|api|tool|github|mcp/.test(text))      tags.push('technical')
  if (/job|placement|salary|interview/.test(text))    tags.push('career')
  if (/feel|personal|family/.test(text))              tags.push('personal')

  return { person, keywords, tags, limit: 5, since: null, importance: null }
}

// ── Format for agent context ──────────────────────────────────────────────────

export function formatPersonContext(summaries, loops, maxChars = 500) {
  if (!summaries.length && !loops.length) return null

  const parts = []
  const name = summaries[0]?.chatName || 'them'
  parts.push(`Recent context for ${name}:`)

  for (const s of summaries.slice(0, 3)) {
    const date = new Date(s.startedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
    parts.push(`- ${date}: ${s.topic} — ${(s.summary || '').slice(0, 120)}`)
  }

  for (const loop of loops.slice(0, 2)) {
    parts.push(`Open: ${loop.description} (${loop.days_pending}d pending)`)
  }

  let result = parts.join('\n')
  if (result.length > maxChars) result = result.slice(0, maxChars - 3) + '...'
  return result
}

// ── Format retrieval results as readable text ─────────────────────────────────

export function formatResults(results) {
  if (!results.length) return 'No matching conversations found.'

  return 'Here\'s what I found:\n\n' + results.map(r => {
    const date = new Date(r.startedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
    const lines = [
      `[${date}] Conversation with ${r.chatName}:`,
      `Topic: ${r.topic}`,
      `Summary: ${r.summary || '—'}`,
    ]
    if (r.keyInfo?.length) lines.push(`Key info: ${r.keyInfo.join(', ')}`)
    if (r.actionNeeded) lines.push(`Action needed: ${r.actionDescription}`)
    return lines.join('\n')
  }).join('\n---\n')
}
