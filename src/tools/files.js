import { createRequire } from 'module'
import mammoth from 'mammoth'
import ExcelJS from 'exceljs'
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'

const require = createRequire(import.meta.url)

async function extractDocumentText(buffer, mimeType) {
  try {
    if (mimeType === 'application/pdf') {
      const pdfParse = require('pdf-parse')
      const data = await pdfParse(buffer)
      return data.text.trim()
    }
    if (
      mimeType === 'application/msword' ||
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      const result = await mammoth.extractRawText({ buffer })
      return result.value.trim()
    }
    if (
      mimeType === 'application/vnd.ms-excel' ||
      mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    ) {
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(buffer)
      const lines = []
      workbook.eachSheet(sheet => {
        sheet.eachRow(row => {
          const values = row.values.slice(1).map(v => (v === null || v === undefined ? '' : String(v)))
          lines.push(values.join('\t'))
        })
      })
      return lines.join('\n').trim()
    }
    return ''
  } catch (err) {
    console.error(`extractDocumentText failed for ${mimeType}:`, err.message)
    return ''
  }
}

// The model's paths are guesses ("Documents/x.txt", "~/x.txt", bare names). Resolve against
// HOME (never the service CWD), then rescue by basename in the usual folders + Spotlight —
// a file findFile can locate must never be a readFile "not found" (seen live 2026-07-05).
function resolveUserPath(filePath, { forWrite = false } = {}) {
  const HOME = process.env.HOME || '/Users/manvirsingh'
  let p = String(filePath || '').trim().replace(/^~(?=\/|$)/, HOME)
  if (!path.isAbsolute(p)) p = path.join(HOME, p)
  if (fs.existsSync(p) || forWrite) return p

  const base = path.basename(p)
  for (const dir of ['Documents', 'Desktop', 'Downloads']) {
    const candidate = path.join(HOME, dir, base)
    if (fs.existsSync(candidate)) return candidate
  }
  try {
    const hits = execSync(`mdfind "kMDItemFSName == '${base.replace(/'/g, "'\\''")}'c"`, { timeout: 5000, encoding: 'utf8' })
      .split('\n').filter(h => h && !h.includes('node_modules') && !h.includes('/.Trash'))
    if (hits.length) {
      hits.sort((a, b) => { try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs } catch { return 0 } })
      return hits[0]
    }
  } catch {}
  return p
}

