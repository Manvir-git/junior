import fs from 'fs/promises'
import path from 'path'
import { homedir } from 'os'
import { MODELS } from './constants.js'
import { OLLAMA_URL } from './constants.js'

const JUNIOR_DIR         = path.join(homedir(), '.junior')
const QUEUE_PATH         = path.join(JUNIOR_DIR, 'draft_queue.json')
const RESEARCH_CACHE_PATH = path.join(JUNIOR_DIR, 'company_research_cache.json')
const FACTS_DIR          = path.join(JUNIOR_DIR, 'memory', 'facts')

const BANNED = [
  'great fit', 'passionate about', 'quick learner', 'team player',
  'I believe', 'I am confident', 'would love to', 'excited to',
]

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}/g

// ── Manvir's projects with detailed specifics for project-matching ────────────
// id, name, detail (what to say in the email), fitSignals (match against JD text)

const PROJECTS = [
  {
    id: 'junior',
    name: 'Junior — personal AI OS',
    detail: 'local-first personal AI OS running 8 Node.js processes on macOS: sensor pipeline from 2 jailbroken iPhones (GPS, battery, HealthKit HR/HRV) via custom Swift app + Python daemons; Ollama local LLM inference (Gemma 4B) with deterministic tool dispatch; MCP integration; commitment/closure tracking (regex gate → model judge); nightly behavioral synthesis from focus and health data',
    fitSignals: ['agentic', 'agent', 'llm', 'mcp', 'on-device', 'local inference', 'inference', 'ios', 'sensor pipeline', 'orchestration', 'tool', 'rag', 'autonomous'],
  },
  {
    id: 'dissertation',
    name: 'Fire Risk Prediction (dissertation)',
    detail: 'multimodal ML system predicting wildfire risk from MODIS satellite + ground sensor data — XGBoost + RandomForest ensemble, 94% accuracy, SHAP explainability layer; Flask API + React frontend',
    fitSignals: ['rag', 'ml research', 'research scientist', 'explainable', 'prediction model', 'multimodal', 'geospatial', 'ensemble', 'sklearn', 'xgboost'],
  },
  {
    id: 'ltcpumps',
    name: 'LTC Pumps (freelance full-stack)',
    detail: 'production CRM + inventory app for a manufacturing client — React frontend, Node.js + Express backend, PostgreSQL, live with 200+ users; handles invoicing, inventory, and customer records',
    fitSignals: ['fullstack', 'full-stack', 'react', 'node.js', 'postgres', 'postgresql', 'backend engineer', 'web application', 'production app'],
  },
  {
    id: 'racearena',
    name: 'RaceArena (real-time multiplayer game)',
    detail: 'browser-based multiplayer kart game — Socket.io real-time state sync for 50 concurrent players, Node.js game server with collision detection, deployed on VPS',
    fitSignals: ['real-time', 'websocket', 'socket.io', 'multiplayer', 'game', 'low latency', 'concurrent'],
  },
]

// ── Fit gate — deterministic, zero model calls ────────────────────────────────
// Rejects seniority mismatches and non-engineering roles before any work is done.

const SENIORITY_RE    = /\b(director|vp\b|vice president|head of|principal|staff engineer|senior\b|lead\b|manager\b|chief\b|cto\b|ceo\b|coo\b|founder|president)\b/i
const ENG_RE          = /\b(engineer|developer|dev\b|architect|researcher|scientist|programmer|ml\b|ai\b|llm\b|nlp\b|backend|frontend|fullstack|full.stack|sde\b|swe\b|software)\b/i
// Non-software role keywords — reject even when ENG_RE matches
const NON_SW_TITLE_RE = /\b(janitor|custodian|facilities|mechanical|civil|electrical|hvac|maintenance|field\s+service|plumbing|structural|chemical|environmental|aerospace)\b/i
// Must have at least one software/AI signal in title or job description
const SW_SIGNAL_RE    = /\b(software|developer|dev\b|ml\b|ai\b|llm\b|data\b|backend|frontend|fullstack|full[- ]stack|programming|code|nlp\b|machine[\s-]learning|deep[\s-]learning|generative|agentic|agent\b|inference|model\b|api\b|cloud\b|sde\b|swe\b|python|javascript|typescript|node|react|kubernetes|docker|engineer)\b/i

