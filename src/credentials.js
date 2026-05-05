import dotenv from 'dotenv'
dotenv.config()

function getCredentials() {
  return [
    process.env.USER_FULL_NAME,
    process.env.USER_REG_NUMBER,
    process.env.USER_EMAIL_PERSONAL,
    process.env.USER_EMAIL_COLLEGE,
    process.env.USER_PHONE,
  ].filter(Boolean).map(c => c.toLowerCase())
}

function buildMarkdownTable(headerCells, rowCells) {
  const headers = headerCells.map(h => h.trim())
  const values = rowCells.map(v => (v || '').trim())
  const header = `| ${headers.join(' | ')} |`
  const divider = `| ${headers.map(() => '---').join(' | ')} |`
  const row = `| ${values.join(' | ')} |`
  return [header, divider, row].join('\n')
}

function searchCredentials(text) {
  const credentials = getCredentials()
  const lines = text.split('\n').filter(l => l.trim())

  const matchIndex = lines.findIndex(line =>
    credentials.some(cred => line.toLowerCase().includes(cred))
  )

 if (matchIndex === -1) return null

  const firstLine = lines[0]
  const firstLineHasCredential = credentials.some(c =>
    firstLine.toLowerCase().includes(c)
  )

  // No clear header — return context window as raw text
  if (firstLineHasCredential) {
    const start = Math.max(0, matchIndex - 5)
    const end = Math.min(lines.length, matchIndex + 6)
    return {
      markdown: lines.slice(start, end).join('\n'),
      headers: [],
      row: [],
    }
  }

  // Has clear header — build markdown table
  const headerCells = firstLine.split('\t')
  const matchedLine = lines[matchIndex]
  const rowCells = matchedLine.split('\t')

  // Pad rowCells if fewer columns than headers
  while (rowCells.length < headerCells.length) rowCells.push('')

  return {
    markdown: buildMarkdownTable(headerCells, rowCells),
    headers: headerCells.map(h => h.trim()),
    row: rowCells.map(v => (v || '').trim()),
  }
}
function searchWithOverride(text, overrideCredential) {
  const lines = text.split('\n').filter(l => l.trim())
  const matchIndex = lines.findIndex(line =>
    line.toLowerCase().includes(overrideCredential.toLowerCase())
  )
  if (matchIndex === -1) return null

  const firstLine = lines[0]
  const firstLineHasCredential = firstLine.toLowerCase().includes(overrideCredential.toLowerCase())

  if (firstLineHasCredential) {
    const start = Math.max(0, matchIndex - 5)
    const end = Math.min(lines.length, matchIndex + 6)
    return { markdown: lines.slice(start, end).join('\n'), headers: [], row: [] }
  }

  const headerCells = firstLine.split('\t')
  const matchedLine = lines[matchIndex]
  const rowCells = matchedLine.split('\t')
  while (rowCells.length < headerCells.length) rowCells.push('')

  return {
    markdown: buildMarkdownTable(headerCells, rowCells),
    headers: headerCells.map(h => h.trim()),
    row: rowCells.map(v => (v || '').trim()),
  }
}

export { searchCredentials, searchWithOverride }

