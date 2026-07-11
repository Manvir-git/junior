// ── Job auto-apply — Junior drafts AND sends applications daily, with guardrails ──
// Manvir's ask: don't just queue drafts for approval — actually apply, capped and safe.
//
// runAutoApply():
//   1. state gate  ~/.junior/jobs_auto.json { enabled (default TRUE), dailyCap: 5 }
//   2. runDiscovery() — the existing pipeline writes autodraft-tier drafts into the
//      tracker as status 'pending' (score ≥ autoApplyThreshold, passesGate, 30-day
//      company cooldown, dailyDraftLimit)
//   3. auto-SENDS those fresh drafts via the SAME send path as manual approval
//      (/approve/:id): global+custom attachments merged → sendEmail → status 'sent'.
//      Auto-sent entries carry sentBy:'auto' + sentAt — the TRACKER is the source of
//      truth for the daily cap, never this module's state file.
//   4. review-tier jobs land in the tracker as status 'review' (with url, no body) so
//      the app surfaces them for manual action via the detail sheet.
//   5. returns { applied, review, skipped, errors, status } — a creds/config failure
//      (Gmail token missing etc.) sets status 'error' and STOPS; never a silent half-send.
//
// dryRun: everything except the actual send — nothing is marked 'sent', cap untouched.

import fs from 'fs/promises'
import path from 'path'
import { FILES, JUNIOR_DIR } from '../constants.js'

const STATE_PATH      = path.join(JUNIOR_DIR, 'jobs_auto.json')
const TRACKER_PATH    = FILES.OUTREACH_TRACKER
const CONFIG_PATH     = FILES.JOB_CONFIG
const ATTACHMENTS_DIR = path.join(JUNIOR_DIR, 'attachments')

// ── Helpers ───────────────────────────────────────────────────────────────────
function todayIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}
function istDay(ts) {
  try { return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) } catch { return '' }
}
// Same company key the discovery pipeline uses (domain, else squashed company name)
function companyKey(e) {
  return (e.domain || (e.company || '').toLowerCase().replace(/\s+/g, ''))
}
async function readJson(p, fallback) {
  try { return JSON.parse(await fs.readFile(p, 'utf-8')) } catch { return fallback }
}
async function writeJsonAtomic(p, data) {
  const tmp = p + '.tmp'
  await fs.writeFile(tmp, JSON.stringify(data, null, 2))
  await fs.rename(tmp, p)
}

// ── Cross-process run lock ────────────────────────────────────────────────────
// An EXCLUSIVE lockfile (open 'wx' — atomic create-or-fail), not check-then-write on the
// state file: cron (junior-scheduler) and the manual trigger (junior-api) are separate
// processes, and the old read→compare→write gate had a race window where both got through.
const LOCK_PATH = path.join(JUNIOR_DIR, 'jobs_auto.lock')
const LOCK_EXPIRY_MS = 30 * 60e3   // a crashed run's stale lock self-expires after 30 min

async function acquireRunLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await fs.open(LOCK_PATH, 'wx')
      try { await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })) }
      finally { await fh.close() }
      return true
    } catch (e) {
      if (e.code !== 'EEXIST') return false
      const st = await fs.stat(LOCK_PATH).catch(() => null)
      if (st && Date.now() - st.mtimeMs > LOCK_EXPIRY_MS) {
        await fs.unlink(LOCK_PATH).catch(() => {})   // stale (crashed run) — clear and retry once
        continue
      }
      return false
    }
  }
  return false
}
async function releaseRunLock() { await fs.unlink(LOCK_PATH).catch(() => {}) }

// ── State (~/.junior/jobs_auto.json) ─────────────────────────────────────────
export async function loadAutoState() {
  const st = await readJson(STATE_PATH, {})
  return {
    enabled: st.enabled !== false,   // default TRUE — Manvir asked for auto-apply ON
    dailyCap: Number.isFinite(st.dailyCap) && st.dailyCap > 0 ? st.dailyCap : 5,
    lastRun: st.lastRun || null,
    lastDryRun: st.lastDryRun || null,
    appliedToday: Array.isArray(st.appliedToday) ? st.appliedToday : [],
    runningSince: st.runningSince || null,
    lastSummary: st.lastSummary || null,
  }
}
export async function saveAutoState(state) {
  await writeJsonAtomic(STATE_PATH, state)
}
export async function setAutoEnabled(enabled) {
  const st = await loadAutoState()
  st.enabled = !!enabled
  await saveAutoState(st)
  return { ok: true, enabled: st.enabled }
}

