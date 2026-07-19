import { createRequire } from 'module'
import mammoth from 'mammoth'
import ExcelJS from 'exceljs'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { execSync, execFileSync } from 'child_process'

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
  // A small model sometimes emits Linux-style paths (/home/…, /root/…) that don't exist on macOS and
  // crash mkdir with ENOENT. Remap the prefix into the real home, keeping the rest of the path. Then
  // collapse a duplicated username (/home/manvirsingh → HOME/manvirsingh → HOME).
  p = p.replace(/^\/(?:home|root)\//, HOME + '/')
  const homeBase = path.basename(HOME)
  p = p.replace(new RegExp(`^${HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${homeBase}/`), HOME + '/')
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
  // A directory isn't readable as text (EISDIR crash) — answer usefully: contents + total size.
  if (fs.statSync(abs).isDirectory()) {
    const items = fs.readdirSync(abs).filter(f => !f.startsWith('.'))
    let size = ''
    try { size = execFileSync('du', ['-sh', abs], { encoding: 'utf8', timeout: 8000 }).split('\t')[0].trim() } catch {}
    return `${abs} is a folder — ${items.length} items${size ? `, ${size} total` : ''}: ${items.slice(0, 20).join(', ')}${items.length > 20 ? ', …' : ''}`
  }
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

async function writeFile({ path: filePath, content, text, data, body }) {
  const abs = resolveUserPath(filePath, { forWrite: true })
  // gemma occasionally passes the content under a different key (text/data/body) or drops it entirely
  // on a terse task ("create a file that says hi"). Coerce robustly so writeFile never throws a raw
  // Node TypeError ("data must be a string… received undefined") — an empty file beats a crash.
  let out = content ?? text ?? data ?? body ?? ''
  if (typeof out !== 'string') { try { out = JSON.stringify(out, null, 2) } catch { out = String(out) } }
  // Tilde-in-code fix: a small model keeps writing open("~/x") / "~/x" inside scripts, but NO language
  // expands ~ — only the shell does. A quoted ~/… path inside a .py/.js/.sh/… is always meant as $HOME,
  // so expand it to the absolute home. This is what silently broke "write a script that writes to ~/out".
  if (/\.(py|js|mjs|cjs|ts|rb|pl|php|lua|sh|bash|zsh|R)$/i.test(abs)) {
    out = out.replace(/(['"])~\/([^'"]*)\1/g, (_m, q, rest) => `${q}${os.homedir()}/${rest}${q}`)
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, out, 'utf8')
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

// Map spoken type words → the fileType key so "find my most recent PDF / that photo / a spreadsheet"
// searches by CONTENT TYPE, not by the literal word. This is what made "most recent pdf" find nothing.
const TYPE_WORDS = {
  pdf: 'pdf', pdfs: 'pdf',
  image: 'image', images: 'image', photo: 'image', photos: 'image', picture: 'image', pictures: 'image', pic: 'image', pics: 'image', screenshot: 'image', screenshots: 'image', png: 'image', jpg: 'image', jpeg: 'image',
  doc: 'docx', docs: 'docx', document: 'docx', documents: 'docx', word: 'docx', docx: 'docx',
  video: 'video', videos: 'video', movie: 'video', movies: 'video', mp4: 'video', clip: 'video',
  spreadsheet: 'spreadsheet', spreadsheets: 'spreadsheet', excel: 'spreadsheet', sheet: 'spreadsheet', csv: 'spreadsheet', xlsx: 'spreadsheet',
}
const RECENCY_RE = /\b(most recent|recent|recently|latest|newest|last|new|today|yesterday|this week)\b/
const GENERIC_FETCH = new Set(['find', 'my', 'the', 'a', 'an', 'any', 'some', 'me', 'get', 'open', 'show', 'locate', 'search', 'where', 'that', 'this', 'for', 'please', 'junior', 'file', 'files', 'document', 'documents'])

// Package / build / cache dirs are NOT the user's files — a "find my pdf" that surfaces matplotlib's
// bundled back.pdf is useless. Exclude them so real user files (Downloads/Desktop/Documents) win.
const NOISE_RE = /\/(?:node_modules|site-packages|dist-packages|vendor|op-venv|\.?venv|env|\.env|dist|build|out|\.git|\.cache|Caches|Library|\.Trash|__pycache__|\.next|\.nuxt|target|DerivedData|Pods)\//i

// mode: 'auto' | 'name' | 'content'
async function findFile({ description, mode = 'auto', fileType = null }) {
  const HOME = process.env.HOME || os.homedir()
  const notSystem = p =>
    !p.startsWith('/System') && !p.startsWith('/private/var') && !p.startsWith('/usr/') &&
    !p.startsWith('/opt/') && !p.startsWith('/Applications/') && !NOISE_RE.test(p)
  // Prefer the folders a person actually keeps files in — Downloads/Desktop/Documents/Pictures/home —
  // over anything buried in a dev project. Used as the primary sort key, recency as the tiebreaker.
  const PREF = [`${HOME}/Downloads`, `${HOME}/Desktop`, `${HOME}/Documents`, `${HOME}/Pictures`, `${HOME}/Movies`, HOME]
  const locScore = p => { for (let i = 0; i < PREF.length; i++) if (p.startsWith(PREF[i] + '/')) return PREF.length - i; return 0 }

  const desc = String(description || '').toLowerCase()
  // Infer the content type from the words if the caller didn't pass one ("recent pdf" → pdf).
  if (!fileType) { for (const w of desc.split(/\W+/)) if (TYPE_WORDS[w]) { fileType = TYPE_WORDS[w]; break } }
  const wantsRecent = RECENCY_RE.test(desc)
  const isScreenshot = /\bscreenshots?\b/.test(desc)

  const isDoc = p => DOC_EXTS.has(path.extname(p).toLowerCase())

  const nameMatches = new Set()
  const contentMatches = new Set()

  const collectName = (paths) => {
    for (const p of paths) if (notSystem(p)) nameMatches.add(p)
  }
  const collectContent = (paths) => {
    for (const p of paths) if (notSystem(p) && !nameMatches.has(p)) contentMatches.add(p)
  }

  // Drop type words, recency words and generic fetch words — what's LEFT is the real name query.
  const keywords = desc.replace(RECENCY_RE, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !STOP_WORDS.has(w) && !GENERIC_FETCH.has(w) && !TYPE_WORDS[w])
    .slice(0, 4)

  // MDItem type filter suffix if a fileType is known
  const typeFilter = fileType && TYPE_PREDICATES[fileType]
    ? ` && ${TYPE_PREDICATES[fileType]}`
    : ''

  // PURE TYPE/RECENCY query ("most recent pdf", "my screenshots", "latest video") — no name words left.
  // Spotlight-list every file of that type, newest first. This is the common file-fetch shape and the
  // old code missed it entirely (it searched for a file literally named "most"/"recent").
  if (fileType && keywords.length === 0) {
    let pred = TYPE_PREDICATES[fileType]
    if (isScreenshot) pred = "kMDItemIsScreenCapture == 1 || kMDItemFSName == '*screen*'c"
    collectName(mdfindSafe(`"${pred}"`, 6000))
  }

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
      return { path: p, name: path.basename(p), modified: stat.mtime.toISOString().split('T')[0], mtimeMs: stat.mtimeMs, size: `${Math.round(stat.size / 1024)}KB` }
    } catch { return null }
  }

  // Rank by where a person keeps files first (Downloads/Desktop/Documents), then by recency — so
  // "most recent pdf" returns the newest real file, not a same-day package asset.
  const sortByDate = arr => arr.sort((a, b) => (locScore(b.path) - locScore(a.path)) || (b.mtimeMs - a.mtimeMs))

  const nameDocs = sortByDate([...nameMatches].filter(isDoc).map(toMeta).filter(Boolean))
  const contentDocs = sortByDate([...contentMatches].filter(isDoc).map(toMeta).filter(Boolean))
  const results = [...nameDocs, ...contentDocs]

  if (results.length === 0) {
    const all = [...nameMatches, ...contentMatches]
    return sortByDate(all.map(toMeta).filter(Boolean)).slice(0, 8)
  }

  return results.slice(0, 8)
}

// Structure-based search using Unix find — for date/size/extension filters.
// SECURITY: arguments come from the model (and, indirectly, from web/email/DM content the model
// reads), so this NEVER goes through a shell. execFileSync with an args array means find's
// arguments can't be interpreted by /bin/sh — `$(...)`, backticks, `;`, `|` are inert data.
// The directory is additionally resolved and confined to the user's home tree.
async function searchFiles({ directory = '~', name, extension, modifiedDays, minSizeMB, maxSizeMB }) {
  const home = process.env.HOME || os.homedir()
  let dir = String(directory || '~').replace(/^~/, home)
  // Confine to the home directory: resolve, then require it to stay inside $HOME.
  const resolved = path.resolve(dir)
  if (resolved !== home && !resolved.startsWith(home + path.sep)) {
    return 'Search is limited to your home folder.'
  }
  dir = resolved
  // Reject obviously bogus filter values (defense in depth; these become literal find args, never shell).
  const clean = s => (s == null ? null : String(s).replace(/\0/g, ''))
  const args = [dir, '-not', '-path', '*/.*']
  const nm = clean(name), ext = clean(extension)
  if (nm)  args.push('-iname', `*${nm}*`)
  if (ext) args.push('-iname', `*.${ext.replace(/^\./, '')}`)
  if (modifiedDays && Number.isFinite(+modifiedDays)) args.push('-mtime', `-${Math.abs(Math.round(+modifiedDays))}`)
  if (minSizeMB && Number.isFinite(+minSizeMB)) args.push('-size', `+${Math.round(+minSizeMB * 1024)}k`)
  if (maxSizeMB && Number.isFinite(+maxSizeMB)) args.push('-size', `-${Math.round(+maxSizeMB * 1024)}k`)
  args.push('!', '-path', '*/node_modules/*', '!', '-path', '*/.Trash/*')

  try {
    const raw = execFileSync('find', args, { timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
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
