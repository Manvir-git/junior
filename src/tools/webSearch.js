// Web access primitive — Junior's "internet sense".
// search(query) → real results (title/url/snippet) via DuckDuckGo HTML (no API key, free).
// fetchPage(url) → clean readable text from a page.
// This is the data layer the agentic task-runner stands on: with real data, even a small
// local model reasons well ("pick the good family hotels under ₹3k" is easy given a list).

import * as cheerio from 'cheerio'

// Rotate UA a little so we're not a single fixed fingerprint.
const UAS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0',
]
const UA = UAS[0]
const pickUA = () => UAS[Math.floor(Math.random() * UAS.length)]

const isAd = (href) => /duckduckgo\.com\/y\.js|[?&]ad_domain=|\/aclk\?|googleadservices|mojeek\.com\/(about|search|preferences)/.test(href)

// ── Backends ──────────────────────────────────────────────────────────────────
// Mojeek: independent index, server-rendered HTML, no API key, and (unlike DDG/Bing) not actively
// blocking scrapers as of 2026-06. Primary backend.
async function searchMojeek(query, limit) {
  const url = 'https://www.mojeek.com/search?q=' + encodeURIComponent(query)
  const res = await fetch(url, { headers: { 'User-Agent': pickUA() }, signal: AbortSignal.timeout(12000) })
  const $ = cheerio.load(await res.text())
  const results = []
  $('a.title').each((_, el) => {
    if (results.length >= limit) return
    const a = $(el)
    const href = a.attr('href') || ''
    const title = a.text().trim()
    const snippet = a.closest('li').find('p.s').first().text().trim()
    if (title && href.startsWith('http') && !isAd(href)) results.push({ title, url: href, snippet })
  })
  return results
}

// DuckDuckGo HTML — fallback. Often blocks ("anomaly"), but works intermittently and has a broader
// index than Mojeek for some queries, so it's a useful second try.
async function searchDDG(query, limit, df) {
  const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query) + (df ? '&df=' + df : '')
  const res = await fetch(url, { headers: { 'User-Agent': pickUA() }, signal: AbortSignal.timeout(12000) })
  const html = await res.text()
  if (/anomaly|unusual traffic|are you a robot/i.test(html.slice(0, 2000))) return []
  const $ = cheerio.load(html)
  const results = []
  $('.result').each((_, el) => {
    if (results.length >= limit) return
    const a = $(el).find('.result__a').first()
    let href = a.attr('href') || ''
    const m = href.match(/[?&]uddg=([^&]+)/)
    if (m) href = decodeURIComponent(m[1])
    const title = a.text().trim()
    const snippet = $(el).find('.result__snippet').first().text().trim()
    if (title && href.startsWith('http') && !isAd(href)) results.push({ title, url: href, snippet })
  })
  return results
}

// ── Search ──────────────────────────────────────────────────────────────────
// lite.duckduckgo.com — a stripped POST endpoint that frequently serves when the main HTML one is
// blocked with "anomaly" (different anti-bot posture). Third backend for resilience.
async function searchLite(query, limit, df) {
  const res = await fetch('https://lite.duckduckgo.com/lite/', {
    method: 'POST',
    headers: { 'User-Agent': pickUA(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'q=' + encodeURIComponent(query) + (df ? '&df=' + df : ''),
    signal: AbortSignal.timeout(12000),
  })
  const html = await res.text()
  if (/anomaly|unusual traffic|are you a robot/i.test(html.slice(0, 2000))) return []
  const $ = cheerio.load(html)
  const results = []
  $('a.result-link').each((_, el) => {
    if (results.length >= limit) return
    let href = $(el).attr('href') || ''
    const m = href.match(/[?&]uddg=([^&]+)/)
    if (m) href = decodeURIComponent(m[1])
    const title = $(el).text().trim()
    if (title && href.startsWith('http') && !isAd(href)) results.push({ title, url: href, snippet: '' })
  })
  return results
}

// ── Weather fast-path ────────────────────────────────────────────────────────
// "What's the weather in X" deserves an ANSWER (temp/condition), not links — search snippets
// produced "check those sites" (seen live 2026-07-05). open-meteo: free, no key, reliable.
const WMO = {
  0: 'clear sky', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain',
  66: 'freezing rain', 67: 'freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'light showers', 81: 'showers', 82: 'violent showers', 85: 'snow showers', 86: 'snow showers',
  95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail',
}
async function weatherAnswer(query) {
  const m = String(query).toLowerCase().match(/\b(?:weather|temperature|mausam|forecast)\b(?:\s+(?:in|for|at|of))?\s*([a-z\s]+?)?\s*(?:right now|today|now|abhi)?\s*\??$/i)
  if (!m) return null
  // strip filler + TIME words so "weather right now" doesn't parse "right now" as a city
  let city = (m[1] || '').trim()
    .replace(/\b(the|city|in|of|for|at|right|now|today|tonight|tomorrow|currently|abhi|kaisa|kaisi|hai|kya)\b/g, ' ')
    .replace(/\s+/g, ' ').trim()
  if (!city) { try { const { ownerCity } = await import('./../profile.js'); city = ownerCity() } catch {} }
  if (!city) return null   // no city named and none in profile → let normal search answer, don't guess a location
  try {
    const geo = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`, { signal: AbortSignal.timeout(8000) })).json()
    const loc = geo?.results?.[0]
    if (!loc) return null
    const wx = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2`, { signal: AbortSignal.timeout(8000) })).json()
    const c = wx?.current, d = wx?.daily
    if (!c) return null
    const cond = WMO[c.weather_code] || ''
    const today = d ? ` Today ${Math.round(d.temperature_2m_min[0])}–${Math.round(d.temperature_2m_max[0])}°C, rain chance ${d.precipitation_probability_max[0]}%.` : ''
    return [{
      title: `Weather in ${loc.name}`,
      url: 'https://open-meteo.com',
      snippet: `LIVE WEATHER ${loc.name}: ${Math.round(c.temperature_2m)}°C (feels ${Math.round(c.apparent_temperature)}°C), ${cond}, humidity ${c.relative_humidity_2m}%, wind ${Math.round(c.wind_speed_10m)} km/h.${today}`,
    }]
  } catch { return null }
}

