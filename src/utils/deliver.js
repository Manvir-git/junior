/**
 * deliver(text, opts) — single entry point for all proactive message routing.
 *
 * Always sends to the dashboard app (notification panel).
 * Additionally routes to phone/TTS based on context.
 */

import fs from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const DASHBOARD_URL = process.env.DASHBOARD_URL || `http://localhost:${process.env.DASHBOARD_PORT || 3848}`

// Daily wellbeing-message counter — enforces the "at most twice a day" health cap at the deliver()
// chokepoint, so it holds across every pipeline and every process restart (file-backed, date-keyed).
const WB_FILE = join(homedir(), '.junior', 'wellbeing_count.json')
function wellbeingCountToday() {
  const today = new Date().toISOString().slice(0, 10)
  try { const j = JSON.parse(fs.readFileSync(WB_FILE, 'utf8')); return j.date === today ? (j.count || 0) : 0 } catch { return 0 }
}
function bumpWellbeingToday() {
  const today = new Date().toISOString().slice(0, 10)
  try { fs.writeFileSync(WB_FILE, JSON.stringify({ date: today, count: wellbeingCountToday() + 1 })) } catch {}
}

// Outcome ledger — the sensor for src/health/behaviorMonitor.js. Liveness checks (process up,
// file fresh) can't see "ran fine but said nothing for a day" or "said the same thing daily";
// recording every deliver() verdict (sent, or held + which gate ate it) makes those failure
// modes measurable, so the self-healer can detect BEHAVIOR bugs, not just dead processes.
const OUTCOMES_FILE = join(homedir(), '.junior', 'delivery_outcomes.jsonl')
function logOutcome(outcome, topic, text, reason = null) {
  try {
    fs.appendFileSync(OUTCOMES_FILE, JSON.stringify({ ts: new Date().toISOString(), outcome, topic, reason, text: String(text).slice(0, 120) }) + '\n')
    // Occasional trim so the ledger never grows unbounded (~1MB → keep the recent tail).
    if (Math.random() < 0.02 && fs.statSync(OUTCOMES_FILE).size > 1024 * 1024) {
      const tail = fs.readFileSync(OUTCOMES_FILE, 'utf8').trim().split('\n').slice(-3000)
      fs.writeFileSync(OUTCOMES_FILE, tail.join('\n') + '\n')
    }
  } catch {}
}

