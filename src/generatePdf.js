import PDFDocument from 'pdfkit'

async function generateRowPdf(headers, row, emailBody = '') {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4' })
    const chunks = []

    doc.on('data', chunk => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)


   // Title
    doc.fontSize(14).font('Helvetica-Bold').text('Extracted Details', { align: 'center' })
    doc.moveDown()

    // Email body section
    if (emailBody) {
      doc.fontSize(11).font('Helvetica-Bold').text('Email Body')
      doc.moveDown(0.5)
      const cleanBody = emailBody
        .replace(/\r\n/g, '\n')
        .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '')
        .replace(/<https?:\/\/[^>]+>/g, '[link removed]')
        .replace(/https?:\/\/\S+/g, '[link removed]')
        .replace(/\[image:[^\]]+\]/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
      doc.fontSize(9).font('Helvetica').text(cleanBody, {
        width: doc.page.width - 80,
        lineGap: 3,
      })

      doc.fontSize(9).font('Helvetica').text(cleanBody, { width: doc.page.width - 80 })
      doc.moveDown()
      doc.fontSize(11).font('Helvetica-Bold').text('Your Data')
      doc.moveDown(0.5)
    }

    // Table
    const colWidth = (doc.page.width - 80) / headers.length
    const rowHeight = 25
    const startX = 40
    let startY = doc.y

    // Draw header row
    doc.fontSize(10).font('Helvetica-Bold')
    headers.forEach((h, i) => {
      doc.rect(startX + i * colWidth, startY, colWidth, rowHeight).stroke()
      doc.text(h.trim(), startX + i * colWidth + 4, startY + 7, {
        width: colWidth - 8,
        ellipsis: true,
      })
    })

    startY += rowHeight

    // Draw data row
    doc.fontSize(10).font('Helvetica')
    row.forEach((val, i) => {
      doc.rect(startX + i * colWidth, startY, colWidth, rowHeight).stroke()
      doc.text((val || '').trim(), startX + i * colWidth + 4, startY + 7, {
        width: colWidth - 8,
        ellipsis: true,
      })
    })

    doc.end()
  })
}

export { generateRowPdf }