// ── News recency ─────────────────────────────────────────────────────────────
// "latest news" queries were surfacing 2025 articles — none of the backends has a default recency
// bias. For news-shaped queries: pin the current year into the query (helps every backend, and is
// all Mojeek supports), pass DDG's df date-filter, and drop results whose URL path is dated to a
// past year.
// Deliberately NARROW: bare "update/today/recent/live" marked evergreen queries as news
// ("how to update macOS" got year-appended + past-month filtered → correct old tutorials excluded).
// Only genuinely news-shaped phrasing qualifies.
const NEWS_RE = /\b(news|headlines?|breaking|current (events|affairs)|what'?s happening)\b/i

export function isNewsQuery(q) { return NEWS_RE.test(String(q)) }

// Filter out results with a past-year date in the URL path (/2025/07/...). If the filter would
// empty the list, return it unfiltered — stale results beat no results.
function dropStale(results, nowYear) {
  // January edge: a December-of-last-year article is still current news — accept last year too.
  const minYear = nowYear - (new Date().getMonth() === 0 ? 1 : 0)
  const fresh = results.filter(r => {
    const m = String(r.url).match(/\/(20\d\d)\//)
    return !m || parseInt(m[1]) >= minYear
  })
  return fresh.length ? fresh : results
}

// Try backends in order; retry the whole chain once on a total miss (mojeek intermittently returns
// empty, ddg intermittently blocks — a single pass then failed even though a retry would've worked).
export async function webSearch(query, limit = 8) {
  let lastErr = null
  if (/\b(weather|temperature|mausam|forecast)\b/i.test(String(query))) {
    const wx = await weatherAnswer(query)
    if (wx) return wx
  }
  const isNews = isNewsQuery(query)
  const nowYear = new Date().getFullYear()
  let q = String(query), df = null
  if (isNews) {
    df = 'm'   // DDG date-filter: past month
    if (!/\b20\d\d\b/.test(q)) q = `${q} ${nowYear}`
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const [name, fn] of [['mojeek', searchMojeek], ['ddg', searchDDG], ['lite', searchLite]]) {
      try {
        const r = await fn(q, limit, df)
        if (Array.isArray(r) && r.length) {
          if (name !== 'mojeek' || attempt) console.log(`[webSearch] via ${name}${attempt ? ' (retry)' : ''}`)
          return isNews ? dropStale(r, nowYear) : r
        }
      } catch (e) { lastErr = e }
    }
    if (attempt === 0) await new Promise(r => setTimeout(r, 600))   // brief pause, then retry the whole chain
  }
  // ALWAYS return an array. The old `{error}` object return crashed callers that iterate/map the
  // result (deepResearch's gatherSources, taskRunner, etc.) — nobody consumed the error field anyway.
  if (lastErr) console.warn(`[webSearch] all backends failed: ${lastErr.message}`)
  return []
}

// ── Fetch + extract readable text ────────────────────────────────────────────
export async function fetchPage(url, maxChars = 6000) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })
    const html = await res.text()
    const $ = cheerio.load(html)
    $('script, style, nav, footer, header, noscript, svg, form, iframe').remove()
    const title = $('title').first().text().trim()
    // Prefer main/article content; fall back to body
    const root = $('main').length ? $('main') : ($('article').length ? $('article') : $('body'))
    const text = root.text().replace(/\s+/g, ' ').trim().slice(0, maxChars)
    return { url, title, text }
  } catch (e) {
    return { url, error: `fetch failed: ${e.message}` }
  }
}

