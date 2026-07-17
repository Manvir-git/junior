// ROUTER — the missing brain between "just give a command" and "use what you learned by watching".
// Manvir: "I won't give Junior a plan, I'll always give just a command." So a command must SILENTLY
// consult the lessons. This is the piece that was absent: the recorded route sat on disk and NOTHING
// looked at it. Now every web command flows through here first:
//
//     command ──▶ do I have a lesson for THIS host + THIS task?
//                    ├─ YES → pull the value out of your words → REPLAY the lesson (deterministic)
//                    └─ NO  → reactive gemma + eyes (the fallback)
//
// The lesson is a MEMORY Junior consults, never a plan you hand it. From your side it's always a command.
import { loadRoutes, hostOf } from './watchRecorder.js'
import { replayRoute } from './routeReplay.js'
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import { join } from 'path'
const pexec = promisify(execFile)

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()

const osaGet = async (s) => { try { return (await pexec('osascript', ['-e', s], { timeout: 8000 })).stdout.trim() } catch { return '' } }
// The host the command is about: prefer the explicit startUrl, else the active tab, else infer nothing.
async function resolveHost({ host = '', url = '', startUrl = '' } = {}) {
  if (host) return host.replace(/^www\./, '')
  const u = startUrl || url || await osaGet('tell application "Google Chrome" to get URL of active tab of front window')
  return hostOf(u)
}

const SLOT_RE = /\{([a-z0-9_]+)\}/gi
export const templateSlots = (tpl) => [...String(tpl || '').matchAll(SLOT_RE)].map(m => m[1])

// Lessons for a host, SUBDOMAIN-ROBUST. A lesson recorded on "wikipedia.org" must be found when the live
// tab is "en.wikipedia.org" (the recorder files under whatever host it first saw — often the base domain).
// Try the exact host, then peel one leading label at a time down to the registrable pair (min 2 labels).
function lessonsForHost(host) {
  const tried = new Set()
  let h = String(host || '').replace(/^www\./, '')
  const out = []
  while (h && !tried.has(h)) {
    tried.add(h)
    for (const r of loadRoutes(h)) out.push(r)
    const parts = h.split('.')
    if (parts.length <= 2) break
    h = parts.slice(1).join('.')   // en.wikipedia.org → wikipedia.org
  }
  // de-dupe by name (a lesson found under both exact + base host)
  const seen = new Set()
  return out.filter(r => { const k = r.name || JSON.stringify(r); if (seen.has(k)) return false; seen.add(k); return true })
}

// The non-secret fills a route parameterizes over — the values a command can change (a search term, a
// repo, a city). Secrets are never parameters (they come from the vault). Order matches step order.
const paramFills = (route) => (route.steps || []).filter(s => s.action === 'fill' && !s.secret && s.text)

// GEMMA ROUTE-MATCH (local, text-only, strict). Given the command and the host's lesson menu, pick the
// ONE lesson whose goal the command is asking for, and read the parameter values out of the command.
// Biased HARD toward "none" — a wrong route replays confidently down the wrong path; a "none" just falls
// back to reactive gemma, which is safe. So: only match when the command is unmistakably that task.
async function gemmaPick(goal, routes) {
  try {
    const { MODELS, OLLAMA_URL } = await import('../../constants.js')
    const menu = routes.map((r, i) => `${i}: ${r.goalTemplate || r.name}  (slots: ${templateSlots(r.goalTemplate).join(', ') || 'none'})`).join('\n')
    const prompt = `A user gave this command to a browser assistant:\n"${goal}"\n\nHere are the tasks the assistant has LEARNED to do (each with a template and its fill-in slots):\n${menu}\n\nWhich learned task — if any — is the user asking for RIGHT NOW? It must be the SAME task, just possibly worded differently. A command for a DIFFERENT task is NOT a match. If none clearly fits, say -1 (it is far better to say none than to pick the wrong task).\nFor the matched task, read each slot's value out of the command (e.g. which repository, which search term).\nReply ONLY JSON: {"i":<task number or -1>,"slots":{"<slotname>":"<value from the command>"}}`
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m' })
    const res = await fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body })
    const t = (await res.json()).response || ''
    const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    if (!j || j.i == null || j.i < 0 || j.i >= routes.length) return null
    // Normalize slots at the source: drop empty/whitespace values (a 4B emits {"section":""} when the
    // command names no value) so every consumer's example/default fallback actually fires.
    const slots = {}
    for (const [k, v] of Object.entries(j.slots || {})) if (v != null && String(v).trim()) slots[k] = String(v).trim()
    return { route: routes[j.i], slots }
  } catch { return null }
}

