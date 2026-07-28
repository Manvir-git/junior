import fs from 'fs/promises'
import { readFileSync } from 'fs'
import path from 'path'
import { FILES, MEMORY_FILES, MEMORY_FACTS_DIR } from '../constants.js'
import { getProtectedKeys } from '../memory/behavioral/schema.js'
import { writeFact, validateFact, isProtectedKey, DEFAULT_TTL, canonKey, canonCategory, fuzzyMatchKey } from '../memory/factMemory.js'
import { writeJsonAtomic } from '../utils/atomicWrite.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const INDEX_FILE = MEMORY_FILES.INDEX
const CORE_FILE  = FILES.IDENTITY_CORE

let _identityCache = null
function loadIdentityCore() {
  if (_identityCache) return _identityCache
  try { _identityCache = JSON.parse(readFileSync(CORE_FILE, 'utf8')) } catch { _identityCache = {} }
  return _identityCache
}

async function readIndex() {
  try {
    return JSON.parse(await fs.readFile(INDEX_FILE, 'utf8'))
  } catch {
    return {}
  }
}

async function readMemoryFile(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch {
    return {}
  }
}

// Atomic write: these files ARE Manvir's long-term memory — a crash mid-write must never leave a
// truncated category file (readMemoryFile's catch would treat it as empty → data loss).
async function writeMemoryFile(filePath, obj) {
  writeJsonAtomic(filePath, obj)
}

function nowIST() {
  return new Date().toLocaleString('en-CA', {
    timeZone: 'Asia/Kolkata',
    hour12: false,
  }).replace(',', '')
}

async function ensureCategory(index, category) {
  if (!index[category]) {
    index[category] = {
      description: `Auto-created category for ${category}`,
      file: `${category}.json`,
    }
    await fs.mkdir(MEMORY_FACTS_DIR, { recursive: true })
    await writeMemoryFile(INDEX_FILE, index)
  }
  return path.join(MEMORY_FACTS_DIR, path.basename(index[category].file))
}

async function getMemoryIndex() {
  const index = await readIndex()
  const lines = Object.entries(index).map(([key, meta]) => `${key}: ${meta.description}`)
  return '[MEMORY INDEX]\n' + lines.join('\n')
}

async function loadContext(categories = [], query = '') {
  const index = await readIndex()
  const context = {}
  for (const cat of categories) {
    if (cat.includes('/')) {
      // slash syntax: "people/karam" → return only that key's data
      const [catName, keyName] = cat.split('/')
      if (!index[catName]) continue
      const filePath = path.join(MEMORY_FACTS_DIR, path.basename(index[catName].file))
      const data = await readMemoryFile(filePath)
      // exact first, then fuzzy — "people/harmander" must find "harmander_bhaji"
      const matchedKey = Object.keys(data).find(k => k.toLowerCase() === keyName.toLowerCase())
        || fuzzyMatchKey(Object.keys(data), keyName)
        || Object.keys(data).find(k => canonKey(k).startsWith(canonKey(keyName)))
      context[cat] = matchedKey ? data[matchedKey] : null
    } else {
      if (!index[cat]) { context[cat] = `unknown category — available: ${Object.keys(index).join(', ')}`; continue }
      const filePath = path.join(MEMORY_FACTS_DIR, path.basename(index[cat].file))
      const data = await readMemoryFile(filePath)
      if (!query) {
        context[cat] = data
      } else {
        const relevant = extractRelevant(data, query)
        context[cat] = { description: index[cat].description, data: relevant }
      }
    }
  }
  return context
}

function extractRelevant(memoryData, query) {
  if (!query || Object.keys(memoryData).length === 0) return memoryData
  const queryLower = query.toLowerCase()
  const keys = Object.keys(memoryData)
  // WORD-boundary match — substring matching made 'age' fire inside 'message', 'dob' inside 'adobe' (audit #54)
  const qTokens = new Set(queryLower.split(/[^a-z0-9]+/).filter(Boolean))
  const directMatches = keys.filter(k => {
    const kt = k.toLowerCase().split('_').filter(Boolean)
    return kt.every(t => qTokens.has(t)) || qTokens.has(k.toLowerCase())
  })
  if (directMatches.length > 0) {
    return directMatches.reduce((acc, k) => { acc[k] = memoryData[k]; return acc }, {})
  }
  const sorted = keys.filter(k => memoryData[k]?.last_updated)
    .sort((a, b) => (memoryData[b].last_updated || '').localeCompare(memoryData[a].last_updated || ''))
  const topKeys = sorted.slice(0, 3)
  if (topKeys.length === 0) return memoryData
  return topKeys.reduce((acc, k) => { acc[k] = memoryData[k]; return acc }, {})
}

