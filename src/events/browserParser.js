const LEARNING_DOMAINS = new Set([
  'stackoverflow.com', 'github.com', 'arxiv.org', 'medium.com', 'npmjs.com',
])
const LEARNING_PATTERNS = [/^docs\./, /\.dev$/, /^developer\./, /\/docs\//]

const ENTERTAINMENT_DOMAINS = new Set([
  'youtube.com', 'instagram.com', 'twitter.com', 'x.com',
  'reddit.com', 'netflix.com', 'hotstar.com',
])

const SOCIAL_DOMAINS = new Set([
  'web.whatsapp.com', 'mail.google.com', 'telegram.web', 'web.telegram.org',
])

const WORK_DOMAINS = new Set([
  'linear.app', 'notion.so', 'figma.com', 'vercel.com', 'railway.app',
])

export function categorizeDomain(domain) {
  if (!domain) return 'other'
  const d = domain.toLowerCase().replace(/^www\./, '')
  if (ENTERTAINMENT_DOMAINS.has(d)) return 'entertainment'
  if (SOCIAL_DOMAINS.has(d))        return 'social'
  if (WORK_DOMAINS.has(d))          return 'work'
  if (LEARNING_DOMAINS.has(d))      return 'learning'
  if (LEARNING_PATTERNS.some(rx => rx.test(d))) return 'learning'
  return 'other'
}

export function parseUrl(rawUrl) {
  try {
    const url      = new URL(rawUrl)
    const domain   = url.hostname.replace(/^www\./, '')
    const category = categorizeDomain(domain)
    const searchQuery = url.searchParams.get('q')
      || url.searchParams.get('search_query')
      || null
    const isSearch = !!(searchQuery
      || url.pathname === '/search'
      || url.pathname === '/results')
    const isDocumentation = /^docs\./.test(domain) || url.pathname.includes('/docs/')
    return { domain, category, isSearch, searchQuery, youtubeTitle: null, isDocumentation }
  } catch {
    return { domain: null, category: 'other', isSearch: false, searchQuery: null, youtubeTitle: null, isDocumentation: false }
  }
}
