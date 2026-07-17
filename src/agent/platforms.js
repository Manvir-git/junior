// platforms — per-site FAST-PATHS for shopping, with a GENERIC fallback for everything else.
//
// Manvir: "make it work on all platforms — they use different units, language, UI, structure." The design:
//   • KNOWN platforms (amazon, flipkart…) get a fast-path: a search-URL builder + the selectors we know.
//   • UNKNOWN platforms fall back to GENERIC: open the site, let the gemma web-agent type in the search box,
//     and extract products/price/cart with structure-agnostic heuristics. smartStep + siteMemory then LEARN
//     that platform's real selectors over time (and re-explore if its UI changes).
//   • Currency/units are read FROM THE PAGE, never assumed — see anyPriceRe below.
//
// Adding a platform = one entry here; nothing else changes.

export const PLATFORMS = {
  'amazon.in': {
    home: 'https://www.amazon.in',
    searchUrl: (q, c = {}) => {
      let u = `https://www.amazon.in/s?k=${encodeURIComponent(q)}`
      if (!c.fastDelivery) u += '&s=price-asc-rank'
      if (c.priceMin != null) u += `&low-price=${c.priceMin}`
      if (c.priceMax != null) u += `&high-price=${c.priceMax}`
      return u
    },
    nextPageUrl: (url, n) => { try { const u = new URL(url); u.searchParams.set('page', String(n)); u.searchParams.set('ref', `sr_pg_${n}`); return u.href } catch { return url } },
    resultSel: '[data-component-type="s-search-result"]',
    addToCart: ['#add-to-cart-button', 'input[name="submit.add-to-cart"]', '#addToCart_feature_div input', '#add-to-cart-button-ubb'],
  },
  'flipkart.com': {
    home: 'https://www.flipkart.com',
    searchUrl: (q, c = {}) => `https://www.flipkart.com/search?q=${encodeURIComponent(q)}${c.priceMax != null ? `&p%5B%5D=facets.price_range.to%3D${c.priceMax}` : ''}${c.priceMin != null ? `&p%5B%5D=facets.price_range.from%3D${c.priceMin}` : ''}`,
    nextPageUrl: (url, n) => { try { const u = new URL(url); u.searchParams.set('page', String(n)); return u.href } catch { return url } },
    resultSel: '[data-id]',   // flipkart product cards carry data-id
    addToCart: ['button:has-text("Add to cart")', 'button:has-text("ADD TO CART")', 'ul li button._2KpZ6l', 'button._2KpZ6l._2U9uOA._3v1-ww'],
  },
  // More storefronts — search-URL fast-paths; extraction/cart use the GENERIC heuristics + smartStep
  // learning (so they get more reliable each run). Not in DEFAULT_EXPLORE until live-proven, but any user
  // can target them by name ("buy X from meesho"). This is the product surface: name a store, Junior shops it.
  'meesho.com': { home: 'https://www.meesho.com', searchUrl: q => `https://www.meesho.com/search?q=${encodeURIComponent(q)}` },
  'ajio.com': { home: 'https://www.ajio.com', searchUrl: q => `https://www.ajio.com/search/?text=${encodeURIComponent(q)}` },
  'nykaa.com': { home: 'https://www.nykaa.com', searchUrl: q => `https://www.nykaa.com/search/result/?q=${encodeURIComponent(q)}` },
  'snapdeal.com': { home: 'https://www.snapdeal.com', searchUrl: q => `https://www.snapdeal.com/search?keyword=${encodeURIComponent(q)}` },
  'tatacliq.com': { home: 'https://www.tatacliq.com', searchUrl: q => `https://www.tatacliq.com/search/?searchCategory=all&text=${encodeURIComponent(q)}` },
  'croma.com': { home: 'https://www.croma.com', searchUrl: q => `https://www.croma.com/search/?q=${encodeURIComponent(q)}` },
  'reliancedigital.in': { home: 'https://www.reliancedigital.in', searchUrl: q => `https://www.reliancedigital.in/search?q=${encodeURIComponent(q)}` },
  // eBay = ebay.com (eBay EXITED India — ebay.in is just an export-seller portal, which is why it served
  // error/odd pages). Bot-blocks a COLD direct search URL sometimes → homeFirst gets cookies first. Its
  // NEW layout is .su-item-card (old .s-item is dead) — found by a live probe.
  'ebay.com': { home: 'https://www.ebay.com', homeFirst: true, searchUrl: (q, c = {}) => `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}${c.priceMax != null ? `&_udhi=${c.priceMax}` : ''}${c.priceMin != null ? `&_udlo=${c.priceMin}` : ''}`, resultSel: '.su-item-card, li.s-item', addToCart: ['#atcRedesignId', 'a:has-text("Add to cart")', '#binBtn_btn'] },
  'aliexpress.com': { home: 'https://www.aliexpress.com', searchUrl: q => `https://www.aliexpress.com/wholesale?SearchText=${encodeURIComponent(q)}` },
  'amazon.com': { home: 'https://www.amazon.com', searchUrl: (q, c = {}) => `https://www.amazon.com/s?k=${encodeURIComponent(q)}${!c.fastDelivery ? '&s=price-asc-rank' : ''}${c.priceMax != null ? `&high-price=${c.priceMax}` : ''}${c.priceMin != null ? `&low-price=${c.priceMin}` : ''}`, resultSel: '[data-component-type="s-search-result"]', addToCart: ['#add-to-cart-button', 'input[name="submit.add-to-cart"]'] },
  'myntra.com': { home: 'https://www.myntra.com', homeFirst: true, searchUrl: q => `https://www.myntra.com/${encodeURIComponent(q.replace(/\s+/g, '-'))}?rawQuery=${encodeURIComponent(q)}`, resultSel: 'li.product-base' },
  // croma/reliancedigital gate results behind a PINCODE prompt — needs a set-location step (TODO); the
  // generic search-box path may still work headful. aliexpress is slow/heavy (long timeouts).
}

