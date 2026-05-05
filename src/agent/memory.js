import fs from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PROJECT_ROOT = path.join(__dirname, '..', '..')
const INDEX_FILE = path.join(PROJECT_ROOT, 'src', 'memory', 'index.json')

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
      file: `src/memory/${category}.json`,
    }
    await fs.writeFile(INDEX_FILE, JSON.stringify(index, null, 2))
  }
  return path.join(PROJECT_ROOT, index[category].file)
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
    if (!index[cat]) continue
    const filePath = path.join(PROJECT_ROOT, index[cat].file)
    const data = await readMemoryFile(filePath)
    const relevant = extractRelevant(data, query)
    context[cat] = { description: index[cat].description, data: relevant }
  }
  return context
}

function extractRelevant(memoryData, query) {
  if (!query || Object.keys(memoryData).length === 0) return memoryData
  const queryLower = query.toLowerCase()
  const keys = Object.keys(memoryData)
  const directMatches = keys.filter(k => queryLower.includes(k.toLowerCase()))
  if (directMatches.length > 0) {
    return directMatches.reduce((acc, k) => { acc[k] = memoryData[k]; return acc }, {})
  }
  const sorted = keys.filter(k => memoryData[k]?.last_updated)
    .sort((a, b) => (memoryData[b].last_updated || '').localeCompare(memoryData[a].last_updated || ''))
  const topKeys = sorted.slice(0, 3)
  if (topKeys.length === 0) return memoryData
  return topKeys.reduce((acc, k) => { acc[k] = memoryData[k]; return acc }, {})
}

async function addMemory(category, key, field, value) {
  const index = await readIndex()
  const normalizedKey = key.toLowerCase().trim()
  const filePath = await ensureCategory(index, category)
  const existing = await readMemoryFile(filePath)

  const existingKey = Object.keys(existing).find(
    k => k.toLowerCase() === normalizedKey
  ) || normalizedKey

  if (!existing[existingKey]) existing[existingKey] = {}

  if (existing[existingKey][field] !== undefined) {
    return `Field "${field}" already exists for ${key}. Use updateMemory to change it.`
  }

  existing[existingKey][field] = value
  existing[existingKey].last_updated = nowIST()
  await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
  return `Added ${category}/${normalizedKey}.${field} = "${value}"`
}

async function updateMemory(category, key, field, value) {
  const index = await readIndex()
  const normalizedKey = key.toLowerCase().trim()

  if (!index[category]) return `Category "${category}" does not exist.`

  const filePath = path.join(PROJECT_ROOT, index[category].file)
  const existing = await readMemoryFile(filePath)

  const existingKey = Object.keys(existing).find(
    k => k.toLowerCase() === normalizedKey
  ) || normalizedKey

  const normalizedField = field.toLowerCase().trim()
  const now = nowIST()

  if (!existing[existingKey]) existing[existingKey] = {}

  // field doesn't exist — add it instead of failing (upsert behaviour)
  if (existing[existingKey][normalizedField] === undefined) {
    existing[existingKey][normalizedField] = value
    existing[existingKey].last_updated = now
    await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
    return `Added ${category}/${normalizedKey}.${normalizedField} = "${value}"`
  }

  existing[existingKey][normalizedField] = value
  existing[existingKey].last_updated = now
  await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
  return `Updated ${category}/${normalizedKey}.${normalizedField} = "${value}"`
}

async function deleteMemory(category, key, field = null) {
  const index = await readIndex()
  const normalizedKey = key.toLowerCase().trim()

  if (!index[category]) return `Category "${category}" does not exist.`

  const filePath = path.join(PROJECT_ROOT, index[category].file)
  const existing = await readMemoryFile(filePath)

  const existingKey = Object.keys(existing).find(
    k => k.toLowerCase() === normalizedKey
  )

  if (!existingKey) return `Key "${key}" not found in ${category}.`

  if (field) {
    if (existing[existingKey][field] === undefined) return `Field "${field}" not found for ${key}.`
    delete existing[existingKey][field]
    await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
    return `Deleted field "${field}" from ${category}/${normalizedKey}`
  } else {
    delete existing[existingKey]
    await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
    return `Deleted ${category}/${normalizedKey} entirely`
  }
}

