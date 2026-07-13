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
async function speak(text) {
  S.appendThread('junior', text)
  try { const { deliver } = await import('../utils/deliver.js'); await deliver(text, { topic: 'order', transactional: true, title: '🛒 Junior' }) }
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
  await speak(`On it — hunting for the best ${query}. One sec…`)

  let ctx, page
  try { ctx = await web.launchBrowser(); page = ctx.pages()[0] || await ctx.newPage() }
  catch { S.closeSession(); return await speak(`My browser's busy right now — try again in a minute.`) }
  S.setLive(s0.id, { ctx, page })

  try {
    await page.goto('https://www.amazon.in', { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(3500)
    await web.runWebTask(`Search for "${query}": type it and press Enter. Done once results show.`, { ctx, page, keepOpen: true, maxSteps: 5, allow: ['fill', 'fill_pick', 'press', 'click'] })
    await sleep(1500)
    const best = await web.pickBestProduct(page, goal || query, {})
    if (!best.ok) { return await speak(`I searched "${query}" but couldn't compare cleanly — want me to try a different search?`) }
    page = best.page || page
    S.setLive(s0.id, { ctx, page })
    const url = page.url()
    const p = best.product
    S.setProduct({ title: p.title, url, price: p.price, priceNum: p.priceNum, rating: p.rating })
    S.setPhase('chose_product')
    await web.launchBrowser && null

    // read variants and ASK the first choice; if none, go straight to the order-approval step
    const variants = (await web.extractVariants(page)).filter(g => g.options.length > 1)
    S.update({ variants: { available: variants.map(g => ({ name: g.name, options: g.options.map(o => o.value) })), chosen: {} } })
    await speak(`Found the best value: ${p.title} — ${p.price}${p.rating ? `, ${p.rating}★` : ''}. ${p._why || ''}`.trim())
    return await askNextVariantOrProceed()
  } catch (e) {
    return await speak(`Hit a snag setting that up: ${(e.message || '').slice(0, 60)}. Want me to retry?`)
  }
}

// Ask about the next unfilled variant; if all chosen, move to add-to-cart + order approval.
async function askNextVariantOrProceed() {
  const s = S.getActive(); if (!s) return
  const groups = s.variants?.available || []
  const next = groups.find(g => !s.variants.chosen[g.name])
  if (next) {
    S.setPhase('awaiting_variant')
    S.setPending({ field: next.name, question: `Which ${next.name} do you want?`, options: next.options })
    return await speak(`Which ${next.name}? ${next.options.slice(0, 8).join(', ')}${next.options.length > 8 ? '…' : ''} — just tell me (and you can ask to see any of them first).`)
  }
  // all variants chosen → cart → order approval
  return await proceedToOrderApproval()
}

async function proceedToOrderApproval() {
  const s = S.getActive(); if (!s) return
  const { page } = await S.ensureOnProduct(s, { selectVariant: (await import('./webAgent.js')).selectVariant })
  if (!page) return await speak(`My browser's tied up — say "continue" in a moment and I'll add it to the cart.`)
  const web = await import('./webAgent.js')
  await web.runWebTask(`Click the main "Add to cart" button in the buy box (near the price and Buy Now). Done when it's in the cart.`, { ctx: S.getLive(s.id)?.ctx, page, keepOpen: true, maxSteps: 6, allow: ['click'] })
  S.update({ cart: true }); S.setPhase('awaiting_order_ok')
  const vstr = Object.entries(s.variants.chosen).map(([k, v]) => `${k} ${v}`).join(', ')
  S.setPending({ field: 'order', question: `Order it for ${s.product.price}?`, options: ['approve', 'deny'] })
  return await speak(`Added to cart: ${s.product.title}${vstr ? ` (${vstr})` : ''}, ${s.product.price}. Want me to order it? (approve / not yet)`)
}

// ── HANDLE a user message during the session ─────────────────────────────────
// Returns { handled:true, reply } so the intake gate can short-circuit the generic brain.
const NEW_COMMAND = /^(play|pause|stop|skip|next song|open|close|launch|call|text|message|whatsapp|email|remind|set (a |an )?(timer|alarm|reminder)|weather|news|brief|turn (on|off)|volume|brightness|lock|unlock|what'?s the time|book (me )?(a |an )?(uber|cab|ride|flight)|note)\b/i

export async function handleShopMessage(message) {
  const s = S.getActive()
  if (!s) return { handled: false }
  // Escape hatch: a clearly UNRELATED command (play music, book uber…) is NOT hijacked by the shop
  // session — it passes through to the normal brain, and the session stays alive for later.
  if (NEW_COMMAND.test(message.trim())) return { handled: false }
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
  // ORDER approval step
  if (p.field === 'order') {
    if (/^(approve|yes|ok|okay|go|do it|order|buy|sure|haan|kar do)/i.test(cls.value || '') || cls.type === 'answer' && /approve|yes|order|buy/i.test(cls.value || '')) {
      return await proceedToPayApproval()
    }
    S.clearPending(); S.setPhase('in_cart')
    return await speak(`No rush — it's in your cart whenever you want it.`)
  }
  // PAY approval step
  if (p.field === 'pay') {
    if (/^(approve|yes|ok|pay|go|do it|sure)/i.test(cls.value || '')) return await placeOrder()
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
  // "show me the black one" / "show me X" → select that colour and screenshot the product.
  const showM = query.match(/\bshow (?:me )?(?:the |in )?([a-z ]+?)(?: one| colou?r| version)?\??$/i) || query.match(/\b(?:in|the) ([a-z]+) (?:colou?r|one)\b/i)
  if (/\bshow|see|look|picture|image|photo|colou?r\b/i.test(query) && wantColour) {
    const wanted = (showM ? showM[1] : '').trim().replace(/\b(one|colou?r|version|please)\b/gi, '').trim()
    const colour = matchOption(wanted, wantColour.options) || matchOption(query, wantColour.options)
    const { page } = await S.ensureOnProduct(s, { selectVariant: web.selectVariant })
    if (page && colour) {
      try { await web.selectVariant(page, wantColour.name, colour); await sleep(1500) } catch {}
      try { const { homedir } = await import('os'); const path = await import('path'); await page.screenshot({ path: path.join(homedir(), '.junior', 'webagent_last.png') }) } catch {}
      // pending stays; user can now answer or ask again
      return await speak(`Here's the ${colour} one 👇 (opened it on screen). Want this colour, or see another?`)
    }
    // Asked for a colour that isn't offered (e.g. "black" when it's only white/grey) — say so honestly,
    // don't dump cryptic codes as if they were an answer.
    if (wanted) return await speak(`I don't see a ${wanted} option for this one — it comes in ${wantColour.options.slice(0, 6).join(', ')}. Want me to show one of those instead?`)
    return await speak(`It comes in ${wantColour.options.slice(0, 6).join(', ')}. Which should I show you?`)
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
async function proceedToPayApproval() {
  const s = S.getActive(); if (!s) return
  const web = await import('./webAgent.js')
  const { page } = await S.ensureOnProduct(s, { selectVariant: web.selectVariant })
  S.setPhase('awaiting_pay_ok')
  if (page) await web.runWebTask(`Proceed toward checkout: click "Proceed to Buy" / "Place order" / "Buy now" to reach the order-review/payment page. Do NOT confirm payment. Done when the review/payment page shows.`, { ctx: S.getLive(s.id)?.ctx, page, keepOpen: true, maxSteps: 8, allow: ['click'] })
  S.update({ order: true })
  S.setPending({ field: 'pay', question: `Pay ${s.product.price} now?`, options: ['approve', 'deny'] })
  return await speak(`Order's ready at checkout. Pay ${s.product.price}? I'll use your saved method — I never type your card/CVV/OTP, you confirm that bit. (approve / not yet)`)
}

async function placeOrder() {
  const s = S.getActive(); if (!s) return
  const web = await import('./webAgent.js')
  const { page } = await S.ensureOnProduct(s, { selectVariant: web.selectVariant })
  if (page) await web.runWebTask(`Place the order: click "Place order" / "Pay now" / "Confirm order". IMPORTANT: if it asks for a card CVV, OTP, or PIN, STOP and say done — do NOT type it. Done when placed OR a CVV/OTP/PIN is requested.`, { ctx: S.getLive(s.id)?.ctx, page, keepOpen: true, maxSteps: 6, allow: ['click'] })
  S.setPhase('ordered'); S.clearPending()
  const reply = await speak(`Done — order placed for ${s.product.title}, ${s.product.price}. If a card OTP/CVV pops up, enter it to finish; otherwise you're all set. 🎉`)
  setTimeout(() => S.closeSession(), 5000)
  return reply
}
