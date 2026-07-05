import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import * as cheerio from 'cheerio'
import { chromium } from 'playwright'
import { passesGate, draftOutreach, stripFluff } from './outreachEngine.js'

const CONFIG_PATH  = path.join(os.homedir(), '.junior', 'job_search_config.json')
const TRACKER_PATH = path.join(os.homedir(), '.junior', 'outreach_tracker.json')
const SEEN_PATH    = path.join(os.homedir(), '.junior', 'seen_jobs.json')

async function loadConfig() {
  return JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8'))
}

// ── Scoring ───────────────────────────────────────────────────────────────────
function scoreJob(job, config) {
  let score = 0
  const flags = []
  const text = `${job.title} ${job.description || ''}`.toLowerCase()

  for (const kw of config.keywords.discard) {
    if (text.includes(kw.toLowerCase())) return { score: -1, flags: ['discarded'] }
  }

  for (const kw of config.keywords.mustHave) {
    if (text.includes(kw.toLowerCase())) score += config.scoring.mustHaveKeywordScore
  }

  for (const kw of config.keywords.niceToHave) {
    if (text.includes(kw.toLowerCase())) score += config.scoring.niceToHaveKeywordScore
  }

  const skipLocationCheck = !job.location || job.location === 'check site'
  if (!skipLocationCheck) {
    const locationMatch = config.locations.some(l =>
      (job.location || '').toLowerCase().includes(l.toLowerCase())
    )
    if (!locationMatch) {
      score -= config.scoring.locationMismatchPenalty
      flags.push('location_mismatch')
    }
  }

  const expNum = parseFloat(String(job.experience || '').match(/\d+(\.\d+)?/)?.[0] || '0')
  if (expNum > config.experience.max) {
    if (expNum <= config.experience.stretchMax && config.experience.allowStretch) {
      flags.push('stretch')
    } else {
      score -= config.scoring.experiencePenalty
      flags.push('overqualified_req')
    }
  }

  if (job.salaryMin && job.salaryMin < config.salaryMin) flags.push('low_salary')

  return { score, flags }
}

// ── Dedup ─────────────────────────────────────────────────────────────────────
async function isAlreadySeen(job, config) {
  const [seen, tracker] = await Promise.all([
    fs.readFile(SEEN_PATH, 'utf-8').then(JSON.parse).catch(() => []),
    fs.readFile(TRACKER_PATH, 'utf-8').then(JSON.parse).catch(() => []),
  ])
  let domain
  try {
    domain = new URL('https://' + (job.domain || (job.company || '').toLowerCase().replace(/\s/g, '') + '.com')).hostname
  } catch {
    domain = (job.company || '').toLowerCase()
  }
  const cooldownMs = (config?.outreach?.cooldownDays || 30) * 24 * 60 * 60 * 1000
  const recentlyContacted = tracker.some(t =>
    t.domain === domain && Date.now() - new Date(t.draftedAt).getTime() < cooldownMs
  )
  const seenBefore = seen.some(s => s.id === job.id)
  return recentlyContacted || seenBefore
}

