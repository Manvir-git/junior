import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { PDFParse } = require('pdf-parse')

import mammoth from 'mammoth'
import ExcelJS from 'exceljs'
import { Readable } from 'stream'

async function extractDocumentText(buffer, mimeType) {
  try {
    if (mimeType === 'application/pdf') {
      const parser = new PDFParse({ data: buffer })
      const tableResult = await parser.getTable()
      const tables = tableResult.pages?.flatMap(p => p.tables) || []
      if (tables.length > 0) {
        return tables.map(table =>
          table.map(row => row.join('\t')).join('\n')
        ).join('\n\n').trim()
      }
      // fallback to text if no tables found
      const textResult = await parser.getText()
      return textResult.text.trim()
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

export { extractDocumentText }