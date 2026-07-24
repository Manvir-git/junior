// conversationalShop — the INTERRUPTIBLE, PROACTIVE shopping loop on the durable shopSession.
//
// Manvir's design: "the shopping system is a loop; my query starts ANOTHER loop, ends it, then
// continues its own loop — and my query loops can be many; Junior should speak whenever it wants,
// not just reply." So:
//   • Junior SPEAKS FIRST (proactive) — "Found the best one, which colour?" — then WAITS (non-blocking).
//   • Every user message during the session is routed here BEFORE the generic brain. We classify it:
//       ANSWER to the pending question  → advance the main loop (pick variant → cart → order → pay).
//       SUB-QUERY ("show me black", "how many cm is UK 8?") → run a one-off sub-loop that acts/answers,
//       then RE-ASK the pending question. The main-loop state never moves; sub-queries can stack.
//   • Before ANY action we reality-check the browser against the persisted truth (reopen + re-apply
//     picks if it drifted/closed), so Junior is never confused about where it is.

import * as S from './shopSession.js'
import { MODELS, OLLAMA_URL } from '../constants.js'
import http from 'http'

// ── local gemma (JSON) — the classifier/brain for this loop, on-device ────────
function gemmaJSON(prompt) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m', format: 'json', options: { temperature: 0, num_predict: 200 } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(20000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
}
function gemmaText(prompt) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m', options: { temperature: 0.2, num_predict: 160 } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(20000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
}