// The model sometimes passes key="manvir" + field=<the real fact name> — that nests a blob
// under "manvir" and recall/delete never find it. Flatten: the field IS the key.
function unpackSelfKey(key, field) {
  if (/^(manvir|me|my|self|user)$/i.test(String(key).trim()) && field && field !== 'value') {
    return { key: field, field: 'value' }
  }
  return { key, field: field || 'value' }
}

async function addMemory(category, key, field, value) {
  // Guard: reject command-artifacts / empty / echo values before they ever hit disk. Same
  // validateFact used by writeFact + extraction, so every write path is protected.
  if (!validateFact(field, value)) {
    return `Skipped — "${value}" looks like a command or transient note, not a durable fact.`
  }
  ;({ key, field } = unpackSelfKey(key, field))
  // addMemory IS the explicit "remember this" tool — the one path that legitimately carries user-level
  // trust. Flat facts route through writeFact so they get EVERY guard (closed categories, trust
  // hierarchy, protected keys, blob protection, lock, atomic+backup) instead of bypassing them all.
  if (field === 'value') {
    const r = writeFact(category, key, value, { source: 'user' })
    if (!r) return `NOT SAVED — the ${category} store is unreadable right now. Tell the user.`
    if (r.deflected) return `NOT SAVED — "${key}" is protected (${r.reason}). Tell the user it wasn't changed.`
    return `Saved ${canonCategory(category)}/${canonKey(key)} = "${String(value).slice(0, 80)}"`
  }
  const cat = canonCategory(category)                     // closed vocab on the blob path too
  if (isProtectedKey(canonKey(field)) || isProtectedKey(canonKey(key))) return `NOT SAVED — "${key}.${field}" is a protected identity field.`
  const index = await readIndex()
  const filePath = await ensureCategory(index, cat)
  const existing = await readMemoryFile(filePath)
  const existingKey = fuzzyMatchKey(Object.keys(existing), key) || canonKey(key)

  if (!existing[existingKey] || typeof existing[existingKey] !== 'object') existing[existingKey] = {}

  // UPSERT — "add but it exists" friction made the model retry in circles; a personal fact
  // store has one truth per key, so add and update are the same write.
  const verb = existing[existingKey][field] !== undefined ? 'Updated' : 'Added'
  existing[existingKey][field] = value
  existing[existingKey].last_updated = nowIST()
  if (!existing[existingKey].source) existing[existingKey].source = 'user'   // provenance stamp — trust guard needs it
  await writeMemoryFile(filePath, existing)
  return `${verb} ${cat}/${existingKey}.${field} = "${value}"`
}

async function updateMemory(category, key, field, value) {
  ;({ key, field } = unpackSelfKey(key, field))
  const index = await readIndex()
  if (!index[category]) return `Category "${category}" does not exist.`

  const filePath = path.join(MEMORY_FACTS_DIR, path.basename(index[category].file))
  const existing = await readMemoryFile(filePath)
  const existingKey = fuzzyMatchKey(Object.keys(existing), key) || canonKey(key)
  const normalizedField = field.toLowerCase().trim()

  if (!existing[existingKey] || typeof existing[existingKey] !== 'object') existing[existingKey] = {}
  const verb = existing[existingKey][normalizedField] !== undefined ? 'Updated' : 'Added'
  existing[existingKey][normalizedField] = value
  existing[existingKey].last_updated = nowIST()
  await writeMemoryFile(filePath, existing)
  return `${verb} ${category}/${existingKey}.${normalizedField} = "${value}"`
}

