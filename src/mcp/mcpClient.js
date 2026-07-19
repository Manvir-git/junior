// MCP (Model Context Protocol) client — lets Junior plug into ANY MCP server (filesystem,
// github, slack, databases, 100s of integrations) and use their tools, without hardcoding each.
// Config: ~/.junior/mcp_servers.json  ->  { "mcpServers": { "<name>": { "command": "...", "args": [...], "env": {...} } } }
// Tools are exposed to the agent as  mcp__<server>__<tool>  and routed back here on call.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const CONFIG_FILE = join(homedir(), '.junior', 'mcp_servers.json')
const clients = new Map()     // serverName -> Client
let toolCache = []            // [{ server, toolName, def }]

function loadConfig() {
  if (!existsSync(CONFIG_FILE)) return {}
  try {
    const j = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    return j.mcpServers ?? j
  } catch (e) { console.error('[mcp] bad config:', e.message); return {} }
}

// Connect to every configured server and cache their tool definitions (in the agent's format).
export async function initMcp() {
  const servers = loadConfig()
  toolCache = []
  for (const [name, cfg] of Object.entries(servers)) {
    if (!cfg || cfg.disabled || name.includes('__')) continue
    try {
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args || [],
        env: { ...process.env, ...(cfg.env || {}) },
      })
      const client = new Client({ name: 'junior', version: '1.0.0' }, { capabilities: {} })
      await client.connect(transport)
      clients.set(name, client)
      const { tools = [] } = await client.listTools()
      for (const t of tools) {
        const fqName = `mcp__${name}__${t.name}`
        toolCache.push({
          server: name, toolName: t.name,
          def: {
            type: 'function',
            function: {
              name: fqName,
              description: `[${name}] ${t.description || t.name}`,
              parameters: t.inputSchema || { type: 'object', properties: {} },
            },
          },
        })
      }
      console.log(`[mcp] connected "${name}": ${tools.length} tools`)
    } catch (e) {
      console.error(`[mcp] "${name}" connect failed:`, e.message)
    }
  }
  console.log(`[mcp] ready — ${toolCache.length} tools across ${clients.size} server(s)`)
  return toolCache.length
}

export function getMcpToolDefs() { return toolCache.map(t => t.def) }
export function getMcpToolNames() { return toolCache.map(t => t.def.function.name) }
export function isMcpTool(name) { return typeof name === 'string' && name.startsWith('mcp__') }

// Which servers are actually connected right now, with their live tool counts. Powers the
// connector manager's "connected / off" status without re-probing.
export function getMcpStatus() {
  const counts = {}
  for (const t of toolCache) counts[t.server] = (counts[t.server] || 0) + 1
  return [...clients.keys()].map(name => ({ name, connected: true, tools: counts[name] || 0 }))
}

// REAL liveness probe. getMcpStatus() above only reports Map membership — a server that crashed
// AFTER connecting still shows "connected" forever. This actually pings each client (listTools
// with a timeout) so health checks can tell live from zombie and offer a reconnect.
export async function probeMcp({ timeoutMs = 4000 } = {}) {
  const out = []
  for (const [name, client] of clients) {
    try {
      await Promise.race([
        client.listTools(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('probe timeout')), timeoutMs)),
      ])
      out.push({ name, alive: true })
    } catch (e) {
      out.push({ name, alive: false, error: e.message })
    }
  }
  return out
}

// Close every client and reconnect from the (freshly edited) config — this is what makes
// add/remove/toggle a connector take effect LIVE, with no pm2 restart. Re-warms tool embeddings
// so the new tools are actually selectable by the router.
export async function reloadMcp() {
  for (const [name, client] of clients) { try { await client.close() } catch {} clients.delete(name) }
  const n = await initMcp()
  try {
    const { warmToolEmbeddings } = await import('../agent/toolSelector.js')
    const { tools } = await import('../tools/index.js')
    await warmToolEmbeddings([...tools, ...getMcpToolDefs()])
  } catch {}
  return n
}

// Route an mcp__<server>__<tool> call to the right server.
export async function callMcpTool(fqName, args) {
  const parts = fqName.split('__')        // ['mcp', server, ...toolName]
  const server = parts[1]
  const toolName = parts.slice(2).join('__')
  const client = clients.get(server)
  if (!client) return `MCP server "${server}" is not connected.`
  try {
    const res = await client.callTool({ name: toolName, arguments: args || {} })
    const text = (res?.content || []).map(c => c.text ?? (c.type === 'image' ? '[image]' : JSON.stringify(c))).join('\n')
    return text || (res?.isError ? 'MCP tool reported an error.' : 'Done.')
  } catch (e) {
    return `MCP tool "${fqName}" error: ${e.message}`
  }
}
