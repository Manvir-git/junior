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
    // SMART TAP (Manvir: "if I don't precisely click, Junior should look AROUND it and click what's
    // valuable; if nothing, ask me"). We don't blindly click the pixel — we resolve what's THERE:
    //   • exact: the tap is on/inside a clickable element → click IT.
    //   • near:  no clickable at the point but one is within ~85px → SNAP to the nearest.
    //   • none:  nothing clickable nearby → don't guess; ask the user.
    // The chosen element is stamped so Playwright's locator click (auto-scroll, actionability wait,
    // real trusted events) drives it — far more reliable than a raw coordinate click on a headless
    // page, and it handles off-screen/lazy elements the pixel-click can't see.
    const target = await S.page.evaluate(({ x, y }) => {
      const clickable = e => e && e.nodeType === 1 && (
        e.matches('a[href],button,input,select,textarea,[role=button],[role=link],[onclick],[tabindex]:not([tabindex="-1"])')
        || (() => { try { return getComputedStyle(e).cursor === 'pointer' } catch { return false } })())
      const label = e => (e.getAttribute('aria-label') || e.innerText || e.value || e.getAttribute('title') || e.alt || '').trim().replace(/\s+/g, ' ').slice(0, 60)
      let el = document.elementFromPoint(x, y)
      // walk up to the nearest clickable ancestor
      let n = el, up = 0
      while (n && up < 6 && !clickable(n)) { n = n.parentElement; up++ }
      if (n && clickable(n)) { n.setAttribute('data-jtap', '1'); return { found: true, exact: true, label: label(n) } }
      // nothing on the point — nearest clickable within reach
      let best = null, bd = Infinity
      for (const e of document.querySelectorAll('a[href],button,[role=button],[role=link],input,select,[onclick]')) {
        const r = e.getBoundingClientRect()
        if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight) continue
        const ex = r.left + r.width / 2, ey = r.top + r.height / 2
        const d = Math.hypot(ex - x, ey - y)
        if (d < bd && d <= 85) { bd = d; best = e }
      }
      if (best) { best.setAttribute('data-jtap', '1'); return { found: true, exact: false, dist: Math.round(bd), label: label(best) } }
      return { found: false }
    }, { x, y })

    if (!target.found) {
      // Don't guess. Ask — the same "tap where you mean" surface as the stuck-hint.
      S.stuck = { prompt: 'I didn\'t see anything to click there. Tap the thing you want, or tell me what to explore.', ts: Date.now() }
      await grabFrame()
      return { ok: true, nothingHere: true }
    }

    const before = S.page.url()
    try {
      await S.page.click('[data-jtap="1"]', { timeout: 2500 })     // robust: scrolls in, waits actionable, real events
    } catch {
      await S.page.mouse.click(x, y)                               // fallback: raw coordinate
    }
    try { await S.page.evaluate(() => document.querySelector('[data-jtap]')?.removeAttribute('data-jtap')) } catch {}

    await Promise.race([
      S.page.waitForLoadState('domcontentloaded', { timeout: 1200 }).catch(() => {}),
      S.page.waitForTimeout(280),
    ])
    await grabFrame()
    // CHANGE DETECTION (Manvir: "what if something comes up after the render — re-render it"): a
    // second grab a beat later catches a modal/cookie-wall/lazy content that appears AFTER the
    // click settled. In manual mode the 3fps stream also keeps re-rendering continuously.
    detectProduct().then(() => grabFrame()).catch(() => {})
    setTimeout(() => grabFrame().catch(() => {}), 900)

    return { ok: true, clicked: target.label || null, snapped: !target.exact, dist: target.dist || 0,
             navigated: (() => { try { return S.page.url() !== before } catch { return false } })() }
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
      // DYNAMIC extraction (Manvir: "whatever data we can get, render it formatted, work perfectly").
      // schema.org JSON-LD FIRST — a cross-site standard (Amazon/Flipkart/Myntra/most stores emit it),
      // so rating/price/brand come from structured data, not brittle per-site selectors. DOM fills gaps.
      let ld = null
      for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const j = JSON.parse(s.textContent)
          const arr = Array.isArray(j) ? j : (j['@graph'] || [j])
          const prod = arr.find(x => x && (x['@type'] === 'Product' || (Array.isArray(x['@type']) && x['@type'].includes('Product'))))
          if (prod) { ld = prod; break }
        } catch {}
      }
      const pick = sels => { for (const s of sels) { const el = document.querySelector(s); if (el && (el.innerText || el.getAttribute?.('content') || el.src)) return el } return null }
      const txt = el => el ? (el.innerText || el.getAttribute?.('content') || '').trim() : ''
      const ldOffer = ld?.offers ? (Array.isArray(ld.offers) ? ld.offers[0] : ld.offers) : null

      const title = (ld?.name || txt(pick(['#productTitle', 'h1 span#title', 'h1[class*=title]', 'span.B_NuCI', 'h1']))).replace(/\s+/g, ' ').slice(0, 140)
      let price = ldOffer?.price ? `${ldOffer.priceCurrency === 'INR' ? '₹' : (ldOffer.priceCurrency ? ldOffer.priceCurrency + ' ' : '')}${ldOffer.price}` : null
      if (!price) price = txt(pick(['.a-price .a-offscreen', '._30jeq3', '[class*=selling-price]', '[class*=price] [class*=amount]', '[class*=price]'])).slice(0, 24) || null
      let image = ld?.image ? (Array.isArray(ld.image) ? ld.image[0] : (ld.image.url || ld.image)) : null
      if (!image) { const im = pick(['#landingImage', '#imgTagWrapperId img', 'img[data-old-hires]', '._396cs4 img', '[class*=product] img', 'img']); image = im ? (im.getAttribute('data-old-hires') || im.src) : null }

      // rating + reviews — JSON-LD aggregateRating (universal), else DOM title/aria/text
      let rating = null, reviews = null
      if (ld?.aggregateRating) {
        rating = String(ld.aggregateRating.ratingValue ?? '').match(/[\d.]+/)?.[0] || null
        reviews = ld.aggregateRating.reviewCount ?? ld.aggregateRating.ratingCount ?? null
      }
      if (!rating) {
        const rEl = pick(['#acrPopover', '[data-hook=rating-out-of-text]', '[class*=averageStarRating]', '.a-icon-alt', '._3LWZlK', '[class*=rating]'])
        const rTxt = rEl ? (rEl.getAttribute('title') || rEl.getAttribute('aria-label') || rEl.innerText || '') : ''
        rating = rTxt.match(/([0-5](?:\.\d)?)\s*(?:out of|\/\s*5|stars?|★)/i)?.[1] || rTxt.match(/^\s*([0-5]\.\d)\b/)?.[1] || null
      }
      if (!reviews) reviews = txt(pick(['#acrCustomerReviewText', '[class*=review-count]', '[class*=ratings]'])).match(/[\d,]+/)?.[0] || null

      let brand = (ld?.brand?.name || (typeof ld?.brand === 'string' ? ld.brand : null) || txt(pick(['#bylineInfo', '[class*=brand]']))) || null
      if (brand) brand = brand.replace(/^(visit the|brand:?|by)\s+/i, '').replace(/['’]s\s+store$|\s+store$/i, '').trim().slice(0, 40) || null
      let availability = ldOffer?.availability ? String(ldOffer.availability).split('/').pop().replace(/([a-z])([A-Z])/g, '$1 $2') : null
      if (!availability) availability = txt(pick(['#availability', '[class*=availability]', '[class*=stock]'])).replace(/\s+/g, ' ').slice(0, 40) || null

      // generic highlight bullets — whatever the page lists
      const highlights = []
      for (const li of document.querySelectorAll('#feature-bullets li, [class*=highlight] li, ul._1xgxCd li, [class*=key-features] li')) {
        const t = (li.innerText || '').trim().replace(/\s+/g, ' ')
        if (t && t.length > 4 && t.length < 130) highlights.push(t.slice(0, 120))
        if (highlights.length >= 5) break
      }
      // colour swatch samples — value + thumbnail
      const colours = []
      for (const li of document.querySelectorAll('#variation_color_name li, [id*=color] li, [class*=swatch] li, [class*=colour] li')) {
        const label = (li.getAttribute('title') || li.getAttribute('aria-label') || li.querySelector('img')?.alt || li.innerText || '').trim().replace(/^Colour:?\s*/i, '').slice(0, 40)
        const thumb = li.querySelector('img')?.src || null
        if (label && label.length >= 2 && /[a-z0-9]/i.test(label) && !colours.some(c => c.label === label)) colours.push({ label, thumb })
        if (colours.length >= 12) break
      }
      // FLEXIBLE fields — the app renders whatever exists, formatted (nothing hardcoded to appear).
      const fields = []
      if (rating) fields.push({ k: 'Rating', v: `${rating}★${reviews ? ` · ${reviews} reviews` : ''}` })
      if (brand) fields.push({ k: 'Brand', v: brand })
      if (availability) fields.push({ k: 'Availability', v: availability })
      return title ? { title, price, image, rating, reviews, brand, availability, colours, highlights, fields } : null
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