async function deleteMemory(category, key, field = null) {
  ;({ key, field } = unpackSelfKey(key, field))
  const index = await readIndex()
  if (!index[category]) return `Category "${category}" does not exist.`

  const filePath = path.join(MEMORY_FACTS_DIR, path.basename(index[category].file))
  const existing = await readMemoryFile(filePath)
  const existingKey = fuzzyMatchKey(Object.keys(existing), key)

  if (!existingKey) {
    // Honest failure the model can't gloss over — "Done." after a miss buried the truth.
    return `NOT DELETED — no memory matching "${key}" exists in ${category}. Tell the user you couldn't find it.`
  }

  if (field && field !== 'value' && existing[existingKey]?.[field] !== undefined) {
    delete existing[existingKey][field]
    await writeMemoryFile(filePath, existing)
    return `Deleted field "${field}" from ${category}/${existingKey}`
  }
  delete existing[existingKey]
  await writeMemoryFile(filePath, existing)
  // CROSS-STORE FORGET (audit: fragmented forget = privacy bug) — deleting a PERSON from a facts file
  // must also purge the rich people store, aliases, summaries, DM memory and semantic lines, or the
  // person keeps being injected into every prompt from the stores this delete never touched.
  if (category === 'people' || category === 'relationships') {
    try {
      const { forgetPersonEverywhere } = await import('../memory/forget.js')
      const r = forgetPersonEverywhere(existingKey)
      if (r.removedFrom?.length) return `Deleted ${category}/${existingKey} — and forgot them everywhere (${r.removedFrom.join(', ')})`
    } catch (e) { console.warn('[memory] cross-store forget:', e.message) }
  }
  return `Deleted ${category}/${existingKey} entirely`
}

