// computerUse — the autonomous screen agent. Give it a goal ("post this photo on Instagram",
// "reply to mom", "open Notes and write X") and it drives the REAL screen to do it: perceive
// (accessibility elements + coordinates, screenshot for vision) → decide the next action → act via
// mac_control → verify → repeat until done or stuck.
//
// GEMMA-FIRST: the AX element list is a numbered, labelled, coordinate-tagged menu, so the local
// model picks by number for ordinary UIs (free, fast). Escalates to Claude VISION only when the
// screen is canvas-heavy (few AX elements) or gemma stalls — same free-then-smart pattern as the
// LeetCode rail.

import { mac, screenRead } from './macControl.js'
import http from 'http'
import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const MAX_STEPS = 24
const stripThought = (s) => String(s || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\|channel>thought[\s\S]*?<\|message>/gi, '').trim()

// ── LOCAL gemma vision — sees the screen ON-DEVICE (no cloud, no data leaving the Mac). Gemma
// READS the screen well but points imprecisely, so it's used to IDENTIFY the right element from the
// accessibility list (which carries exact coordinates) — never to guess raw pixels when avoidable.
async function gemmaVisionDecide(goal, history, elements = []) {
  const { MODELS } = await import('../../constants.js')
  const { OLLAMA_URL } = await import('../../constants.js')
  // screenshot resized to POINT dims (Retina-correct) so any coords map 1:1
  const shot = join('/tmp', `junior_cu_${Date.now()}.png`)
  const cap = await mac.screenshot(shot)
  if (!cap.ok) return { action: 'stuck', why: 'screenshot failed' }
  try { const si = await mac.screenInfo(); if (si?.ok) { const { execFileSync } = await import('child_process'); execFileSync('sips', ['-z', String(si.pointsH), String(si.pointsW), shot], { timeout: 8000 }) } } catch {}
  let b64 = ''
  try { b64 = fs.readFileSync(shot).toString('base64') } catch { return { action: 'stuck', why: 'read failed' } }
  const list = elements.map(e => `${e.i}: [${e.role}${e.field ? '/field' : ''}] "${e.label}"`).join('\n')
  const done = history.length ? `\nAlready did: ${history.slice(-5).join(' → ')}` : ''
  const prompt = `You are operating a Mac by LOOKING at the screen. Goal: "${goal}".${done}

The accessibility system detected these elements (number: [role] "label"):
${list || '(none)'}

LOOK at the screenshot. Decide the SINGLE next action. STRONGLY prefer picking an element by its NUMBER from the list above (their real coordinates are exact). Only give raw x,y if the thing you can SEE is genuinely not in the list.
Reply ONLY JSON:
{"action":"click","i":<number>,"why":"..."} · {"action":"type","i":<number>,"text":"..."} · {"action":"click","x":<px>,"y":<px>,"why":"..."} · {"action":"key","combo":"return"} · {"action":"done"} · {"action":"stuck","why":"..."}
Never guess — if nothing on screen clearly fits the goal, say stuck.`
  const body = JSON.stringify({ model: MODELS.GEMMA, prompt, images: [b64], stream: false, think: false, keep_alive: '10m' })
  const raw = await new Promise((resolve) => {
    const req = http.request(OLLAMA_URL + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d)) })
    req.setTimeout(90000, () => { req.destroy(); resolve('') })
    req.on('error', () => resolve('')); req.write(body); req.end()
  })
  try { fs.unlinkSync(shot) } catch {}
  try {
    const resp = stripThought(JSON.parse(raw).response || '')
    const j = JSON.parse(resp.slice(resp.indexOf('{'), resp.lastIndexOf('}') + 1))
    if (j.action && j.i != null && elements[j.i]) { j._el = elements[j.i]; j._vision = true }
    else j._vision = true
    return j.action ? j : { action: 'stuck', why: 'no decision' }
  } catch { return { action: 'stuck', why: 'gemma vision unparseable' } }
}

// ── App launching ──────────────────────────────────────────────────────────────
async function launchApp(name) {
  try { const { openApp } = await import('../macActions.js'); return await openApp(name) } catch { return null }
}

