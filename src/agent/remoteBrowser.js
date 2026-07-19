// remoteBrowser.js — "my phone becomes my Mac" (Manvir, 2026-07-20). A headless browser Junior
// drives that renders NOTHING on the Mac's screen and streams JPEG frames to the phone; the phone
// taps map back to real clicks. Two modes:
//   MANUAL   — a few-FPS JPEG stream + tap-to-click; the phone operates the whole page.
//   AUTOPILOT — Junior drives; on-demand stills only (low data); when stuck it marks a hint frame
//               and the user's tap becomes a HINT (region to explore), not a literal click.
//
// The heavy web-agent primitives (variant/swatch readers, Set-of-Mark grounding) live in
// webAgent.js/ground.js; this module is the thin REMOTE-CONTROL surface: capture, tap, scroll,
// type, navigate — plus the hint channel the autopilot loop consumes. Single session (one phone,
// one browser) is enough for v1.

const VW = 1440, VH = 900
const FPS = { manual: 3 }                       // autopilot: on-demand only (no timer)
const QUALITY = { manual: 55, autopilot: 42 }

let S = null   // { browser, ctx, page, mode, w, h, lastFrame, ts, timer, hint, stuck, cards, closing }

async function chromiumMod() {
  const pw = await import('playwright')
  return pw.chromium || (pw.default && pw.default.chromium)
}

// Start (or restart) a remote session on a URL. headless: the Mac shows nothing.
export async function startRemote(url, { mode = 'manual' } = {}) {
  await stopRemote()
  const chromium = await chromiumMod()
  const browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled'] })
  const ctx = await browser.newContext({
    viewport: { width: VW, height: VH },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    locale: 'en-IN',
  })
  const page = await ctx.newPage()
  S = { browser, ctx, page, mode, w: VW, h: VH, lastFrame: null, ts: 0, timer: null, hint: null, stuck: null, cards: [], closing: false }
  try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }) } catch {}
  await grabFrame()
  await detectProduct()                            // opening a product URL directly shows the readout too
  if (mode === 'manual') startPump()
  return { ok: true, url: page.url(), w: VW, h: VH, mode }
}

// Adopt an EXISTING page (e.g. the live shopping session's headless page) instead of launching one.
export function adoptRemote(page, { ctx = null, browser = null, mode = 'manual' } = {}) {
  stopPump()
  S = { browser, ctx, page, mode, w: VW, h: VH, lastFrame: null, ts: 0, timer: null, hint: null, stuck: null, cards: [], closing: false, adopted: true }
  if (mode === 'manual') startPump()
  grabFrame().catch(() => {})
  return { ok: true }
}

async function grabFrame() {
  if (!S || S.closing) return null
  try {
    const buf = await S.page.screenshot({ type: 'jpeg', quality: QUALITY[S.mode] ?? 50 })
    S.lastFrame = buf; S.ts = Date.now()
    return buf
  } catch { return null }
}

function startPump() {
  stopPump()
  const fps = FPS[S?.mode] || 3
  S.timer = setInterval(() => { grabFrame().catch(() => {}) }, Math.round(1000 / fps))
}
function stopPump() { if (S?.timer) { clearInterval(S.timer); S.timer = null } }

export function latestFrame() {
  if (!S) return null
  return { buf: S.lastFrame, w: S.w, h: S.h, ts: S.ts, mode: S.mode }
}

// A phone tap at NORMALIZED (0..1) coords on the streamed frame.
//   mode 'click' → a real page.mouse.click at the mapped viewport pixel.
//   mode 'hint'  → store the region as a prior for the autopilot agent; do NOT click.
export async function remoteTap(xNorm, yNorm, mode = 'click') {
  if (!S) return { ok: false, error: 'no active browser' }
  const x = Math.max(0, Math.min(1, Number(xNorm))) * S.w
  const y = Math.max(0, Math.min(1, Number(yNorm))) * S.h
  if (mode === 'hint') {
    S.hint = { x: Math.round(x), y: Math.round(y), xNorm, yNorm, ts: Date.now() }
    S.stuck = null                                // the user answered the "can you help?"
    await grabFrame()
    return { ok: true, hint: S.hint }
  }
  try {
    await S.page.mouse.click(x, y)
    await S.page.waitForTimeout(450)
    await grabFrame()
    await detectProduct()                          // side-by-side: if we landed on a product, read it
    return { ok: true, clicked: { x: Math.round(x), y: Math.round(y) }, url: S.page.url() }
  } catch (e) { return { ok: false, error: e.message } }
}