// ── Source: LinkedIn public jobs API ─────────────────────────────────────────
async function fetchLinkedIn(config) {
  const jobs = []
  const locationStr = config.locations.filter(l => l !== 'remote').slice(0, 2).join(' OR ') || 'India'
  for (const role of config.roles.slice(0, 3)) {
    try {
      // LinkedIn's unauthenticated guest jobs search API
      const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(role)}&location=${encodeURIComponent(locationStr)}&f_E=1,2&start=0`
      const html = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(12000),
      }).then(r => r.text()).catch(() => '')
      const $ = cheerio.load(html)

      $('li').each((_, el) => {
        const titleEl   = $(el).find('.base-search-card__title, h3')
        const companyEl = $(el).find('.base-search-card__subtitle, h4')
        const locEl     = $(el).find('.job-search-card__location, .base-search-card__metadata span')
        const linkEl    = $(el).find('a[href*="linkedin.com/jobs/view"]')
        const title   = titleEl.first().text().trim()
        const company = companyEl.first().text().trim()
        const location = locEl.first().text().trim()
        const href    = linkEl.attr('href') || ''
        if (title && company && href) {
          jobs.push({
            id: `linkedin_${href.split('?')[0].split('/').pop()}`,
            title, company, location,
            url: href.split('?')[0],
            source: 'linkedin',
          })
        }
      })
      console.log(`[linkedin] "${role}" → ${jobs.length} jobs so far`)
    } catch (e) {
      console.warn(`[linkedin] error for "${role}":`, e.message)
    }
  }
  return jobs
}

// ── Source: Remotive (open JSON API — remote tech jobs) ──────────────────────
async function fetchRemotive(config) {
  const jobs = []
  const categoryMap = { 'AI': 'data', 'ML': 'data', 'LLM': 'data', 'engineer': 'software-dev' }
  const tried = new Set()
  for (const role of config.roles.slice(0, 3)) {
    const keyword = encodeURIComponent(role)
    const url = `https://remotive.com/api/remote-jobs?search=${keyword}&limit=20`
    if (tried.has(url)) continue; tried.add(url)
    try {
      const data = await fetch(url, { signal: AbortSignal.timeout(10000) })
        .then(r => r.ok ? r.json() : null).catch(() => null)
      if (!data?.jobs) continue
      for (const j of data.jobs) {
        jobs.push({
          id: `remotive_${j.id}`,
          title: j.title,
          company: j.company_name,
          location: j.candidate_required_location || 'remote',
          description: j.description?.replace(/<[^>]+>/g, '').slice(0, 400) || '',
          url: j.url,
          source: 'remotive',
        })
      }
      console.log(`[remotive] "${role}" → ${data.jobs.length} jobs`)
    } catch (e) {
      console.warn(`[remotive] error for "${role}":`, e.message)
    }
  }
  return jobs
}

// ── Source: RemoteOK (free JSON API — replaces dead Naukri endpoint) ──────────
// Naukri's /api/json returned 404 as of 2026-06; their v3/v4 endpoints require
// recaptcha. RemoteOK provides the same structured data for remote AI roles.
async function fetchNaukri(config) {
  const jobs = []
  // Map config roles to RemoteOK tag slugs; try up to 3 distinct tags
  const tagMap = {
    'agentic ai engineer': 'ai',
    'llm engineer': 'llm',
    'ai engineer': 'ai',
    'ml engineer': 'machine-learning',
  }
  const tags = new Set()
  for (const role of config.roles.slice(0, 3)) {
    const tag = tagMap[role.toLowerCase()] || 'ai'
    tags.add(tag)
  }
  for (const tag of tags) {
    try {
      const data = await fetch(`https://remoteok.com/api?tag=${encodeURIComponent(tag)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
        signal: AbortSignal.timeout(12000),
      }).then(r => r.ok ? r.json() : null).catch(() => null)
      if (!Array.isArray(data)) continue
      // First element is metadata, skip it
      for (const j of data.filter(j => j.position)) {
        jobs.push({
          id: `remoteok_${j.id}`,
          title: j.position,
          company: j.company || '',
          location: j.location || 'remote',
          description: (j.description || '').replace(/<[^>]+>/g, '').slice(0, 400),
          url: j.url || `https://remoteok.com/l/${j.id}`,
          source: 'remoteok',
          salaryMin: j.salary_min ? Math.round(j.salary_min / 100000) : null, // USD → rough LPA
        })
      }
      console.log(`[remoteok] tag="${tag}" → ${data.filter(j => j.position).length} jobs`)
    } catch (e) {
      console.warn(`[remoteok] error for tag="${tag}":`, e.message)
    }
  }
  return jobs
}

