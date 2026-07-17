/**
 * resolveSite.js — turn a spoken/typed site NAME into the correct real URL.
 *
 * Why: Junior used to blindly open "<name>.com" — so "z5" opened z5.com (a random site)
 * instead of ZEE5 (zee5.com). A bare web search for "z5" returns Nikon Z5 cameras; only
 * "z5 streaming" surfaces ZEE5. So: (1) an alias map for the common OTT/brands = instant +
 * bulletproof, (2) a CONTEXT-AWARE web search for everything else (streaming hint when it's
 * a movie request), picking the first real brand domain over stores/wikis/aggregators.
 */
import { webSearch } from './webSearch.js'

// The ones that matter for Manvir (Indian OTT + the z5→zee5 miss that started this). Instant.
const ALIASES = {
  z5: 'zee5.com', zee5: 'zee5.com', 'zee 5': 'zee5.com',
  hotstar: 'hotstar.com', 'disney hotstar': 'hotstar.com', 'disney+ hotstar': 'hotstar.com', jiohotstar: 'hotstar.com',
  netflix: 'netflix.com',
  prime: 'primevideo.com', 'prime video': 'primevideo.com', primevideo: 'primevideo.com', 'amazon prime': 'primevideo.com',
  sonyliv: 'sonyliv.com', 'sony liv': 'sonyliv.com',
  jiocinema: 'jiocinema.com', 'jio cinema': 'jiocinema.com',
  aha: 'aha.video', mxplayer: 'mxplayer.in', 'mx player': 'mxplayer.in',
  chaupal: 'chaupal.com', 'chaupal tv': 'chaupal.com',   // chaupal.tv 301s to chaupal.com
  youtube: 'youtube.com', yt: 'youtube.com',
  amazon: 'amazon.in', flipkart: 'flipkart.com', myntra: 'myntra.com',
  // SOCIAL — without these, "instagram" web-searched and resolved to meta.com (wrong site). Instant + exact.
  instagram: 'instagram.com', insta: 'instagram.com', ig: 'instagram.com',
  twitter: 'twitter.com', x: 'x.com', 'x.com': 'x.com',
  facebook: 'facebook.com', fb: 'facebook.com', meta: 'meta.com',
  threads: 'threads.net', reddit: 'reddit.com', linkedin: 'linkedin.com',
  tiktok: 'tiktok.com', snapchat: 'snapchat.com', snap: 'snapchat.com',
  pinterest: 'pinterest.com', quora: 'quora.com', discord: 'discord.com',
  telegram: 'web.telegram.org', whatsapp: 'web.whatsapp.com',
  github: 'github.com', gitlab: 'gitlab.com',
}
// Domains that are never the site the user meant (stores / socials / wikis / aggregators).
const SKIP_HOST = /(?:play\.google|apps\.apple|itunes\.apple|wikipedia|fandom|facebook|instagram|twitter|x\.com|linkedin|reddit|justwatch|jiotv|imdb|youtube\.com\/watch)/i

const cache = new Map()
const norm = s => String(s || '').trim().toLowerCase().replace(/^www\./, '').replace(/[.,!?]+$/, '')
const wrap = host => `https://www.${host.replace(/^www\./, '')}`

// name: the raw site word ("z5", "zee5", "netflix", "some blog"). streaming: bias the search
// toward an OTT/watch site (so "z5" → ZEE5, not Nikon Z5). Returns a full https URL (never null).
export async function resolveSiteUrl(name, { streaming = false } = {}) {
  const raw = String(name || '').trim()
  const n = norm(raw)
  if (!n) return null

  // 1) already a URL / bare domain → use as-is
  if (/^https?:\/\//i.test(raw)) return raw
  if (/^[a-z0-9-]+(\.[a-z]{2,}){1,2}$/i.test(n)) return `https://${n}`

  // 2) known alias → instant, bulletproof
  if (ALIASES[n]) return wrap(ALIASES[n])
  const key = `${n}|${streaming ? 's' : ''}`
  if (cache.has(key)) return cache.get(key)

  // 3) context-aware search → first real brand domain
  try {
    const q = streaming ? `${raw} watch movies streaming OTT` : `${raw} official website`
    const results = await webSearch(q, 6)
    for (const r of results) {
      let host
      try { host = new URL(r.url).hostname.replace(/^www\./, '') } catch { continue }
      if (SKIP_HOST.test(host)) continue
      const url = `https://${host}`
      cache.set(key, url)
      return url
    }
  } catch { /* fall through */ }

  // 4) last resort — the old guess, so we still open SOMETHING
  return `https://www.${n.replace(/\s+/g, '')}.com`
}

export function isKnownSite(name) { return !!ALIASES[norm(name)] }