// DETERMINISTIC FALLBACK — turn a template into a loose regex and try to match the command directly, so
// obvious phrasings work with zero model call. "{repo}" → a capture group; filler words are flexible.
function regexPick(goal, routes) {
  const g = ' ' + String(goal).toLowerCase().replace(/\s+/g, ' ').trim() + ' '
  for (const r of routes) {
    const tpl = String(r.goalTemplate || '').toLowerCase()
    if (!tpl) continue
    const names = templateSlots(r.goalTemplate)
    // Build a regex: escape literals, replace each {slot} with a captured chunk, allow loose spacing.
    // Greedy capture (.+): the literal text AFTER a slot (or end-of-string) bounds it via backtracking.
    // Non-greedy grabbed just 1 char for a slot at the template's END ("...about {topic}" → "n").
    let pat = tpl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{([a-z0-9_]+)\\\}/gi, '(?<$1>.+)')
    pat = pat.replace(/\s+/g, '\\s+')
    const m = g.match(new RegExp(pat, 'i'))
    if (m && m.groups) {
      const slots = {}; for (const n of names) if (m.groups[n]) slots[n] = m.groups[n].trim()
      if (names.every(n => slots[n])) return { route: r, slots }
    }
  }
  return null
}

// Build the substitution map { recordedValue : newValue } from the extracted slots. Single-slot is the
// common case (a search term, a repo): the one non-secret fill's recorded text is what the slot replaces
// everywhere it appears (fill text, the link clicked next, the URLs). Multi-slot maps slots to the
// route's non-secret fills in order — best effort, and the caller logs when it's unsure.
export function buildSubs(route, slots) {
  const subs = {}
  // BEST: a fill step DECLARES which slot it fills (`slot: 'repo'`) — unambiguous, multi-slot safe. The
  // reasoned-leaf's `open_section` slot is NOT a text sub (it's resolved live by meaning), so skip it here.
  let declared = false
  for (const st of route.steps || []) {
    if (st.action === 'fill' && !st.secret && st.slot && slots[st.slot] != null && String(slots[st.slot]).trim()) {
      subs[st.text] = String(slots[st.slot]).trim(); declared = true
    }
  }
  if (declared) return subs
  // FALLBACK (old lessons with no declared slots): single-slot → the one non-secret fill; else map by
  // order. Section slots are EXCLUDED first — they're resolved live by meaning, never a text sub; leaving
  // them in shifted the alignment and wrote the section value into the search box ("pull requests" typed
  // into GitHub search).
  const sectionSlots = new Set((route.steps || []).filter(s => s.action === 'open_section' && s.sectionSlot).map(s => s.sectionSlot))
  const fills = paramFills(route)
  const names = templateSlots(route.goalTemplate).filter(n => !sectionSlots.has(n))
  if (names.length === 1 && fills.length >= 1) {
    const v = slots[names[0]]; if (v != null && String(v).trim()) subs[fills[0].text] = String(v).trim()
  } else {
    names.forEach((n, k) => { const v = slots[n]; const f = fills[k]; if (f && v != null && String(v).trim()) subs[f.text] = String(v).trim() })
  }
  return subs
}

// Bake the substitutions into a COPY of the route so click labels/URLs that contained the recorded value
// also carry the new one (a route for pytorch/pytorch → facebook/react must click the react link, not
// pytorch's). replayRoute still gets `subs` too so its verify-done knows this was parameterized (a new
// leaf is expected → shape match, not exact). Global string replace of each recorded value.
export function applySubs(route, subs) {
  if (!subs || !Object.keys(subs).length) return route
  const swap = (s) => { let out = String(s == null ? '' : s); for (const [from, to] of Object.entries(subs)) if (from) out = out.split(from).join(to); return out }
  // URLs: substitute only in path+query+hash, NEVER the host — a recorded value that happens to be a
  // substring of the domain ("en" in en.wikipedia.org) must not rewrite it to a wrong/dead site.
  const swapUrl = (u) => { if (u == null || u === '') return u; try { const x = new URL(String(u)); return x.origin + swap(x.pathname + x.search + x.hash) } catch { return swap(u) } }
  const r = JSON.parse(JSON.stringify(route))
  r.startUrl = swapUrl(r.startUrl); r.endUrl = swapUrl(r.endUrl)
  for (const st of r.steps || []) { if (st.label != null) st.label = swap(st.label); if (st.text != null && !st.secret) st.text = swap(st.text); if (st.url != null) st.url = swapUrl(st.url) }
  return r
}

// THE ROUTER. Given a natural command, decide: replay a lesson, or hand back "no lesson" so the caller
// falls back to reactive. Returns { route, subs, newRoute, source } on a hit, or null on a miss.
export async function matchCommand(goal, opts = {}) {
  const host = await resolveHost(opts)
  if (!host) return null
  const routes = lessonsForHost(host)
  if (!routes.length) return null
  const pick = regexPick(goal, routes) || await gemmaPick(goal, routes)   // cheap deterministic first, then gemma
  if (!pick) return null
  const subs = buildSubs(pick.route, pick.slots)
  return { host, route: pick.route, slots: pick.slots, subs, newRoute: applySubs(pick.route, subs), source: 'lesson' }
}