// Tracker = source of truth for the cap: auto-sends that happened today (IST)
function autoSentToday(tracker) {
  const today = todayIST()
  return tracker.filter(t => t.sentBy === 'auto' && t.sentAt && istDay(t.sentAt) === today)
}
// Cooldown at SEND time (belt-and-braces on top of discovery's draftedAt check):
// never email the same company twice inside the configured cooldown window.
function recentlySent(tracker, key, cooldownMs, excludeId) {
  return tracker.some(t =>
    t.id !== excludeId &&
    companyKey(t) === key &&
    t.status === 'sent' && t.sentAt &&
    Date.now() - new Date(t.sentAt).getTime() < cooldownMs
  )
}

// Same attachment merge as the manual /approve/:id route (global + per-draft custom),
// stat-filtered to real files so a stray subdirectory can't break the send.
async function attachmentPathsFor(entry) {
  const globalFiles = await fs.readdir(ATTACHMENTS_DIR).catch(() => [])
  const globalPaths = []
  for (const f of globalFiles) {
    if (f.startsWith('.')) continue
    const p = path.join(ATTACHMENTS_DIR, f)
    const st = await fs.stat(p).catch(() => null)
    if (st?.isFile()) globalPaths.push(p)
  }
  const customPaths = (entry.customAttachments || []).map(a => a.path).filter(Boolean)
  return [...new Set([...globalPaths, ...customPaths])]
}