// Structure-agnostic knowledge used for unknown platforms (and as extra fallbacks everywhere).
export const GENERIC = {
  // Common add-to-cart across storefronts (Shopify/Woo/Magento/regional), text- and attribute-based.
  addToCart: [
    'button[id*="add-to-cart" i]', 'button[name*="add" i][name*="cart" i]', 'button[class*="add-to-cart" i]',
    'button[class*="addtocart" i]', 'a[href*="add-to-cart" i]', 'input[value*="add to cart" i]',
    'button:has-text("Add to cart")', 'button:has-text("Add to Cart")', 'button:has-text("Add to bag")',
    'button:has-text("Add to Basket")', 'button:has-text("ADD TO CART")', 'button:has-text("Buy")',
    '[data-testid*="add-to-cart" i]', '[aria-label*="add to cart" i]',
  ],
  // Any product card: something with a price AND a link. Language-agnostic (price symbol, not words).
  resultSel: 'li, article, div',
}

// Currency/units read from the page — ₹, Rs, $, €, £, ¥, AED, and generic symbols — NEVER assume INR.
export const anyPriceRe = /(?:₹|rs\.?|inr|\$|us\$|€|£|¥|aed|dhs|sar|₨|৳|₦|r\$)\s?[\d.,]{2,}(?:\.\d+)?/i

export function domainOf(url) { try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' } }

// Resolve which platform a request targets. "buy X from flipkart" → flipkart; a bare domain → that domain;
// otherwise the default (amazon.in for India). Returns { domain, cfg|null (null = use GENERIC), home }.
const ALIASES = {
  amazon: 'amazon.in', 'amazon.in': 'amazon.in', 'amazon.com': 'amazon.com',
  flipkart: 'flipkart.com', myntra: 'myntra.com', ajio: 'ajio.com', meesho: 'meesho.com',
  nykaa: 'nykaa.com', snapdeal: 'snapdeal.com', tatacliq: 'tatacliq.com', 'tata cliq': 'tatacliq.com',
  croma: 'croma.com', reliancedigital: 'reliancedigital.in', 'reliance digital': 'reliancedigital.in',
  ebay: 'ebay.com', 'ebay.com': 'ebay.com', 'ebay.in': 'ebay.com', aliexpress: 'aliexpress.com', ali: 'aliexpress.com',
}
export function resolvePlatform(goal, defaultDomain = 'amazon.in') {
  const g = String(goal || '').toLowerCase()
  let domain = null
  const m = g.match(/\b(?:from|on|at)\s+([a-z][a-z0-9.-]*)/i)
  if (m) { const key = m[1].replace(/\.(com|in|co).*$/, ''); domain = ALIASES[m[1]] || ALIASES[key] || (/\./.test(m[1]) ? m[1] : null) }
  if (!domain) for (const k in ALIASES) if (g.includes(k)) { domain = ALIASES[k]; break }
  const explicit = !!domain                      // did Manvir NAME a platform? if not, we explore several
  domain = domain || defaultDomain
  const cfg = PLATFORMS[domain] || null
  return { domain, cfg, home: cfg?.home || `https://www.${domain}`, explicit }
}

// When Manvir doesn't name a store, Junior explores these (fast-path platforms only, so it's reliable).
export const DEFAULT_EXPLORE = ['amazon.in', 'flipkart.com']