// Junior speaks (proactive). Transactional topic so the value-bar/fatigue gates don't eat a question.
// `blocks` attaches tap-buttons / a form / a dropdown so Manvir replies without typing a format.
async function speak(text, blocks = null) {
  S.appendThread('junior', text)
  try { const { deliver } = await import('../utils/deliver.js'); await deliver(text, { topic: 'order', transactional: true, title: '🛒 Junior', blocks }) }
  catch { console.log('[shop] (speak)', text) }
  return text
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
export function hasActiveShopSession() { return !!S.getActive() }

// ── START: search → find best → speak → set pending → WAIT (non-blocking) ─────
export async function startConversationalShop(query, goal) {
  const web = await import('./webAgent.js')
  S.closeSession()
  const s0 = S.startSession({ goal: goal || query, query })
  // Live task card — the shopping run shows step-by-step in the app from this moment.
  try {
    const { startTask, stepTask } = await import('./liveTask.js')
    startTask(s0.id, `Shopping: ${query}`, ['Open browser', 'Search & rank options', 'Pick with you', 'Checkout (needs your OK)'])
    stepTask(s0.id, 'Open browser', { done: false })
  } catch {}
  await speak(`On it — hunting for the best ${query}. One sec…`)

  let ctx, page
  try { ctx = await web.launchBrowser(); page = ctx.pages()[0] || await ctx.newPage() }
  catch {
    S.closeSession()
    try { const { endTask } = await import('./liveTask.js'); endTask(s0.id, { ok: false, note: 'browser busy' }) } catch {}
    return await speak(`My browser's busy right now — try again in a minute.`)
  }
  S.setLive(s0.id, { ctx, page })
  // Never a blank window: point it at the real search right away (best-effort, headless search
  // still does the heavy lifting — this window exists for the later real-session steps).
  try {
    const { DEFAULT_EXPLORE } = await import('./platforms.js')
    const site = (DEFAULT_EXPLORE && DEFAULT_EXPLORE[0]) || 'amazon.in'
    page.goto(`https://www.${site}/s?k=${encodeURIComponent(query)}`.replace('flipkart.com/s?k=', 'flipkart.com/search?q='), { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {})
  } catch {}
  try { const { stepTask } = await import('./liveTask.js'); stepTask(s0.id, 'Open browser', { done: true }) } catch {}

  try {
    const r = await searchRankPresent(s0.id, query, goal || query)
    try { const { stepTask } = await import('./liveTask.js'); stepTask(s0.id, 'Search & rank options', { done: true }) } catch {}
    return r
  } catch (e) {
    try { const { endTask } = await import('./liveTask.js'); endTask(s0.id, { ok: false, note: (e.message || '').slice(0, 50) }) } catch {}
    return await speak(`Hit a snag setting that up: ${(e.message || '').slice(0, 60)}. Want me to retry?`)
  }
}

// The reusable core: search the clean query → rank → CLARIFY if key params are missing, else present a
// winner / options / proceed-or-explore. Called on the first run AND again after a clarify answer.
async function searchRankPresent(sid, query, goal, { skipClarify = false } = {}) {
  const web = await import('./webAgent.js')
  const s = S.getActive()
  let { ctx, page } = S.getLive(sid) || {}
  if (!page || page.isClosed()) { const r = await S.ensureOnProduct(s, {}); page = r.page; ctx = r.ctx || ctx; S.setLive(sid, { ctx, page }) }
  if (!page) return await speak(`My browser's tied up — say "continue" and I'll pick up.`)

  // Resolve WHERE to shop. If Manvir NAMED a store ("from flipkart") → just that one. Otherwise EXPLORE
  // several (amazon + flipkart), collect from each, and compare ACROSS them — his ask: "explore many sites,
  // pick the best; if nothing good, tell the truth + give alternatives."
  const { resolvePlatform, DEFAULT_EXPLORE } = await import('./platforms.js')
  const plat = resolvePlatform(goal)
  const searchTerm = web.coreQuery(goal) || query
  const domains = plat.explicit ? [plat.domain] : DEFAULT_EXPLORE

  // ALL collection goes through the resilient real-time path (fast-URL hint → live search box → live
  // re-resolve of a dead home), one throwaway browser per store, in PARALLEL. No hardcoded link is ever
  // the only way (Manvir's rule). The logged-in persistent profile is used later, for the PURCHASE, by
  // navigating it to the chosen product's live URL.
  const results = await Promise.all(domains.map(d => web.collectPlatformParallel(d, query, goal)))
  const merged = results.flat()
  if (!merged.length) return await speak(`I searched "${searchTerm}"${domains.length > 1 ? ' across a few stores' : ''} but couldn't read any products — want me to try a different search?`)

  const rank = await web.rankList(merged, goal, { clarify: !skipClarify })

  // ASK the missing critical params first — a smart shopper checks budget and the RIGHT product axis
  // before committing (weight for multani mitti, quantity for tags, volume for liquids). Manvir: "each
  // product type has its own constraints — handle them; and you didn't ask my price range / how many."
  if (rank.clarify) {
    const parts = []
    if (rank.clarify.budget) parts.push(`what's your budget`)
    if (rank.clarify.axis) parts.push(`${rank.clarify.axis.ask} (options: ${rank.clarify.axis.options.join(', ')})`)
    S.setPhase('awaiting_clarify'); S.setPending({ field: 'clarify', question: parts.join(' and ') + '?', options: [] })
    const cap = t => t[0].toUpperCase() + t.slice(1)
    // A little FORM: budget box + an axis dropdown → Manvir taps instead of typing a formatted reply.
    const { form } = await import('./uiBlocks.js')
    const fields = []
    if (rank.clarify.budget) fields.push({ name: 'budget', label: `Budget (₹, up to ~${rank.priceHigh})`, type: 'number', placeholder: 'max ₹', inputmode: 'numeric' })
    if (rank.clarify.axis) { const ax = rank.clarify.axis; const opts = ax.key === 'quantity' ? ax.options.map(o => ({ label: `${o} pcs`, value: `${o} pcs` })) : ax.options.map(o => ({ label: o, value: o })); fields.push({ name: 'axis', label: ax.ask, type: 'select', options: opts }) }
    const fmt = [rank.clarify.budget ? 'under {budget}' : '', rank.clarify.axis ? '{axis}' : ''].filter(Boolean).join(' ')
    return await speak(`Quick check before I pick — these run ₹${rank.priceLow}–₹${rank.priceHigh}. ${parts.map(cap).join(', and ')}?`, form(fields, { submit: 'Find it', format: fmt }))
  }
  if (rank.overBudget) { S.setPhase('chose_product'); return await speak(`Heads up — I couldn't find ${rank.brand ? rank.brand + ' ' : ''}${query} ${rank.band}. The nearest is ${rank.cheapest.title.slice(0, 50)} at ${rank.cheapest.price}. Want me to stretch the range, or look elsewhere?`) }
  if (!rank.ok || !rank.choices?.length) return await speak(`I searched "${searchTerm}" but couldn't read the products to compare — want me to try a different search?`)

  const src = domains.length > 1 ? ` across ${domains.map(d => d.split('.')[0]).join(' & ')}` : (plat.explicit ? ` on ${plat.domain.split('.')[0]}` : '')
  S.update({ productChoices: rank.choices.map(c => ({ title: c.product.title, url: c.product.url, price: c.product.price, priceNum: c.product.priceNum, rating: c.product.rating, pros: c.pros, cons: c.cons, worth: c.worth, delivery: c.delivery, spec: c.spec, platform: c.platform })) })

  // HONEST no-match — nothing met the hard requirement. Don't fake it; show the closest ALTERNATIVES and
  // let Manvir take one, relax the requirement, or try elsewhere (his ask: "tell the truth + alternatives").
  if (rank.noMatch) {
    S.setPhase('awaiting_product_choice')
    S.setPending({ field: 'product', question: `pick an alternative (1/2/3), or relax`, options: rank.choices.map((_, i) => String(i + 1)) })
    return await speak(`Straight up — I couldn't find any ${searchTerm} that ${rank.noMatchReason}${src}. Here's the closest I found:\n\n${optionLines(rank.choices)}\n\nWant one of these anyway, or should I relax the requirement / try another site?`)
  }

  if (rank.unverifiedLeader) {
    const c0 = rank.choices[0]
    S.setPhase('awaiting_proceed_or_explore'); S.setPending({ field: 'proceed', question: `Go with it, or explore more?`, options: ['proceed', 'explore'] })
    const { choice } = await import('./uiBlocks.js')
    return await speak(`Found a solid match${plt(c0)}: ${c0.product.title} — ${c0.product.price}${c0.product.rating ? `, ${c0.product.rating}★` : ''}.${c0.worth ? ` ${c0.worth}.` : ''} It fits what you asked, but it has no reviews yet — go with it, or explore more?`, choice([{ label: '✅ Go ahead', value: 'proceed' }, { label: '🔍 Explore more', value: 'explore' }]))
  }
  // SPEC couldn't be read off the cards → OPEN the top listings and read their real detail pages to
  // CONFIRM (Manvir: "doesn't junior have to open the product?"). Yes — for specs not on the outer page.
  if (rank.specUnconfirmed && c.specs?.length) {
    const specStr = c.specs.map(s => s.raw).join(' & ')
    await speak(`The listings don't all show ${specStr}, so I'm opening the top few to check on the actual pages…`)
    const confirmed = []
    for (const ch of rank.choices.slice(0, 5)) {
      if (!ch.product.url) continue
      const d = await web.readProductDetails(page, ch.product.url)
      const meets = c.specs.every(sp => web.specMeets(ch.product.title, sp) || web.specMeets(d.text, sp))
      console.log(`[shop] PDP check "${ch.product.title.slice(0, 34)}": ${meets ? 'MEETS ✓' : 'no'}`)
      if (meets) confirmed.push(ch)
      if (confirmed.length >= 3) break
    }
    if (confirmed.length) {
      S.update({ productChoices: confirmed.map(c2 => ({ title: c2.product.title, url: c2.product.url, price: c2.product.price, priceNum: c2.product.priceNum, rating: c2.product.rating, pros: c2.pros, cons: c2.cons, worth: c2.worth, delivery: c2.delivery, spec: c2.spec, platform: c2.platform })) })
      return await presentProductOptions(searchTerm + src, `Opened the pages — ${confirmed.length} genuinely have ${specStr} ✓:\n\n`)
    }
    // Opened them and NONE actually have it → the honest truth + closest alternatives.
    S.setPhase('awaiting_product_choice'); S.setPending({ field: 'product', question: `pick an alternative (1/2/3), or relax`, options: rank.choices.map((_, i) => String(i + 1)) })
    return await speak(`Straight up — I opened the top listings and none of them actually have ${specStr}${src}. Here's the closest I found:\n\n${optionLines(rank.choices)}\n\nWant one of these anyway, or should I relax that requirement / try another site?`)
  }
  if (!rank.confident && rank.choices.length > 1) return await presentProductOptions(searchTerm + src)

  const c0 = rank.choices[0]
  await speak(`Best pick${plt(c0)}: ${c0.product.title} — ${c0.product.price}${c0.product.rating ? `, ${c0.product.rating}★` : ''}.${c0.worth ? ` ${c0.worth}.` : ''} ✓ ${c0.pros.slice(0, 2).join('; ')}`)
  return await openProductAndProceed(sid, c0.product)
}

// " (on flipkart)" tag for a choice, so cross-platform picks show WHERE they are.
const plt = c => { const p = (c.platform || c.product?.platform || '').split('.')[0]; return p ? ` (on ${p})` : '' }
function optionLines(choices) {
  return choices.map((c, i) => {
    const p = c.product || c
    const where = (c.platform || p.platform || '').split('.')[0]
    return `${i + 1}. ${p.title} — ${p.price}${p.rating ? `, ${p.rating}★` : ''}${where ? ` · ${where}` : ''}${c.worth ? ` · ${c.worth}` : ''}\n   ✓ ${(c.pros || []).join('; ')}\n   ✗ ${(c.cons || []).join('; ')}`
  }).join('\n\n')
}

// Present the compared options with feature pros/cons and wait for Manvir to pick (1/2/3, cheapest, …).
async function presentProductOptions(query = 'options', caveat = '') {
  const s = S.getActive(); if (!s) return
  const choices = s.productChoices || []
  S.setPhase('awaiting_product_choice')
  S.setPending({ field: 'product', question: `Which one — 1, 2 or 3?`, options: choices.map((_, i) => String(i + 1)) })
  // FORMAT, not a text dump (Manvir: "where are the images? links? price? review?") — the app
  // renders type:'cards' natively: tappable tiles with price/rating/site, [Pick] action + real link.
  const cardBlock = {
    type: 'cards',
    question: `${caveat}Here are the best ${query} — tap your pick:`,
    cards: choices.map((c, i) => {
      const pr = c.product || c
      const site = (c.platform || pr.platform || '').split('.')[0]
      return {
        title: `${i + 1}. ${pr.title.slice(0, 70)}`,
        subtitle: [pr.price, pr.rating ? `${pr.rating}★` : null, site || null, c.worth || null,
                   (c.pros || []).slice(0, 2).join('; ') || null].filter(Boolean).join(' · '),
        image: pr.image || null,
        url: pr.url || null,
        actions: [{ label: `Pick this`, command: String(i + 1) }],
      }
    }),
    options: [ { label: '💸 Cheapest', command: 'cheapest' }, { label: '⭐ Top rated', command: 'top rated' },
               { label: 'Cancel', command: 'cancel' } ],
  }
  return await speak(`${caveat}Here are the best ${query} — pick from the cards.`, [cardBlock])
}

// Open a chosen product (navigate the LIVE page to its URL, reusing the same browser context so we never
// spawn a second persistent profile), set it as the product, read variants, and ask the first choice.
async function openProductAndProceed(sid, product) {
  const web = await import('./webAgent.js')
  let { ctx, page } = S.getLive(sid) || {}
  // REUSE the existing browser context (never spawn a 2nd persistent profile — that self-locks). If the
  // context is alive but its page closed, open a fresh page IN it; only when the context is truly gone do
  // we rebuild from the persisted URL.
  if (ctx) { try { if (!page || page.isClosed()) page = ctx.pages().find(p => !p.isClosed()) || await ctx.newPage() } catch { ctx = null; page = null } }
  if (page && product.url) { try { await page.goto(product.url, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(3000) } catch {} }
  // Store the RESOLVED /dp/ URL the page landed on (a sponsored link redirects to the real product), so
  // the durable reality-check can match it by ASIN later instead of thinking the page drifted.
  const landed = (page && !page.isClosed()) ? page.url() : null
  const cleanUrl = landed && /\/dp\/[A-Z0-9]+/i.test(landed) ? landed : (product.url || landed)
  S.setProduct({ title: product.title, url: cleanUrl, price: product.price, priceNum: product.priceNum, rating: product.rating })
  S.setPhase('chose_product')
  if (!page || page.isClosed()) {   // context was gone → durable rebuild from the saved URL
    const r = await S.ensureOnProduct(S.getActive(), { selectVariant: web.selectVariant })
    page = r.page; if (r.ctx) ctx = r.ctx
  }
  S.setLive(sid, { ctx, page })
  if (!page) return await speak(`My browser's tied up — say "continue" in a moment and I'll open it.`)
  const variants = (await web.extractVariants(page)).filter(g => g.options.length > 1)
  S.update({ variants: { available: variants.map(g => ({ name: g.name, options: g.options.map(o => o.value) })), chosen: {} } })
  return await askNextVariantOrProceed()
}

// Ask about the next unfilled variant; if all chosen, move to add-to-cart + order approval.
async function askNextVariantOrProceed() {
  const s = S.getActive(); if (!s) return
  const groups = s.variants?.available || []
  const next = groups.find(g => !s.variants.chosen[g.name])
  if (next) {
    S.setPhase('awaiting_variant')
    S.setPending({ field: next.name, question: `Which ${next.name} do you want?`, options: next.options })
    const { choice } = await import('./uiBlocks.js')
    let hint = ' — tap one (or ask to see it first)'
    const opts = [...next.options]
    if (/size/i.test(next.name)) {
      const known = S.getPrefs().shoeSize
      const match = known && matchOption(known, next.options)
      if (match) { hint = ` — your usual ${match} is first; tap another to change`; opts.sort((a, b) => (a === match ? -1 : b === match ? 1 : 0)) }
    }
    return await speak(`Which ${next.name}?${hint}`, choice(opts.slice(0, 12)))
  }
  // all variants chosen → cart → order approval
  return await proceedToOrderApproval()
}

async function proceedToOrderApproval() {
  const s = S.getActive(); if (!s) return
  const { page } = await S.ensureOnProduct(s, { selectVariant: (await import('./webAgent.js')).selectVariant })
  if (!page) return await speak(`My browser's tied up — say "continue" in a moment and I'll add it to the cart.`)
  const web = await import('./webAgent.js')
  // LEARNED add-to-cart: tries the selector that worked here before / the known ones (fast, deterministic),
  // and only falls back to gemma exploration on an unfamiliar UI — then remembers what worked.
  const atc = await web.addToCart(page, { onLog: t => console.log('[shop]', t) })
  S.update({ cart: true }); S.setPhase('awaiting_order_ok')
  const vstr = Object.entries(s.variants.chosen).map(([k, v]) => `${k} ${v}`).join(', ')
  S.setPending({ field: 'order', question: `Order it for ${s.product.price}?`, options: ['approve', 'deny'] })
  const { choice } = await import('./uiBlocks.js')
  return await speak(`Added to cart: ${s.product.title}${vstr ? ` (${vstr})` : ''}, ${s.product.price}. Order it?`, choice([{ label: `🛒 Order — ${s.product.price}`, value: 'approve' }, { label: 'Not yet', value: 'not yet' }]))
}

// ── HANDLE a user message during the session ─────────────────────────────────
// Returns { handled:true, reply } so the intake gate can short-circuit the generic brain.
const NEW_COMMAND = /^(play|pause|stop|skip|next song|open|close|launch|call|text|message|whatsapp|email|remind|set (a |an )?(timer|alarm|reminder)|weather|news|brief|turn (on|off)|volume|brightness|lock|unlock|what'?s the time|book (me )?(a |an )?(uber|cab|ride|flight)|note)\b/i

export async function handleShopMessage(message) {
  const s = S.getActive()
  if (!s) return { handled: false }
  // While a payment is in flight, the ONLY thing that matters is the in-app approval (with CVV) — don't
  // run the shop classifier over a stray message; just point Manvir at the app.
  if (s.phase === 'paying') return { handled: true, reply: `I'm on the payment — approve it in the app (with your CVV) and I'll finish. Say "cancel" to stop.` }
  // UNIVERSAL escape hatch (shared sessionArbiter): a message the semantic router says is a DISTINCT
  // intent this shop session doesn't own — weather, a message to someone, music, a reminder — is NOT
  // hijacked; it passes through to the normal brain and the session stays alive for later. Only genuine
  // shopping continuations (capability 'shop', or a short answer the router can't distinctly classify)
  // stay bound. Replaces the old NEW_COMMAND verb-regex, which missed most phrasings ("what's the weather
  // in delhi" was swallowed and answered inside the purchase). The regex stays as the router-down floor.
  try {
    const { shouldReleaseSession } = await import('./sessionArbiter.js')
    const verdict = await shouldReleaseSession(message, { keep: ['shop'] })
    if (verdict.release) { console.log(`[shop] released message — ${verdict.reason}: "${message.slice(0, 40)}"`); return { handled: false } }
  } catch {
    if (NEW_COMMAND.test(message.trim())) return { handled: false }
  }
  S.appendThread('user', message)
  const pending = s.pending

  // Classify: is this an ANSWER to the pending question, or a SUB-QUERY / something else?
  const cls = await classify(message, s)
  if (cls.type === 'cancel') { S.closeSession(); return { handled: true, reply: await speak(`Okay — cancelled. Nothing ordered.`) } }
  if (cls.type === 'query') {
    const reply = await runSubLoop(cls.query || message, s)      // pause, answer/act, then re-ask
    return { handled: true, reply }
  }
  // ANSWER → advance the main loop.
  return { handled: true, reply: await applyAnswer(cls, s) }
}

// Wanting to PERCEIVE ("show/see/look/photo") is NEVER a variant pick — even when it names a colour.
// "show me the black one" = show it, not select it. This is the bug that made Junior silently pick a
// wrong colour and march on. A perception verb ⇒ sub-query, deterministically, before gemma.
const PERCEIVE = /\b(show|see|view|look|looks?|looking|preview|photo|image|pic|picture|display|lemme see|let me see)\b/i
// A genuine question ⇒ sub-query too (specs/sizing/policy). Junior's own "?" doesn't count — this is the user's.
const QUESTION = /\b(how|what|why|which|whats|where|is it|are they|does it|do they|can i|could you|good for|cm|size chart|return|warranty|material|weight|reviews?)\b|\?\s*$/i

async function classify(message, s) {
  const p = s.pending
  const m = message.trim()
  // ── Deterministic, high-confidence signals first; gemma only decides the ambiguous middle. ──
  if (/\b(cancel|forget it|nevermind|never mind|not interested|drop it|don'?t want it|stop it)\b/i.test(m)) return { type: 'cancel' }
  // Product-choice replies are answers: "1"/"2", "first", "cheapest", "top rated" (unless they're asking
  // to SEE one first — that stays a sub-query, handled by PERCEIVE below).
  if (p?.field === 'product' && !PERCEIVE.test(m) && /\b([1-9]|first|second|third|cheap|lowest|top|best|high|rated|rating)\b/i.test(m)) return { type: 'answer', value: m }
  // Proceed-or-explore replies are answers ("go with it" / "explore more").
  if (p?.field === 'proceed' && /\b(proceed|go|yes|ok|okay|with it|take it|sure|do it|explore|more|other|options?|alternativ|compare)\b/i.test(m)) return { type: 'answer', value: m }
  // A clarify reply (budget / quantity / "any") is always an answer to fold back into the search.
  if (p?.field === 'clarify') return { type: 'answer', value: m }
  if (PERCEIVE.test(m)) return { type: 'query', query: m }                              // "show me the black one"
  const direct = matchOption(m.replace(/[?.!]+$/, ''), p?.options)                       // a clean pick: "9 UK", "black"
  if (direct) return { type: 'answer', value: direct }
  if (QUESTION.test(m)) return { type: 'query', query: m }                               // "how many cm is UK 8?"
  // ── Ambiguous middle → gemma, with sharpened guidance. ──
  const prod = s.product ? `${s.product.title} (${s.product.price})` : 'a product'
  const prompt = `In a shopping chat, Junior is helping buy ${prod}. Junior just asked: "${p?.question || '(nothing specific)'}"${p?.options ? ` Options: ${p.options.join(', ')}.` : ''}
The user replied: "${m}"

Classify the reply:
- "answer": it directly PICKS an option or approves/declines (e.g. "size 9", "the second one", "yes/approve", "no/not yet"). A request to SEE something is NOT an answer.
- "query": it asks to SEE, KNOW, or COMPARE first, or any other question (e.g. "show me black", "how many cm is UK 8", "is it good for running", "what's the return policy").
- "cancel": they want to stop ("cancel", "forget it", "not interested").
Reply JSON only: {"type":"answer|query|cancel","value":"<the chosen option/answer if answer>","query":"<the question if query>"}`
  try { const raw = await gemmaJSON(prompt); const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); if (j.type) return j } catch {}
  // safe default: an exact/substring option match ⇒ answer; else treat as a sub-query (never fake a pick).
  return direct ? { type: 'answer', value: direct } : { type: 'query', query: m }
}

async function applyAnswer(cls, s) {
  const p = s.pending
  if (!p) { return await speak(`Got it. What next — see it, or should I go ahead and order?`) }
  // PRODUCT choice step — Manvir picks among the options Junior offered (1/2/3, "cheapest", "top rated",
  // or a name). Then Junior opens THAT product and continues the loop (variants → cart → order).
  if (p.field === 'product') {
    const choices = s.productChoices || []
    const v = String(cls.value || '').toLowerCase().trim()
    let idx = -1
    const numM = v.match(/\b([1-9])\b/) || v.match(/(first|second|third)/)
    if (numM) idx = numM[1] === 'first' ? 0 : numM[1] === 'second' ? 1 : numM[1] === 'third' ? 2 : parseInt(numM[1]) - 1
    if (idx < 0 && /cheap|less|lowest|budget/.test(v)) idx = choices.reduce((mi, c, i, a) => (c.priceNum || 1e9) < (a[mi].priceNum || 1e9) ? i : mi, 0)
    if (idx < 0 && /top|best|high|rated|rating/.test(v)) idx = choices.reduce((mi, c, i, a) => (parseFloat(c.rating) || 0) > (parseFloat(a[mi].rating) || 0) ? i : mi, 0)
    if (idx < 0 && v.length >= 3) idx = choices.findIndex(c => c.title.toLowerCase().includes(v))
    if (idx < 0 || !choices[idx]) return await speak(`Just tell me 1, 2 or 3 — or "cheapest" / "top rated".`)
    S.clearPending()
    await speak(`Going with #${idx + 1}: ${choices[idx].title} — ${choices[idx].price}.`)
    return await openProductAndProceed(s.id, choices[idx])
  }
  // CLARIFY step — fold Manvir's answer (budget / weight / quantity / grade / "any") into the goal and
  // re-run the search WITH it. clarify:false on the re-run so it never loops even on a vague answer.
  if (p.field === 'clarify') {
    const m = String(cls.value || '').trim()
    S.clearPending()
    const meaningful = m && !/^\s*(any|anything|no limit|whatever|doesn'?t matter|don'?t care|dont care|you (choose|decide|pick)|na|no pref\w*)\s*$/i.test(m)
    const newGoal = (meaningful ? (s.goal || s.query) + ' ' + m : (s.goal || s.query)).replace(/\s+/g, ' ').trim()
    S.update({ goal: newGoal })
    await speak(`Got it${meaningful ? ` — ${m}` : ` — I'll use my judgement`}. Finding the best match now…`)
    return await searchRankPresent(s.id, s.query, newGoal, { skipClarify: true })
  }
  // PROCEED-OR-EXPLORE step (a solid-but-unverified match) — go with it, or reveal the full comparison.
  if (p.field === 'proceed') {
    const v = String(cls.value || '').toLowerCase()
    if (/\b(explore|more|other|others|options?|alternativ|else|compare|show)\b/.test(v)) { S.clearPending(); return await presentProductOptions(s.query || 'options') }
    if (/\b(proceed|go|yes|ok|okay|with it|take it|that one|buy|sure|do it|haan)\b/.test(v)) {
      S.clearPending()
      const first = (s.productChoices || [])[0]
      if (!first) return await speak(`Lost track of that one — want me to search again?`)
      await speak(`Going with it: ${first.title} — ${first.price}.`)
      return await openProductAndProceed(s.id, first)
    }
    return await speak(`Just say "proceed" to go with it, or "explore" to see the other options.`)
  }
  // ORDER approval step
  if (p.field === 'order') {
    if (/^(approve|yes|ok|okay|go|do it|order|buy|sure|haan|kar do)/i.test(cls.value || '') || cls.type === 'answer' && /approve|yes|order|buy/i.test(cls.value || '')) {
      return await proceedToPayApproval()
    }
    S.clearPending(); S.setPhase('in_cart')
    return await speak(`No rush — it's in your cart whenever you want it.`)
  }
  // PAY retry — if payment was parked (denied / no CVV / form not found), "pay"/"try again" re-runs it.
  if (p.field === 'pay') {
    if (/^(approve|yes|ok|pay|go|do it|sure|try again|retry)/i.test(cls.value || '')) return await proceedToPayApproval()
    S.clearPending()
    return await speak(`Held off on payment — it's sitting ready at checkout for whenever.`)
  }
  // VARIANT choice → match to a REAL option, select on page, record, ask next.
  const chosen = matchOption(cls.value || '', p.options)
  if (!chosen) {
    // The reply didn't map to any actual option — don't fake a pick (that's the wrong-colour bug).
    // Ask again honestly with the real options.
    const opts = (p.options || []).slice(0, 8).join(', ')
    return await speak(`I don't see "${String(cls.value || 'that').slice(0, 24)}" as a ${p.field} option — it comes in ${opts || 'a few variants'}. Which one? (or say "show me <one>")`)
  }
  S.setChosenVariant(p.field, chosen)
  if (/size/i.test(p.field)) S.setPref('shoeSize', chosen)   // LEARN the size so Junior won't ask next time
  const { page } = await S.ensureOnProduct(s, { selectVariant: (await import('./webAgent.js')).selectVariant })
  if (page) { try { await (await import('./webAgent.js')).selectVariant(page, p.field, chosen); await sleep(1000) } catch {} }
  S.clearPending()
  await speak(`${p.field}: ${chosen} — got it.`)
  return await askNextVariantOrProceed()
}

function matchOption(v, options = []) {
  const w = String(v).toLowerCase().trim()
  if (!w) return null   // guard: '' would match the first option via includes('') — that's the silent-wrong-pick bug
  return options.find(o => o.toLowerCase() === w)
    || options.find(o => { const lo = o.toLowerCase(); return lo.includes(w) || w.includes(lo) })
}

// ── SUB-LOOP: pause, answer/act on the query, then RE-ASK the pending question ─
async function runSubLoop(query, s) {
  const web = await import('./webAgent.js')
  const wantColour = (s.variants?.available || []).find(g => /colou?r/i.test(g.name))
  const shot = async (page) => { try { const { homedir } = await import('os'); const path = await import('path'); await page.screenshot({ path: path.join(homedir(), '.junior', 'webagent_last.png') }) } catch {} }
  // The colour/thing the user wants to SEE, if they named one ("show me the black one").
  const showM = query.match(/\bshow (?:me )?(?:the |in )?([a-z ]+?)(?: one| colou?r| version)?\??$/i) || query.match(/\b(?:in|the) ([a-z]+) (?:colou?r|one)\b/i)
  const wanted = (showM ? showM[1] : '').trim().replace(/\b(one|colou?r|version|please)\b/gi, '').trim()
  // A perception request — "show me / see / look / picture" — ALWAYS puts the product on screen. This is
  // the founding case ("show me how they look in black"): never leave it with words and no image.
  const isShow = /\b(show|see|look|picture|image|photo|view|preview)\b/i.test(query) || (/colou?r/i.test(query) && /\bwhat|which\b/i.test(query))
  if (isShow) {
    const { page } = await S.ensureOnProduct(s, { selectVariant: web.selectVariant })
    if (page && wantColour) {
      // There's a real colour picker → select the asked colour and show it.
      const colour = matchOption(wanted, wantColour.options) || matchOption(query, wantColour.options)
      if (colour) {
        try { await web.selectVariant(page, wantColour.name, colour); await sleep(1500) } catch {}
        await shot(page)
        return await speak(`Here's the ${colour} one 👇 (opened it on screen). Want this colour, or see another?`)
      }
      if (wanted) return await speak(`I don't see a ${wanted} option for this one — it comes in ${wantColour.options.slice(0, 6).join(', ')}. Want me to show one of those instead?`)
      return await speak(`It comes in ${wantColour.options.slice(0, 6).join(', ')}. Which should I show you?`)
    }
    if (page) {
      // No colour picker → a single colourway. SHOW the product as-is and be honest — don't promise a
      // colour it doesn't have (the old gemma reply overclaimed "I can show you the black version!").
      await shot(page)
      const only = await web.readSingleColour(page)
      const noWanted = wanted && only && !only.toLowerCase().split(/[\s/]+/).some(w => w.includes(wanted.toLowerCase()) || wanted.toLowerCase().includes(w))
      const colourNote = only ? `it comes in one colourway${noWanted ? ` (no ${wanted}) — ` : ' — '}${only}` : `this model comes in a single colourway`
      return await speak(`Put it on screen for you 👇 — ${colourNote}. ${s.pending?.question || 'Want me to go ahead?'}`)
    }
  }
  // Any other question ("how many cm is UK 8", "is it good for running") → answer briefly, on-device.
  const prod = s.product ? `${s.product.title} (${s.product.price}${s.product.rating ? `, ${s.product.rating}★` : ''})` : 'this product'
  const ans = await gemmaText(`The user is buying ${prod}. They asked: "${query}". Answer helpfully in ONE or two short sentences (use general knowledge for sizing/specs, e.g. UK 8 ≈ 26.5–27 cm). Then, in the SAME reply, gently bring them back to the choice.`)
  const said = await speak((ans || `Good question — let me get that.`).trim())
  // re-ask the pending question so the loop continues
  if (s.pending?.question) return `${said}\n\n${await speak(`Anyway — ${s.pending.question}`)}`
  return said
}

// ── Order / pay / place (approval-gated; never types CVV/OTP) ────────────────
// Drive to the payment page, then PAY generically: the app approval (with CVV) is the gate, and Junior
// fills the card + handles the bank OTP itself. Works on any store (Amazon/Flipkart/…) — no store-specific
// pay code. Manvir: "generic paying system for all sites; ask my permission in the app and pay itself."
async function proceedToPayApproval() {
  const s = S.getActive(); if (!s) return
  const web = await import('./webAgent.js')
  // Use the LIVE page as-is (it's on the cart after add-to-cart) — don't force back to the product page,
  // which made ensureOnProduct think it drifted and rebuild into a profile-lock. Only rebuild if truly gone.
  let { ctx, page } = S.getLive(s.id) || {}
  if (!page || page.isClosed()) { const r = await S.ensureOnProduct(s, { selectVariant: web.selectVariant }); page = r.page; ctx = r.ctx || ctx; S.setLive(s.id, { ctx, page }) }
  if (!page) return await speak(`Browser's tied up — say "continue" and I'll take it to checkout.`)
  S.update({ order: true }); S.setPhase('paying'); S.clearPending()   // no chat 'approve' pending — the pay approval is the in-app gate
  // Reach the order-review / payment page (don't submit).
  await web.runWebTask(`Proceed to checkout: click "Proceed to Buy" / "Place order" / "Buy now" / "Continue" / "Checkout" until the ORDER REVIEW or PAYMENT page appears. Do NOT confirm payment.`, { ctx: S.getLive(s.id)?.ctx, page, keepOpen: true, maxSteps: 10, allow: ['click'] })

  const merchant = (() => { try { return new URL(s.product.url).hostname.replace(/^www\./, '').split('.')[0] } catch { return 'the store' } })()
  await speak(`At the payment page for ${s.product.price}. I've asked for your OK in the app — approve with your card's CVV and I'll pay. (I never store the CVV.)`)

  const { payGeneric } = await import('./payFlow.js')
  const res = await payGeneric(page, { amount: s.product.price, amountNum: s.product.priceNum, merchant, item: (s.product.title || '').slice(0, 40), otpHint: merchant })
  if (res.status === 'paid' || res.status === 'submitted_unconfirmed') { S.setPhase('ordered'); setTimeout(() => S.closeSession(), 6000) }
  else S.setPhase('awaiting_pay_ok')   // denied / no-card / form-not-found / mismatch → stays parked, honest message
  return await speak(res.message)
}
