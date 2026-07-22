// autoExplore.js — the ANTICIPATORY layer. While Manvir is genuinely exploring a topic in the browser,
// Junior quietly researches it in the background, stashes the answer in working memory (so asking is
// instant), and drops ONE light offer ("want the rundown?"). Accepting it hands over the prefetched
// answer with zero wait — see the agentLoop wrapper's accept path.
//
// Junior has a documented history of nagging (theme-fixation), so this is HARD-gated:
//   • only a sustained browser-research signal triggers it (not entertainment/social/mail/video)
//   • at most one auto-explore per RATE_LIMIT_MIN, and never the same topic twice within DEDUP_H
//   • runs on the scheduler during waking hours only

import fs from 'fs'
import { join } from 'path'
import { JUNIOR_DIR } from '../constants.js'
import { deepResearch, getScreenKnown } from './deepResearch.js'
import { loadWC, saveWC, recordResult, recordOffer, getFreshResult, openLoops } from './workingContext.js'

const FOCUS_FILE = join(JUNIOR_DIR, 'focus_events.jsonl')
const LOG_FILE   = join(JUNIOR_DIR, 'auto_explore_log.json')

const RATE_LIMIT_MIN = 90          // at most one auto-explore this often
const DEDUP_H        = 24 * 7      // never re-explore the same topic within a WEEK (was 24h — the
                                  // horizon expired at 32h and Junior re-researched the same Fable-5
                                  // Claude title and re-spoke it days later; a topic seen once is done)
const WINDOW_MIN     = 15          // look at the last N minutes of activity
const MIN_DWELL_MIN  = 4           // topic must persist at least this long to count as "exploring"
const MIN_SAMPLES    = 3

const BROWSERS = /^(google chrome|safari|arc|firefox|brave|microsoft edge|chromium)$/i
// Things that are NOT research — don't ever auto-explore these.
const NOISE = /(netflix|youtube|spotify|instagram|twitter|x\.com|facebook|reddit|tiktok|twitch|prime video|hotstar|disney|gmail|whatsapp|messenger|- inbox|new tab|blank)/i
// COMPREHENSION GATE (Manvir: "Junior spoke my own Claude research back at me"): a conversation WITH
// an AI is the user ALREADY researching — it is never news to him, and its private titles are the most
// sensitive window a user has. Never an auto-explore topic, never material for public web queries.
// Also excludes his own workspaces (docs/sheets/notion/localhost/the Junior code) — his own work is
// not "a topic he's exploring". Tested against the RAW title before chrome-stripping.
const OWN_WORK = /(claude|chatgpt|chat\.openai|gemini(\.google)?|copilot|perplexity|poe\.com|- claude|- chatgpt|google docs|google sheets|notion|localhost|127\.0\.0\.1|junior|xcode|visual studio code|- vs ?code|terminal)/i

function readTail(file, maxBytes = 65536) {
  try {
    const fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    fs.closeSync(fd)
    return buf.toString('utf8').split('\n').filter(Boolean)
  } catch { return [] }
}