async function extractAndSaveMemory(userMessage, assistantResponse = '') {
  const ops = []
  try {
    // STEP 1 — Classify the message before hitting Ollama
    const msgLower = (userMessage || '').toLowerCase().trim()
    const isCommand = /^(open|play|send|email|remind|search|find|get|check|show|fetch|start|stop|create|make|set|turn|read|write|delete|close|quit|kill|list|add|update|download|upload|run|launch|navigate|call|book|schedule|move|copy|save|pause|next|previous|volume|mute|reply|forward|share|import|export|summarize|translate|convert)\b/.test(msgLower)
      || /\b(remind me|open |play |send |search for)\b/.test(msgLower)
    if (isCommand) {
      console.log('[memory] skipped — command detected')
      return []
    }
    // Question gate — English + romanized Hindi/Punjabi question words (kya/kaun/kab/kahan/kyun/kaise/
    // kitna) so non-English questions are skipped too, not sent to a wasted extraction.
    const isQuestion = /^(what|who|when|where|why|how|is there|are there|is it|can you|do you|does|did|will|would|should|could|tell me|can i|am i)\b/.test(msgLower)
      || msgLower.endsWith('?')
      || /\b(kya|kaun|kaunsa|kab|kahan|kahaan|kyun|kyu|kaise|kaisa|kaisi|kitna|kitne|kinne)\b/.test(msgLower)
      || /क्या|कब|कहा|कौन|क्यो|कैस|कितन/.test(userMessage)   // क्या/कब/कहा/कौन/क्यो/कैस/कितन
      || /ਕੀ|ਕਿੱਥ|ਕੌਣ|ਕਿਉ|ਕਿਵ|ਕਿੰ/.test(userMessage)   // ਕੀ/ਕਿੱਥ/ਕੌਣ/ਕਿਉ/ਕਿਵ/ਕਿੰ
    if (isQuestion) {
      console.log('[memory] skipped — question detected')
      return []
    }
    // STEP 1.5 — POSITIVE fact-signal gate: only pay for an LLM extraction when the message is
    // fact-shaped. Greetings/chit-chat ("hey", "thanks", "nice") passed the command/question gates
    // and burned an ollama round-trip on EVERY message just to return [] (1-2s of the latency on
    // trivial turns). Facts are statements about someone/something enduring — detectable by pattern.
    // MULTILINGUAL (was English-only → Punjabi/Hindi facts were NEVER saved, Manvir's #1 "knows me" gap):
    // add romanized Hindi/Punjabi fact markers + Devanagari/Gurmukhi presence (a statement in either
    // script that got past the command/question gates is almost always a fact worth checking).
    const hasFactSignal = msgLower.length >= 8 && (
      /\b(my|our|i'?m|i am|i work|i live|i moved|i have|i got|i like|i love|i hate|i prefer|i usually|i always|i never|remember|call me|note that)\b/.test(msgLower)
      || /\b(lives? in|works? (at|for)|moved to|birthday|anniversary|married|engaged|studies|studied|graduat|is my|are my|favou?rite)\b/.test(msgLower)
      // romanized Hindi/Punjabi: mera/meri/mere/mujhe/mainu/main (my/I) + pasand/rehta/rehnda/kaam/kamm/
      // padhda/naam/yaad rakh/hamesha (like/live/work/study/name/remember/always)
      || /\b(mera|meri|mere|hamara|hamari|mujhe|mainu|mainoo|main|mai)\b/.test(msgLower)
      || /\b(pasand|pasandeeda|pyaar|nafrat|rehta|rehti|rehnda|rehndi|kaam karta|kamm karda|padhta|padhda|padhdi|naam|yaad rakh|hamesha|kabhi nahi|kade nahi)\b/.test(msgLower)
      // Devanagari (Hindi) / Gurmukhi (Punjabi) script present → treat as a candidate statement
      || /[ऀ-ॿ]/.test(userMessage)
      || /[਀-੿]/.test(userMessage)
    )
    if (!hasFactSignal) {
      console.log('[memory] skipped — no fact signal')
      return []
    }

    // STEP 2 — Extract facts via Ollama
    const contextLines = [`User said: "${userMessage}"`]
    if (assistantResponse) contextLines.push(`Assistant said: "${assistantResponse.slice(0, 300)}"`)

    const messages = [
      {
        role: 'system',
        content: 'You are a fact extractor. Return ONLY a valid JSON array of objects. No explanation, no markdown fences, no extra text. If nothing to extract, return []',
      },
      {
        role: 'user',
        content: `Extract persistent facts (true in 6 months) from this message. Skip commands, questions, reminders, one-time events, time-references like "tomorrow".

${contextLines.join('\n')}

Return a JSON array. Each object must have exactly: category, key, value. Use lowercase_underscore for keys.

Examples of CORRECT output:
"my favourite food is rajma chawal" → [{"category":"preferences","key":"favourite_food","value":"rajma chawal"}]
"karam moved to Delhi" → [{"category":"people","key":"karam_location","value":"Delhi"}]
"I usually sleep late" → [{"category":"behaviour","key":"sleep_habit","value":"sleeps late"}]
"I now work at Google" → [{"category":"personal","key":"employer","value":"Google"}]
"Priya lives in Mumbai" → [{"category":"people","key":"priya_city","value":"Mumbai"}]

Category rules:
- Manvir's facts → "personal" (work, family, education) or "behaviour" (habits) or "preferences" (likes/dislikes)
- Another person's facts → "people" (key = personname_field)
- Career targets → "goals"; scheduled events → "schedule"

If no persistent fact, return exactly: []`,
      },
    ]

    console.log('[memory] extracting facts via ollama')
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODELS.GEMMA, messages, stream: false,
                             options: { temperature: 0, num_predict: 220 } }),   // facts arrays are tiny — don't let gemma pad
      // extraction is auxiliary — it must never hang the turn on a stuck socket
      signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
    const data = await res.json()
    const raw = (data.message?.content || '[]').replace(/```json|```/g, '').trim()
    console.log('[memory] extractor raw:', raw.slice(0, 200))

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      const arrMatch = raw.match(/\[[\s\S]*\]/)
      try { parsed = arrMatch ? JSON.parse(arrMatch[0]) : [] } catch { return [] }
    }
    if (!Array.isArray(parsed)) return []

    const facts = parsed
      .map(item => typeof item === 'string' ? (() => { try { return JSON.parse(item) } catch { return null } })() : item)
      .filter(f => f && typeof f === 'object' && f.category && f.key && f.value !== undefined)

    console.log(`[memory] ${facts.length} fact(s) extracted`)

    // STEP 3 — Validate and persist each fact
    for (const fact of facts) {
      const key = String(fact.key).toLowerCase().trim()
      const value = fact.value

      // a. validateFact
      if (!validateFact(key, value)) {
        console.log(`[memory] validateFact rejected: ${key}`)
        continue
      }

      // b. isProtectedKey
      if (isProtectedKey(key)) {
        console.log(`[memory] skipped — protected key: ${key}`)
        continue
      }

      // c+d. writeFact with TTL
      try {
        const ttl_days = DEFAULT_TTL[fact.category] ?? 365
        // source:'extracted' — this is a MODEL's guess from conversation, not the user's explicit word.
        // Labeling it 'user' inverted the whole trust model (audit 2026-07-28): guesses outranked and
        // overwrote genuinely user-stated facts. Provenance labels must tell the truth.
        writeFact(fact.category, key, value, { source: 'extracted', confidence: 0.8, ttl_days })
        console.log(`[memory] saved ${fact.category}/${key}`)
        ops.push(`Saved ${fact.category}/${key} = "${String(value).slice(0, 60)}"`)
      } catch (err) {
        console.warn(`[memory] writeFact failed for ${fact.category}/${key}:`, err.message)
      }
    }
  } catch (err) {
    console.warn('[memory] extractAndSaveMemory failed:', err.message)
  }
  return ops
}

export { getMemoryIndex, loadContext, addMemory, updateMemory, deleteMemory, extractAndSaveMemory }
