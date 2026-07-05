import { fetchRecentTracks } from '../../integrations/lastfm.js'
import { enrichSong, getCachedEnrichment } from './enrichSong.js'

export async function enrichLastFmHistory(limit = 200) {
  console.log(`[music] fetching last ${limit} tracks from Last.fm...`)
  const tracks = await fetchRecentTracks(limit)

  const seen   = new Set()
  const unique = []
  for (const t of tracks) {
    const key = `${t.title}__${t.artist}`
    if (!seen.has(key)) { seen.add(key); unique.push(t) }
  }

  console.log(`[music] ${unique.length} unique songs to process`)

  let newCount = 0, cachedCount = 0
  for (let i = 0; i < unique.length; i++) {
    const t      = unique[i]
    const cached = getCachedEnrichment(t.title, t.artist)
    if (cached) { cachedCount++; continue }

    console.log(`[music] enriching ${i + 1}/${unique.length}: ${t.title} by ${t.artist}`)
    await enrichSong(t.title, t.artist)
    newCount++
    await new Promise(r => setTimeout(r, 500))
  }

  console.log(`[music] enriched ${newCount} new songs, ${cachedCount} already cached`)
  return { enriched: newCount, cached: cachedCount }
}
