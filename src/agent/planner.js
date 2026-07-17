// planner — Junior PLANS a web task itself, then executes it, and RE-PLANS when a step fails.
//
// Manvir's design: "web work stays LOCAL (gemma only). gemma makes a plan + sub-steps, executes them
// itself; if a step fails, gemma re-checks the sub-steps, changes them, and retries. Keep the deterministic
// fast-paths too — hybrid — so a known UI is instant and only a CHANGED/unknown UI costs gemma its
// exploration time." This is the autonomous replacement for ME hand-decomposing tasks into atomic steps.
//
// Flow:  planTask (gemma → ordered atomic sub-steps)
//     →  for each step: executeStep = DETERMINISTIC fast-path if we've learned this step on this UI,
//        else the gemma perceive→decide→act loop (runWebTask) for that ONE atomic step
//     →  verify; on failure, replanFrom (gemma revises the REMAINING steps from the current page)
//     →  record what worked per UI-signature so next run is the fast deterministic replay.

import { MODELS, OLLAMA_URL } from '../constants.js'
import http from 'http'

function gemmaJSON(prompt, numPredict = 500) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ model: MODELS.GEMMA, prompt, stream: false, think: false, keep_alive: '10m', format: 'json', options: { temperature: 0.1, num_predict: numPredict } })
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d).response || '') } catch { resolve('') } }) })
    req.setTimeout(30000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// Before a working plan becomes the reusable template, replace any concrete credential VALUE the model
// wrote into a step (e.g. gemma phrased "type 'tomsmith' in the username field") with its {{TOKEN}}. Two
// wins: (1) no username/password literal is ever persisted to disk; (2) the template stays UI/site-agnostic
// so replaying it on a DIFFERENT site substitutes THAT site's credential, not the one we learned on.
function sanitizeSteps(steps, secrets) {
  if (!secrets) return steps
  const pairs = Object.entries(secrets).filter(([, v]) => v && String(v).length >= 3).sort((a, b) => String(b[1]).length - String(a[1]).length) // longest value first
  return steps.map(s => { let out = String(s); for (const [tok, val] of pairs) out = out.split(String(val)).join(tok); return out })
}

// A compact view of the page so the planner can reason without the full DOM.
async function pageContext(page) {
  return await page.evaluate(() => {
    const clean = s => (s || '').replace(/\s+/g, ' ').trim()
    const take = (sel, n, f) => [...document.querySelectorAll(sel)].map(f).filter(Boolean).slice(0, n)
    // Resolve aria-labelledby too — so buttons Amazon labels via ARIA ("Continue") aren't seen as blank.
    const nameOf = b => { let t = clean(b.innerText || b.value || b.getAttribute('aria-label')); if (!t) { const lb = b.getAttribute('aria-labelledby'); if (lb) t = clean(lb.split(/\s+/).map(id => (document.getElementById(id) || {}).innerText || '').join(' ')); } return t }
    return {
      url: location.href.slice(0, 80), title: (document.title || '').slice(0, 60),
      headings: take('h1,h2', 4, h => clean(h.innerText).slice(0, 50)),
      buttons: [...new Set(take('button,a[role=button],input[type=submit],[role=button]', 24, b => nameOf(b).slice(0, 28)))],
      fields: take('input:not([type=hidden]),textarea,select', 12, i => clean(i.getAttribute('aria-label') || i.getAttribute('placeholder') || i.getAttribute('name'))).filter(Boolean),
    }
  }).catch(() => ({}))
}

// gemma turns the goal + what's on screen into an ordered list of ATOMIC sub-steps. When we have a PRIOR
// plan for this task-type (learned or seeded), gemma ADAPTS it to the current page rather than inventing
// from scratch — Manvir's insight that plans are invariant even when the UI changes → far more reliable.
export async function planTask(goal, page, { onLog = () => {}, prior = null, placeholders = [], describe = null, hints = '' } = {}) {
  const c = await pageContext(page)
  const phBlock = placeholders.length
    ? `For any credential value, write the EXACT token, never an example: ${placeholders.join(', ')} (e.g. "type {{PASSWORD}} in the password field" — NOT "type 'your password'").\n`
    : ''
  const priorBlock = prior && prior.length
    ? `You have done a task like this BEFORE with these steps. The page layout may differ, but the ESSENCE is the same — ADAPT these to what's actually on THIS page (keep the ones that still apply, reword to match, drop any that don't fit):\n${prior.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n`
    : ''
  const reconBlock = describe?.summary ? `WHAT THIS PAGE IS: ${describe.summary}\n` : ''   // recon → plan grounded in reality
  const hintBlock = hints ? `HINTS from the user: ${hints}\n` : ''
  const prompt = `You are an autonomous web agent that can only do ONE simple action at a time (click a thing, type in a field, press a key, read an OTP).
GOAL: "${goal}"
You are on: "${c.title}" (${c.url})
Buttons/links visible: ${(c.buttons || []).join(', ').slice(0, 300)}
Input fields visible: ${(c.fields || []).join(', ').slice(0, 200)}
${reconBlock}${hintBlock}${priorBlock}${phBlock}Produce the ordered steps to accomplish the WHOLE GOAL starting from this page — 2–8 sub-steps, each ONE concrete browser action a simple agent can do alone. INCLUDE steps that only become possible AFTER earlier ones: e.g. for "search X and open the first result" plan BOTH "type 'X' in the search box and press Enter" AND then "open the first result"; for a purchase, "open the first product" → "add to cart" → etc. Keep each step faithful to the GOAL's wording (if the goal says "open the first product", keep that — do NOT swap it for a random page element like a rating or a category). Do NOT include payment/CVV steps.
Take the MOST DIRECT path. Only use buttons that PROGRESS the task (Add to cart, Cart, Checkout, Continue, Next, Finish, Place order, Sign in). Do NOT open hamburger/side menus, "More", filters, or account drawers unless the thing you need is genuinely not reachable otherwise — a product's Add-to-cart button is usually right on the listing.
Describe each target by what the USER SEES — its visible button/link text or plain purpose (e.g. "click the Add to cart button", "click the shopping cart icon", "click the Checkout button"). NEVER invent code identifiers, CSS ids, or test names like "cart-button", "checkout-button" or "addToCart_x" — those don't match what's on screen and will click the wrong thing.
For every field you FILL, put a CONCRETE value right in the step ("type John in the First Name field", "type 90210 in the ZIP field", or the {{TOKEN}} for a credential) — NEVER a vague "enter the name" with no value, or the field is left blank and the form is rejected.
Reply JSON ONLY: {"plan":["step 1","step 2", ...]}`
  const raw = await gemmaJSON(prompt, 450)
  try { const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); if (Array.isArray(j.plan) && j.plan.length) { const plan = j.plan.map(String).map(s => s.trim()).filter(Boolean).slice(0, 10); onLog(`plan (${plan.length}): ${plan.map((s, i) => `${i + 1}.${s}`).join(' | ')}`); return plan } } catch {}
  return [goal]   // fallback: hand the whole goal to the executor as one step
}

