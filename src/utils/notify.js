import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const NOTIFY_FILE = path.join(homedir(), '.junior', 'notification_queue.json')
const JUNIOR_DIR  = path.join(homedir(), '.junior')

export function enqueueNotification({ title, body, category = 'general' }) {
  try {
    if (!fs.existsSync(JUNIOR_DIR)) fs.mkdirSync(JUNIOR_DIR, { recursive: true })
    const all = fs.existsSync(NOTIFY_FILE) ? JSON.parse(fs.readFileSync(NOTIFY_FILE, 'utf-8')) : []
    all.push({
      id:        `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      body,
      category,
      ts:        new Date().toISOString(),
      delivered: false,
    })
    fs.writeFileSync(NOTIFY_FILE, JSON.stringify(all.slice(-200), null, 2))
  } catch {}
}