async function notifyApp(text, topic, title) {
  try {
    await fetch(`${DASHBOARD_URL}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, topic, title }),
      signal: AbortSignal.timeout(2000),
    })
  } catch {}  // dashboard may not be running — silent
}

export async function deliver(text, { topic = 'general', title = 'Junior', transactional = false, blocks = null, card = null, category = null, provenance = null } = {}) {
  const clean = text.replace(/[*_`#~]/g, '').trim()
  if (!clean) return 'empty'

  // Test hook: in-process harnesses set JUNIOR_SILENT_DELIVER=1 so verifying pilot flows doesn't
  // speak via TTS, push to the phone, or import the live API server. No effect in production.
  if (process.env.JUNIOR_SILENT_DELIVER) { console.log(`[deliver:test] ${clean.slice(0, 90)}`); return 'test-silent' }

  // Transactional messages are ones the user is ACTIVELY waiting on (a login/OTP ask, an order or
  // web-task result). They must NEVER be judged by the proactive value-bar or dropped as a
  // "duplicate" — that's exactly why the ZEE5 login ask never reached the app. Detect by topic
  // prefix OR an explicit flag.
  // TRUE transactional = the user is actively waiting (login/OTP, order, task result, reminder):
  // bypasses everything. VALIDATED LANES (world brief / week trends / jobs / news digests) are
  // pre-validated content Manvir asked for — they bypass the VALUE BAR only, but still go through
  // dedup+fatigue: "pre-validated" was never a license to repeat yesterday's story ("job market
  // update" starts with jobs → skipped dedup entirely → same news every day).
  const TRANSACTIONAL = /^(network|battery|action|task|web|login|otp|credential|setup|order|reminder|email|calendar|music|media|wifi|bluetooth|system)/i
  // Family care (birthday/health check-ins, baby milestones, meeting notes the user recorded) is
  // user-directed, high-value-by-definition content — it must bypass the proactive value bar (which
  // scored topic:'family' at 0 and silently dropped Bebe Ji health nudges), while STILL going
  // through dedup + theme-fatigue below so the same nudge never repeats.
  const VALIDATED_LANE = /^(morning|world|week trends|jobs?|news|weather|hydration|ambient|family|care|meeting)/i
  const isTxn = transactional || TRANSACTIONAL.test(topic)
  const isValidatedLane = !isTxn && VALIDATED_LANE.test(topic)

  // Machine-gun guard: even transactional messages must not repeat VERBATIM within 10 minutes.
  // Asking for the same login twice is legitimate — but the identical byte-for-byte alert seconds
  // apart is always a bug upstream (a crash-looping process boot-firing), never a real ask. This
  // is the floor that holds no matter which pipeline breaks next.
  if (isTxn) {
    try {
      const guardFile = join(homedir(), '.junior', 'txn_recent.json')
      let g = {}
      try { g = JSON.parse(fs.readFileSync(guardFile, 'utf8')) } catch {}
      const now = Date.now()
      for (const k of Object.keys(g)) if (now - g[k] > 10 * 60 * 1000) delete g[k]
      const key = clean.toLowerCase().slice(0, 160)
      if (g[key]) { console.log(`[deliver] txn exact-repeat within 10min suppressed: "${clean.slice(0, 50)}…"`); logOutcome('held', topic, clean, 'txn-exact-repeat'); return 'txn-repeat' }
      g[key] = now
      fs.writeFileSync(guardFile, JSON.stringify(g))
    } catch {}
  }

  // Single dedup chokepoint (proactive only): Junior's two proactive systems double-spoke. Drop
  // anything semantically equal to what was said in the last 72h (same-day rewordings AND the
  // next-morning re-run of yesterday's story), then apply the fatigue gate: one nudge per
  // subject (person/story) per day, and per-category daily caps so a single theme can't own the
  // day whatever topic label the LLM invented. Transactional asks skip all of it — asking for
  // the same login twice is legitimate, not a nag.

  // DOUBLE-SPEAK GUARD (Manvir: "Junior speaks 2 times"): if this exact text was JUST returned as the
  // current /command's own reply, the phone already spoke it — pushing it through deliver() too speaks it
  // twice (logs it as both 'proactive' and 'assistant'). Suppress. Runs even for transactional deliveries
  // (the shop/product/image handlers deliver their result AND it echoes as the command reply). Narrow
  // window + exact match, so a genuinely-repeated later proactive message still goes through.
  try {
    const lc = global._lastCommandReply
    if (lc && lc.text && lc.text === clean && (Date.now() - lc.at) < 12000) {
      console.log(`[deliver] suppressed double (already the command reply): "${clean.slice(0, 50)}…"`)
      return 'double-command-reply'
    }
    // Record what we're about to speak so the /command reply path can BLANK an identical reply (the other
    // timing: a handler deliver()s DURING processing, then returns the same text → the phone would speak it
    // again). server.js checks global._lastDelivered before returning the reply.
    global._lastDelivered = { text: clean, at: Date.now() }
  } catch {}

  if (!isTxn) {
    try {
      const { isDuplicateDelivery, deliveryFatigue, alreadyToldInChat, recordDelivery } = await import('../recommendations/proactiveDedup.js')
      if (await isDuplicateDelivery(clean)) { console.log(`[deliver] suppressed duplicate: "${clean.slice(0, 50)}…"`); logOutcome('held', topic, clean, 'duplicate'); return 'duplicate' }
      const fatigued = deliveryFatigue(topic, clean)
      if (fatigued) { console.log(`[deliver] fatigue gate: ${fatigued} — "${clean.slice(0, 50)}…"`); logOutcome('held', topic, clean, `fatigue: ${fatigued}`); return 'fatigued' }
      // He just discussed this in chat → proactively repeating it minutes later is noise.
      const chatHit = alreadyToldInChat(clean)
      if (chatHit) { console.log(`[deliver] held — ${chatHit}: "${clean.slice(0, 50)}…"`); logOutcome('held', topic, clean, 'said-in-chat'); return 'said-in-chat' }
      await recordDelivery(clean, topic)
    } catch {}
  }

  // UNBYPASSABLE PROACTIVE GATE. deliver() is the one chokepoint EVERY pipeline flows through
  // (reasoner, recommendations/delivery.js, synthesizer, hooks). Enforcing the value bar HERE means no
  // pipeline can push a valueless nag, no matter who wrote it — this is what the per-reasoner gates
  // kept leaking around. Transactional alerts the user actually asked for (network switched, battery,
  // order/task status, reminders, setup) bypass — only proactive/recommendation chatter is judged.
  // world brief / week trends / jobs are DETERMINISTIC, pre-validated lanes Manvir explicitly
  // asked for — the value bar was built to kill freeform nags, but news summaries carry no
  // ₹/action tokens so it misread validated world news as "bare observation" and silently ate
  // it (the "I only ever hear job news" bug — jobs' digest topic happened to start with a
  // whitelisted word while world briefs didn't).
  if (!isTxn && !isValidatedLane) {
    try {
      const { passesValueBar, themeOf } = await import('../recommendations/proactiveScore.js')
      // 1) Value bar — no bare observations / "take a break" nags, from ANY source.
      if (!passesValueBar(clean)) { console.log(`[deliver] value-bar dropped: "${clean.slice(0, 55)}…"`); logOutcome('held', topic, clean, 'value-bar'); return 'low-value' }
      // 2) Wellbeing: Manvir is DONE with HRV/recovery nagging — especially the catastrophizing kind
      //    ("hard stop", "sabotaging", "recovery debt", "system overload", "pushing through"), even when
      //    it's wrapped around an owed-reply offer. Those are DROPPED outright. A rare, genuinely gentle
      //    health note (no catastrophizing) is allowed at most ONCE a day. This is enforced at the one
      //    chokepoint so no pipeline or gemma rewording can get a nag through.
      if (themeOf(clean) === 'wellbeing') {
        try { const { getControl } = await import('../config/controls.js'); if (!getControl('proactive.wellbeing')) { console.log('[deliver] wellbeing OFF by control — dropped'); logOutcome('held', topic, clean, 'wellbeing-off'); return 'wellbeing-off' } } catch {}
        const CATASTROPHIZE = /\b(hard stop|sabotag|recovery debt|system overload|pushing through|burn ?out|running on|fumes|screaming|critical|dangerous|serious setback|hrv (is |this )?low|low hrv|reserves|shut ?down|crash)\b/i
        if (CATASTROPHIZE.test(clean)) { console.log(`[deliver] wellbeing nag DROPPED (catastrophizing HRV/recovery): "${clean.slice(0, 55)}…"`); logOutcome('held', topic, clean, 'wellbeing-nag'); return 'wellbeing-nag' }
        if (wellbeingCountToday() >= 1) { console.log(`[deliver] wellbeing cap — already surfaced once today, dropping`); logOutcome('held', topic, clean, 'wellbeing-capped'); return 'wellbeing-capped' }
        bumpWellbeingToday()
      }
    } catch {}
  }

  // COMPREHENSION GATE (Manvir: "Junior doesn't understand things, he just does them"). Every gate
  // above is MECHANICAL — dedup/fatigue/value-bar ask "have I said this / is this shaped like a nag",
  // none ask whether saying THIS, right now, is thoughtful given what Manvir is actually doing. One
  // gemma judgment does: fed the recent conversation, it HOLDS only a confident "he already knows this
  // / it's his own work echoed back" — the Fable-5 incident class (Junior speaking my own AI research
  // back at me). Freeform proactive only (txn asks + validated lanes he subscribed to skip it), and
  // only after the cheap gates already passed, so it runs on the minority. Fail-safe: errors pass.
  if (!isTxn && !isValidatedLane) {
    try {
      const { comprehensionCheck } = await import('../recommendations/comprehensionGate.js')
      const c = await comprehensionCheck(clean, { topic, provenance })
      if (c.suppress) { console.log(`[deliver] comprehension HOLD (${c.reason}): "${clean.slice(0, 55)}…"`); logOutcome('held', topic, clean, `comprehension: ${c.reason}`); return 'held-comprehension' }
    } catch {}
  }

  // (AUDIT FIX: the outcome is logged at the END of this function with the route that ACTUALLY
  // landed — logging "sent" here, before any channel was tried, marked lost messages as sent.)

  // Record to the app chat feed → shows in the feed AND syncChatContext() injects it into the
  // conversation as a "[Junior said proactively]" turn, so follow-ups have context. Previously only
  // proactiveEngine wrote this; the reasoner's messages (via deliver) were invisible to feed+convo.
  const blk = blocks ? (Array.isArray(blocks) ? blocks : [blocks]) : null   // accept a single block or an array
  // Carry a structured card + category through so proactive world/news/etc. render as a CARD, not a
  // plain text bubble (Manvir: "world info is still given in text — why"). The phone already decodes
  // card+category on a proactive message, so no app change is needed to render it.
  try {
    const { appendMessage } = await import('../dashboard/chatStore.js')
    appendMessage('proactive', clean, { topic, ...(blk?.length ? { blocks: blk } : {}), ...(card ? { card } : {}), ...(category ? { category } : {}) })
  } catch {}

  // THE SYSTEMIC FIX (Manvir: "maybe user ignores it for some time and it vanishes in the chat"):
  // any message carrying a QUESTION block is a DECISION — chat is just where it's mentioned. The
  // decision itself is recorded in the persistent pending-decisions store that the app's top-right
  // badge + Decisions Center read; it stays there until answered, no matter how far chat scrolls.
  try {
    const q = (blk || []).find(b => b && b.type === 'question' && Array.isArray(b.options))
    if (q) {
      const { recordDecision } = await import('./decisions.js')
      recordDecision({ question: q.question || clean, text: clean, topic, title: title || 'Junior', options: q.options })
    }
  } catch {}

  // Continuous memory: if this proactive nudge OFFERED to do something ("want me to pull that
  // together?"), record it as an open loop so a later "yes do that" binds to a real action instead
  // of the model fabricating a hollow "on it, in a bit". This was the core conversation bug.
  try {
    const { loadWC, saveWC, detectOffer, recordOffer, recordStatement } = await import('../agent/workingContext.js')
    const wc = loadWC()
    // CONSCIOUSNESS: record what Junior just said proactively, so a follow-up "fix it / do it / yes"
    // next turn binds to it (the "fix it → idk what you mean" failure).
    recordStatement(wc, clean, { kind: 'proactive' })
    const offer = detectOffer(clean)
    if (offer) recordOffer(wc, { text: clean, action: offer.action, topic: offer.topic || topic, source: 'proactive' })
    saveWC(wc)
  } catch {}

  // Record what Junior is about to say so the wake gate can drop the phone hearing its own voice
  // (the proactive feedback loop). Covers both the phone-TTS and Mac-TTS branches below.
  try { const { recordSpoken } = await import('../voice/echoGuard.js'); recordSpoken(clean) } catch {}

  // Junior just spoke proactively → open the follow-up window so a reply to this message isn't
  // gated as ambient. This is what makes a proactive nudge become a real two-way conversation.
  try { const { markJuniorSpoke } = await import('../voice/conversationWindow.js'); markJuniorSpoke({ proactive: true }) } catch {}

  // Always: push to dashboard notification panel
  await notifyApp(clean, topic, title)

  // Route to the device Manvir is actually ON. Phone foreground (app open) → talk in-app; at the
  // Mac (recent input) → speak here; away/locked → APNs push to the lock screen.
  // ONLY the api process may touch server.js: importing it anywhere else BOOTS the whole API at
  // module load — and its security gate process.exit(1)s when JWT secrets aren't in that process's
  // env. That killed junior-events mid-delivery, its cooldown never persisted, and pm2's restart
  // loop re-fired the same battery alert every ~25s (82 messages). try/catch can't catch exit().
  let phoneForeground = false, sendToPhone = null
  if (process.env.name === 'junior-api') {
    try { const m = await import('../api/server.js'); phoneForeground = m.isPhoneConnected?.() || false; sendToPhone = m.sendToPhone } catch {}
  }

  let target = 'phone-push'
  try {
    const { activeDevice } = await import('../observer/presence.js')
    const pref = readPref()
    target = activeDevice({ phoneForeground, preferDevice: pref })
  } catch {}

  // Phone app OPEN → the live in-app message IS the notification. BUT sendToPhone now returns false when
  // every SSE client was a zombie (socket died, presence still said "live") — the recurring "didn't get
  // the notification" bug. So we only short-circuit when the live send TRULY landed AND the message isn't
  // transactional; otherwise we fall through to the unconditional lock-screen push so nothing is dropped.
  if (target === 'phone-live' && sendToPhone) {
    const liveOk = sendToPhone('speak', { text })
    // AUDIT FIX: was `!transactional` (the raw flag) — topic-prefix transactional messages
    // (isTxn) skipped the lock-screen push and could die on a zombie socket.
    if (liveOk && !isTxn) { logOutcome('sent', topic, clean, 'phone-live'); return 'app+phone' }
    // dead socket, or an important message → keep going and ALSO push to the lock screen below
  }

  // ALWAYS push to the phone's lock screen. The old code sent EITHER a Mac speak OR a phone push
  // by "which device is he on" — but the phone can't self-report presence (daemon undeployed), so
  // it fell back to "Mac touched in the last 2 min → Mac", and any time Manvir was near his Mac his
  // phone got NOTHING (the recurring "not getting notifications" bug, root-caused 2026-07-05). A
  // missed phone notification is worse than a redundant one, so the push is now unconditional; a
  // Mac speak is ADDED on top only when he's clearly at the Mac with voice on.
  let pushed = false
  try {
    const { sendApnsPush, isApnsConfigured } = await import('../tools/apnsPush.js')
    // `wake` asks the phone to SPEAK this in the background (brief per-message wake, no 24/7 session).
    // Only for genuine spoken content — not silent/system pushes — so power stays low. The phone still
    // shows+sounds the notification either way; wake just lets it read the words aloud when TTS is on.
    if (isApnsConfigured()) { const r = await sendApnsPush({ title, body: clean, wake: true }); pushed = !!r.ok }
  } catch {}

  // AWAY GUARD: never TTS into an empty room. If Manvir is OUT, the Mac speaking aloud reaches no one —
  // and the APNs push above already went to his pocket, so nothing is dropped, it just doesn't announce
  // itself to an empty desk. Only for proactive/non-transactional: a txn alert he's waiting on still speaks.
  let userAway = false
  if (!isTxn) {
    try { const { userLocationContext } = await import('../state/deviceProfiles.js'); userAway = userLocationContext() === 'away' } catch {}
  }
  if (target === 'mac' && !userAway) {
    try {
      const { getState } = await import('../state/currentState.js')
      if (getState().roomState?.speakViaVoice) {
        const { speak } = await import('../tools/tts.js')
        speak(text).catch(() => {})   // fire-and-forget, lock prevents doubles
        logOutcome(isTxn ? 'sent-txn' : 'sent', topic, clean, pushed ? 'mac+push' : 'mac')
        return pushed ? 'app+mac+push' : 'app+mac'
      }
    } catch {}
  }

  if (pushed) { logOutcome(isTxn ? 'sent-txn' : 'sent', topic, clean, 'push'); return 'app+push' }
  // Push failed AND not speaking on Mac → if the phone is live at least, use it.
  if (sendToPhone && phoneForeground) {
    sendToPhone('speak', { text })
    logOutcome(isTxn ? 'sent-txn' : 'sent', topic, clean, 'phone-late')
    return 'app+phone'
  }
  // AUDIT FIX: EVERY channel failed (no push, no Mac voice, no live phone). Previously this
  // returned 'app' — the message existed only in the feed and the outcome ledger lied "sent".
  // Now: durable retry queue, drained when the phone reconnects (server SSE register) or by
  // the scheduler; the outcome records the truth.
  try {
    const fs2 = await import('fs')
    const os2 = await import('os')
    fs2.appendFileSync(`${os2.homedir()}/.junior/pending_delivery.jsonl`,
      JSON.stringify({ ts: new Date().toISOString(), text: clean, topic, title }) + '\n')
    console.warn(`[deliver] NO channel landed — queued for retry: "${clean.slice(0, 50)}"`)
  } catch {}
  logOutcome('undelivered', topic, clean, 'queued')
  return 'queued'
}

// Which device wins when BOTH Mac and phone are active. Default 'phone'. Override in
// ~/.junior/observer_config.json { "preferDevice": "mac" | "phone" }.
function readPref() {
  try {
    const cfg = JSON.parse(fs.readFileSync(join(homedir(), '.junior', 'observer_config.json'), 'utf8'))
    return cfg.preferDevice === 'mac' ? 'mac' : 'phone'
  } catch { return 'phone' }
}