export function passesGate(job) {
  const title      = (job.title || job.role || '').trim()
  const low        = title.toLowerCase()
  const jdLow      = (job.description || '').toLowerCase()
  const searchText = low + ' ' + jdLow
  const reasons    = []

  if (SENIORITY_RE.test(low))          reasons.push(`seniority: "${title}"`)
  if (!ENG_RE.test(low))               reasons.push(`no engineering keyword in title: "${title}"`)
  if (NON_SW_TITLE_RE.test(low))       reasons.push(`non-software role: "${title}"`)
  if (!SW_SIGNAL_RE.test(searchText))  reasons.push(`no software/AI signal in title or JD: "${title}"`)

  return { passes: reasons.length === 0, reasons }
}

// ── Project selection — deterministic, score-based ────────────────────────────

function selectProject(jdText) {
  const text = (jdText || '').toLowerCase()
  let best = PROJECTS[0]  // Junior is default
  let bestScore = 0
  for (const proj of PROJECTS) {
    const score = proj.fitSignals.filter(s => text.includes(s)).length
    if (score > bestScore) { best = proj; bestScore = score }
  }
  return best
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function extractBusinessEmails(text) {
  return (text.match(EMAIL_RE) ?? []).filter(
    e => !e.endsWith('@gmail.com') && !e.endsWith('@yahoo.com') && !e.endsWith('@hotmail.com')
  )
}

function ensureHttps(url) {
  if (!url) return ''
  return url.startsWith('http') ? url : 'https://' + url
}

export function stripFluff(text) {
  const FLUFF = [
    /\b(pioneer|cutting[- ]edge|world[- ]class|state[- ]of[- ]the[- ]art|revolutioniz\w+|transforming|transformative|leverag\w+|synerg\w+|empower\w+|ground[-\s]?breaking|disruptive|exciting opportunit\w+|innovative projects)\b/gi,
    /I am (particularly|truly|deeply|highly) (drawn to|excited about|passionate about)/gi,
    /I believe (my|this|that|we)/gi,
    /I look forward to discussing/gi,
    /Let'?s (?:connect|schedule a call|explore this)/gi,
  ]
  let out = text
  for (const re of FLUFF) out = out.replace(re, match => {
    if (/I am.*excited about|I am.*drawn to/i.test(match)) return "I'm interested in"
    if (/I believe/i.test(match)) return 'My'
    if (/I look forward/i.test(match)) return 'Happy to discuss'
    if (/Let'?s connect|Let'?s schedule/i.test(match)) return 'Open to a call'
    return ''
  })
  return out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

async function fetchPageText(url, timeoutMs = 8000) {
  try {
    const html = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(timeoutMs),
    }).then(r => r.ok ? r.text() : '').catch(() => '')
    if (!html) return ''
    // Strip scripts, styles, nav, footer; keep meaningful content
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<nav[\s\S]*?<\/nav>/gi, '')
      .replace(/<footer[\s\S]*?<\/footer>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
  } catch { return '' }
}

// Pull meta description or og:description from raw HTML (faster than full parse)
function extractMeta(html) {
  const ogDesc = html.match(/property="og:description"[^>]*content="([^"]{20,})"/)
    || html.match(/content="([^"]{20,})"[^>]*property="og:description"/)
  if (ogDesc) return ogDesc[1].slice(0, 350)
  const metaDesc = html.match(/name="description"[^>]*content="([^"]{20,})"/)
    || html.match(/content="([^"]{20,})"[^>]*name="description"/)
  if (metaDesc) return metaDesc[1].slice(0, 350)
  return ''
}

// ── Gemma call ─────────────────────────────────────────────────────────────────

