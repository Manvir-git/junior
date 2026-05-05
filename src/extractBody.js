function extractBody(payload) {
  // Direct body
  if (payload.body?.data) {
    return decodeBase64(payload.body.data)
  }

  if (!payload.parts) return ''

  // Find text/plain first
  const plainPart = payload.parts.find(p => p.mimeType === 'text/plain')
  if (plainPart?.body?.data) return decodeBase64(plainPart.body.data)

  // Fall back to text/html
  const htmlPart = payload.parts.find(p => p.mimeType === 'text/html')
  if (htmlPart?.body?.data) return stripHtml(decodeBase64(htmlPart.body.data))

  // Recurse into nested parts
  for (const part of payload.parts) {
    const result = extractBody(part)
    if (result) return result
  }

  return ''
}

function decodeBase64(data) {
  return Buffer.from(data, 'base64url').toString('utf-8')
}

function stripHtml(html) {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
}

const SUPPORTED_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]

function detectAttachments(payload, found = []) {
  if (!payload.parts) return found

  for (const part of payload.parts) {
    if (
      SUPPORTED_TYPES.includes(part.mimeType) &&
      part.body?.attachmentId
    ) {
      found.push({
        filename: part.filename || 'unnamed',
        attachmentId: part.body.attachmentId,
        mimeType: part.mimeType,
      })
    }
    if (part.parts) detectAttachments(part, found)
  }

  return found
}

export { extractBody, detectAttachments }