// ── Decide the next action from the element list (gemma) ────────────────────────
async function decideFromElements(goal, app, elements, history) {
  const { callLLM } = await import('../../agent/callLLM.js')
  const { MODELS } = await import('../../constants.js')
  const list = elements.map(e => `${e.i}: [${e.role}${e.field ? '/field' : ''}] "${e.label}"`).join('\n')
  const done = history.length ? `\nAlready did: ${history.slice(-6).join(' → ')}` : ''
  const prompt = `You are operating a Mac to accomplish a goal by controlling the real screen. Pick the SINGLE best next action.

GOAL: ${goal}
FRONT APP: ${app}${done}

INTERACTIVE ELEMENTS on screen (pick by number):
${list || '(none detected — the screen may be canvas/image-based)'}

Reply with ONLY one JSON object:
- click an element:   {"action":"click","i":<number>}
- type into a field:  {"action":"type","i":<number>,"text":"..."}   (click/focus it first if needed)
- press keys:         {"action":"key","combo":"cmd+c"}   (return, tab, esc, cmd+v, cmd+f …)
- open an app:        {"action":"open","app":"Instagram"}
- scroll:             {"action":"scroll","dy":-400}
- the goal is done:   {"action":"done"}
- genuinely stuck:    {"action":"stuck","why":"..."}

Rules:
- NEVER type into a field labelled password/OTP/CVV/PIN.
- CONFIDENCE: only act on an element that CLEARLY moves toward the goal. If NOTHING in the list clearly matches the next step, output {"action":"stuck","why":"nothing here matches — need to see the screen"}. It is FAR better to stop than to click a random element — a wrong click can do real damage.
- Do NOT repeat an action under "Already did" that changed nothing.
- Include a "why" on every click/type: {"action":"click","i":3,"why":"the 'Confirm' button"} — if you can't state why, don't do it. One step only.`
  try {
    let r = await callLLM([{ role: 'user', content: prompt }], null, MODELS.GEMMA, 0)
    r = stripThought(typeof r === 'string' ? r : r?.content ?? '')
    const j = JSON.parse(r.slice(r.indexOf('{'), r.lastIndexOf('}') + 1))
    if (!j.action) return { action: 'stuck', why: 'no decision' }
    // SAFETY: reject a click whose reason doesn't reference the chosen element's actual label — that's
    // the signature of a random guess. Require the pick's label to share a real word with the goal OR
    // the stated reason to name a concrete control. Otherwise force a look (vision) instead of guessing.
    if (j.action === 'click' && j.i != null) {
      const el = elements[j.i]
      if (el) {
        const gwords = new Set(String(goal).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3))
        const label = (el.label || '').toLowerCase()
        const reasonNamesControl = /\b(confirm|book|search|next|continue|submit|done|sign|login|send|pickup|drop|destination|address|where|location|field|button|input|first result|option)\b/i.test(j.why || '')
        const labelRelevant = [...gwords].some(w => label.includes(w)) || /confirm|book|search|next|continue|submit|pickup|drop|destination|address|location|where|sign|login/i.test(label)
        if (!reasonNamesControl && !labelRelevant) j._lowConfidence = true
      }
    }
    return j
  } catch { return { action: 'stuck', why: 'could not decide' } }
}

// ── Vision-GROUNDED decide — SEE the actual page, find what's relevant to the goal, act on it.
// This is the adaptive path (Manvir: "see what's on the page, find relevant things, work on it —
// not a fixed path that breaks"). Claude looks at the real screenshot AND the numbered element list
// (with coordinates), so it picks the RIGHT element by number for a precise click — or gives pixel
// coordinates for something the accessibility tree missed (map pins, canvas). Grounded every step.
async function decideFromVision(goal, history, elements = [], model = 'claude-haiku-4-5-20251001') {
  const done = history.length ? `\nAlready did: ${history.slice(-6).join(' → ')}` : ''
  const list = elements.map(e => `${e.i}: [${e.role}${e.field ? '/field' : ''}] "${e.label}" @(${e.x},${e.y})`).join('\n')
  const r = await screenRead(
    `I'm controlling this Mac to accomplish: "${goal}".${done}\n\n` +
    `Here are the clickable/typable elements the system detected (number: [role] "label" @(x,y)):\n${list || '(none detected)'}\n\n` +
    `LOOK at the screenshot and decide the SINGLE best next step toward the goal. Prefer an element from the list (click by its number). ` +
    `If the right target (e.g. a map suggestion, a button the list missed) is visible but NOT in the list, give its pixel coordinates. ` +
    `Reply JSON only:\n` +
    `{"action":"click","i":<number>,"why":"..."} — click a listed element\n` +
    `{"action":"click","x":<px>,"y":<px>,"why":"..."} — click something not in the list\n` +
    `{"action":"type","i":<number>,"text":"..."} — type into a listed field\n` +
    `{"action":"key","combo":"return"} · {"action":"done"} · {"action":"stuck","why":"nothing relevant is visible"}\n` +
    `Only act on something you can SEE that clearly moves toward the goal. Never guess.`,
    { model, timeout: 90000 })
  if (!r.ok) return { action: 'stuck', why: 'vision failed' }
  try {
    const t = r.text; const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1))
    // If vision picked a listed element by number, use its precise AX coordinates (more reliable than
    // vision's own pixel estimate).
    if (j.action && j.i != null && elements[j.i]) { j._el = elements[j.i]; j._vision = true }
    else if (j.action === 'click' && j.x != null) { j._vision = true }
    else j._vision = true
    return j
  } catch { return { action: 'stuck', why: 'vision unparseable' } }
}