// ── Main ──────────────────────────────────────────────────────────────────────
export async function runAutoApply({ dryRun = false, trigger = 'manual' } = {}) {
  const startedAt = new Date().toISOString()
  const summary = { status: 'ok', trigger, dryRun, ranAt: startedAt, applied: [], review: [], skipped: {}, errors: [] }
  const bump = (k, n = 1) => { summary.skipped[k] = (summary.skipped[k] || 0) + n }

  const state = await loadAutoState()
  if (!state.enabled) {
    summary.status = 'disabled'
    bump('disabled')
    return summary
  }
  // Cross-process guard (cron lives in junior-scheduler, manual trigger in junior-api):
  // exclusive lockfile — the api's in-memory flag is only a same-process fast-path.
  if (!(await acquireRunLock())) {
    summary.status = 'already_running'
    bump('already_running')
    return summary
  }

  try {
    // 1. Discovery — writes autodraft-tier drafts into the tracker as status 'pending'
    let results
    try {
      const { runDiscovery } = await import('../jobDiscovery.js')
      results = await runDiscovery()
    } catch (e) {
      summary.status = 'error'
      summary.errors.push({ stage: 'discovery', error: e.message })
      return summary
    }

    const config = await readJson(CONFIG_PATH, {})
    const cooldownMs = (config?.outreach?.cooldownDays || 30) * 24 * 60 * 60 * 1000

    // 2. Auto-send: pending drafts matching THIS run's autodraft tier only —
    //    older pending drafts (pre-feature or previously skipped) stay manual.
    //    junior-api writes the tracker concurrently (/approve/:id etc.), so NEVER hold a
    //    snapshot across the multi-second send loop (that lost-update reverted 'sent' back to
    //    'pending' → re-offered → double-send). Only candidate IDs come from a snapshot; the
    //    tracker is re-read fresh before EACH send, the entry re-checked as still pending, and
    //    every mark is applied to a freshly-read copy and written atomically right away.
    const draftKeys = new Set((results.autodraft || []).map(companyKey))
    const candidateIds = (await readJson(TRACKER_PATH, []))
      .filter(t => t.status === 'pending' && draftKeys.has(companyKey(t)))
      .map(t => t.id)

    // read-fresh → mutate one entry → atomic write; the window is microseconds, not a send.
    const markEntry = async (id, mutate) => {
      const tracker = await readJson(TRACKER_PATH, [])
      const entry = tracker.find(t => t.id === id)
      if (!entry) return
      mutate(entry)
      await writeJsonAtomic(TRACKER_PATH, tracker)
    }

    let dryWouldSend = 0
    for (const id of candidateIds) {
      const tracker = await readJson(TRACKER_PATH, [])   // FRESH read before each send
      const entry = tracker.find(t => t.id === id)
      if (!entry || entry.status !== 'pending') { bump('no_longer_pending'); continue }
      const capLeft = state.dailyCap - autoSentToday(tracker).length - dryWouldSend
      if (capLeft <= 0) { bump('cap_reached'); continue }
      if (!entry.to?.trim() || !entry.to.includes('@')) { bump('no_recipient'); continue }
      if (!entry.body?.trim()) { bump('no_body'); continue }
      if (recentlySent(tracker, companyKey(entry), cooldownMs, entry.id)) { bump('cooldown'); continue }

      if (dryRun) {
        summary.applied.push({ company: entry.company, title: entry.role, wouldSendTo: entry.to })
        dryWouldSend++
        continue
      }

      // Same send mechanism as manual approval (/approve/:id)
      const attachmentPaths = await attachmentPathsFor(entry)
      try {
        const { sendEmail } = await import('../tools/email.js')
        await sendEmail({
          to: entry.to,
          subject: entry.subject || `Application — ${entry.role} at ${entry.company}`,
          body: entry.body,
          attachmentPaths,
        })
        // Mark on a FRESH copy immediately after the send: a crash can never lose the sent
        // mark, and a concurrent /approve write during the send is never clobbered.
        await markEntry(id, e => {
          e.status = 'sent'
          e.sentAt = new Date().toISOString()
          e.sentBy = 'auto'
          e.attachmentPaths = attachmentPaths
        })
        summary.applied.push({ company: entry.company, title: entry.role })
        console.log(`[auto-apply] sent: ${entry.role} @ ${entry.company} → ${entry.to}`)
      } catch (e) {
        // entry stays 'pending' → app queue
        await markEntry(id, en => { en.lastAutoError = `${new Date().toISOString()} ${e.message}`.slice(0, 300) })
        summary.errors.push({ company: entry.company, error: e.message })
        // Creds/config failure (Gmail token missing etc.) would fail for EVERY send —
        // fail LOUD once and stop, don't grind through the rest half-sending.
        if (/not authenticated|token|credential|invalid_grant|ENOENT/i.test(e.message)) {
          summary.status = 'error'
          console.error(`[auto-apply] SEND CONFIG BROKEN — stopping run: ${e.message}`)
          break
        }
        bump('send_failed')
      }
    }

    // Any failed send must surface, not vanish behind 'ok': 'partial' when some applications
    // still went out, 'error' when every attempted send failed.
    if (!dryRun && summary.errors.length && summary.status === 'ok') {
      summary.status = summary.applied.length ? 'partial' : 'error'
    }

    // 3. Review tier → tracker as status 'review' (url required — the app's detail
    //    sheet opens these for manual action; no email body needed).
    //    Fresh read here too — no awaits between this read and the single write below.
    const tracker = await readJson(TRACKER_PATH, [])
    const REVIEW_WRITE_CAP = 10   // results.review is already sorted by score desc
    const existingUrls = new Set(tracker.map(t => (t.url || '').split('?')[0]).filter(Boolean))
    const openCompanies = new Set(
      tracker.filter(t => t.status === 'pending' || t.status === 'review').map(companyKey)
    )
    let reviewWritten = 0
    for (const job of results.review || []) {
      if (!job.url) { bump('review_no_url'); continue }
      const u = job.url.split('?')[0]
      const ck = companyKey(job)
      if (existingUrls.has(u) || openCompanies.has(ck)) { bump('review_duplicate'); continue }
      if (reviewWritten >= REVIEW_WRITE_CAP) { bump('review_capped'); continue }
      tracker.push({
        id: `review_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        company: job.company,
        domain: job.domain || '',
        role: job.title,
        to: '', subject: '', body: '',
        status: 'review',
        score: job.score,
        source: job.source,
        url: job.url,
        draftedAt: new Date().toISOString(),
        sentAt: null, repliedAt: null, followUpSent: false,
        addedBy: 'auto',
        notes: (job.flags || []).join(', '),
      })
      existingUrls.add(u)
      openCompanies.add(ck)
      reviewWritten++
      summary.review.push({ company: job.company, title: job.title, url: job.url, score: job.score })
    }
    await writeJsonAtomic(TRACKER_PATH, tracker)
  } catch (e) {
    summary.status = 'error'
    summary.errors.push({ stage: 'run', error: e.message })
  } finally {
    // Release the exclusive lockfile ALWAYS, then persist run info (re-read state so a
    // concurrent toggle isn't clobbered)
    await releaseRunLock()
    try {
      const st = await loadAutoState()
      st.runningSince = null   // legacy field from the old check-then-write gate; keep cleared
      if (dryRun) {
        st.lastDryRun = startedAt
      } else {
        st.lastRun = startedAt
        const today = todayIST()
        st.appliedToday = [
          ...st.appliedToday.filter(a => istDay(a.at) === today),
          ...summary.applied.map(a => ({ company: a.company, title: a.title, at: new Date().toISOString() })),
        ]
      }
      st.lastSummary = summary
      await saveAutoState(st)
    } catch (e) {
      console.warn('[auto-apply] state save failed:', e.message)
    }
  }
  return summary
}

// ── Status (for GET /jobs/auto/status) ────────────────────────────────────────
export async function getAutoStatus() {
  const state = await loadAutoState()
  const tracker = await readJson(TRACKER_PATH, [])
  const sent = autoSentToday(tracker)
  return {
    enabled: state.enabled,
    dailyCap: state.dailyCap,
    lastRun: state.lastRun,
    lastDryRun: state.lastDryRun,
    autoSentToday: sent.map(t => ({ company: t.company, title: t.role, to: t.to, sentAt: t.sentAt })),
    capRemaining: Math.max(0, state.dailyCap - sent.length),
    waitingForApproval: tracker.filter(t => t.status === 'pending' || t.status === 'review').length,
    lastSummary: state.lastSummary,
  }
}

// ── Evening digest line (21:00 IST cron) — null when nothing happened ─────────
export async function buildDailyJobDigest() {
  const tracker = await readJson(TRACKER_PATH, [])
  const today = todayIST()
  const applied = autoSentToday(tracker)
  const addedToday = tracker.filter(t =>
    (t.status === 'pending' || t.status === 'review') && t.draftedAt && istDay(t.draftedAt) === today
  ).length
  const waiting = tracker.filter(t => t.status === 'pending' || t.status === 'review').length
  const state = await loadAutoState()
  // Surface ANY failure from today's run — not just full 'error' runs. A partial run
  // ('sent 2, 1 failed') staying silent was how send failures went unnoticed.
  const ls = state.lastSummary
  const lsToday = ls && ls.ranAt && istDay(ls.ranAt) === today
  const errCount = lsToday ? (ls.errors?.length || 0) : 0
  const runErr = (lsToday && (ls.status === 'error' || ls.status === 'partial' || errCount > 0))
    ? (ls.errors?.[0]?.error || 'unknown failure')
    : null

  if (!applied.length && !addedToday && !runErr) return null   // nothing happened → stay silent

  const parts = []
  if (applied.length) {
    parts.push(`Applied to ${applied.length} job${applied.length === 1 ? '' : 's'} today: ${applied.map(t => `${t.role} @ ${t.company}`).join(', ')}.`)
  } else if (!runErr) {
    parts.push('No auto-applications went out today.')
  }
  if (runErr) parts.push(`Auto-apply hit ${errCount > 1 ? `${errCount} problems` : 'a problem'} today: ${runErr}`)
  if (waiting) parts.push(`${waiting} more waiting for your approval in the app.`)
  return parts.join(' ')
}