// gemma re-plans the REMAINING steps after a failure, looking at the page as it is NOW.
async function replanFrom(goal, page, done, failedStep, { onLog = () => {}, placeholders = [], describe = null, hints = '' } = {}) {
  const c = await pageContext(page)
  const phBlock = placeholders.length ? `For credential values use the EXACT tokens (never an example): ${placeholders.join(', ')}.\n` : ''
  const reconBlock = describe?.summary ? `WHAT THIS PAGE IS: ${describe.summary}\n` : ''
  const hintBlock = hints ? `HINTS from the user: ${hints}\n` : ''
  const prompt = `You are an autonomous web agent. GOAL: "${goal}".
Already done: ${done.length ? done.join(' → ') : 'nothing yet'}.
The step "${failedStep}" did NOT work. The page may have changed.
You are now on: "${c.title}" (${c.url}). Buttons visible: ${(c.buttons || []).join(', ').slice(0, 300)}. Fields: ${(c.fields || []).join(', ').slice(0, 150)}.
${reconBlock}${hintBlock}${phBlock}Give the NEW ordered sub-steps to finish the goal FROM HERE (skip what's already done). Each = one concrete action. No payment/CVV steps.
Stay FAITHFUL to the GOAL — express what the goal still needs (e.g. "open the first result", "open the first product"). Do NOT substitute a random element on the page (a rating like "4.3 out of 5 stars", a price, a category) for the goal's actual next step.
Take the MOST DIRECT path — only buttons that PROGRESS the task (Add to cart, Cart, Checkout, Continue, Next, Finish, Place order). Do NOT open hamburger/side menus, "More", filters, or account drawers.
Describe each target by its VISIBLE text or plain purpose ("the Checkout button", "the shopping cart icon"). NEVER use code identifiers / CSS ids / test names like "cart-button" or "addToCart_x" — they don't match what's on screen.
Reply JSON ONLY: {"plan":["...", "..."]}`
  const raw = await gemmaJSON(prompt, 400)
  try { const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); if (Array.isArray(j.plan) && j.plan.length) { const plan = j.plan.map(String).map(s => s.trim()).filter(Boolean).slice(0, 8); onLog(`re-plan (${plan.length}): ${plan.map((s, i) => `${i + 1}.${s}`).join(' | ')}`); return plan } } catch {}
  return []
}