const SENSITIVE = /password|passcode|otp|one.?time|cvv|cvc|pin\b|card number|secure/i

// Handle a sensitive field WITH permission (Manvir's rule: do it, but ask first). Fetches the value
// Junior can (OTP from Messages, password from the vault), asks him to approve, and on yes fills it.
async function fillSensitive(el, wantText, goal) {
  const { requestApproval } = await import('./approvalGate.js')
  const label = (el?.label || '') + ' ' + (wantText || '')
  let kind = 'action', value = wantText || null, prompt = ''
  if (/otp|one.?time|code/i.test(label)) {
    kind = 'otp'
    try { const { waitForOTP } = await import('../otpReader.js'); const o = await waitForOTP({ waitSec: 25 }); if (o?.code) value = o.code } catch {}
    prompt = value ? `Enter the OTP ${value} for "${goal}"?` : `Waiting for an OTP to enter for "${goal}" — approve when it arrives?`
  } else if (/password|passcode/i.test(label)) {
    kind = 'password'
    prompt = `Sign in (enter your saved password) for "${goal}"?`
    // password value comes from the vault by domain/app at fill time — not shown to him
  } else if (/cvv|cvc|card/i.test(label)) {
    kind = 'card'; prompt = `Enter your card details for "${goal}"?`
  } else { prompt = `Enter sensitive info for "${goal}"?` }

  const { approved, value: approvedVal } = await requestApproval({ kind, prompt, value })
  if (!approved) return { filled: false }
  const toType = approvedVal || value
  if (!toType) return { filled: false, reason: 'no value available' }
  await mac.click(el.x, el.y); await new Promise(r => setTimeout(r, 120)); await mac.type(String(toType))
  return { filled: true }
}