async function callGemma(messages, numPredict = 300) {
  const res = await fetch(OLLAMA_URL + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODELS.GEMMA,
      stream: false,
      options: { temperature: 0.3, num_predict: numPredict },
      messages,
    }),
    signal: AbortSignal.timeout(40000),
  })
  if (!res.ok) throw new Error(`Ollama error: ${res.status}`)
  const data = await res.json()
  return (data.message?.content ?? '').trim()
}

// ── Company research with cache ────────────────────────────────────────────────
// Fetches homepage + tries /blog for recent signal, digests with Gemma, caches 24h.

async function loadResearchCache() {
  try { return JSON.parse(await fs.readFile(RESEARCH_CACHE_PATH, 'utf8')) } catch { return {} }
}

async function saveResearchCache(cache) {
  await fs.writeFile(RESEARCH_CACHE_PATH, JSON.stringify(cache, null, 2))
}

const GENERIC_BLURB_RE = /pioneer|cutting.edge|world.class|leverage|synerg|empower|revolutioniz/gi
// Parked / domain-registrar pages — useless as company context
const PARKED_RE = /register.*domain|domain.*for sale|buy this domain|domain.*available|godaddy|namecheap|winner.?s circle|secure your.*\.com|premium domain/i

async function researchCompany(domain, companyName) {
  const cache = await loadResearchCache()

  // Cache hit: valid if under 24h
  if (cache[domain]) {
    const ageH = (Date.now() - new Date(cache[domain].cachedAt).getTime()) / 3600000
    if (ageH < 24) {
      console.log(`[research] cache hit: ${domain}`)
      return cache[domain]
    }
  }

  console.log(`[research] fetching: ${domain}`)

  // 1. Homepage
  const homepageHtml = await fetch(`https://${domain}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(8000),
  }).then(r => r.ok ? r.text() : '').catch(() => '')

  const metaBlurb = extractMeta(homepageHtml)
  const homepageText = homepageHtml
    ? homepageHtml.replace(/<[^>]+>/g, ' ').replace(/\s{2,}/g, ' ').slice(0, 1200)
    : ''

  // Reject parked / domain-registrar pages — treat as if homepage failed
  if (PARKED_RE.test(metaBlurb) || PARKED_RE.test(homepageText.slice(0, 300))) {
    const fallback = { whatTheyDo: null, stack: null, recentSignal: null, cachedAt: new Date().toISOString() }
    cache[domain] = fallback
    await saveResearchCache(cache)
    console.log(`[research] parked domain detected: ${domain}`)
    return fallback
  }

  // Filter out generic buzzword blurbs
  const usableMeta = metaBlurb && (metaBlurb.match(GENERIC_BLURB_RE) || []).length < 2
    ? metaBlurb : ''

  // 2. Try blog/news page for recent signal
  let recentSignalRaw = ''
  for (const slug of ['/blog', '/news', '/press', '/updates']) {
    const text = await fetchPageText(`https://${domain}${slug}`, 6000)
    if (text.length > 100) {
      recentSignalRaw = text.slice(0, 600)
      break
    }
  }

  const pageContent = (usableMeta || homepageText).slice(0, 1200)
    + (recentSignalRaw ? '\n\nRECENT:\n' + recentSignalRaw.slice(0, 500) : '')

  if (!pageContent.trim()) {
    const fallback = { whatTheyDo: `${companyName} (no public info found)`, stack: null, recentSignal: null, cachedAt: new Date().toISOString() }
    cache[domain] = fallback
    await saveResearchCache(cache)
    return fallback
  }

  // 3. Digest with Gemma
  let ctx
  try {
    const raw = await callGemma([
      { role: 'system', content: 'Extract company info as JSON. Return ONLY valid JSON, no other text.' },
      {
        role: 'user', content: `Company name: ${companyName}
From this webpage text, extract:
{"whatTheyDo": "one sentence what the company builds or does", "stack": "tech stack mentioned or null", "recentSignal": "one specific recent product/feature/news if present, else null"}

Text:
${pageContent}`,
      },
    ], 150)

    const start = raw.indexOf('{'), end = raw.lastIndexOf('}')
    if (start !== -1 && end !== -1) {
      ctx = JSON.parse(raw.slice(start, end + 1))
    } else {
      throw new Error('no JSON in response')
    }
  } catch {
    // Fallback: use the meta blurb directly
    ctx = {
      whatTheyDo: usableMeta || `${companyName} — AI company`,
      stack: null,
      recentSignal: null,
    }
  }

  const result = { ...ctx, cachedAt: new Date().toISOString() }
  cache[domain] = result
  await saveResearchCache(cache)
  console.log(`[research] ${domain}: ${result.whatTheyDo?.slice(0, 80)}`)
  return result
}

