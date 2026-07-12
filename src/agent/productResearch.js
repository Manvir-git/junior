// Structured product research — the data layer behind the Do/shopping system.
//
// The old engine produced PROSE and forced every shopping task through amazon/flipkart, so a request
// like "wrist band from Stare Labs" drifted to random Amazon sellers, had no links, one guessed image,
// and no pros/cons or real comparison. This module fixes that at the root: it produces structured
// PRODUCT RECORDS from the ACTUAL product pages —
//   { name, brand, price, url (direct buy link), image (real, from the page), specs, pros, cons,
//     rating, inStock } — and, crucially, RESPECTS a pinned brand/store (searches site:starelabs.com,
//     never injects Amazon). With real records, links/images/comparison/pros-cons/select-by-name all
// become possible.

import { webSearch, fetchProduct, imageSearch, videoSearch } from '../tools/webSearch.js'
import { callLLM } from './callLLM.js'
import { MODELS } from '../constants.js'

const gj = async (sys, user, temp = 0.2) => {
  const raw = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: user }], null, MODELS.GEMMA, temp)
  const text = typeof raw === 'string' ? raw : (raw?.content || '')
  try { const m = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/); return m ? JSON.parse(m[0]) : null } catch { return null }
}

const MARKETPLACES = /amazon\.|flipkart\.|croma\.|reliancedigital\.|meesho\.|snapdeal\.|ebay\.|walmart\.|myntra\./i

// ── 1. Detect a PINNED brand/store and resolve its own domain ─────────────────
// "wrist band from Stare Labs" → { brand: "Stare Labs", domain: "starelabs.com" }. When the user
// pins a seller, that's authoritative — we search THAT site, not generic marketplaces.
export async function detectBrand(goal) {
  const o = await gj(
    `Does this shopping request pin a SPECIFIC brand or store to buy FROM (not just a product type)? e.g. "from Stare Labs", "on Boat's site", "Nike". A generic product ("wrist band", "earbuds") is NOT a brand.
Output ONLY JSON: {"brand":"exact brand/store name or empty","productType":"the product being bought, e.g. Apple Watch 45mm band"}`,
    goal)
  const brand = (o?.brand || '').trim()
  const productType = (o?.productType || goal).trim()
  if (!brand) return { brand: null, domain: null, productType }

  const domain = await resolveBrandDomain(brand)
  return { brand, domain, productType }
}

// Resolve a brand's OWN store domain — robustly, because a single web search is flaky. Two paths:
// (A) search "<brand> official website" and take the first non-marketplace host; (B) probe domains
// derived from the brand name (starelabs.com/.in/.store) and accept one that actually loads as a
// store (has product/category links). Whichever confirms first wins.
async function resolveBrandDomain(brand) {
  // A) search
  try {
    const hits = await webSearch(`${brand} official website`, 6)
    const own = (hits || []).find(h => { try { return !MARKETPLACES.test(new URL(h.url).hostname) } catch { return false } })
    if (own) return new URL(own.url).hostname.replace(/^www\./, '')
  } catch {}
  // B) probe derived domains
  const slug = brand.toLowerCase().replace(/[^a-z0-9]/g, '')
  const candidates = [`${slug}.com`, `${slug}.in`, `${slug}.store`, `${slug}.co`]
  for (const d of candidates) {
    const page = await fetchProduct(`https://${d}/`).catch(() => null)
    if (page && !page.error && ((page.productLinks?.length || 0) + (page.categoryLinks?.length || 0)) > 0) return d
  }
  return null
}

