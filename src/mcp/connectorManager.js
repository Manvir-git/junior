// connectorManager.js — one-click add/remove/toggle of connectors (MCP servers), Cowork-style.
//
// A "connector" is an MCP server Junior plugs into (GitHub, Slack, a database, the filesystem…).
// This owns the CATALOG (curated, installable in one click) and CRUD over ~/.junior/mcp_servers.json,
// then calls reloadMcp() so the change is LIVE — no restart. Connectors that need a token expose
// `needs`; the UI collects those and they're stored in the server's env.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const CONFIG_FILE = join(homedir(), '.junior', 'mcp_servers.json')

// Curated connectors. `needs` = env fields the UI must collect (a token/path); no `needs` = truly
// one-click. All run via npx so nothing is pre-installed. `arg` in a need injects into args (paths).
export const CATALOG = [
  { id: 'filesystem', name: 'Files', icon: '📁', desc: 'Read/write files & folders on this Mac',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '~'],
    needs: [{ key: 'path', label: 'Folder Junior may access', hint: 'e.g. your home folder', arg: true, default: '~' }] },
  { id: 'github', name: 'GitHub', icon: '🐙', desc: 'Repos, issues, PRs, code search',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
    needs: [{ key: 'GITHUB_PERSONAL_ACCESS_TOKEN', label: 'GitHub token', hint: 'github.com/settings/tokens (repo scope)' }] },
  { id: 'slack', name: 'Slack', icon: '💬', desc: 'Read & send Slack messages',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-slack'],
    needs: [{ key: 'SLACK_BOT_TOKEN', label: 'Slack bot token', hint: 'xoxb-…' }, { key: 'SLACK_TEAM_ID', label: 'Team ID', hint: 'T…' }] },
  { id: 'memory', name: 'Knowledge Graph', icon: '🧠', desc: 'Persistent facts/entities Junior can recall',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], needs: [] },
  { id: 'sequential-thinking', name: 'Deep Thinking', icon: '🧩', desc: 'Step-by-step reasoning for hard problems',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'], needs: [] },
  { id: 'puppeteer', name: 'Browser', icon: '🖱️', desc: 'Headless browser automation',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-puppeteer'], needs: [] },
  { id: 'postgres', name: 'Postgres', icon: '🐘', desc: 'Query a Postgres database',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'],
    needs: [{ key: 'url', label: 'Connection string', hint: 'postgresql://user:pass@host/db', arg: true }] },
  { id: 'brave', name: 'Brave Search', icon: '🔎', desc: 'Independent web search',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-brave-search'],
    needs: [{ key: 'BRAVE_API_KEY', label: 'Brave API key', hint: 'brave.com/search/api' }] },
  { id: 'gdrive', name: 'Google Drive', icon: '📄', desc: 'Search & read Drive files',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-gdrive'], needs: [], oauth: 'Google' },
  { id: 'notion', name: 'Notion', icon: '📝', desc: 'Read & write Notion pages and databases',
    command: 'npx', args: ['-y', '@notionhq/notion-mcp-server'],
    needs: [{ key: 'NOTION_TOKEN', label: 'Notion integration token', hint: 'notion.so/my-integrations → internal integration secret (ntn_…)' }] },
  { id: 'linear', name: 'Linear', icon: '📐', desc: 'Issues, projects & cycles in Linear',
    command: 'npx', args: ['-y', 'mcp-remote', 'https://mcp.linear.app/sse'], needs: [], oauth: 'Linear' },
  { id: 'todoist', name: 'Todoist', icon: '✅', desc: 'Tasks & projects in Todoist',
    command: 'npx', args: ['-y', '@abhiz123/todoist-mcp-server'],
    needs: [{ key: 'TODOIST_API_TOKEN', label: 'Todoist API token', hint: 'todoist.com/app/settings/integrations/developer' }] },
  { id: 'airtable', name: 'Airtable', icon: '🗂️', desc: 'Query & update Airtable bases',
    command: 'npx', args: ['-y', 'airtable-mcp-server'],
    needs: [{ key: 'AIRTABLE_API_KEY', label: 'Airtable personal access token', hint: 'airtable.com/create/tokens (pat…)' }] },
  { id: 'gmaps', name: 'Google Maps', icon: '🗺️', desc: 'Places, directions, distances',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-google-maps'],
    needs: [{ key: 'GOOGLE_MAPS_API_KEY', label: 'Maps API key', hint: 'console.cloud.google.com → APIs & credentials' }] },
  { id: 'sqlite', name: 'SQLite', icon: '🗄️', desc: 'Query a local SQLite database file',
    command: 'npx', args: ['-y', 'mcp-server-sqlite-npx'],
    needs: [{ key: 'path', label: 'Database file', hint: '/path/to/data.sqlite', arg: true }] },
  { id: 'obsidian', name: 'Obsidian', icon: '💎', desc: 'Search & read your Obsidian vault notes',
    command: 'npx', args: ['-y', 'mcp-obsidian'],
    needs: [{ key: 'path', label: 'Vault folder', hint: 'e.g. ~/Documents/MyVault', arg: true }] },
]

function readConfig() {
  try { const j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); return j.mcpServers ? j : { mcpServers: j || {} } }
  catch { return { mcpServers: {} } }
}
function writeConfig(cfg) {
  if (!fs.existsSync(join(homedir(), '.junior'))) fs.mkdirSync(join(homedir(), '.junior'), { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2))
}
const expand = p => (typeof p === 'string' && p.startsWith('~') ? join(homedir(), p.slice(1).replace(/^[/\\]/, '')) : p)

// The connectors surface: installed servers (with live connected/off status) + the catalog of
// things you can add in one click, minus what's already installed.
export async function listConnectors() {
  const cfg = readConfig().mcpServers || {}
  let status = []
  try { const { getMcpStatus } = await import('./mcpClient.js'); status = getMcpStatus() } catch {}
  const connected = new Set(status.map(s => s.name))
  const installed = Object.entries(cfg).map(([name, c]) => {
    const cat = CATALOG.find(x => x.id === name || x.name.toLowerCase() === name.toLowerCase())
    return {
      name, icon: cat?.icon || '🔌', desc: cat?.desc || `${name} connector`,
      enabled: !c.disabled, connected: connected.has(name),
      tools: status.find(s => s.name === name)?.tools || 0,
    }
  })
  const installedIds = new Set(Object.keys(cfg).map(n => n.toLowerCase()))
  const available = CATALOG.filter(c => !installedIds.has(c.id.toLowerCase()) && !installedIds.has(c.name.toLowerCase()))
    .map(c => ({ id: c.id, name: c.name, icon: c.icon, desc: c.desc, needs: c.needs || [] }))
  return { installed, available }
}

// Add a catalog connector by id. `values` supplies any `needs` (env tokens + arg substitutions).
export async function addConnector(id, values = {}) {
  const cat = CATALOG.find(c => c.id === id)
  if (!cat) return { ok: false, error: `unknown connector "${id}"` }
  const env = {}, args = [...cat.args]
  for (const need of (cat.needs || [])) {
    const v = (values[need.key] ?? need.default ?? '').toString().trim()
    if (!v && need.default === undefined) return { ok: false, error: `${need.label} is required` }
    if (need.arg) { const i = args.indexOf(need.default ?? '~'); if (i >= 0) args[i] = expand(v || need.default); else args.push(expand(v)) }
    else if (v) env[need.key] = v
  }
  const cfg = readConfig()
  cfg.mcpServers[cat.id] = { command: cat.command, args, ...(Object.keys(env).length ? { env } : {}) }
  writeConfig(cfg)
  const n = await reload()
  // Did it actually connect? An OAuth connector (Google Drive) won't until the user authorizes —
  // tell them clearly what to do instead of a silent failure (the #6 OAuth walkthrough).
  const live = (await listConnectors()).installed.find(c => c.name === cat.id)
  if (!live?.connected) {
    return cat.oauth
      ? { ok: true, connector: cat.name, tools: 0, needsAuth: true,
          message: `${cat.name} is added but needs a one-time ${cat.oauth} sign-in. A browser window will open the first time Junior uses it — approve access there, then it's connected. (It shows as "down" until you do.)` }
      : { ok: false, error: `Added "${cat.name}" but it didn't connect — check the token/args. It's saved; fix and hit Reconnect.` }
  }
  return { ok: true, connector: cat.name, tools: n }
}

// Add ANY MCP server — not just the catalog. This is what makes the connector system truly
// open: name + command + args (+ optional env). e.g. { name:'notion', command:'npx',
// args:['-y','@notionhq/notion-mcp-server'], env:{NOTION_TOKEN:'...'} }. Nothing hardcoded.
export async function addCustomConnector({ name, command, args = [], env = {} }) {
  const clean = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
  if (!clean) return { ok: false, error: 'a name is required' }
  if (!String(command || '').trim()) return { ok: false, error: 'a command is required (e.g. npx, node, uvx)' }
  const argsArr = Array.isArray(args) ? args : String(args).split(/\s+/).filter(Boolean)
  const envObj = (env && typeof env === 'object' && !Array.isArray(env)) ? env
    : Object.fromEntries(String(env || '').split(/[\n,]+/).map(s => s.split('=')).filter(p => p[0]?.trim()).map(([k, ...v]) => [k.trim(), v.join('=').trim()]))
  const cfg = readConfig()
  cfg.mcpServers[clean] = { command: String(command).trim(), args: argsArr, ...(Object.keys(envObj).length ? { env: envObj } : {}) }
  writeConfig(cfg)
  const n = await reload()
  const nowConnected = (await listConnectors()).installed.find(c => c.name === clean)?.connected
  return nowConnected
    ? { ok: true, connector: clean, tools: n }
    : { ok: false, error: `Added "${clean}" but it didn't connect — check the command/args/token. It's saved; fix and toggle it.` }
}

export async function removeConnector(name) {
  const cfg = readConfig()
  if (!cfg.mcpServers[name]) return { ok: false, error: `"${name}" not installed` }
  delete cfg.mcpServers[name]
  writeConfig(cfg)
  await reload()
  return { ok: true, removed: name }
}

export async function toggleConnector(name, enabled) {
  const cfg = readConfig()
  if (!cfg.mcpServers[name]) return { ok: false, error: `"${name}" not installed` }
  if (enabled) delete cfg.mcpServers[name].disabled
  else cfg.mcpServers[name].disabled = true
  writeConfig(cfg)
  await reload()
  return { ok: true, name, enabled: !!enabled }
}

// Reconnect one connector (or all) after it drops — a token expired, npx hiccuped, the server
// crashed. The UI's "Reconnect" button calls this. Returns the fresh installed list.
export async function reconnect() {
  await reload()
  return listConnectors()
}

// Health view for self-heal: which installed+ENABLED connectors are actually dead right now —
// either they never connected (bad token / npx failure) or they connected and later died (the
// zombie case getMcpStatus can't see; probeMcp really pings each one). Returns [{name, why}].
export async function probeConnectors() {
  const cfg = readConfig().mcpServers || {}
  const enabled = Object.entries(cfg).filter(([, c]) => c && !c.disabled).map(([n]) => n)
  if (!enabled.length) return []
  let probes = []
  try { const { probeMcp } = await import('./mcpClient.js'); probes = await probeMcp() } catch {}
  const probeByName = new Map(probes.map(p => [p.name, p]))
  const dead = []
  for (const name of enabled) {
    const p = probeByName.get(name)
    if (!p) dead.push({ name, why: 'never connected (bad token, sign-in needed, or install failure)' })
    else if (!p.alive) dead.push({ name, why: `stopped responding (${p.error || 'no reply'})` })
  }
  return dead
}

async function reload() {
  try { const { reloadMcp } = await import('./mcpClient.js'); return await reloadMcp() } catch (e) { console.error('[connectors] reload failed:', e.message); return 0 }
}