// ── Contact finder (unchanged) ────────────────────────────────────────────────

async function findContact(jdText, company, domain) {
  const inJD = extractBusinessEmails(jdText || '')
  if (inJD.length > 0) return { email: inJD[0], confidence: 'found' }

  const d = domain || company.toLowerCase().replace(/[^a-z0-9]/g, '') + '.com'
  try {
    const html = await fetch(`https://${d}/careers`, { signal: AbortSignal.timeout(5000) })
      .then(r => r.ok ? r.text() : '').catch(() => '')
    const found = extractBusinessEmails(html)
    if (found.length > 0) return { email: found[0], confidence: 'found' }
  } catch {}

  return { email: `hr@${d}`, confidence: 'guessed', domain: d }
}

// ── Email writer ───────────────────────────────────────────────────────────────

function hasBanned(text) {
  return BANNED.some(p => text.toLowerCase().includes(p.toLowerCase()))
}

function buildSignature(config) {
  const a = config?.applicant || {}
  const name = a.name || 'Manvir Singh'
  const github   = a.github   ? ensureHttps(a.github)   : 'https://github.com/Manvir-git'
  const linkedin = a.linkedin ? ensureHttps(a.linkedin) : 'https://www.linkedin.com/in/manvir291/'
  return `Best,\n${name}\n${github} | ${linkedin}`
}

async function writeEmail(job, companyCtx, project, jdFocus, config, retry = false) {
  const role    = job.title || job.role || 'Software Engineer'
  const company = job.company || 'the company'
  const signature = buildSignature(config)
  const hasCtx = !!(companyCtx.whatTheyDo && !companyCtx.whatTheyDo.includes('no public info'))

  const ctxLine = hasCtx ? [
    `What they build: ${companyCtx.whatTheyDo}`,
    companyCtx.stack       ? `Their stack: ${companyCtx.stack}` : null,
    companyCtx.recentSignal ? `Recent news: ${companyCtx.recentSignal}` : null,
  ].filter(Boolean).join('\n') : `Company info: not available — focus the opening on the role itself`

  const p1Instruction = hasCtx
    ? 'P1: One specific true thing about what the company builds, using the company info given.'
    : 'P1: One sentence about why this specific role (use the JD focus) is directly relevant to your work — do NOT invent company details.'

  const system = retry
    ? `Write a cold outreach email. STRICT rules: under 150 words, 3 short paragraphs, ONLY the email body.
DO NOT use: "great fit", "passionate about", "team player", "I believe", "I am confident", "would love to", "excited to".
DO NOT invent company facts not in the prompt.`
    : `Write a cold outreach email a busy engineer would actually finish reading. Under 140 words. 3 paragraphs:
${p1Instruction}
P2: Map ONE specific project to their work — name what you built, include ONE concrete number or result from the project detail (scale, latency, accuracy, users — whatever is real), and say in plain words how it maps to their role/stack. Written so only THIS candidate could have written it.
P3: One sentence requesting a 15-minute call, with a specific thing to show ("happy to walk you through how X works").
DO NOT invent or assume company facts not given. If no company info is provided, ground P1 in the JD role.
Forbidden openers: "I hope this finds you well", "My name is", "I am writing to", "I came across".
Forbidden phrases: "great fit", "passionate about", "team player", "I believe", "I am confident", "would love to", "excited to", "leverage", "delve".
Every sentence must carry information. If a sentence could appear in anyone's email, replace it.
Output ONLY the email body.`

  const user = `Company: ${company}
Role: ${role}
${ctxLine}
${jdFocus ? `JD focus: ${jdFocus}` : ''}

Candidate: Manvir Singh — B.Tech CSE 2025, LPU. Building agentic AI systems.
Project to highlight: ${project.name}
Project detail: ${project.detail}

End with exactly:
${signature}`

  const raw = await callGemma([
    { role: 'system', content: system },
    { role: 'user',   content: user },
  ], 480)

  const cleaned = stripFluff(raw)

  // Fallback: if Gemma returned nothing useful, use a safe template
  if (!cleaned || cleaned.length < 80) {
    const p1 = hasCtx
      ? `${company} ${companyCtx.whatTheyDo?.replace(/^(builds?|is|are)\s+/i, 'builds ') || 'works on AI systems'}.`
      : `The ${role} role at ${company} aligns directly with what I've been building.`
    return `Hi ${company} team,

${p1}

My ${project.name} project maps to this work: ${project.detail.split(';')[0].trim()}.

Happy to share more or schedule a 15-minute call.

${signature}`
  }

  return cleaned
}