// ── 2. Gather candidate product URLs (brand-scoped when pinned) ────────────────
async function candidateUrls({ productType, domain, keywords = [] }, max) {
  const urls = new Set()
  const categoryPages = new Set()
  // Normalise keywords to single word tokens — the model often returns phrases ("apple watch band"),
  // but slugs are hyphenated ("leather-magnetic-band"), so only single words match reliably. Drop
  // generic tokens ("apple") so we key on the distinguishing noun ("band"/"strap"/"watch").
  const GENERIC = new Set(['apple', 'the', 'for', 'with', 'and', 'best', 'buy', 'new', 'price'])
  const raw = (keywords.length ? keywords : productType.split(/\s+/))
  const kw = [...new Set(raw.flatMap(k => String(k).toLowerCase().split(/[^a-z]+/)))]
    .filter(w => w.length > 3 && !GENERIC.has(w))
  const matchesKw = (u) => { const s = (u || '').toLowerCase(); return !kw.length || kw.some(k => s.includes(k)) }

  // A) Search — scoped to the brand's site when pinned, else the open web. TWO query shapes on
  // the open web (commerce + best-of), merged: one DDG serving deciding the whole candidate pool
  // was the main source of run-to-run variance.
  const query = domain ? `${productType} site:${domain}` : `${productType} buy price 2026`
  const query2 = domain ? null : `best ${productType} India price`
  const hitLists = await Promise.all([webSearch(query, 10), query2 ? webSearch(query2, 8) : []])
  for (const h of hitLists.flat().filter(Boolean)) {
    if (!h.url) continue
    if (domain) { try { if (new URL(h.url).hostname.replace(/^www\./, '') !== domain) continue } catch { continue } }
    if (/\/(product|products|item|dp|p)\//i.test(h.url)) urls.add(h.url.split('?')[0])
    else categoryPages.add(h.url)
  }

  // B) Probe the store, but harvest the RIGHT category — not the homepage's featured products (which
  // may be a totally different line, e.g. phone cases when you want watch straps). Collect the
  // homepage's category links and KEEP ONLY those whose slug matches the product keywords.
  if (domain) {
    const home = await fetchProduct(`https://${domain}/`).catch(() => null)
    for (const cp of (home?.categoryLinks || [])) if (matchesKw(cp)) categoryPages.add(cp)
    // Only use homepage's own product links if they actually match the product kind.
    for (const l of (home?.productLinks || [])) if (matchesKw(l)) urls.add(l)
  }

  // C) Expand the (keyword-matching) category pages into their product links.
  const cats = [...categoryPages].sort((a, b) => (matchesKw(b) ? 1 : 0) - (matchesKw(a) ? 1 : 0)).slice(0, 5)
  for (const cp of cats) {
    if (urls.size >= max * 4) break
    if (domain) { try { if (new URL(cp).hostname.replace(/^www\./, '') !== domain) continue } catch { continue } }
    const page = await fetchProduct(cp).catch(() => null)
    for (const l of (page?.productLinks || [])) urls.add(l)
  }

  // Final keyword filter on the product URLs themselves.
  let list = [...urls]
  const filtered = list.filter(matchesKw)
  if (filtered.length) list = filtered
  return list.slice(0, max * 4)
}

// ── 3. Build structured product records from the actual pages ─────────────────
async function buildRecords(urls, productType, max, keywords = [], { style = [], budget = null } = {}) {
  // Cap how many product pages we open so a big category can't balloon into dozens of fetches.
  const pages = await Promise.all(urls.slice(0, 12).map(u => fetchProduct(u).catch(() => null)))
  const records = pages.filter(p => p && !p.error && p.title && (p.price || p.image))
    .map(p => ({
      name: p.title, url: p.url, price: p.price, currency: p.currency || 'INR',
      image: p.image, availability: p.availability, brand: p.brand,
      rating: p.rating, variations: p.variations || [], colors: p.colors || [],
      description: (p.description || p.text || '').slice(0, 600),
    }))

  // Relevance filter 1: must be the RIGHT KIND of product (name contains a must-match keyword).
  const GENERIC = new Set(['apple', 'the', 'for', 'with', 'and', 'best', 'buy', 'new', 'price'])
  const kw = [...new Set((keywords || []).flatMap(k => String(k).toLowerCase().split(/[^a-z]+/)))].filter(w => w.length > 3 && !GENERIC.has(w))
  let kept = records
  if (kw.length) {
    const hit = records.filter(r => { const n = r.name.toLowerCase(); return kw.some(k => n.includes(k)) })
    if (hit.length) kept = hit
  }
  // Relevance filter 2: prefer the requested size when present.
  const sizeMatch = productType.match(/\b(\d{2}\s?mm|\d+(\.\d+)?\s?(inch|"|kg|l\b|gb|tb))\b/i)
  if (sizeMatch) {
    const s = sizeMatch[0].replace(/\s/g, '').toLowerCase()
    const hit = kept.filter(r => (r.name + r.description).toLowerCase().replace(/\s/g, '').includes(s))
    if (hit.length) kept = hit
  }
  // Budget (from "under ₹2000"): soft filter — drop records clearly over it, keep price-unknown ones.
  if (budget) {
    const within = kept.filter(r => r.price == null || Number(r.price) <= budget * 1.25)
    if (within.length) kept = within
  }
  // Deterministic ranking before the cap — completeness (price, image) + requirement match
  // (style words in the name) decide WHICH candidates make the cut, so the same best records
  // surface run after run instead of whichever DDG happened to list first.
  const sc = (r) => (r.price != null ? 2 : 0) + (r.image ? 1 : 0)
    + (style.some(s => r.name.toLowerCase().includes(s)) ? 2 : 0)
  kept.sort((a, b) => sc(b) - sc(a))
  // Dedupe by name, cap.
  const seen = new Set()
  return kept.filter(r => { const k = r.name.toLowerCase().slice(0, 40); if (seen.has(k)) return false; seen.add(k); return true }).slice(0, max)
}

// ── 3b. Understand the category DYNAMICALLY — what actually matters for THIS thing ─────
// Instead of judging every product the same generic way, Junior first reasons about the specific
// product category: which attributes decide quality here, and how to find honest opinions. A watch
// band cares about clasp security + comfort + material; a laptop about performance + battery + thermals.
async function understandCategory(goal, productType) {
  const o = await gj(
    `Manvir is researching: "${goal}" (product type: "${productType}"). Think like an expert buyer for THIS category.
Output ONLY JSON: {"keyFactors":["the 3-5 attributes that actually decide quality/value for this specific kind of product"],"mustMatch":["1-3 lowercase words a listing's title/URL MUST contain to be the RIGHT kind of product — e.g. for a watch band: band, strap, watch (NOT case/cover/bumper). Used to reject wrong products."],"reviewQuery":"the best web query to find HONEST real-world reviews & opinions (favor reddit, forums, youtube, expert review sites)","dealbreakers":["1-3 things that would make one a bad buy"]}`,
    goal, 0.3)
  return {
    keyFactors: Array.isArray(o?.keyFactors) ? o.keyFactors : [],
    mustMatch: Array.isArray(o?.mustMatch) ? o.mustMatch.map(s => String(s).toLowerCase()) : [],
    reviewQuery: o?.reviewQuery || `${productType} review`,
    dealbreakers: Array.isArray(o?.dealbreakers) ? o.dealbreakers : [],
  }
}

// ── 3c. Actually READ reviews — real opinions, not the seller's marketing blurb ───────
// Pulls real review/opinion text from the web (Reddit/forums/YouTube/review sites) so pros/cons and
// the verdict are grounded in what buyers/experts actually say, not the product page's own copy.
async function gatherReviews(reviewQuery) {
  try {
    const hits = await webSearch(reviewQuery, 8) || []
    // Prefer opinion-rich sources.
    const ranked = hits.sort((a, b) => score(b.url) - score(a.url)).slice(0, 3)
    const pages = await Promise.all(ranked.map(h => fetchProduct(h.url, { maxChars: 2500 }).catch(() => null)))
    const text = pages.filter(p => p?.text).map(p => `── ${p.title || p.url}\n${p.text.slice(0, 1600)}`).join('\n\n')
    return { text, sources: ranked.map(h => h.url) }
  } catch { return { text: '', sources: [] } }
  function score(u) { return /reddit\.|youtube\.|quora\.|\.forum|community\.|review/i.test(u || '') ? 1 : 0 }
}

// ── 4. Enrich each product — judged on the category's KEY FACTORS and grounded in REAL REVIEWS ──
async function enrich(records, productType, { keyFactors = [], reviewText = '' } = {}) {
  const factorLine = keyFactors.length ? `Judge it specifically on what matters for this category: ${keyFactors.join(', ')}.` : ''
  const reviewBlock = reviewText ? `\nREAL reviews/opinions people wrote about this kind of product (use these for honest pros/cons and sentiment — this is evidence, not marketing):\n${reviewText.slice(0, 1400)}\n` : ''
  await Promise.all(records.map(async (r) => {
    const o = await gj(
      `Analyze this product for a shopping comparison. ${factorLine} Ground pros/cons in the REAL reviews below when they're relevant; use the page specs for facts. Extract EVERY useful detail — full specs, the sizes and colours it comes in, materials, what's in the box, warranty/returns if mentioned. Be concrete, never invent. If reviews reveal a common complaint, put it in cons.
Output ONLY JSON: {"specs":{"5-8 key attributes with real values"},"sizes":["available sizes, e.g. 44mm,45mm,46mm — from the text"],"colors":["available colours mentioned"],"pros":["2-3 genuine pros"],"cons":["1-3 honest cons/trade-offs, informed by reviews"],"reviewSummary":"one line on what people actually say (empty if no review signal)","warranty":"warranty/return note if stated, else empty","oneLiner":"one-sentence what-it-is"}`,
      `Product: ${r.name}\nPrice: ${r.currency} ${r.price}\nOn-page rating: ${r.rating ? `${r.rating.value} (${r.rating.count} ratings)` : 'none'}\nStructured variations found: ${JSON.stringify((r.variations||[]).slice(0,10))}\nPage details: ${r.description}\nProduct type: ${productType}${reviewBlock}`,
      0.3)
    r.specs = o?.specs || {}
    r.sizes = Array.isArray(o?.sizes) ? o.sizes : []
    r.colors = (Array.isArray(o?.colors) && o.colors.length) ? o.colors : (r.colors || [])
    r.pros = Array.isArray(o?.pros) ? o.pros : []
    r.cons = Array.isArray(o?.cons) ? o.cons : []
    r.reviewSummary = o?.reviewSummary || ''
    r.warranty = o?.warranty || ''
    r.oneLiner = o?.oneLiner || ''
    r.inStock = r.availability ? /instock|in_stock|available/i.test(r.availability) : null
    delete r.description; delete r.availability
  }))
  return records
}

// ── 5. Comparison + a decisive recommendation ─────────────────────────────────
async function compareAndPick(records, goal, { keyFactors = [], reviewText = '' } = {}) {
  if (records.length < 2) return { recommended: records[0]?.name || '', comparison: '' }
  const brief = records.map((r, i) => `${i + 1}. ${r.name} — ${r.currency} ${r.price}; ${r.inStock === false ? 'OUT OF STOCK; ' : ''}specs ${JSON.stringify(r.specs)}; pros ${r.pros.join('/')}; cons ${r.cons.join('/')}${r.reviewSummary ? `; people say: ${r.reviewSummary}` : ''}`).join('\n')
  const o = await gj(
    `You are Junior helping Manvir decide. Given these real product records for "${goal}", pick the best ONE for him and explain decisively.
${keyFactors.length ? `Weigh what actually matters for this category: ${keyFactors.join(', ')}. ` : ''}Balance price vs quality vs real-world reviews. PREFER an in-stock item — don't recommend an OUT OF STOCK one unless all are.${reviewText ? `\nWhat reviewers say about this kind of product:\n${reviewText.slice(0, 2000)}` : ''}
Output ONLY JSON: {"recommended":"exact name of the best pick","why":"1-2 sentences why it wins, citing the factors/reviews","comparison":"2-3 sentences contrasting the options (value pick vs premium pick vs budget pick)"}`,
    brief, 0.3)
  // Guard: if the model still picked an out-of-stock item while in-stock ones exist, override to the
  // cheapest in-stock one (deterministic backstop for the model's occasional miss).
  let recommended = o?.recommended || records[0].name
  const pickRec = records.find(r => r.name === recommended)
  const inStock = records.filter(r => r.inStock !== false)
  if (pickRec && pickRec.inStock === false && inStock.length) {
    recommended = inStock.sort((a, b) => (Number(a.price) || 1e9) - (Number(b.price) || 1e9))[0].name
  }
  return { recommended, why: o?.why || '', comparison: o?.comparison || '' }
}

// ── Money intelligence: same product across sites + deals + best time to buy ──────────
// The whole point of a shopping agent — do the work a person won't: find the SAME product cheaper
// elsewhere, dig up coupons/deals, and judge buy-now-vs-wait from sale timing & price trend.

// Find the same product on OTHER sites and compare prices (cheapest wins). For a brand-exclusive
// item this may only find the brand's own listing — that's fine, it's still the truth.
async function crossSitePrices(productName) {
  const q = productName.replace(/[-|].*$/, '').trim().slice(0, 80)   // trim marketing tail
  const sites = ['amazon.in', 'flipkart.com', 'croma.com']
  const out = []
  const results = await Promise.all(sites.map(async (site) => {
    try {
      const hits = await webSearch(`${q} site:${site}`, 4) || []
      const prod = hits.find(h => /\/(dp|p|product|buy|item)\//i.test(h.url))
      if (!prod) return null
      const page = await fetchProduct(prod.url, { timeout: 7000 }).catch(() => null)
      if (page && page.price) return { site, price: `${page.currency || 'INR'} ${page.price}`, priceNum: Number(page.price), url: prod.url, title: page.title }
    } catch {}
    return null
  }))
  for (const r of results) if (r) out.push(r)
  return out.sort((a, b) => (a.priceNum || 1e9) - (b.priceNum || 1e9))
}

// Coupons/deals + a buy-now-vs-wait verdict from real signals (upcoming sales, price-drop chatter).
async function dealAndTiming(productName, productType) {
  let signal = ''
  try {
    const hits = await webSearch(`${productType} deal OR sale OR "price drop" OR coupon 2026 India`, 6) || []
    signal = hits.map(h => `- ${h.title}: ${h.snippet}`).join('\n').slice(0, 1800)
  } catch {}
  const o = await gj(
    `Advise Manvir on saving money for buying "${productName}". Use the real market signal below (upcoming sales, price-drop chatter, coupons). Give a clear BUY NOW or WAIT call with a concrete reason (a festival/sale within ~weeks, a typical discount, or "no reason to wait").
Signal:\n${signal || '(no strong signal)'}
Output ONLY JSON: {"verdict":"BUY NOW|WAIT|EITHER","reason":"one concrete sentence","deals":["any real coupon/offer/sale worth naming, else empty"]}`,
    productName, 0.3)
  return { verdict: o?.verdict || 'EITHER', reason: o?.reason || '', deals: Array.isArray(o?.deals) ? o.deals : [] }
}

// ── Variety: alternatives from OTHER brands + rich media per product ──────────────────
// "Max data" — don't box Manvir into one store. Surface real competing options he should know about,
// and attach several photos + a video review to each product so he can actually SEE and judge it.

async function gatherAlternatives(productType, excludeBrand) {
  try {
    const hits = await webSearch(`best ${productType} 2026 India ${excludeBrand ? `(not ${excludeBrand})` : ''}`, 8) || []
    const o = await gj(
      `From these search results about "${productType}", list up to 3 strong ALTERNATIVE products/brands worth considering${excludeBrand ? ` other than ${excludeBrand}` : ''}. Real names only, from the results.
Results:\n${hits.map((h, i) => `[${i + 1}] ${h.title} — ${h.snippet}`).join('\n').slice(0, 1800)}
Output ONLY JSON: {"alternatives":[{"name":"product/brand","whyConsider":"one line","approxPrice":"if mentioned else empty"}]}`,
      productType, 0.3)
    return Array.isArray(o?.alternatives) ? o.alternatives.slice(0, 3) : []
  } catch { return [] }
}

// Attach several real photos + a YouTube review to each product (parallel — web I/O).
async function attachMedia(records) {
  await Promise.all(records.map(async (r) => {
    try {
      const [imgs, vids] = await Promise.all([
        imageSearch(`${r.name} ${r.brand || ''}`.trim(), 6).catch(() => []),
        videoSearch(`${r.name} review`, 1).catch(() => []),
      ])
      const pageImg = r.image ? [r.image] : []
      r.images = [...new Set([...pageImg, ...imgs.map(i => i.image).filter(Boolean)])].slice(0, 6)
      r.video = vids[0]?.url || null
    } catch {}
  }))
  return records
}

// ── Orchestrator ──────────────────────────────────────────────────────────────
// Style/spec words the user actually said ("printed", "matte", "leather", "wireless") — these are
// REQUIREMENTS and must LEAD the search query, not vanish inside the LLM's productType extraction
// (that's how "printed minimal" drifted to whatever transparent skins the catalog served first).
const STYLE_RE = /\b(printed|matte|glossy|transparent|clear|leather|silicone|metal(?:lic)?|wood(?:en)?|rugged|slim|minimal(?:ist)?|mechanical|wireless|noise[- ]cancell?ing|gaming|rgb|black|white|blue|red|pink|green|camo|marble|anime|floral|vintage)\b/g

export async function researchProducts(goal, { max = 5, onProgress = () => {} } = {}) {
  const { brand, domain, productType } = await detectBrand(goal)
  onProgress('brand', { brand, domain })
  const style = [...new Set(String(goal).toLowerCase().match(STYLE_RE) || [])]
  const budget = parseInt(String((String(goal).match(/under\s*(?:₹|rs\.?|inr)?\s*([\d,]{3,7})/i) || [])[1] || '').replace(/,/g, ''), 10) || null
  const styledType = [style.join(' '), productType].filter(Boolean).join(' ').trim()

  // Understand the category FIRST — we need its "mustMatch" keywords to reject wrong products (a phone
  // case for a watch-band query) before we waste time fetching them.
  const category = await understandCategory(goal, productType)
  const keywords = [...new Set([...category.mustMatch, ...style])]

  let urls = await candidateUrls({ productType: styledType, domain, keywords }, max)
  if (!urls.length && !domain) { urls = await candidateUrls({ productType: styledType, domain: null, keywords }, max) }

  onProgress('reading_reviews', {})
  const [reviews, records0] = await Promise.all([
    gatherReviews(category.reviewQuery),
    (onProgress('reading_products', { count: Math.min(urls.length, 12) }), buildRecords(urls, styledType, max, keywords, { style, budget })),
  ])

  onProgress('detailing', { count: records0.length })
  let records = await enrich(records0, productType, { keyFactors: category.keyFactors, reviewText: reviews.text })

  onProgress('comparing', { count: records.length })
  const { recommended, why, comparison } = await compareAndPick(records, goal, { keyFactors: category.keyFactors, reviewText: reviews.text })

  // Money intelligence + VARIETY, all in parallel — cheaper elsewhere? deal? alternatives? media?
  const pick = records.find(r => r.name === recommended) || records[0]
  onProgress('finding_deals', {})
  const [priceComparison, buyAdvice, alternatives] = await Promise.all([
    pick ? crossSitePrices(pick.name).catch(() => []) : [],
    pick ? dealAndTiming(pick.name, productType).catch(() => null) : null,
    gatherAlternatives(productType, brand).catch(() => []),
  ])
  onProgress('gathering_media', {})
  await attachMedia(records)

  return {
    brand, domain, productType,
    products: records,
    recommended, why, comparison,
    keyFactors: category.keyFactors,
    reviewSources: reviews.sources,
    priceComparison,          // same product across sites, cheapest first
    buyAdvice,                // { verdict: BUY NOW|WAIT, reason, deals[] }
    alternatives,             // competing products from OTHER brands (variety)
    note: (brand && !domain) ? `I couldn't find ${brand}'s own store online.`
        : (brand && !records.length) ? `${brand}'s site didn't list matching products right now.` : null,
    source: domain ? `${brand} (${domain})` : 'open web',
  }
}
