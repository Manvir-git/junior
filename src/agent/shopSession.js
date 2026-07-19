// shopSession — the DURABLE, REALITY-AWARE state for a conversational shopping task.
//
// Manvir's rule: "junior should remember everything — a persistent state — so it doesn't rework, or
// get mind-boggled with a wrong state in mind where the browser is even closed." So:
//   • ALL task state is persisted to disk (product, chosen variants, phase, the pending question,
//     cart/order flags, the conversation thread) — it survives restarts, closed browsers, and any
//     number of user sub-queries.
//   • The persisted state is the SOURCE OF TRUTH. The live browser is a disposable view of it. On
//     every resume we VERIFY the browser is really on this product and, if it drifted or closed,
//     we REBUILD it — reopen the product URL and re-apply the chosen size/colour — before acting.
//     Junior never operates on a stale assumption.
//
// The browser handles (Playwright ctx/page) can't be serialised, so they live in an in-memory
// registry keyed by session id; the disk state carries everything needed to reconstruct them.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'shop_session.json')
const PREFS = path.join(homedir(), '.junior', 'shop_prefs.json')
const live = new Map()   // sessionId -> { ctx, page }

const readAll = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return null } }
const writeAll = (s) => { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(s, null, 2)) } catch {} }

// LEARNED preferences — the things Junior shouldn't have to ask twice (shoe size, favourite brand…).
// Manvir: "make Junior interactive so it LEARNS, then stops asking unnecessary questions like my size."
export const getPrefs = () => { try { return JSON.parse(fs.readFileSync(PREFS, 'utf8')) } catch { return {} } }
export function setPref(key, value) {
  const p = getPrefs(); p[key] = value; p[`${key}_ts`] = Date.now()
  try { fs.mkdirSync(path.dirname(PREFS), { recursive: true }); fs.writeFileSync(PREFS, JSON.stringify(p, null, 2)) } catch {}
  return p
}

// Sessions expire after 2h of no activity (a stale cart shouldn't hijack a fresh message).
const TTL_MS = 2 * 60 * 60 * 1000

export function startSession({ goal = '', query = '' } = {}) {
  const s = {
    id: `shop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    kind: 'shop', goal, query,
    phase: 'searching',           // searching → chose_product → awaiting_variant → variant_selected → in_cart → awaiting_order_ok → awaiting_pay_ok → ordered → done
    product: null,                // { title, url, price, priceNum, rating }
    variants: { available: [], chosen: {} },
    pending: null,                // { field, question, options } — what Junior is waiting on
    cart: false, order: false, done: false,
    thread: [],                   // the conversation for THIS task: {role:'junior'|'user', text, ts}
    createdAt: Date.now(), updatedAt: Date.now(),
  }
  writeAll(s)
  return s
}

export function getActive() {
  const s = readAll()
  if (!s || s.done) return null
  if (Date.now() - (s.updatedAt || 0) > TTL_MS) { closeSession(); return null }
  return s
}

export function update(patch = {}) {
  const s = readAll() || {}
  const next = { ...s, ...patch, updatedAt: Date.now() }
  writeAll(next)
  return next
}

export const setPhase = (phase) => update({ phase })
export const setProduct = (product) => update({ product })
export const setPending = (pending) => update({ pending })   // {field, question, options}
export const clearPending = () => update({ pending: null })

export function setChosenVariant(name, value) {
  const s = readAll() || {}
  const variants = s.variants || { available: [], chosen: {} }
  variants.chosen = { ...(variants.chosen || {}), [name]: value }
  return update({ variants })
}

// Append a line to this task's conversation thread (both directions), so a sub-query has the
// context of what was just said and what "it/them/the black one" refers to.
export function appendThread(role, text) {
  const s = readAll() || {}
  const thread = (s.thread || []).slice(-29)
  thread.push({ role, text: String(text).slice(0, 400), ts: Date.now() })
  return update({ thread })
}

export function closeSession() {
  const s = readAll()
  if (s) { s.done = true; s.updatedAt = Date.now(); writeAll(s) }
  // any session end closes its live task card (best-effort; ok stays whatever endTask set earlier)
  if (s?.id) import('./liveTask.js').then(m => { const t = m.currentTask(); if (t?.id === s.id && !t.endedAt) m.endTask(s.id, { ok: true }) }).catch(() => {})
  for (const [id, h] of live) { try { h.ctx.close() } catch {}; live.delete(id) }
  // Belt-and-braces: the profile dir is EXCLUSIVE to the shop browser, so any chrome still on it
  // after close() is a leak (found live: a pm2 restart orphaned the window — the in-memory handle
  // died with the process, the about:blank Chrome survived on Manvir's screen for hours).
  setTimeout(() => {
    import('child_process').then(({ execSync }) => {
      try { execSync(`pkill -f "user-data-dir=${process.env.HOME}/.junior/browser" 2>/dev/null || true`, { shell: '/bin/bash' }) } catch {}
    }).catch(() => {})
  }, 1500)
}

export const setLive = (id, handles) => { live.set(id, handles) }
export const getLive = (id) => live.get(id)

// REALITY CHECK — return a live page that is REALLY on this session's product, rebuilding if the
// browser closed or drifted. Re-applies the chosen size/colour after a reopen so the page matches
// the persisted truth. `selectVariant` is passed in to avoid a circular import.
export async function ensureOnProduct(session, { selectVariant } = {}) {
  const wantUrl = session.product?.url || null
  const h = live.get(session.id)
  const aliveAndRight = async (p) => {
    try {
      if (!p || p.isClosed()) return false
      if (!wantUrl) return true
      const cur = p.url(), key = (wantUrl.match(/\/dp\/([A-Z0-9]+)/) || [])[1]
      return key ? cur.includes(key) : cur === wantUrl
    } catch { return false }
  }
  if (h?.page && await aliveAndRight(h.page)) return { ...h, rebuilt: false }

  // Rebuild from the persisted truth.
  const { launchBrowser } = await import('./webAgent.js')
  let ctx
  try { ctx = await launchBrowser() } catch { return { ctx: null, page: null, rebuilt: false, error: 'browser_busy' } }
  const page = ctx.pages()[0] || await ctx.newPage()
  if (wantUrl) {
    try { await page.goto(wantUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); await new Promise(r => setTimeout(r, 3500)) } catch {}
    // re-apply chosen variants so the reopened page is EXACTLY where we were
    if (selectVariant && session.variants?.chosen) {
      for (const [name, value] of Object.entries(session.variants.chosen)) {
        try { await selectVariant(page, name, value); await new Promise(r => setTimeout(r, 800)) } catch {}
      }
    }
  }
  live.set(session.id, { ctx, page })
  return { ctx, page, rebuilt: true }
}