// ── Product-aware page fetch ────────────────────────────────────────────────────
// Pulls STRUCTURED product data a shopping card needs — not just text. Reads JSON-LD Product
// schema (the reliable source most stores expose), OpenGraph/meta tags, and (for a listing/category
// page) the direct product links on it. This is what makes real links + real images + real prices
// possible, instead of the model guessing from a text blob.
// JSON-LD `image` can be a string, an array, or an ImageObject ({url}) — resolve to one URL string.
function resolveImage(img) {
  if (!img) return null
  if (typeof img === 'string') return img
  if (Array.isArray(img)) return resolveImage(img[0])
  return img.url || img['@id'] || null
}

export async function fetchProduct(url, { maxChars = 3500, timeout = 8000 } = {}) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': pickUA() }, signal: AbortSignal.timeout(timeout) })
    const html = await res.text()
    const $ = cheerio.load(html)

    // 1) JSON-LD Product blocks — the structured gold.
    const products = []
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const parsed = JSON.parse($(el).text())
        const arr = Array.isArray(parsed) ? parsed : (parsed['@graph'] ? parsed['@graph'] : [parsed])
        for (const node of arr) {
          const t = node && (Array.isArray(node['@type']) ? node['@type'] : [node['@type']])
          if (t && t.includes('Product')) products.push(node)
        }
      } catch {}
    })
    const jsonLd = products[0] || null
    const offer = jsonLd && (Array.isArray(jsonLd.offers) ? jsonLd.offers[0] : jsonLd.offers) || null
    // Offer can be a plain Offer {price}, an AggregateOffer {lowPrice,highPrice}, or nest a
    // priceSpecification {price}. Resolve to a single displayable amount (prefer the low/from price).
    const offerPrice = offer && (offer.price ?? offer.lowPrice ?? offer.priceSpecification?.price ?? null)
    const offerCurrency = offer && (offer.priceCurrency ?? offer.priceSpecification?.priceCurrency ?? null)

    const meta = (sel) => $(sel).attr('content') || null
    const ogImage = meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]')
    const ogTitle = meta('meta[property="og:title"]')
    const metaPrice = meta('meta[property="product:price:amount"]') || meta('meta[property="og:price:amount"]')
    const metaCurrency = meta('meta[property="product:price:currency"]') || meta('meta[property="og:price:currency"]')
    // Last resort: the visible price on the page (WooCommerce renders ₹1,299 in .price / .amount).
    let domPrice = null
    const priceTxt = ($('.price .amount').first().text() || $('.price').first().text() || $('[class*="price"]').first().text() || '').replace(/\s+/g, ' ')
    const pm = priceTxt.match(/(?:₹|Rs\.?|INR|\$)\s?([\d,]+(?:\.\d+)?)/)
    if (pm) domPrice = pm[1].replace(/,/g, '')
    // Marketplace fallback: Flipkart-style pages defeat all three extractors (obfuscated class
    // names, no JSON-LD, no og:price) but render the price as plain text near the top —
    // "₹799 ₹1,999 60% off" — where the FIRST figure is the selling price. Scan the body text.
    if (!offerPrice && !metaPrice && !domPrice) {
      const bodyTxt = $('body').text().replace(/\s+/g, ' ').slice(0, 4000)
      const bm = bodyTxt.match(/(?:₹|Rs\.?\s|INR\s)\s?([\d,]{3,}(?:\.\d+)?)/)
      if (bm) { const n = parseInt(bm[1].replace(/,/g, ''), 10); if (n >= 50 && n < 10_000_000) domPrice = String(n) }
    }

    // 2) Product links + category/shop links on the page. Product links feed the cards directly;
    // category links let the caller crawl one level deeper on a brand's own store to find products.
    const links = new Set()
    const cats = new Set()
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href')
      if (!href) return
      let abs; try { abs = new URL(href, url).href } catch { return }
      abs = abs.split('?')[0].split('#')[0]
      if (/\/(product|products|p|item|dp|buy)\//i.test(abs) && !/\/(product-category|category|tag|page|cart|account|wishlist)\//i.test(abs)) links.add(abs)
      else if (/\/(product-category|category|collections?|shop)\//i.test(abs)) cats.add(abs)
    })

    // 3) VARIATIONS — sizes/colours and their per-variant price & stock. WooCommerce ships the full
    // list as JSON on the form (data-product_variations); that's the reliable source. Falls back to
    // reading the option dropdowns. This is what lets Junior actually tell you the colours/sizes.
    let variations = []
    try {
      const vAttr = $('form.variations_form').attr('data-product_variations')
      if (vAttr && vAttr !== 'false') {
        const vs = JSON.parse(vAttr)
        variations = vs.map(v => ({
          name: Object.values(v.attributes || {}).filter(Boolean).join(' / '),
          price: v.display_price ?? null,
          inStock: v.is_in_stock !== false,
          image: v.image?.src || null,
        })).filter(v => v.name)
      }
    } catch {}
    if (!variations.length) {
      $('form.variations_form select, table.variations select, select[name^="attribute_"]').each((_, sel) => {
        const attr = ($(sel).attr('name') || '').replace(/^attribute_(pa_)?/, '')
        $(sel).find('option').each((__, op) => {
          const t = $(op).text().trim()
          if ($(op).attr('value') && !/choose|select an option/i.test(t)) variations.push({ name: `${attr}: ${t}`, price: null, inStock: null, image: null })
        })
      })
    }
    // Gather colour/size option labels distinctly for a quick summary.
    const colors = [...new Set(variations.map(v => v.name).filter(n => /black|white|blue|red|green|gold|silver|grey|gray|navy|pink|purple|brown|space|titanium|rose/i.test(n)))].slice(0, 12)

    // 4) Clean text fallback (specs often live in the body).
    $('script, style, nav, footer, header, noscript, svg, form, iframe').remove()
    const root = $('main').length ? $('main') : ($('article').length ? $('article') : $('body'))
    const text = root.text().replace(/\s+/g, ' ').trim().slice(0, maxChars)

    return {
      url,
      title: (jsonLd?.name || ogTitle || $('title').first().text()).trim(),
      price: (() => { const p = offerPrice ?? metaPrice ?? domPrice ?? null; return (p != null && Number(p) > 0) ? String(p) : null })(),
      currency: offerCurrency ?? metaCurrency ?? (domPrice ? 'INR' : null),
      availability: (offer?.availability || '').replace(/^https?:\/\/schema\.org\//, '') || null,
      image: resolveImage(jsonLd?.image) || ogImage,
      brand: (jsonLd?.brand?.name || jsonLd?.brand) ?? null,
      rating: jsonLd?.aggregateRating ? { value: jsonLd.aggregateRating.ratingValue, count: jsonLd.aggregateRating.reviewCount || jsonLd.aggregateRating.ratingCount } : null,
      description: jsonLd?.description || meta('meta[name="description"]') || null,
      variations: variations.slice(0, 24),
      colors,
      productLinks: [...links].slice(0, 20),
      categoryLinks: [...cats].slice(0, 8),
      text,
    }
  } catch (e) {
    return { url, error: `fetch failed: ${e.message}` }
  }
}

