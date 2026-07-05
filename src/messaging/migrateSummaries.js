#!/usr/bin/env node
'use strict'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { homedir } from 'os'
import {
  toPersonKey, assignTags, extractKeywords, extractEntities,
  scoreImportance, detectOpenLoops, detectThreads, buildPersonNameMap,
} from './summaryUtils.js'

const JUNIOR_HOME      = path.join(homedir(), '.junior')
const SOURCE_FILE      = path.join(JUNIOR_HOME, 'message_summaries.jsonl')
const SUMMARIES_DIR    = path.join(JUNIOR_HOME, 'summaries')
const PEOPLE_DIR       = path.join(SUMMARIES_DIR, 'people')
const GROUPS_DIR       = path.join(SUMMARIES_DIR, 'groups')
const OPEN_LOOPS_FILE  = path.join(SUMMARIES_DIR, '_open_loops.jsonl')
const MOOD_TIMELINE    = path.join(SUMMARIES_DIR, '_mood_timeline.jsonl')

// ── Setup dirs ────────────────────────────────────────────────────────────────

for (const dir of [SUMMARIES_DIR, PEOPLE_DIR, GROUPS_DIR]) {
  fs.mkdirSync(dir, { recursive: true })
}

// ── Load source ───────────────────────────────────────────────────────────────

const raw = fs.readFileSync(SOURCE_FILE, 'utf8')
const lines = raw.split('\n').filter(l => l.trim())

const personNameMap = buildPersonNameMap()

// ── Enrich a direct summary ───────────────────────────────────────────────────

function enrich(entry) {
  return {
    // Identity
    id:           crypto.randomUUID(),
    savedAt:      entry.savedAt,
    contact:      entry.contact,
    chatName:     entry.chatName,
    source:       entry.source,

    // Time
    startedAt:    entry.startedAt,
    endedAt:      entry.endedAt,
    messageCount: entry.messageCount,

    // Content
    topic:               entry.topic,
    summary:             entry.summary,
    manvirState:         entry.manvirState,
    otherTone:           entry.otherTone,
    keyInfo:             entry.keyInfo || [],
    actionNeeded:        entry.actionNeeded || false,
    actionDescription:   entry.actionDescription || null,
    urgency:             entry.urgency || 'low',
    relationshipSignal:  entry.relationshipSignal || null,

    // Search
    tags:     assignTags(entry),
    keywords: extractKeywords(entry),
    entities: extractEntities(entry, personNameMap),

    // Threading (filled after thread detection)
    thread_id:       null,
    thread_position: null,

    // Scoring
    importance:  scoreImportance(entry),
    stale:       false,

    // State signal
    manvir_mood_signal: entry.manvirState || null,
  }
}

// ── Process all lines ─────────────────────────────────────────────────────────

const byPerson = {}   // key → enriched[]
const groupEntries = []
const allOpenLoops = []
const moodSignals = []

let totalParsed = 0
let totalSkipped = 0

for (const line of lines) {
  let entry
  try { entry = JSON.parse(line) } catch { totalSkipped++; continue }
  totalParsed++

  if (entry.type === 'group') {
    groupEntries.push(entry)
    continue
  }

  const enriched = enrich(entry)
  const key = toPersonKey(entry.chatName || '')

  if (!byPerson[key]) byPerson[key] = []
  byPerson[key].push(enriched)

  // Open loop detection
  const loops = detectOpenLoops(entry)
  for (const loop of loops) {
    const daysPending = Math.floor((Date.now() - new Date(entry.endedAt).getTime()) / 86400000)
    allOpenLoops.push({
      id:           crypto.randomUUID(),
      type:         loop.type,
      contact:      key,
      contact_name: entry.chatName || key,
      description:  loop.description,
      source_id:    enriched.id,
      detectedAt:   entry.savedAt,
      days_pending: daysPending,
      status:       'pending',
      reminder_sent: false,
      resolvedAt:   null,
    })
  }

  // Mood timeline
  if (entry.manvirState) {
    moodSignals.push({
      savedAt:   entry.savedAt,
      contact:   entry.chatName || key,
      mood:      entry.manvirState,
      source_id: enriched.id,
    })
  }
}

// ── Thread detection per person ───────────────────────────────────────────────

let totalThreads = 0
const sampleThreads = []

for (const [key, summaries] of Object.entries(byPerson)) {
  const threads = detectThreads(summaries)
  totalThreads += threads.length

  for (const thread of threads) {
    const tid = `${key}_${thread.id}`
    thread.items.forEach((s, idx) => {
      s.thread_id       = tid
      s.thread_position = idx + 1
    })
    if (sampleThreads.length < 3) {
      sampleThreads.push({
        thread_id:    tid,
        person:       key,
        length:       thread.items.length,
        topic_sample: thread.items[0].topic,
      })
    }
  }
}

// ── Write per-person files ────────────────────────────────────────────────────

for (const [key, summaries] of Object.entries(byPerson)) {
  const filePath = path.join(PEOPLE_DIR, `${key}.jsonl`)
  const content  = summaries.map(s => JSON.stringify(s)).join('\n') + '\n'
  const tmp = filePath + '.tmp'
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, filePath)
}

// ── Write groups ──────────────────────────────────────────────────────────────

const groupsPath = path.join(GROUPS_DIR, '_all_groups.jsonl')
const groupTmp   = groupsPath + '.tmp'
fs.writeFileSync(groupTmp, groupEntries.map(e => JSON.stringify(e)).join('\n') + '\n')
fs.renameSync(groupTmp, groupsPath)

// ── Write open loops ──────────────────────────────────────────────────────────

const loopTmp = OPEN_LOOPS_FILE + '.tmp'
fs.writeFileSync(loopTmp, allOpenLoops.map(l => JSON.stringify(l)).join('\n') + '\n')
fs.renameSync(loopTmp, OPEN_LOOPS_FILE)

// ── Write mood timeline ───────────────────────────────────────────────────────

const moodTmp = MOOD_TIMELINE + '.tmp'
fs.writeFileSync(moodTmp, moodSignals.map(s => JSON.stringify(s)).join('\n') + '\n')
fs.renameSync(moodTmp, MOOD_TIMELINE)

// ── Report ────────────────────────────────────────────────────────────────────

const directTotal = Object.values(byPerson).reduce((s, a) => s + a.length, 0)

console.log('\n── Migration complete ──────────────────────────────────')
console.log(`Total lines read:     ${totalParsed + totalSkipped}`)
console.log(`Parsed OK:            ${totalParsed}`)
console.log(`Direct summaries:     ${directTotal}`)
console.log(`Group summaries:      ${groupEntries.length}`)
console.log(`People files created: ${Object.keys(byPerson).length}`)
console.log(`Open loops detected:  ${allOpenLoops.length}`)
console.log(`Threads detected:     ${totalThreads}`)
console.log(`Mood signals:         ${moodSignals.length}`)

if (allOpenLoops.length > 0) {
  console.log('\n── Sample open loops ───────────────────────────────────')
  for (const loop of allOpenLoops.slice(0, 3)) {
    console.log(`  [${loop.type}] ${loop.contact_name}: "${loop.description}" (${loop.days_pending}d ago)`)
  }
}

if (sampleThreads.length > 0) {
  console.log('\n── Sample threads ──────────────────────────────────────')
  for (const t of sampleThreads) {
    console.log(`  ${t.thread_id}: ${t.length} convos, topic: "${t.topic_sample}"`)
  }
}

console.log('────────────────────────────────────────────────────────\n')