async function extractAndSaveMemory(userMessage) {
  const ops = []
  try {
    const messages = [
      {
        role: 'system',
        content: 'You are a fact extractor. Return ONLY a valid JSON array. No explanation, no markdown.',
      },
      {
        role: 'user',
        content: `Extract facts from this message: "${userMessage}"

Return a JSON array like:
[{"category":"people","key":"karam","field":"works_at","value":"Myntra","source":"user"}]

Category rules:
- Facts about Manvir himself → category "personal", key describes the topic e.g. "family", "health", "education"
- Facts about another person → category "people", key = their name in lowercase
- Manvir's preferences, hobbies, likes → category "preferences", key describes topic
- Manvir's career goals, targets → category "goals", key describes topic
- Dates, events, deadlines → category "schedule", key describes event
- Manvir's habits, patterns, behaviour → category "behaviour", key describes pattern

Field and key must be lowercase with underscores.
Value must be a plain string.
Return [] if message is any of these:
- A question ("where does X work?", "who is X?")
- A greeting ("hi", "hello", "hey")
- A correction instruction ("change it", "update that", "fix it", "change it back", "i was testing")
- A task request ("fetch my emails", "set a reminder")
Only extract clearly stated facts.`,
      },
    ]

    console.log('[memory] using ollama for extraction')
    const res = await fetch('http://localhost:11434/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen2.5:7b', messages, stream: false }),
    })
    if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
    const data = await res.json()
    const response = data.message
    console.log('[memory] extractor raw:', response.content?.slice(0, 200))
    let raw = response.content || '[]'
    raw = raw.replace(/```json|```/g, '').trim()
    const facts = JSON.parse(raw)
    if (!Array.isArray(facts)) return []

    console.log(`[memory] extracted facts: ${facts.length}`)

    const SOURCE_PRIORITY = { user: 3, email: 2, notification: 1, observation: 0 }
    const now = new Date().toLocaleString('en-CA', {
      timeZone: 'Asia/Kolkata',
      hour12: false,
    }).replace(',', '')

    const index = await readIndex()

    for (const fact of facts) {
      if (!fact.category || !fact.key) continue
      if (!fact.field) fact.field = 'value'

      const normalizedKey = fact.key.toLowerCase().trim()
      const normalizedField = fact.field.toLowerCase().trim()

      // create category if new
      if (!index[fact.category]) {
        index[fact.category] = {
          description: `Auto-created category for ${fact.category}`,
          file: `src/memory/${fact.category}.json`,
        }
        await fs.writeFile(INDEX_FILE, JSON.stringify(index, null, 2))
      }

      const filePath = path.join(PROJECT_ROOT, index[fact.category].file)
      const existing = await readMemoryFile(filePath)

      const existingKey = Object.keys(existing).find(
        k => k.toLowerCase() === normalizedKey
      )

      // handle explicit delete
      if (fact.delete === true) {
        if (existingKey && existing[existingKey][normalizedField] !== undefined) {
          delete existing[existingKey][normalizedField]
          existing[existingKey].last_updated = now
          await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
          ops.push(`Deleted ${fact.category}/${normalizedKey}.${normalizedField}`)
        }
        continue
      }

      const newPriority = SOURCE_PRIORITY[fact.source] ?? 0

      if (!existingKey) {
        // key doesn't exist — add entire entry
        existing[normalizedKey] = {
          [normalizedField]: fact.value,
          last_updated: now,
          source: fact.source || 'user',
        }
        await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
        ops.push(`Added ${fact.category}/${normalizedKey}.${normalizedField} = "${fact.value}"`)

      } else if (existing[existingKey][normalizedField] === undefined) {
        // field doesn't exist — add field
        existing[existingKey][normalizedField] = fact.value
        existing[existingKey].last_updated = now
        await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
        ops.push(`Added ${fact.category}/${normalizedKey}.${normalizedField} = "${fact.value}"`)

      } else {
        // field exists — check source priority and timestamp
        const existingPriority = SOURCE_PRIORITY[existing[existingKey].source] ?? 0
        const existingTime = existing[existingKey].last_updated || ''

        if (newPriority > existingPriority || (newPriority === existingPriority && now > existingTime)) {
          if (existing[existingKey][normalizedField] !== fact.value) {
            existing[existingKey][normalizedField] = fact.value
            existing[existingKey].last_updated = now
            existing[existingKey].source = fact.source || 'user'
            await fs.writeFile(filePath, JSON.stringify(existing, null, 2))
            ops.push(`Updated ${fact.category}/${normalizedKey}.${normalizedField} = "${fact.value}"`)
          } else {
            ops.push(`Skipped ${fact.category}/${normalizedKey}.${normalizedField} — same value`)
          }
        } else {
          ops.push(`Skipped ${fact.category}/${normalizedKey}.${normalizedField} — lower priority/older`)
        }
      }
    }
  } catch (err) {
    console.warn('[memory] extractAndSaveMemory failed:', err.message)
  }
  return ops
}

export { getMemoryIndex, loadContext, addMemory, updateMemory, deleteMemory, extractAndSaveMemory }
