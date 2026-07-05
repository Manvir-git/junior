import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const EVENTS_DIR  = path.join(homedir(), '.junior', 'events')
const ARCHIVE_DIR = path.join(EVENTS_DIR, 'archive')

export function archiveOldEvents() {
  if (!fs.existsSync(EVENTS_DIR)) return 0
  const files = fs.readdirSync(EVENTS_DIR)
    .filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))

  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - 90)

  let archived = 0
  for (const file of files) {
    const date = new Date(file.replace('.jsonl', ''))
    if (date < cutoff) {
      if (!fs.existsSync(ARCHIVE_DIR)) fs.mkdirSync(ARCHIVE_DIR, { recursive: true })
      fs.renameSync(path.join(EVENTS_DIR, file), path.join(ARCHIVE_DIR, file))
      archived++
    }
  }
  if (archived > 0) console.log(`[events] archived ${archived} files`)
  return archived
}

// TODO: call archiveOldEvents() in monthly pass