// ── Source: Instahyre (Playwright) ────────────────────────────────────────────
async function fetchInstahyre(config) {
  let browser
  try {
    browser = await chromium.launch({ headless: true, timeout: 15000 })
  } catch (e) {
    console.warn('[instahyre] browser launch failed:', e.message); return []
  }
  const jobs = []
  try {
    const page = await browser.newPage()
    for (const role of config.roles.slice(0, 2)) {
      try {
        const url = `https://instahyre.com/search-jobs/?q=${encodeURIComponent(role)}`
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 })
        await page.waitForSelector('.opportunity-card, .job-card, [class*="opportunity"]', { timeout: 8000 }).catch(() => {})

        const cards = await page.$$eval(
          '.opportunity-card, .job-card, [class*="opportunity"]',
          els => els.slice(0, 20).map(el => ({
            title: (el.querySelector('h2,h3,[class*="title"],[class*="role"]')?.innerText || '').trim(),
            company: (el.querySelector('[class*="company"]')?.innerText || '').trim(),
            location: (el.querySelector('[class*="location"]')?.innerText || '').trim(),
            experience: (el.querySelector('[class*="exp"]')?.innerText || '').trim(),
            url: el.querySelector('a')?.href || '',
          }))
        ).catch(() => [])

        cards.forEach(c => {
          if (c.title) jobs.push({ ...c, id: `instahyre_${c.url || c.title}`, source: 'instahyre' })
        })
      } catch (e) {
        console.warn(`[instahyre] error for "${role}":`, e.message)
      }
    }
  } catch (e) {
    console.warn('[instahyre] fatal:', e.message)
  } finally {
    await browser.close().catch(() => {})
  }
  return jobs
}

// ── Source: Watchlist ─────────────────────────────────────────────────────────
async function fetchWatchlist(config) {
  const jobs = []
  for (const domain of config.watchlist) {
    let found = false
    for (const p of ['/careers', '/jobs', '/join-us', '/work-with-us', '/about/careers']) {
      if (found) break
      try {
        const html = await fetch(`https://${domain}${p}`, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(8000),
        }).then(r => r.ok ? r.text() : '').catch(() => '')
        if (!html) continue

        const $ = cheerio.load(html)
        const domainJobs = []

        // Only match elements that look like job titles, not blog posts or nav items
        const JOB_TITLE_RE = /\b(engineer|developer|scientist|analyst|architect|manager|specialist|lead|intern|associate|researcher|designer|ops)\b/i
        const DISCARD_URL_RE = /\/(blog|case.?study|resources|news|press|pricing|about|login|signup|contact|docs)/i

        $('a[href], h2, h3, h4').each((_, el) => {
          const text = $(el).text().trim()
          const href = $(el).attr('href') || ''
          const isJobTitle = JOB_TITLE_RE.test(text)
          const isRelevant = config.keywords.mustHave.some(kw =>
            text.toLowerCase().includes(kw.toLowerCase())
          )
          const badUrl = DISCARD_URL_RE.test(href)
          if (isJobTitle && isRelevant && !badUrl && text.length > 5 && text.length < 100) {
            domainJobs.push({
              id: `watchlist_${domain}_${text.slice(0, 40).replace(/\s+/g, '_')}`,
              title: text,
              company: domain,
              domain,
              location: 'check site',
              url: href.startsWith('http') ? href : `https://${domain}${href}`,
              source: 'watchlist',
            })
            found = true
          }
        })

        // Dedupe within this domain
        const seen = new Set()
        for (const j of domainJobs) {
          if (!seen.has(j.id)) { seen.add(j.id); jobs.push(j) }
        }
      } catch { /* try next path */ }
    }
  }
  return jobs
}

// ── Follow-up check ───────────────────────────────────────────────────────────
async function checkFollowUps(config) {
  const tracker = JSON.parse(await fs.readFile(TRACKER_PATH, 'utf-8').catch(() => '[]'))
  const followUpMs = config.outreach.followUpAfterDays * 24 * 60 * 60 * 1000
  return tracker.filter(t =>
    t.status === 'sent' &&
    !t.followUpSent &&
    t.sentAt &&
    Date.now() - new Date(t.sentAt).getTime() > followUpMs
  )
}

// ── Digest ────────────────────────────────────────────────────────────────────
async function sendDigest(results, followUps, config) {
  const digest = {
    generatedAt: new Date().toISOString(),
    seen: false,
    counts: {
      autodraft: results.autodraft.length,
      review: results.review.length,
      discarded: results.discarded ?? 0,
      followUps: followUps.length,
    },
    autodraft: results.autodraft.map(j => ({
      company: j.company, title: j.title, score: j.score,
      url: j.url ?? null, flags: j.flags ?? [], trackerId: j.id ?? null,
    })),
    review: results.review.map(j => ({
      company: j.company, title: j.title, score: j.score, url: j.url ?? null,
    })),
    followUps: followUps.map(f => ({ company: f.company, sentAt: f.sentAt ?? null })),
  }
  const file = path.join(os.homedir(), '.junior', 'job_digest.json')
  const tmp = file + '.tmp'
  await fs.writeFile(tmp, JSON.stringify(digest, null, 2))
  await fs.rename(tmp, file)
  console.log(`[discovery] digest written: ${digest.counts.autodraft} drafts, ${digest.counts.review} review → ${file}`)
}

