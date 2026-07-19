// worldAdapt.js — Junior's world-consciousness (Manvir, 2026-07-20): "you don't need a cron —
// Junior reads news 3× a day already. When something new comes up, ADAPT: a new platform named X
// appears → see reviews, check the platform and functionality, check availability in my area.
// And it's not just sites — it can be anything. Junior GETS the info, so USE it. That's what
// makes Junior a real consciousness."
//
// So: no polling. The news stream Junior already validates (worldMonitor, 3×/day) flows through
// this layer after every scan:
//   NOTICE      — novelty pre-filter + local-model read: is this a NEW thing (platform, app,
//                 service, tool — any capability), and what is it called?
//   INVESTIGATE — live web: what is it, how's the reception (reviews), is it available in the
//                 user's area/region?
//   INTEGRATE   — shopping/food platforms merge into the living platform catalog; EVERYTHING
//                 learned lands in world_knowledge.json with provenance. Knowledge lives in
//                 files fed by the live world — never in frozen training data.
//   SURFACE     — one proactive candidate ("X launched — I checked it out: …") through the
//                 normal gates; Junior mentions it only if it's genuinely worth his time.

import fs from 'fs'
import path from 'path'
import os from 'os'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const J = path.join(os.homedir(), '.junior')
const KNOWLEDGE = path.join(J, 'world_knowledge.json')
const STATE     = path.join(J, 'world_adapt_state.json')

const loadJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fb } }

// Cheap pre-filter: only headlines that smell like something NEW entered the world.
const NOVELTY_RX = /\b(launch(?:es|ed|ing)?|unveil(?:s|ed)?|introduc(?:es|ed|ing)|debuts?|rolls?\s+out|goes?\s+live|now\s+(?:available|live|in)|new\s+(?:app|platform|service|feature|tool|startup)|starts?\s+(?:operations|delivering|service)|expands?\s+(?:to|into))\b/i

async function llm(system, user, maxTokens = 160) {
  const { callLLM } = await import('./callLLM.js')
  const r = await callLLM([{ role: 'system', content: system }, { role: 'user', content: user }],
    null, undefined, 0, null, { maxTokens, think: false })
  return JSON.parse(String(r?.content ?? r).match(/\{[\s\S]*\}/)?.[0] || '{}')
}

function alreadyKnown(name) {
  const n = name.toLowerCase()
  const known = loadJson(KNOWLEDGE, { entries: [] })
  if (known.entries.some(e => e.name.toLowerCase() === n)) return true
  const cat = loadJson(path.join(J, 'platform_catalog.json'), null)
  if (cat?.regions) {
    for (const region of Object.values(cat.regions))
      for (const list of Object.values(region))
        if (Array.isArray(list) && list.some(p => p.toLowerCase().includes(n) || n.includes(p.toLowerCase().split('.')[0]))) return true
  }
  return false
}