// ── Image search ──────────────────────────────────────────────────────────────
// DuckDuckGo image search: get a vqd token from the HTML page, then hit i.js for JSON.
// No API key. Returns [{ image, thumbnail, title, source }].
export async function imageSearch(query, limit = 6) {
  try {
    // 1. token
    const tokRes = await fetch('https://duckduckgo.com/?q=' + encodeURIComponent(query), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) })
    const tokHtml = await tokRes.text()
    const m = tokHtml.match(/vqd=["']?([\d-]+)["']?/)
    if (!m) return []
    const vqd = m[1]
    // 2. results
    const url = `https://duckduckgo.com/i.js?l=us-en&o=json&q=${encodeURIComponent(query)}&vqd=${vqd}&f=,,,&p=1`
    const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://duckduckgo.com/' }, signal: AbortSignal.timeout(10000) })
    const json = await res.json()
    return (json.results || []).slice(0, limit).map(r => ({ image: r.image, thumbnail: r.thumbnail, title: r.title, source: r.url, width: r.width, height: r.height }))
  } catch { return [] }
}

// ── Video search (YouTube via DuckDuckGo) ─────────────────────────────────────
export async function videoSearch(query, limit = 4) {
  const hits = await webSearch(query + ' site:youtube.com', limit + 4)
  if (!Array.isArray(hits)) return []
  return hits.filter(h => /youtube\.com\/watch|youtu\.be\//.test(h.url)).slice(0, limit)
    .map(h => ({ title: h.title, url: h.url, snippet: h.snippet }))
}

// Convenience: search, then fetch the top N pages and return their text. One call → data.
export async function searchAndRead(query, { results = 5, read = 2, maxChars = 4000 } = {}) {
  const hits = await webSearch(query, results)
  if (!Array.isArray(hits)) return hits
  const pages = []
  for (const h of hits.slice(0, read)) {
    const p = await fetchPage(h.url, maxChars)
    if (!p.error) pages.push({ ...h, content: p.text })
  }
  return { query, results: hits, pages }
}