// ── Build specific subject line (better than "Application — {role} at {company}") ─

function buildSubject(role, company, jdFocus) {
  // Only append JD focus if it's short, clean, and technical (not a marketing sentence)
  const focus = jdFocus?.split(/[,;.]/)[0]?.trim()
  const usesFocus = focus
    && focus.length > 5
    && focus.length < 35
    && !/opportunity|excellent|looking for|we are|this is|ideal|candidate|join|sign in|log in|create|alert|apply/i.test(focus)
  return usesFocus ? `${role} — ${focus} (${company})` : `${role} at ${company}`
}

// ── Load JD text from URL ──────────────────────────────────────────────────────

async function fetchJDText(url) {
  if (!url) return ''
  try {
    const text = await fetchPageText(url, 12000)
    return text.slice(0, 3000)
  } catch { return '' }
}

function extractJDFocus(jdText) {
  if (!jdText) return ''
  // Pull first substantive sentence that mentions the role's actual requirements
  const lines = jdText.split(/[.\n]/).map(l => l.trim()).filter(l => l.length > 40 && l.length < 200)
  const reqLine = lines.find(l => /require|skill|responsib|build|work on|looking for|must/i.test(l))
  return reqLine?.slice(0, 150) || lines[0]?.slice(0, 150) || ''
}

// ── Load Manvir's context from facts ─────────────────────────────────────────

async function loadApplicantFacts() {
  try {
    const [personal, goals] = await Promise.allSettled([
      fs.readFile(path.join(FACTS_DIR, 'personal.json'), 'utf8'),
      fs.readFile(path.join(FACTS_DIR, 'goals.json'), 'utf8'),
    ])
    const p = personal.status === 'fulfilled' ? JSON.parse(personal.value) : {}
    const g = goals.status  === 'fulfilled' ? JSON.parse(goals.value)    : {}
    return {
      university: p.education?.university ?? 'LPU',
      salaryTarget: g.salary_target?.value || '25-40 LPA',
    }
  } catch { return { university: 'LPU', salaryTarget: '25-40 LPA' } }
}

// ── Main: draftOutreach — used by discovery pipeline ─────────────────────────

export async function draftOutreach(job, config) {
  const company = job.company || 'Unknown'
  const role    = job.title   || job.role || 'Engineer'

  // Derive domain
  const domain = job.domain
    || (company.toLowerCase().replace(/[^a-z0-9]/g, '') + '.com')

  // Research (cached per domain)
  const companyCtx = await researchCompany(domain, company)

  // JD fetch + focus extraction
  const jdText  = await fetchJDText(job.url)
  const jdFocus = extractJDFocus(jdText)

  // Project selection
  const allText = `${role} ${jdFocus} ${companyCtx.whatTheyDo || ''} ${companyCtx.stack || ''}`
  const project = selectProject(allText)

  // Email
  let body = await writeEmail(job, companyCtx, project, jdFocus, config)
  let retryTriggered = false
  if (hasBanned(body)) {
    retryTriggered = true
    console.log(`[outreach] banned phrase in draft for ${company} — retrying`)
    body = await writeEmail(job, companyCtx, project, jdFocus, config, true)
  }

  // Final check — fail safe to flag rather than send slop
  if (hasBanned(body)) {
    body = `[NEEDS MANUAL DRAFT — banned phrases in auto-generated body]\n\nRole: ${role}\nCompany: ${company}\nProject hint: ${project.name}`
    console.warn(`[outreach] banned phrases persisted for ${company} — flagged for manual draft`)
  }

  const subject = await buildSubject(role, company, jdFocus)

  // Contact
  const { email: to, confidence } = await findContact(jdText, company, domain)

  console.log(`[outreach] drafted: ${company} | ${role} | project=${project.id} | retry=${retryTriggered}`)

  return { body, subject, to, confidence, companyCtx, project: project.id, jdFocus, retryTriggered }
}

