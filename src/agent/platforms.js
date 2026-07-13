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
const ALIASES = { amazon: 'amazon.in', flipkart: 'flipkart.com', myntra: 'myntra.com', ajio: 'ajio.com', ebay: 'ebay.in', meesho: 'meesho.com', nykaa: 'nykaa.com', 'amazon.com': 'amazon.com', aliexpress: 'aliexpress.com' }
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