// ── The loop ────────────────────────────────────────────────────────────────────
export async function runComputerTask(goal, { onLog = () => {}, maxSteps = MAX_STEPS, focusApp = null, visionFirst = false, brain = 'gemma' } = {}) {
  const log = (s) => { onLog(s); console.log(`[computerUse] ${s}`) }
  const history = []
  const sigCount = {}
  // brain: 'gemma' (local, cheap) or a Claude model id (capable computer-use driver, like Cowork).
  const visionModel = brain !== 'gemma' ? brain : 'claude-haiku-4-5-20251001'
  // The task's target app. ANY app that isn't the target stealing focus (HUD, VS Code, a
  // notification) was killing runs — lock on and re-activate it whenever focus drifts away.
  let targetApp = focusApp
  const HUD = /^(junior|notification ?cent|control cent)/i
  const typed = new Set()   // texts already entered — don't re-type (the "creen now" garble)
  const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim()

  // SPEED: deterministic first move. If the goal names an app to open and it isn't already the front
  // app, open it directly — skip an entire perceive+gemma round-trip.
  const openM = goal.match(/\bopen (?:the )?([a-z][a-z .]{1,22}?)(?:\s+app)?\b/i)
  if (openM) {
    const fa0 = await mac.frontApp()
    const want = openM[1].trim().toLowerCase()
    if (!String(fa0.app || '').toLowerCase().includes(want)) {
      const opened = await launchApp(openM[1].trim())
      if (opened) { history.push(`opened ${opened}`); log(`opened ${opened} (deterministic)`); await sleep(1200) }
    }
  }

  let lastFingerprint = ''
  let noProgress = 0
  for (let step = 0; step < maxSteps; step++) {
    let fa = await mac.frontApp()
    let app = fa.app || 'unknown'
    // Focus guard: if ANYTHING other than the target app grabbed focus (HUD, VS Code, a
    // notification), raise the target back and re-read. Front app flipping to Junior/VS Code
    // mid-task is what wrecked the Uber runs.
    if (targetApp && !sameApp(app, targetApp)) {
      log(`focus drifted to "${app}" — re-activating "${targetApp}"`)
      await mac.activate(targetApp); await sleep(600)
      fa = await mac.frontApp(); app = fa.app || app
    }
    // Lock the target on the first NON-HUD app we land in (so drift is detectable thereafter).
    if (!targetApp && !HUD.test(app)) targetApp = app
    const enumRes = await runEnum()
    const elements = enumRes.elements || []
    log(`step ${step + 1}: ${app}, ${elements.length} elements`)

    // DECIDE. visionFirst (web/GUI tasks): SEE the screen every step — the accessibility list alone
    // led Junior to type into Safari's search bar thinking it was Uber's box; only vision knew the
    // truth. So vision leads; the element list just supplies precise coordinates. For simple native
    // tasks (visionFirst=false) gemma+AX is the fast path, with vision as the safety net.
    let decision
    if (visionFirst) {
      const localVision = brain === 'gemma'   // gemma's own eyes — 100% on-device, nothing leaves the Mac
      log(`SEEING the screen (${localVision ? 'gemma-local' : brain.replace(/-\d.*/, '')})`)
      decision = localVision
        ? await gemmaVisionDecide(goal, history, elements)
        : await decideFromVision(goal, history, elements, visionModel)
      // Transient failure → retry vision once (never fall back to a blind text pick — that recreated
      // the wrong action).
      if (decision.action === 'stuck' && /vision (failed|unparseable|screenshot|read)/.test(decision.why || '')) {
        await sleep(800)
        decision = localVision ? await gemmaVisionDecide(goal, history, elements) : await decideFromVision(goal, history, elements, visionModel)
      }
    } else {
      decision = elements.length >= 2 ? await decideFromElements(goal, app, elements, history) : { action: 'stuck', why: 'thin' }
      // Escalate to vision on low-confidence / no-progress / thin list — the exact points where the
      // AX list can't be trusted.
      const needVision = decision.action === 'stuck' || decision._lowConfidence || noProgress >= 2 || elements.length < 6
      if (needVision) {
        log(`SEEING the screen (vision) — ${decision._lowConfidence ? 'low-confidence pick' : noProgress >= 2 ? 'no progress' : 'thin/stuck'}`)
        const vd = await decideFromVision(goal, history, elements)
        if (vd.action && vd.action !== 'stuck') decision = vd
        else if (decision._lowConfidence || decision.action === 'stuck') decision = { action: 'stuck', why: vd.why || 'nothing clearly relevant on screen — not guessing' }
      }
    }
    log(`decision: ${JSON.stringify(decision).slice(0, 140)}`)

    if (decision.action === 'done') return { ok: true, status: 'done', message: `Done: ${goal}`, steps: step + 1 }
    if (decision.action === 'stuck') return { ok: false, status: 'stuck', message: `I got partway through "${goal}" and stopped rather than click something I wasn't sure about — ${decision.why || 'the next step wasn\'t clear'}. Take over from here, or tell me the exact next step and I'll continue.`, steps: step + 1 }

    // Redundant-type guard: if we already entered this text (or a fragment of it), it's on screen —
    // don't re-type garbled remainders. If the field already shows it, we're effectively done typing.
    if (decision.action === 'type' && decision.text) {
      const n = norm(decision.text)
      const already = [...typed].some(t => t.includes(n) || n.includes(t) || (n.length > 4 && t.endsWith(n)))
      const onScreen = elements.some(e => e.field && norm(e.label).includes(n) && n.length > 3)
      if (already || onScreen) {
        history.push('(text already entered — skipping re-type)')
        log('text already present — not re-typing')
        continue
      }
    }

    // Loop guard: same action 3× in a row → bail.
    const sig = JSON.stringify(decision)
    sigCount[sig] = (sigCount[sig] || 0) + 1
    if (sigCount[sig] >= 3) return { ok: false, status: 'stuck', message: `I kept repeating the same action on "${goal}" without progress. Taking a break — tell me what to do differently.`, steps: step + 1 }

    // Act.
    try {
      if (decision.action === 'open') {
        const opened = await launchApp(decision.app)
        history.push(`opened ${decision.app}`); log(`opened ${opened || decision.app}`)
        await sleep(1300)
      } else if (decision.action === 'key') {
        await mac.key(decision.combo); history.push(`key ${decision.combo}`)
      } else if (decision.action === 'scroll') {
        await mac.scroll(decision.dx || 0, decision.dy || -300); history.push('scrolled')
      } else if (decision._vision && decision.action === 'click' && decision._el) {
        // vision picked a listed element by number → use its precise AX coordinates
        await mac.click(decision._el.x, decision._el.y); history.push(`clicked "${decision._el.label}" (saw it)`)
      } else if (decision._vision && decision.action === 'click') {
        await mac.click(decision.x, decision.y); history.push(`clicked ${decision.x},${decision.y} (saw it)`)
      } else if (decision._vision && decision.action === 'type' && decision._el) {
        if (SENSITIVE.test(decision._el.label) || SENSITIVE.test(decision.text || '')) { const r = await fillSensitive(decision._el, decision.text, goal); history.push(r.filled ? '(filled sensitive)' : '(declined)'); if (!r.filled) return { ok: false, status: 'awaiting_you', message: `Paused at a sensitive field — approve (say "approve") or fill it yourself, then say continue.`, steps: step + 1 }; continue }
        await mac.click(decision._el.x, decision._el.y); await sleep(120); await mac.type(decision.text); typed.add(norm(decision.text)); history.push(`typed "${String(decision.text).slice(0, 20)}" in ${decision._el.label}`)
      } else if (decision._vision && decision.action === 'type') {
        if (SENSITIVE.test(decision.text || '')) { history.push('(sensitive — asked permission)'); continue }
        await mac.type(decision.text); typed.add(norm(decision.text)); history.push(`typed "${String(decision.text).slice(0, 20)}"`)
      } else {
        const el = elements[decision.i]
        if (!el) { history.push('(bad index)'); continue }
        if (decision.action === 'type') {
          if (SENSITIVE.test(el.label) || SENSITIVE.test(decision.text || '')) {
            log('sensitive field — asking your permission (push + chat)')
            const r = await fillSensitive(el, decision.text, goal)
            history.push(r.filled ? '(filled sensitive field with your OK)' : '(sensitive field — you declined or no value)')
            if (!r.filled) return { ok: false, status: 'awaiting_you', message: `"${goal}" is paused at a ${el.label.slice(0, 24)} field — approve it (push or say "approve") or fill that one field yourself, then say continue.`, steps: step + 1 }
            typed.add(norm(decision.text || ''))
            await sleep(400); lastFingerprint = ''; continue
          }
          await mac.click(el.x, el.y); await sleep(120); await mac.type(decision.text)
          typed.add(norm(decision.text))
          history.push(`typed "${String(decision.text).slice(0, 20)}" in ${el.label}`)
        } else { // click
          await mac.click(el.x, el.y); history.push(`clicked "${el.label}"`)
        }
      }
    } catch (e) { log(`act failed: ${e.message}`); history.push('(action failed)') }
    // Adaptive settle: opens/navigation need longer; a plain click/type settles fast.
    await sleep(decision.action === 'key' && /return|enter/i.test(decision.combo || '') ? 700 : 400)
    // Reliability: did anything change? If the screen fingerprint is identical after acting, the
    // click likely missed → count it as no-progress (2 in a row forces a vision look next step, so
    // we stop guessing from labels and actually SEE the UI).
    const fp = `${app}|${elements.length}`
    if (fp === lastFingerprint && (decision.action === 'click' || decision.action === 'scroll')) {
      noProgress++; history.push('(no visible change — try differently)')
    } else { noProgress = 0 }
    lastFingerprint = fp
  }
  return { ok: false, status: 'incomplete', message: `Ran ${maxSteps} steps on "${goal}" without a clear finish. Window's where I left it — want me to keep going or take over?`, steps: maxSteps }
}

async function runEnum() {
  const { execFile } = await import('child_process')
  const { promisify } = await import('util')
  const { join } = await import('path')
  const BIN = join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')
  try {
    const { stdout } = await promisify(execFile)(BIN, ['enumerate'], { timeout: 15000 })
    return JSON.parse(stdout.trim().split('\n').pop())
  } catch { return { ok: false, elements: [] } }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
// Loose app-name match (Playwright/Chrome variants, "Google Chrome" vs "Chrome").
function sameApp(a, b) {
  const n = (s) => String(s || '').toLowerCase().replace(/google |the /g, '').trim()
  const x = n(a), y = n(b)
  return x === y || x.includes(y) || y.includes(x)
}
function sensitive(goal, step) {
  return { ok: false, status: 'sensitive', message: `"${goal}" needs a password/OTP/card field I won't fill for safety — take that one field over, then tell me to continue.`, steps: step + 1 }
}