// SIDE-BY-SIDE (Manvir: "when I click something, will it open on my phone side by side?"): after a
// navigation, if the page is a product detail, extract a structured readout (image/price/rating/
// colours) so the phone shows the full info next to the live frame — pick in colour, all the info.
async function detectProduct() {
  if (!S) return
  const url = (() => { try { return S.page.url() } catch { return '' } })()
  if (!/\/(dp|gp\/product|p|product|itm|products)\//i.test(url)) { S.product = null; return }
  try {
    const info = await S.page.evaluate(() => {
      const pick = sels => { for (const s of sels) { const el = document.querySelector(s); if (el && (el.innerText || el.src)) return el } return null }
      const title = (pick(['#productTitle', 'h1 span#title', 'h1[class*=title]', 'span.B_NuCI', 'h1']) || {}).innerText?.trim().replace(/\s+/g, ' ').slice(0, 140)
      const price = (pick(['.a-price .a-offscreen', '._30jeq3', '[class*=selling-price]', '[class*=price] [class*=amount]', '[class*=price]']) || {}).innerText?.trim().slice(0, 24)
      let img = pick(['#landingImage', '#imgTagWrapperId img', 'img[data-old-hires]', '._396cs4 img', '[class*=product] img', 'img'])
      const image = img ? (img.getAttribute('data-old-hires') || img.src) : null
      const ratingTxt = (pick(['[class*=averageStarRating]', '.a-icon-alt', '._3LWZlK', '[class*=rating]']) || {}).innerText || ''
      const rating = (ratingTxt.match(/([0-5](?:\.\d)?)\s*(?:out of|\/|stars|★)/i) || ratingTxt.match(/^([0-5]\.\d)\b/))?.[1] || null
      // colour swatch samples — value + thumbnail img if the swatch shows one
      const colours = []
      for (const li of document.querySelectorAll('#variation_color_name li, [id*=color] li, [class*=swatch] li, [class*=colour] li')) {
        const label = (li.getAttribute('title') || li.getAttribute('aria-label') || li.querySelector('img')?.alt || li.innerText || '').trim().replace(/^Colour:?\s*/i, '').slice(0, 40)
        const thumb = li.querySelector('img')?.src || null
        if (label && label.length >= 2 && /[a-z0-9]/i.test(label) && !colours.some(c => c.label === label)) colours.push({ label, thumb })
        if (colours.length >= 12) break
      }
      return title ? { title, price, image, rating, colours } : null
    })
    S.product = info
  } catch { S.product = null }
}

export async function remoteScroll(dy = 400) {
  if (!S) return { ok: false }
  try { await S.page.mouse.wheel(0, dy); await S.page.waitForTimeout(250); await grabFrame(); return { ok: true } }
  catch (e) { return { ok: false, error: e.message } }
}
export async function remoteType(text) {
  if (!S || !text) return { ok: false }
  try { await S.page.keyboard.type(String(text)); await grabFrame(); return { ok: true } }
  catch (e) { return { ok: false, error: e.message } }
}
export async function remoteBack() {
  if (!S) return { ok: false }
  try { await S.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}); await grabFrame(); return { ok: true, url: S.page.url() } }
  catch (e) { return { ok: false, error: e.message } }
}
export async function remoteGoto(url) {
  if (!S || !url) return { ok: false }
  try { await S.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); await grabFrame(); await detectProduct(); return { ok: true, url: S.page.url() } }
  catch (e) { return { ok: false, error: e.message } }
}

export function setRemoteMode(mode) {
  if (!S) return { ok: false }
  S.mode = mode === 'autopilot' ? 'autopilot' : 'manual'
  if (S.mode === 'manual') startPump(); else stopPump()
  return { ok: true, mode: S.mode }
}

// AUTOPILOT hint channel — the loop marks itself stuck (captures a still + a question); the phone
// shows it and the user's tap becomes a hint the agent consumes on its next decision.
export function markStuck(prompt) { if (S) { S.stuck = { prompt: String(prompt || 'I\'m stuck — tap where I should look').slice(0, 160), ts: Date.now() } } }
export function consumeHint() { if (!S) return null; const h = S.hint; S.hint = null; return h }
export function setCards(cards) { if (S) S.cards = Array.isArray(cards) ? cards.slice(0, 12) : [] }

export function remoteStatus() {
  if (!S) return { active: false }
  return { active: true, mode: S.mode, url: (() => { try { return S.page.url() } catch { return '' } })(),
           w: S.w, h: S.h, hasFrame: !!S.lastFrame, ts: S.ts, stuck: S.stuck || null, cards: S.cards || [],
           product: S.product || null }
}
// Pick a colour on the live product page (from a side-by-side swatch tap) → re-read + fresh frame.
export async function remotePickColour(label) {
  if (!S || !label) return { ok: false }
  try {
    await S.page.evaluate((want) => {
      const w = String(want).toLowerCase()
      const els = [...document.querySelectorAll('#variation_color_name li, [id*=color] li, [class*=swatch] li, [class*=colour] li, [role=radio]')]
      const hit = els.find(el => ((el.getAttribute('title') || el.getAttribute('aria-label') || el.querySelector('img')?.alt || el.innerText || '').toLowerCase().includes(w)))
      if (hit) (hit.querySelector('img, button, a, input') || hit).click()
    }, label)
    await S.page.waitForTimeout(700); await grabFrame(); await detectProduct()
    return { ok: true }
  } catch (e) { return { ok: false, error: e.message } }
}

export async function stopRemote() {
  stopPump()
  const s = S; S = null
  if (s && !s.adopted && s.browser) { s.closing = true; try { await s.browser.close() } catch {} }
}
