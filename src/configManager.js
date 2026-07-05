import fs from 'fs/promises'
import os from 'os'
import path from 'path'

const CONFIG_PATH  = path.join(os.homedir(), '.junior', 'job_search_config.json')
const TRACKER_PATH = path.join(os.homedir(), '.junior', 'outreach_tracker.json')

async function load() {
  return JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8'))
}
async function save(config) {
  await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2))
}

export async function handleConfigCommand(message) {
  if (!message) return null
  const msg = message.toLowerCase().trim()

  // Quick guard — only handle job-related commands
  if (!/(job|search|watchlist|draft|follow.?up|discovery)/i.test(msg)) return null

  const cfg = await load().catch(() => null)
  if (!cfg) return null

  if (msg === 'pause job search') {
    cfg.active = false; await save(cfg); return '⏸️ Job search paused.'
  }
  if (msg === 'resume job search') {
    cfg.active = true; await save(cfg); return '▶️ Job search resumed.'
  }
  if (/^set draft limit to (\d+)/.test(msg)) {
    cfg.outreach.dailyDraftLimit = parseInt(msg.match(/\d+/)[0])
    await save(cfg); return `✅ Draft limit set to ${cfg.outreach.dailyDraftLimit}.`
  }
  if (/^add (.+) to watchlist/.test(msg)) {
    const domain = msg.match(/^add (.+) to watchlist/)[1].trim()
    if (!cfg.watchlist.includes(domain)) cfg.watchlist.push(domain)
    await save(cfg); return `✅ Added ${domain} to watchlist.`
  }
  if (/^remove (.+) from watchlist/.test(msg)) {
    const domain = msg.match(/^remove (.+) from watchlist/)[1].trim()
    cfg.watchlist = cfg.watchlist.filter(d => d !== domain)
    await save(cfg); return `✅ Removed ${domain} from watchlist.`
  }
  if (/^only (remote|bangalore|delhi|mumbai|hyderabad|pune) jobs/.test(msg)) {
    const loc = msg.match(/^only (.+) jobs/)[1]
    cfg.locations = [loc]; await save(cfg); return `✅ Location set to ${loc} only.`
  }
  if (/^set follow.?up to (\d+) days?/.test(msg)) {
    cfg.outreach.followUpAfterDays = parseInt(msg.match(/\d+/)[0])
    await save(cfg); return `✅ Follow-up window set to ${cfg.outreach.followUpAfterDays} days.`
  }
  if (msg === 'show job config' || msg === 'job config') {
    return `⚙️ *Job search config:*\nActive: ${cfg.active ? '✅' : '⏸️'}\nRoles: ${cfg.roles.join(', ')}\nLocations: ${cfg.locations.join(', ')}\nMin salary: ${cfg.salaryMin} ${cfg.salaryUnit}\nDraft limit: ${cfg.outreach.dailyDraftLimit}/day\nFollow-up: ${cfg.outreach.followUpAfterDays} days\nWatchlist: ${cfg.watchlist.length} companies`
  }
  if (msg === 'show watchlist' || msg === 'watchlist') {
    return `📋 *Watchlist (${cfg.watchlist.length}):*\n${cfg.watchlist.join('\n')}`
  }
  if (msg === 'show outreach' || msg === 'outreach status') {
    const tracker = JSON.parse(await fs.readFile(TRACKER_PATH, 'utf-8').catch(() => '[]'))
    const byStatus = {}
    for (const t of tracker) byStatus[t.status] = (byStatus[t.status] || 0) + 1
    const lines = Object.entries(byStatus).map(([s, n]) => `• ${s}: ${n}`).join('\n')
    return `📊 *Outreach tracker (${tracker.length} total):*\n${lines || 'No entries yet.'}`
  }

  return null
}