// stripFluff, fetchCompanyContext, ensureHttps, buildEmailBody are now in outreachEngine.js
// stripFluff is re-exported from outreachEngine for any external callers of this module.

// ── Main ──────────────────────────────────────────────────────────────────────
// ── Robust de-duplication ─────────────────────────────────────────────────────
// The same posting shows up across sources / keyword searches with slightly different titles,
// company suffixes, or URLs. We dedup on the posting URL (most reliable) AND a normalised
// title+company key, so a job never appears twice.
function normUrl(u) {
  try { const x = new URL(u); return (x.host.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '')).toLowerCase() }
  catch { return (u || '').toLowerCase().split('?')[0].replace(/\/+$/, '') }
}
function normCompany(c) {
  return (c || '').toLowerCase()
    .replace(/\b(inc|llc|ltd|pvt|private|limited|technologies|technology|labs|india|global|corp|co|solutions|systems)\b/g, '')
    .replace(/[^a-z0-9]/g, '')
}
function normTitleLite(t) { return (t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() }
function jobDedupKeys(job) {
  const keys = []
  if (job.url) keys.push('u:' + normUrl(job.url))
  const tk = normTitleLite(job.title), ck = normCompany(job.company)
  if (tk || ck) keys.push('t:' + tk + '__' + ck)
  return keys
}

// ── Live on-demand search ("find me job roles in bangalore") ──────────────────
// Same fetchers the nightly digest uses, but synchronous and unfiltered by the seen-ledger —
// when Manvir ASKS, he wants actual current listings with links, not "digest was empty".
export async function searchJobsLive({ roles = null, locations = null, limit = 10 } = {}) {
  let config
  try { config = await loadConfig() } catch {
    config = { roles: ['software engineer'], locations: ['Bangalore'], experience: { max: 1, allowStretch: true, stretchMax: 3 }, keywords: { mustHave: [], niceToHave: [], discard: [] } }
  }
  const cfg = { ...config }
  if (roles?.length)     cfg.roles     = roles
  if (locations?.length) cfg.locations = locations

  const batches = await Promise.allSettled([
    fetchLinkedIn(cfg), fetchNaukri(cfg), fetchInstahyre(cfg), fetchRemotive(cfg),
  ])
  const all = batches.flatMap(b => (b.status === 'fulfilled' && Array.isArray(b.value)) ? b.value : [])

  const seen = new Set()
  const jobs = []
  for (const j of all) {
    const keys = jobDedupKeys(j)
    if (keys.some(k => seen.has(k))) continue
    keys.forEach(k => seen.add(k))
    jobs.push(j)
  }
  // best matches first (same scorer the digest uses), then cap
  jobs.sort((a, b) => scoreJob(b, cfg) - scoreJob(a, cfg))
  return { jobs: jobs.slice(0, limit), scanned: all.length, sources: ['linkedin', 'naukri', 'instahyre', 'remotive'] }
}

export async function runDiscovery() {
  const config = await loadConfig()
  if (!config.active) {
    console.log('[discovery] paused via config')
    await sendDigest({ autodraft: [], review: [], discarded: 0 }, [], config)
    return { autodraft: [], review: [], discarded: 0 }
  }

  console.log('[discovery] starting run...')
  const results = { autodraft: [], review: [], discarded: 0, bySource: {} }

  const fetchers = []
  if (config.sources.wellfound)      fetchers.push(fetchLinkedIn(config).then(j => ({ source: 'linkedin', jobs: j })))
  if (config.sources.workatastartup) fetchers.push(fetchRemotive(config).then(j => ({ source: 'remotive', jobs: j })))
  if (config.sources.naukri)         fetchers.push(fetchNaukri(config).then(j => ({ source: 'naukri', jobs: j })))
  if (config.sources.instahyre)      fetchers.push(fetchInstahyre(config).then(j => ({ source: 'instahyre', jobs: j })))
  if (config.sources.watchlist)      fetchers.push(fetchWatchlist(config).then(j => ({ source: 'watchlist', jobs: j })))

  const settled = await Promise.allSettled(fetchers)
  const allJobs = []
  for (const r of settled) {
    if (r.status === 'fulfilled') {
      results.bySource[r.value.source] = r.value.jobs.length
      allJobs.push(...r.value.jobs)
    } else {
      console.warn('[discovery] fetcher failed:', r.reason?.message)
    }
  }

  console.log(`[discovery] fetched ${allJobs.length} raw jobs from ${settled.filter(r => r.status === 'fulfilled').length} sources`)

  const newSeen = []
  let draftCount = 0
  const seenThisRun = new Set()
  const seenCompaniesThisRun = new Set()

  for (const job of allJobs) {
    // Dedup within this run by URL + normalised title/company (catches cross-source duplicates).
    const keys = jobDedupKeys(job)
    if (keys.some(k => seenThisRun.has(k))) continue
    keys.forEach(k => seenThisRun.add(k))
    if (await isAlreadySeen(job, config)) continue
    const { score, flags } = scoreJob(job, config)
    newSeen.push({ id: job.id, ts: new Date().toISOString() })

    if (score === -1) { results.discarded++; continue }

    // One draft per company per run — prevents 3× same company when multiple roles match
    const companyKey = (job.domain || (job.company || '').toLowerCase().replace(/\s+/g, ''))
    const alreadyDraftedCompany = seenCompaniesThisRun.has(companyKey)

    if (!alreadyDraftedCompany && score >= config.scoring.autoApplyThreshold && draftCount < config.outreach.dailyDraftLimit) {
      const gate = passesGate(job)
      if (!gate.passes) {
        console.log(`[gate] rejected "${job.title}" @ ${job.company} — ${gate.reasons.join('; ')}`)
        results.discarded++
      } else {
        results.autodraft.push({ ...job, score, flags })
        seenCompaniesThisRun.add(companyKey)
        draftCount++
      }
    } else if (score >= config.scoring.reviewThreshold) {
      results.review.push({ ...job, score, flags })
    } else {
      results.discarded++
    }
  }

  // Sort review by score desc
  results.review.sort((a, b) => b.score - a.score)

  // Persist seen — prune entries older than 30 days to keep file bounded
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000
  const existingSeen = (JSON.parse(await fs.readFile(SEEN_PATH, 'utf-8').catch(() => '[]')))
    .filter(s => !s.ts || new Date(s.ts).getTime() > cutoff)
  await fs.writeFile(SEEN_PATH, JSON.stringify([...existingSeen, ...newSeen], null, 2))

  // Check follow-ups
  const followUps = await checkFollowUps(config)

  // Auto-draft outreach — fit gate first, then deep research + personalized email
  if (results.autodraft.length) {
    const tracker = JSON.parse(await fs.readFile(TRACKER_PATH, 'utf-8').catch(() => '[]'))
    const dedupedTracker = []
    const pendingCompanies = new Set()
    for (const t of tracker) {
      if (t.status === 'pending') {
        const ck = (t.domain || (t.company || '').toLowerCase().replace(/\s+/g, ''))
        if (pendingCompanies.has(ck)) continue
        pendingCompanies.add(ck)
      }
      dedupedTracker.push(t)
    }

    for (const job of results.autodraft) {
      try {
        const draft = await draftOutreach(job, config)
        dedupedTracker.push({
          id: `outreach_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          company: job.company,
          domain: job.domain || '',
          role: job.title,
          to: draft.to || '',
          subject: draft.subject,
          body: draft.body,
          status: 'pending',
          score: job.score,
          source: job.source,
          url: job.url || '',
          confidence: draft.confidence,
          projectUsed: draft.project,
          companyContext: draft.companyCtx?.whatTheyDo || '',
          draftedAt: new Date().toISOString(),
          sentAt: null, repliedAt: null, followUpSent: false,
          notes: [job.flags?.join(', '), draft.retryTriggered ? 'retry' : ''].filter(Boolean).join(', '),
        })
      } catch (e) {
        console.warn(`[outreach] draft failed for ${job.company}: ${e.message}`)
      }
    }
    await fs.writeFile(TRACKER_PATH, JSON.stringify(dedupedTracker, null, 2))
  }

  await sendDigest(results, followUps, config)
  return results
}

export { scoreJob }