async function readFile({ path: filePath }) {
  const abs = resolveUserPath(filePath)
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`)
  const ext = path.extname(abs).toLowerCase()
  const buffer = fs.readFileSync(abs)
  const mimeMap = {
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
  const mimeType = mimeMap[ext]
  if (mimeType) return extractDocumentText(buffer, mimeType)
  return buffer.toString('utf8')
}

async function writeFile({ path: filePath, content }) {
  const abs = resolveUserPath(filePath, { forWrite: true })
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
  return `Saved to ${abs}`
}

const DOC_EXTS = new Set(['.pdf', '.doc', '.docx', '.pages', '.txt', '.rtf', '.odt', '.xlsx', '.xls', '.csv', '.jpg', '.jpeg', '.png', '.tex'])
const STOP_WORDS = new Set(['the', 'that', 'this', 'with', 'from', 'have', 'were', 'they', 'about', 'which', 'file', 'find', 'last', 'year', 'week', 'made', 'sent', 'some', 'into'])

function mdfindSafe(args, timeout = 5000) {
  try {
    return execSync(`mdfind ${args}`, { timeout, encoding: 'utf8' }).split('\n').filter(Boolean)
  } catch {
    return []
  }
}

function esc(s) { return s.replace(/'/g, "'\\''") }

// MDItem content type predicates for precise Spotlight queries
const TYPE_PREDICATES = {
  pdf:   "kMDItemContentType == 'com.adobe.pdf'",
  doc:   "kMDItemContentType == 'com.microsoft.word.doc'",
  docx:  "kMDItemContentType == 'org.openxmlformats.wordprocessingml.document'",
  image: "kMDItemContentTypeTree == 'public.image'",
  video: "kMDItemContentTypeTree == 'public.movie'",
  audio: "kMDItemContentTypeTree == 'public.audio'",
  spreadsheet: "kMDItemContentTypeTree == 'public.spreadsheet'",
}

// mode: 'auto' | 'name' | 'content'
async function findFile({ description, mode = 'auto', fileType = null }) {
  const notSystem = p =>
    !p.startsWith('/System') && !p.startsWith('/private/var') &&
    !p.includes('node_modules') && !p.includes('/.Trash') &&
    !p.includes('/Library/Caches') && !p.includes('/Caches/')

  const isDoc = p => DOC_EXTS.has(path.extname(p).toLowerCase())

  const nameMatches = new Set()
  const contentMatches = new Set()

  const collectName = (paths) => {
    for (const p of paths) if (notSystem(p)) nameMatches.add(p)
  }
  const collectContent = (paths) => {
    for (const p of paths) if (notSystem(p) && !nameMatches.has(p)) contentMatches.add(p)
  }

  const keywords = description.toLowerCase().split(/\s+/)
    .filter(w => w.length > 3 && !STOP_WORDS.has(w))
    .slice(0, 4)

  // MDItem type filter suffix if fileType specified
  const typeFilter = fileType && TYPE_PREDICATES[fileType]
    ? ` && ${TYPE_PREDICATES[fileType]}`
    : ''

  if (mode === 'name' || mode === 'auto') {
    // MDItem case-insensitive filename search — more precise than -name flag
    collectName(mdfindSafe(`"kMDItemFSName == '*${esc(description)}*'c${typeFilter}"`))
    for (const kw of keywords) {
      collectName(mdfindSafe(`"kMDItemFSName == '*${esc(kw)}*'c${typeFilter}"`))
    }
  }

  if (mode === 'content' || (mode === 'auto' && nameMatches.size < 5)) {
    // Full-text content search
    if (typeFilter) {
      collectContent(mdfindSafe(`"kMDItemTextContent == '*${esc(description)}*'c${typeFilter}"`))
    } else {
      collectContent(mdfindSafe(`'${esc(description)}'`))
    }
    for (const kw of keywords) {
      if (typeFilter) {
        collectContent(mdfindSafe(`"kMDItemTextContent == '*${esc(kw)}*'c${typeFilter}"`))
      } else {
        collectContent(mdfindSafe(`'${esc(kw)}'`))
      }
    }
  }

  const toMeta = (p) => {
    try {
      const stat = fs.statSync(p)
      return { path: p, name: path.basename(p), modified: stat.mtime.toISOString().split('T')[0], size: `${Math.round(stat.size / 1024)}KB` }
    } catch { return null }
  }

  const sortByDate = arr => arr.sort((a, b) => (b.modified > a.modified ? 1 : -1))

  const nameDocs = sortByDate([...nameMatches].filter(isDoc).map(toMeta).filter(Boolean))
  const contentDocs = sortByDate([...contentMatches].filter(isDoc).map(toMeta).filter(Boolean))
  const results = [...nameDocs, ...contentDocs]

  if (results.length === 0) {
    const all = [...nameMatches, ...contentMatches]
    return sortByDate(all.map(toMeta).filter(Boolean)).slice(0, 8)
  }

  return results.slice(0, 8)
}

// Structure-based search using Unix find — for date/size/extension filters
async function searchFiles({ directory = '~', name, extension, modifiedDays, minSizeMB, maxSizeMB }) {
  const dir = directory.replace('~', process.env.HOME)
  const parts = [`find "${dir}" -not -path '*/.*'`]
  if (name) parts.push(`-iname "*${name}*"`)
  if (extension) parts.push(`-iname "*.${extension}"`)
  if (modifiedDays) parts.push(`-mtime -${modifiedDays}`)
  if (minSizeMB) parts.push(`-size +${Math.round(minSizeMB * 1024)}k`)
  if (maxSizeMB) parts.push(`-size -${Math.round(maxSizeMB * 1024)}k`)
  parts.push(`! -path '*/node_modules/*' ! -path '*/.Trash/*'`)
  parts.push(`2>/dev/null`)

  try {
    const raw = execSync(parts.join(' '), { timeout: 8000, encoding: 'utf8' })
    const paths = raw.split('\n').filter(Boolean).slice(0, 20)
    if (paths.length === 0) return 'No files found matching those criteria.'

    const results = paths
      .map(p => {
        try {
          const stat = fs.statSync(p)
          return { path: p, name: path.basename(p), modified: stat.mtime.toISOString().split('T')[0], size: `${Math.round(stat.size / 1024)}KB` }
        } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => (b.modified > a.modified ? 1 : -1))
      .slice(0, 8)

    return results.map((f, i) => `${i + 1}. ${f.name} — ${f.modified}, ${f.size}\n   ${f.path}`).join('\n')
  } catch {
    return 'Search failed — check the directory path.'
  }
}

// File metadata via Spotlight mdls
async function getFileMetadata({ path: filePath }) {
  const abs = path.resolve(filePath.replace('~', process.env.HOME))
  if (!fs.existsSync(abs)) return `File not found: ${abs}`
  try {
    const raw = execSync(`mdls "${abs}"`, { timeout: 5000, encoding: 'utf8' })
    // extract useful fields only
    const useful = ['kMDItemDisplayName', 'kMDItemFSSize', 'kMDItemFSCreationDate',
      'kMDItemFSContentChangeDate', 'kMDItemContentType', 'kMDItemKind',
      'kMDItemAuthors', 'kMDItemNumberOfPages', 'kMDItemDurationSeconds',
      'kMDItemPixelHeight', 'kMDItemPixelWidth', 'kMDItemGPSLatitude', 'kMDItemGPSLongitude']
    const lines = raw.split('\n').filter(l => useful.some(k => l.startsWith(k)) && !l.includes('(null)'))
    return lines.length ? lines.join('\n') : `No metadata found for ${path.basename(abs)}`
  } catch {
    return 'Failed to read metadata.'
  }
}

async function setVSCodeSetting({ key, value }) {
  const settingsPath = path.join(process.env.HOME, 'Library/Application Support/Code/User/settings.json')
  let settings = {}
  if (fs.existsSync(settingsPath)) {
    try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) } catch {}
  }
  // try to parse value as JSON (handles booleans, numbers, arrays); fall back to string
  let parsed = value
  try { parsed = JSON.parse(value) } catch {}
  settings[key] = parsed
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return `✅ VS Code: ${key} = ${JSON.stringify(parsed)}`
}

export { readFile, writeFile, extractDocumentText, findFile, searchFiles, getFileMetadata, setVSCodeSetting }