// ── processOutreach — manual flow (paste a JD URL or text) ───────────────────

async function fetchJD(input) {
  if (input.startsWith('http')) {
    const text = await fetchPageText(input, 10000)
    return text || input
  }
  return input
}

async function parseJD(text) {
  const raw = await callGemma([
    { role: 'system', content: 'Extract job details as JSON. Return ONLY valid JSON.' },
    { role: 'user',   content: `Extract: {"company":"","role":"","techStack":[],"whatTheyBuild":"","hiringFor":""}\nFrom: ${text.slice(0, 3000)}` },
  ], 200)
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}')
  if (start === -1 || end === -1) throw new Error('no JSON in response')
  return JSON.parse(raw.slice(start, end + 1))
}

export async function processOutreach(input) {
  if (!input?.trim()) return { error: 'No JD input provided' }

  const jdText = await fetchJD(input)

  let jd
  try { jd = await parseJD(jdText) }
  catch (e) { return { error: `Failed to parse JD: ${e.message}` } }

  const company = jd.company || 'Unknown Company'
  const role    = jd.role    || 'Software Engineer'

  const { email: to, confidence } = await findContact(jdText, company)

  const fakeJob = { title: role, company, url: input.startsWith('http') ? input : '', domain: '' }
  const config = {}
  const domain = company.toLowerCase().replace(/[^a-z0-9]/g, '') + '.com'
  const companyCtx = await researchCompany(domain, company)
  const project    = selectProject(`${role} ${jd.techStack?.join(' ') || ''} ${jd.whatTheyBuild || ''}`)

  let body = await writeEmail(fakeJob, companyCtx, project, jd.hiringFor || '', config)
  let retryTriggered = false
  if (hasBanned(body)) {
    retryTriggered = true
    body = await writeEmail(fakeJob, companyCtx, project, jd.hiringFor || '', config, true)
  }
  if (hasBanned(body)) {
    body = `[NEEDS MANUAL DRAFT]\n\nRole: ${role}\nCompany: ${company}`
  }

  const subject = await buildSubject(role, company, jd.hiringFor || '')

  // Dedup check (7-day window)
  let queue = []
  try { queue = JSON.parse(await fs.readFile(QUEUE_PATH, 'utf8')) } catch {}
  let d
  try { d = new URL('https://' + to.split('@')[1]).hostname } catch { d = to.split('@')[1] ?? '' }
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
  if (queue.some(e => e.type === 'outreach' && e.to?.includes(d) && new Date(e.createdAt).getTime() > sevenDaysAgo)) {
    return { error: `Already contacted ${d} within 7 days` }
  }

  const entry = {
    id: `outreach_${Date.now()}`,
    type: 'outreach', to, company, role, subject, body, confidence,
    createdAt: new Date().toISOString(), status: 'pending',
  }
  queue.push(entry)
  await fs.mkdir(JUNIOR_DIR, { recursive: true })
  await fs.writeFile(QUEUE_PATH, JSON.stringify(queue, null, 2))

  console.log(`[outreach] queued: ${company} | ${role} | ${to} (${confidence}) | retry=${retryTriggered}`)
  return { company, role, to, confidence, subject, bodyPreview: body.slice(0, 200), retryTriggered, queuedAt: entry.createdAt }
}
