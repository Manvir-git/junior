import { readFile } from 'fs/promises'
import { existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const CONFIG_FILE = join(homedir(), '.junior', 'pushover.json')

async function getConfig() {
  const token = process.env.PUSHOVER_TOKEN
  const user  = process.env.PUSHOVER_USER

  if (token && user) return { token, user }

  if (existsSync(CONFIG_FILE)) {
    try {
      const cfg = JSON.parse(await readFile(CONFIG_FILE, 'utf-8'))
      if (cfg.token && cfg.user) return cfg
    } catch {}
  }

  return null
}

export async function sendPush({ title, body, data = {}, badge = 1, sound = 'pushover' }) {
  // Prefer native APNs (paid dev account). Falls back to Pushover only if APNs isn't set up yet.
  try {
    const { isApnsConfigured, sendApnsPush } = await import('./apnsPush.js')
    if (isApnsConfigured()) {
      return await sendApnsPush({ title, body, data, badge, sound: sound === 'pushover' ? 'default' : sound })
    }
  } catch {}

  const cfg = await getConfig()
  if (!cfg) {
    return { ok: false, error: 'No push configured — set up APNs (~/.junior/apns_config.json) or Pushover' }
  }

  try {
    const res = await fetch('https://api.pushover.net/1/messages.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token:   cfg.token,
        user:    cfg.user,
        title:   title || 'Junior',
        message: body  || '',
        sound,
      }),
    })

    const json = await res.json()
    if (json.status === 1) return { ok: true }
    return { ok: false, error: json.errors?.join(', ') ?? 'Unknown Pushover error' }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}
