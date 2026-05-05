import { createRequire } from 'module'
import mammoth from 'mammoth'
import ExcelJS from 'exceljs'
import fs from 'fs'
import path from 'path'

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

async function readFile({ path: filePath }) {
  const abs = path.resolve(filePath)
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
  const abs = path.resolve(filePath)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
}

export { readFile, writeFile, extractDocumentText }