// PLAN-ONCE-THEN-WALK. The old design re-planned the WHOLE remaining goal every stage — with a small model,
// each re-plan is a fresh, unstable decomposition (re-orders, drops steps, re-lists add-to-cart forever), so
// a flow that needs 6 ordered steps never converges (this is exactly why saucedemo stuck on inventory, and
// why a 3× bigger model failed it identically — it's an ORCHESTRATION bug, not a reasoning one).
//
// The fix: plan the full goal ONCE, then WALK the steps with a cursor. Each step is gated by groundedStep's
// effect-verification, so we only advance the cursor when the action truly took effect. We re-plan ONLY the
// TAIL — and only when we must: a step is genuinely stuck (after a couple of same-step retries), OR the plan
// is exhausted but the goal isn't verified yet (progressive-reveal pages like Amazon show the password field
// only AFTER Continue). Tail-repairs are bounded and de-duplicated, so a churning re-plan can't loop forever.
// Fully local (gemma); hybrid deterministic fast-paths live inside groundedStep.
export async function runPlan(goal, page, { onLog = () => {}, maxStages = 6, allow = null, secrets = null, key = null, verify = null, hints = '', stopBeforePay = false, maxTotal = 0 } = {}) {
  const log = s => { onLog(s); console.log(`[plan] ${s}`) }
  const { groundedStep, describePage } = await import('./ground.js')
  const { taskKey, priorPlan, savePlan } = await import('./planMemory.js')
  const tkey = key || taskKey(goal)
  const prior = priorPlan(tkey)
  const placeholders = secrets ? Object.keys(secrets) : []   // {{EMAIL}}/{{PASSWORD}}… so plans use tokens, not example text
  if (prior) log(`template: prior "${tkey}" plan (${prior.length} steps) — gemma adapts it`)

  const done = []
  const norm = s => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
  // Canonical ACTION signature — so a tail-repair that re-lists a done step in DIFFERENT words ("click Add to
  // cart" vs "Click Add to cart for the Backpack") is still recognised as done and skipped, instead of
  // looping on add-to-cart forever without advancing to cart→checkout.
  const canonAct = s => {
    const t = String(s).toLowerCase()
    if (/\badd\b.{0,16}\b(cart|bag|basket)\b/.test(t)) return 'act:addcart'
    if (/\b(go to|open|view|see|visit|click)\b.{0,14}\b(cart|bag|basket)\b/.test(t) && !/\badd\b/.test(t)) return 'act:opencart'
    // NOTE: do NOT collapse "proceed to buy / continue to checkout / checkout" to one action — a real checkout
    // is MULTI-PAGE with DISTINCT sequential forward buttons (Amazon: Proceed to Buy → Continue to checkout →
    // Use this address → Use this payment → Place order). Collapsing them made the engine dedupe the 2nd step
    // as "already done" and stop dead after the first. They're de-duped by exact text (norm) instead, and a
    // genuine repeat is caught by the effect-verify + no-progress wall-stop.
    if (/\b(finish|place (the |your )?order|pay now)\b/.test(t)) return 'act:finish'
    return norm(t)
  }
  // A "we're done"/non-action sentence a re-plan sometimes emits ("the goal has been achieved…"). Executing it
  // grounds to a random control (once clicked "Log out" and undid a login), so we never execute one.
  const isDoneSentence = s => (!/\b(click|type|open|select|choose|press|enter|fill|add|go ?to|search|submit|tap|pick|check|visit|proceed|continue|place|buy|checkout|remove|sign|log ?in|apply|confirm|review)\b/i.test(s)) || /\b(already|achieved|has been|is complete|completed|nothing (to|left)|no further|goal (is|has|'s)|success(fully)?)\b/i.test(s)
  const doneNorm = new Set()

  // 1) PLAN ONCE — read the actual page ("know the space") so gemma plans grounded in what's really here.
  let describe = await describePage(page).catch(() => null)
  if (describe?.summary) log(`recon: ${describe.summary.slice(0, 130)}`)
  const verified = async () => { try { return verify ? await verify(page) : false } catch { return false } }
  // Dead/blocked landing page (host error, site down, hard block) → stop honestly, don't click random links.
  if (describe?.dead) { log(`the page is a dead/blocked/error page — stopping honestly (nothing to do here)`); return { ok: await verified(), done: [], stages: 1, steps: 0, message: `The site looks down or is blocking access (${(describe.error || 'error page').slice(0, 60)}), so I couldn't do "${goal}".` } }
  let plan = await planTask(goal, page, { onLog: log, prior, placeholders, describe, hints })
  if (!plan.length) plan = [goal]

  // 2) WALK the plan with a cursor; re-plan only the TAIL when stuck or exhausted.
  let cursor = 0, stepTries = 0, repairs = 0, executed = 0
  let lastRepairSig = '', sameRepair = 0
  let noProg = 0, doneAtRepair = 0, stallErr = ''   // wall-detection: repairs that complete NO new step
  const MAX_REPAIRS = maxStages, STEP_CAP = 24   // hard bounds so nothing loops forever

  // Re-plan the remaining steps from the CURRENT page and splice them in at the cursor (keeping the done
  // prefix). Bounded and de-duplicated: a repair that only re-lists done steps, reports "done", keeps
  // returning the same stuck plan twice, OR makes NO forward progress across repairs (stuck at a login/OTP/
  // captcha wall it can't pass) → stop honestly. Returns true if a fresh tail was spliced in.
  const repairTail = async (failedStep) => {
    if (repairs >= MAX_REPAIRS) { log('tail-repair budget spent — stopping'); return false }
    // No NEW step has completed since the last re-plan → we're stuck at a wall (a credential/OTP field we
    // can't fill, a captcha, a dead control). Two such repairs in a row = stop honestly, don't churn.
    if (done.length === doneAtRepair) { if (++noProg >= 2) { log('no step completed across re-plans — stuck at a wall (login/OTP/captcha?); stopping honestly'); return false } }
    else { noProg = 0 }
    doneAtRepair = done.length
    repairs++
    describe = await describePage(page).catch(() => null)
    if (describe?.summary) log(`recon: ${describe.summary.slice(0, 130)}`)
    if (describe?.error) stallErr = describe.error   // remember the last on-page error for an honest stop message
    if (describe?.dead) { log('landed on a dead/blocked/error page — stopping'); return false }
    const tail = await replanFrom(goal, page, done, failedStep, { onLog: log, placeholders, describe, hints })
    const fresh = tail.filter(s => !doneNorm.has(canonAct(s)))                      // drop already-done steps
    if (!fresh.length) { log('re-plan added nothing new — stopping'); return false }
    if (fresh.length === 1 && isDoneSentence(fresh[0])) { log('re-plan reports the goal is done — verifying'); return false }
    const sig = fresh.map(norm).join(' | ')
    if (sig === lastRepairSig) { if (++sameRepair >= 2) { log('re-plan keeps returning the same stuck steps — stopping'); return false } }
    else { sameRepair = 0; lastRepairSig = sig }
    plan = plan.slice(0, cursor).concat(fresh)
    log(`re-planned tail (${fresh.length}): ${fresh.map((s, i) => `${i + 1}.${s}`).join(' | ')}`)
    return true
  }

  while (cursor < plan.length && executed < STEP_CAP) {
    if (await verified()) break
    const step = plan[cursor]
    if (doneNorm.has(canonAct(step))) { log(`⤼ skip (already done): ${step}`); cursor++; stepTries = 0; continue }
    if (isDoneSentence(step)) { log('plan step is a "done" sentence, not an action — verifying'); break }

    log(`▶ step ${cursor + 1}/${plan.length}${stepTries ? ` (retry ${stepTries})` : ''}: ${step}`)
    executed++
    let r
    // observe→act→cache: ground this ONE atomic step to ONE element and execute it deterministically
    // (constrained — the model can't wander into a different action). Cache-first → 0-llm on known UIs.
    try { r = await groundedStep(page, step, { secrets, onLog: log, stopBeforePay, maxTotal }) }
    catch (e) { r = { ok: false, status: 'error', message: e.message } }
    if (r?.page && r.page !== page) { page = r.page; log(`↳ switched to new tab: ${page.url().slice(0, 55)}`) }   // follow target=_blank

    // The money gate fired — we're one click before pay. STOP cleanly and hand back for approval (a success
    // of a different kind, NOT a failure — everything up to payment is done).
    if (r?.status === 'needs_approval') { log(r.detail || 'stopped for payment approval'); return { ok: false, needsApproval: true, atPayment: true, done, steps: done.length, stages: repairs + 1, message: r.detail || 'Ready at the final step — approve to place the order.', page } }
    // Over the price cap — refuse an authorized order that turned out too expensive. STOP, don't place.
    if (r?.status === 'over_budget') { log(r.detail || 'over the price cap'); return { ok: false, overBudget: true, atPayment: true, done, steps: done.length, stages: repairs + 1, message: r.detail || 'Order total over the cap — not placed.', page } }

    if (r?.ok || r?.status === 'done') {
      done.push(step); doneNorm.add(canonAct(step)); cursor++; stepTries = 0
      await sleep(1000)
      if (await verified()) break
      // Plan exhausted but goal not confirmed → the page likely revealed a new phase (Amazon password after
      // Continue; checkout form after Cart). Extend by re-planning the tail from here. If nothing new, stop.
      if (cursor >= plan.length && !(await repairTail('(plan finished; continue toward the goal)'))) break
    } else if (r?.status === 'refused') {
      log(`✗ "${step}" needs approval (${r.why || 'sensitive'}) — stopping before it`); break   // CVV/OTP/sensitive → never brute-force
    } else {
      // Step failed. Retry the SAME step once (the page may just need to settle) before re-planning the tail —
      // EXCEPT for statuses where retrying the same step is pointless: not_found/empty (nothing to hit) and
      // form_error (the form was rejected; re-clicking submit just re-errors — re-plan to fix the field).
      stepTries++
      log(`✗ "${step}" (${r?.status})${r?.detail ? ` — ${r.detail}` : ''}`)
      if (stepTries < 2 && !['not_found', 'empty', 'form_error', 'need_value'].includes(r?.status)) { await sleep(1300); continue }
      if (!(await repairTail(step))) break
      stepTries = 0
    }
  }

  const ok = await verified() || (!verify && done.length > 0)
  // LEARN a template ONLY from a VERIFIED success — never from a run that merely "did some steps" with no
  // verify (that's how a DRIFTED Amazon run got saved as a bogus reusable "checkout" plan that then polluted
  // later runs, steering "Proceed to Buy" into a gift checkbox). A plan we didn't confirm worked is not a plan.
  if (ok && done.length && verify) { try { savePlan(tkey, sanitizeSteps(done, secrets)) } catch {} }
  const stall = !ok && stallErr ? ` It stopped at: "${stallErr}"${/mobile|email|phone|password|otp|sign ?in|log ?in|account/i.test(stallErr) ? ' — that needs your login/details.' : ''}` : ''
  return { ok, done, stages: repairs + 1, steps: done.length, stallErr, message: ok ? `Completed "${goal}" (${done.length} steps).` : `Did ${done.length} step(s) of "${goal}", then couldn't confirm completion.${stall}` }
}