// Strip app/window chrome from a browser title, leaving the actual topic/query/article.
function cleanTitle(t) {
  if (!t) return ''
  return String(t)
    .replace(/\s*[-—]\s*(google chrome|safari|arc|firefox|brave|microsoft edge|chromium).*$/i, '')
    .replace(/\s*[-—]\s*Manvir.*$/i, '')
    .replace(/^\s*Audio playing\s*[-—]\s*/i, '')
    .replace(/\s*[-—]\s*Google Search\s*$/i, '')
    .replace(/[|•]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const STOP = new Set(['the','a','an','to','for','of','and','or','how','what','is','in','on','with','best','vs','your','you'])
function topicKey(s) {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 3 && !STOP.has(w)).slice(0, 5).join(' ')
}

// Look at recent activity; return the topic Manvir has been sustainedly exploring, or null.
export function detectExplorationTopic() {
  const now = Date.now()
  const cutoff = now - WINDOW_MIN * 60 * 1000
  const groups = new Map()   // topicKey → { title, first, last, count }
  for (const line of readTail(FOCUS_FILE)) {
    let o; try { o = JSON.parse(line) } catch { continue }
    const ts = o.ts ? new Date(o.ts).getTime() : 0
    if (!ts || ts < cutoff) continue
    const app = o.app || o.appName || ''
    if (!BROWSERS.test(app)) continue
    const raw = o.windowTitle || o.title || ''
    if (NOISE.test(raw) || OWN_WORK.test(raw)) continue
    const title = cleanTitle(raw)
    if (title.length < 6 || title.length > 90 || !/[a-z]{3}/i.test(title)) continue
    const key = topicKey(title)
    if (!key) continue
    const g = groups.get(key) || { title, first: ts, last: ts, count: 0 }
    g.first = Math.min(g.first, ts); g.last = Math.max(g.last, ts); g.count++
    // keep the longest title variant as the human-readable topic
    if (title.length > g.title.length) g.title = title
    groups.set(key, g)
  }
  let best = null
  for (const g of groups.values()) {
    const dwellMin = (g.last - g.first) / 60000
    if (dwellMin >= MIN_DWELL_MIN && g.count >= MIN_SAMPLES) {
      if (!best || g.count > best.count) best = g
    }
  }
  return best ? best.title : null
}

function readLog() { try { return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')) } catch { return { lastTs: 0, topics: [] } } }
function writeLog(l) { try { fs.writeFileSync(LOG_FILE, JSON.stringify(l, null, 2)) } catch {} }

function normTopic(s) { return topicKey(s) }
function alreadyHandled(topic, wc, log) {
  const key = normTopic(topic)
  const now = Date.now()
  if ((log.topics || []).some(t => normTopic(t.topic) === key && now - t.ts < DEDUP_H * 3600 * 1000)) return true
  // already researched or offered in working memory
  if (getFreshResult(wc, topic, DEDUP_H * 3600 * 1000)) return true
  if (openLoops(wc).some(l => normTopic(l.topic) === key)) return true
  return false
}

// The scheduler tick. Detect → gate → research → stash → one light offer.
export async function runAutoExplore() {
  const log = readLog()
  const now = Date.now()
  if (now - (log.lastTs || 0) < RATE_LIMIT_MIN * 60 * 1000) return { explored: false, reason: 'rate-limited' }

  const topic = detectExplorationTopic()
  if (!topic) return { explored: false, reason: 'no exploration signal' }

  const wc = loadWC()
  if (alreadyHandled(topic, wc, log)) return { explored: false, reason: 'already handled', topic }

  // KNOWLEDGE GATE (Manvir: "if Junior researches based on my tabs, he never knows what I've already
  // studied — and may give me shitty data"). If he has already STUDIED this topic himself — read real
  // prose on it, discussed it with an AI, returned to it repeatedly — an unsolicited web skim is by
  // definition shallower than what he already has. A topic he knows is not news; skip it. He can always
  // ask for a refresher explicitly (that path is not gated).
  try {
    const { knowsTopic } = await import('../memory/knowledgeIndex.js')
    const k = await knowsTopic(topic)
    if (k.studied) {
      console.log(`[auto-explore] skip — Manvir already studied "${topic}" (${k.depth}, ${k.exposures} exposures) — not re-researching his own tabs`)
      return { explored: false, reason: 'already-known', topic, depth: k.depth }
    }
  } catch {}

  // PRIVACY: do NOT leak other on-screen window titles into the public web query — a JioHotstar tab
  // once ended up blended into a DuckDuckGo search string (audit). The topic itself is the only input.
  const r = await deepResearch(topic, { known: '', maxRead: 6 })
  const summary = r.briefing
  if (!summary) return { explored: false, reason: 'research empty', topic }

  // Stash the answer FIRST (so it can't be closed by the offer), then record the open offer so a "yes"
  // hands over the prefetched summary instantly.
  recordResult(wc, { topic, action: `explain ${topic}`, summary })

  // One light, non-pushy offer — as a SILENT CARD, never Mac TTS. An anticipatory "want the rundown?"
  // is by definition non-urgent; it must never speak over the user or wake a (possibly dead) phone.
  // HONOR the delivery verdict: only record the offer + mark the topic handled when it ACTUALLY landed
  // — the old code logged "offered" even when deliver() held it on fatigue, so the topic looked done,
  // the dedup horizon expired, and it re-researched + re-fired days later (the Fable-5 re-speak).
  const offer = `Noticed you've been digging into ${topic} — I pulled the key points together. Want the rundown?`
  let landed = false
  try {
    const { deliver } = await import('../utils/deliver.js')
    const verdict = await deliver(offer, { topic: 'auto-explore', title: '💡 Junior', anticipatory: true })
    landed = !/^(fatigued|duplicate|low-value|said-in-chat|wellbeing|held|empty)/.test(String(verdict || ''))
    if (!landed) console.log(`[auto-explore] offer held by deliver (${verdict}) — topic parked, not re-firing`)
  } catch (e) { console.error('[auto-explore] deliver failed:', e.message) }

  if (landed) {
    recordOffer(wc, { text: `auto-explored: ${topic}`, action: `explain ${topic}`, topic, source: 'proactive' })
  }
  saveWC(wc)

  // Record the topic as handled EITHER way (landed or held) so a held offer isn't re-researched every
  // tick; DEDUP_H (now 7d) keeps a genuinely stale topic from being re-surfaced a week later.
  log.lastTs = now
  log.topics = [...(log.topics || []), { topic, ts: now }].slice(-50)
  writeLog(log)
  return { explored: true, topic, delivered: landed }
}