// The full NOTICE → INVESTIGATE → INTEGRATE → SURFACE pass over fresh validated news items.
// Called after every worldMonitor scan (event-driven — the stream IS the trigger). Max 2 deep
// investigations per pass so a busy news day never floods the model or the web.
export async function adaptFromWorld(freshItems = [], { maxInvestigations = null } = {}) {
  try { const { beat } = await import('../health/capabilityHeartbeat.js'); beat('world-adapt') } catch {}
  const state = loadJson(STATE, { seen: [] })
  const seen = new Set(state.seen)
  const out = { noticed: 0, investigated: 0, integrated: 0 }
  // Presence-scaled: light while Manvir is using the machine (never break the flow), deeper when
  // Junior has the device to itself. Investigation itself is pure HTTP — no window, no focus.
  let budget = maxInvestigations
  if (budget == null) {
    try { const { autonomyBudget } = await import('../utils/presence.js'); budget = autonomyBudget({ activeBudget: 1, idleBudget: 3 }) }
    catch { budget = 2 }
  }

  for (const item of freshItems) {
    const key = (item.key || '') + '|' + (item.headline || '').slice(0, 60)
    if (seen.has(key)) continue
    seen.add(key)
    const text = `${item.headline || ''}. ${item.summary || ''}`
    if (!NOVELTY_RX.test(text)) continue

    // NOTICE — what exactly is new here?
    let n
    try {
      n = await llm(
        'Does this news describe a NEW thing users can actually use (platform, app, service, tool, capability)? Reply ONLY JSON: {"novel":true|false,"name":"<its name>","kind":"platform|app|service|tool|feature|other","domain":"food-delivery|grocery|shopping|payments|ai|media|transport|health|other","relevant":"<one line: why a person might care, or empty>"}',
        text.slice(0, 500), 140)
    } catch { continue }
    if (!n?.novel || !n.name || n.name.length < 2) continue
    if (alreadyKnown(n.name)) continue
    out.noticed++
    if (budget <= 0) { seen.delete(key); continue }   // out of budget — re-notice next scan
    budget--

    // INVESTIGATE — reviews, functionality, availability in the USER's area (live web, right now).
    let verdict = null
    try {
      const { webSearch } = await import('../tools/webSearch.js')
      const { getProfile } = await import('../profile.js')
      const p = getProfile()
      const area = p.city || p.country || 'India'
      const [rev, avail] = await Promise.all([
        webSearch(`${n.name} reviews what is it`, 5),
        webSearch(`${n.name} availability ${area}`, 4),
      ])
      const digest = [...(rev || []), ...(avail || [])].map(r => `${r.title || ''} — ${r.snippet || ''}`).join('\n').slice(0, 1800)
      verdict = await llm(
        `Synthesize from live search results. Reply ONLY JSON: {"what":"<one line what it is/does>","reception":"<one line: how reviews/reception look>","availability":"<one line: available in ${area}? rolled out where?>","inUserArea":"yes|no|unknown","worth":"<one line: is it worth the user's attention, honestly>"}`,
        `The new thing: ${n.name} (${n.kind}, ${n.domain}). The user is in ${area}.\n\n${digest}`, 240)
      out.investigated++
    } catch {}

    // INTEGRATE — platforms join the living catalog; everything joins world knowledge.
    try {
      // Availability gates the catalog: a Bengaluru-only pilot must NOT appear in a Punjab user's
      // buttons. It still lands in world knowledge (Junior KNOWS it exists) — and when a later
      // news item or lookup shows it reached his area, the next adapt pass promotes it.
      const usableHere = !verdict || verdict.inUserArea !== 'no'
      if (usableHere && (n.kind === 'platform' || n.kind === 'app' || n.kind === 'service')
          && ['food-delivery', 'grocery', 'shopping'].includes(n.domain)) {
        const { userRegion } = await import('./platformIntel.js')
        const region = await userRegion()
        const cat = loadJson(path.join(J, 'platform_catalog.json'), null)
        if (cat?.regions) {
          const dom = n.domain === 'food-delivery' ? 'prepared-food' : n.domain === 'grocery' ? 'perishable-grocery' : 'general'
          cat.regions[region] = cat.regions[region] || {}
          cat.regions[region][dom] = [...new Set([...(cat.regions[region][dom] || []), n.name.toLowerCase()])]
          cat.learned = [...(cat.learned || []), { platform: n.name.toLowerCase(), domain: dom, region, at: new Date().toISOString(), from: 'world-adapt (news)' }].slice(-100)
          writeJsonAtomic(path.join(J, 'platform_catalog.json'), cat)
        }
      }
      const knowledge = loadJson(KNOWLEDGE, { entries: [] })
      knowledge.entries = [...knowledge.entries, {
        name: n.name, kind: n.kind, domain: n.domain,
        what: verdict?.what || n.relevant || '', reception: verdict?.reception || '',
        availability: verdict?.availability || '', worth: verdict?.worth || '',
        sources: (item.sources || []).slice(0, 3), learnedAt: new Date().toISOString(), from: 'news-stream',
      }].slice(-200)
      writeJsonAtomic(KNOWLEDGE, knowledge)
      out.integrated++
    } catch {}

    // SURFACE — one candidate; the proactive brain + value bar decide if it's worth a mention.
    try {
      const { enqueueCandidate } = await import('../recommendations/proactiveQueue.js')
      enqueueCandidate({
        type: 'world-new', source: 'worldAdapt', salience: 0.6,
        subject: `new: ${n.name}`,
        text: `Something new appeared and I checked it out — ${n.name} (${n.domain}): ${verdict?.what || ''} Reception: ${verdict?.reception || 'early'}. ${verdict?.availability || ''} ${verdict?.worth || ''} Mention it ONLY if genuinely useful to him.`,
        evidence: `news: ${(item.headline || '').slice(0, 80)}`,
      })
    } catch {}
  }

  state.seen = [...seen].slice(-500)
  try { writeJsonAtomic(STATE, state) } catch {}
  return out
}

// What Junior has learned about the world lately — for chat answers ("do you know about X?").
export function worldKnowledge(query = null) {
  const k = loadJson(KNOWLEDGE, { entries: [] }).entries
  if (!query) return k.slice(-20)
  const q = String(query).toLowerCase()
  return k.filter(e => e.name.toLowerCase().includes(q) || (e.what || '').toLowerCase().includes(q))
}
