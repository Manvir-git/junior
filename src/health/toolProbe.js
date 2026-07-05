// Active tool-health probe — actually CALLS critical tools and classifies the result. This catches
// what passive trajectory-scanning misses: a tool returning EMPTY (webSearch with a blocked
// backend looks like "no hits", not an error) or throwing an AUTH error (Gmail token). It splits
// failures into BROKEN (Junior can self-fix: restart/backend-swap) vs NEEDS_AUTH (only the user can
// fix: re-auth / scan QR) so Junior knows whether to heal silently or ask for one tap.
import { executeTool } from '../tools/executeTool.js'

const AUTH_RE = /not authenticated|token\.json|invalid_grant|unauthor|401|403|re-?auth|expired|login required|scan.*qr|qr.*scan|credentials? (missing|invalid)/i
const EMPTY_RE = /^\s*(no (web )?results|nothing (found|relevant)|empty|none found|knowledge base is empty)/i

// Cheap, read-only probes. ok(result) = healthy response. Keep the set small — this runs on a timer.
const PROBES = [
  { name: 'webSearch', tool: 'webSearch',        toolArgs: { query: 'weather today' }, ok: r => !EMPTY_RE.test(r) && /http|result|\d/.test(r) },
  { name: 'email',     tool: 'getLatestEmails',  toolArgs: { count: 1 },               ok: r => /^\s*[[{]/.test(r) || /\bunread\b/i.test(r.slice(0, 40)) },  // valid JSON/data = ok (don't scan content for "error")
  { name: 'calendar',  tool: 'getCalendarEvents', toolArgs: {},                         ok: r => !/❌|error|unable/i.test(r) },   // "no events" is healthy
  { name: 'battery',   tool: 'getBatteryStatus', toolArgs: {},                          ok: r => /%|charg|battery/i.test(r) },    // control: should always pass
]

// → { name, ok, status: 'ok'|'broken'|'needs_auth', detail }
async function probeOne(p) {
  try {
    const r = String(await executeTool({ name: p.tool, arguments: p.toolArgs }, 'app') ?? '')
    if (p.ok(r)) return { name: p.name, ok: true, status: 'ok', detail: r.slice(0, 80) }
    const needsAuth = AUTH_RE.test(r)
    return { name: p.name, ok: false, status: needsAuth ? 'needs_auth' : 'broken', detail: r.slice(0, 120) }
  } catch (e) {
    const msg = e?.message || String(e)
    return { name: p.name, ok: false, status: AUTH_RE.test(msg) ? 'needs_auth' : 'broken', detail: msg.slice(0, 120) }
  }
}

export async function probeTools() {
  const results = []
  for (const p of PROBES) results.push(await probeOne(p))
  const broken    = results.filter(r => r.status === 'broken')
  const needsAuth = results.filter(r => r.status === 'needs_auth')
  return { results, broken, needsAuth, allOk: broken.length === 0 && needsAuth.length === 0 }
}