// ── CROSS-HOST matching, for a TYPED command where Junior isn't necessarily on the right site yet. The
// lesson knows its own startUrl and navigates there, so we match against EVERY lesson, not just the
// current host. Guarded by a cheap keyword gate so a gemma call only happens when a lesson could plausibly
// apply (a distinctive word from some lesson's template/host appears in the command) — else zero cost. ──
function loadAllLessons() {
  const dir = join(process.cwd(), 'src', 'tools', 'screen', 'routes')
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const host of fs.readdirSync(dir)) {
    const hdir = join(dir, host)
    try { if (!fs.statSync(hdir).isDirectory()) continue } catch { continue }
    for (const f of fs.readdirSync(hdir)) if (f.endsWith('.json')) { try { out.push(JSON.parse(fs.readFileSync(join(hdir, f), 'utf8'))) } catch {} }
  }
  return out
}
// Common verbs/fillers are NOT distinctive ("open netflix" must not trigger the github lesson via "open").
const STOP = new Set('open find go goto get show play search watch the and its tab for with about into this that your from have make want please account into onto sign log'.split(' '))
function lessonKeywords(r) {
  // template + host + name + recorded fill values. NOT the reasoned-leaf's section `example`: an example
  // like "News" is a GENERIC word, and letting it open the gate routed "play the news" toward the BBC
  // lesson — a media command hijack. The gate needs a token that identifies the LESSON (site/task), and
  // examples identify only a section. Recorded secrets are never included.
  const parts = [r.goalTemplate || '', r.host || '', r.name || '']
  for (const s of r.steps || []) { if (s.text && !s.secret) parts.push(s.text) }
  return parts.join(' ').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !STOP.has(w))
}
function sharesLessonKeyword(goal, routes) {
  const words = norm(goal).split(' ').filter(Boolean)
  const g = new Set(words.filter(w => w.length >= 4 && !STOP.has(w)))
  const wset = new Set(words)                                                 // all words, incl. short ones
  for (const r of routes) {
    for (const w of lessonKeywords(r)) if (g.has(w)) return true
    const hb = (r.host || '').split('.')[0]                                   // "github", "wikipedia", "bbc"
    if (hb.length >= 3 && wset.has(hb)) return true                           // short hosts (bbc, mdn) match as a whole word
  }
  return false
}
// Match a command against ALL lessons (any host). regex first (free), then gemma — but only when the
// keyword gate says a lesson is plausible, so the common "no lesson applies" case never spends a model call.
export async function matchAnyCommand(goal) {
  const routes = loadAllLessons()
  if (!routes.length) return null
  let pick = regexPick(goal, routes)
  if (!pick) { if (!sharesLessonKeyword(goal, routes)) return null; pick = await gemmaPick(goal, routes) }
  if (!pick) return null
  const subs = buildSubs(pick.route, pick.slots)
  return { host: pick.route.host, route: pick.route, slots: pick.slots, subs, newRoute: applySubs(pick.route, subs), source: 'lesson' }
}

// ORCHESTRATOR — the one entry a web command should go through. Consults lessons, replays if matched,
// else falls back to the reactive engine. `reactive(goal, opts)` is injected (computerUse.runWebTask) so
// this file doesn't hard-depend on the heavy engine; the caller wires it. Everything is logged so it's
// visible WHICH path ran ("replaying your lesson" vs "no lesson — figuring it out live").
export async function runWebGoal(goal, { onLog = () => {}, windowId = null, reactive = null, ask = null, fillSecret = null, ...opts } = {}) {
  const log = (s) => onLog(s)
  const hit = await matchCommand(goal, { ...opts })
  if (hit) {
    const nSubs = Object.keys(hit.subs).length
    log(`🧠 I've done this on ${hit.host} before — replaying what you showed me${nSubs ? ` (with ${JSON.stringify(hit.subs)})` : ''}, not figuring it out live.`)
    const r = await replayRoute(hit.newRoute, { subs: hit.subs, slots: hit.slots, onLog, windowId, ask, fillSecret })
    return { ...r, via: 'lesson', route: hit.route.name, host: hit.host }
  }
  log(`🤔 no lesson for this on ${(await resolveHost(opts)) || 'this site'} — figuring it out live.`)
  if (!reactive) return { ok: false, status: 'no_reactive', message: 'No lesson matched and no reactive engine was provided.', via: 'none' }
  const r = await reactive(goal, { onLog, ...opts })
  return { ...r, via: 'reactive' }
}
