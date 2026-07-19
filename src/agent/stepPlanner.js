// stepPlanner.js — decompose a multi-step task into concrete PRIMITIVE steps, then execute each.
//
// A 4B model won't reliably free-hand a 3-tool chain (it drifts, skips steps, or fabricates "done").
// So we SEPARATE planning from doing: one focused call turns the task into an ordered list of
// primitive calls (writeFile / runShellCommand / openURL / takeScreenshot / …), and we run them
// deterministically. This is "think in steps, use primitives" — the resourceful path, not one magic
// tool. runShellCommand is the universal escape hatch, so almost anything is expressible.

import fs from 'fs'
import { homedir } from 'os'
import { callLLM } from './callLLM.js'
import { executeTool } from '../tools/executeTool.js'
import { MODELS } from '../constants.js'
import { registerMedia, imagePathFromToolResult } from '../tools/mediaRegistry.js'

const HOME = homedir()

// The primitive palette the planner may use. Kept small + general on purpose.
const PRIMITIVES = `
writeFile{path, content}          - create/overwrite a file (any text: html, code, data). ~ = home.
readFile{path}                    - read a file's contents.
runShellCommand{command}          - a full macOS terminal. Do ANYTHING not covered by another primitive: run python/node/bash, curl, convert files, osascript/AppleScript, install, image/pdf work.
openURL{url}                      - open a web link OR a local file path (an html you just wrote) in the browser.
openApp{name}                     - open a Mac app.
takeScreenshot{}                  - capture the FULL screen; the image is shown to the user automatically.
captureTarget{app}                - screenshot ONE app's window only (e.g. app:"Safari") — selective, not the whole screen.
recordScreen{seconds, app}        - record the screen (or one app's window) for N seconds (max 60) → video.
findFile{description}             - find the user's files by natural description ("most recent pdf", "my resume", "screenshots").
webSearch{query}                  - search the web for live info.
sendWhatsAppMessage{contactName, message} - send a WhatsApp text. contactName "me" = the user themselves.
sendWhatsAppImage{contactName, filePath, caption} - send an IMAGE/file on WhatsApp (a screenshot, a photo found on disk).
playMusic{query}                  - play music.
`

function safeSteps(text) {
  if (!text) return null
  const m = text.match(/\[\s*\{[\s\S]*\}\s*\]/)
  if (m) {
    try { return JSON.parse(m[0]) } catch {
      try { return JSON.parse(m[0].replace(/,\s*\]/g, ']').replace(/,\s*\}/g, '}')) } catch { /* fall through */ }
    }
  }
  // FALLBACK: gemma sometimes answers in its textual tool-call shape — `runShellCommand{command:"echo x | wc -w"}`
  // — instead of a JSON array. Parse that form too, so the plan executes instead of LEAKING as reply text.
  // both textual shapes gemma emits: tool{key:"v"} AND tool(key="v")
  const calls = [...text.matchAll(/\b([a-zA-Z]\w+)\s*\{([^{}]*)\}/g),
                 ...[...text.matchAll(/\b([a-zA-Z]\w+)\s*\(([^()]*=[^()]*)\)/g)].map(m => [m[0], m[1], m[2].replace(/(\w+)\s*=\s*/g, '$1: ')])]
  if (!calls.length) return null
  const steps = []
  for (const [, tool, body] of calls) {
    let args = {}
    try { args = JSON.parse(`{${body}}`) } catch {
      // loose key:value pairs — quote unquoted keys AND unquoted values (gemma emits
      // `{description: most recent pdf ,fileType: pdf }`), tolerate single quotes
      try { args = JSON.parse(`{${body}}`
        .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')
        .replace(/'/g, '"')
        .replace(/:\s*([^",{}[\]][^,}]*?)\s*([,}])/g, ':"$1"$2')) } catch {
        const kv = body.match(/^\s*["']?(\w+)["']?\s*:\s*["']?([\s\S]*?)["']?\s*$/)
        if (kv) args[kv[1]] = kv[2]
      }
    }
    steps.push({ tool, args })
  }
  return steps.length ? steps : null
}

/** Plan → returns an ordered [{tool, args, why}] or null if it isn't really a tool task. */
export async function planSteps(message) {
  const sys = `You are Junior's planner. Turn the user's task into an ORDERED list of concrete steps using ONLY these primitives:
${PRIMITIVES}
Rules:
- Output JSON ONLY: an array of {"tool","args"} objects. No prose.
- If the task says to CREATE / MAKE / WRITE a file (with any content), the FIRST step MUST be writeFile with a real path and the real content — never skip it.
- To "open/run/execute" a file you just wrote → openURL with that same path. To "screenshot / show me" → takeScreenshot (last).
- Be resourceful: anything without a dedicated primitive → runShellCommand. NEVER omit a step or give up.
- Real args only (real paths, real content, real commands) — no placeholders.
- INSIDE code/scripts (python, node), a bare ~ is NOT expanded by the language — use an absolute path like ${HOME}/... or the language's own home lookup (python os.path.expanduser, node os.homedir()). writeFile/openURL args MAY use ~ (Junior expands those), but code the script runs must not rely on it.
- This is macOS. Use portable shell: in-place edit is sed -i '' 's/a/b/' file (the '' is required on mac); prefer python/node for anything fiddly.
- To APPEND to an existing file, use runShellCommand with >> (e.g. printf 'line two\\n' >> ~/f.txt) — a SECOND writeFile OVERWRITES and loses the first content.
- Paths are macOS: use ~ or /Users/... — NEVER /home/... or /root/... (those are Linux and do not exist here).
- To read a file's contents back to the user, use readFile — not "show"/"open".
- Just a question with no actions → output [].

EXAMPLES:
Task: "make an html file that says hello, open it in the browser, screenshot it"
[{"tool":"writeFile","args":{"path":"~/junior_tasks/hello.html","content":"<!doctype html><html><body><h1>hello</h1></body></html>"}},{"tool":"openURL","args":{"url":"~/junior_tasks/hello.html"}},{"tool":"takeScreenshot","args":{}}]

Task: "convert notes.md in my documents to a pdf"
[{"tool":"runShellCommand","args":{"command":"cd ~/Documents && /usr/bin/textutil -convert html notes.md -output notes.html 2>/dev/null; echo done"}}]

Task: "make a folder called ~/junior_test/reports"
[{"tool":"runShellCommand","args":{"command":"mkdir -p ~/junior_test/reports && echo created"}}]

Task: "give me a random uuid"
[{"tool":"runShellCommand","args":{"command":"uuidgen"}}]

Task: "generate a strong random password"
[{"tool":"runShellCommand","args":{"command":"openssl rand -base64 18"}}]

Task: "what's in my downloads folder"
[{"tool":"runShellCommand","args":{"command":"ls -lht ~/Downloads | head -40"}}]

Task: "roll two dice"
[{"tool":"runShellCommand","args":{"command":"echo \\"$((RANDOM%6+1)) $((RANDOM%6+1))\\""}}]

Task: "search youtube for lofi hip hop and send me the link on whatsapp"
[{"tool":"runShellCommand","args":{"command":"curl -s -A 'Mozilla/5.0' 'https://www.youtube.com/results?search_query=lofi+hip+hop' | grep -oE '\\"videoId\\":\\"[a-zA-Z0-9_-]{11}\\"' | head -1 | sed -E 's#.*:\\"([^\\"]+)\\"#https://www.youtube.com/watch?v=\\\\1#'"}},{"tool":"sendWhatsAppMessage","args":{"contactName":"me","message":"the link"}}]

Task: "take a screenshot and whatsapp it to me"
[{"tool":"takeScreenshot","args":{}},{"tool":"sendWhatsAppImage","args":{"contactName":"me","filePath":"the screenshot"}}]

Task: "send me a screenshot of just the Safari window"
[{"tool":"captureTarget","args":{"app":"Safari"}}]

RULE: screenshots/recordings/files reach the user IN THE JUNIOR CHAT automatically — that is the DEFAULT. Only use sendWhatsAppMessage/sendWhatsAppImage when the task EXPLICITLY says WhatsApp (or iMessage → sendIMessage).

Task: "record the screen for 10 seconds and show me"
[{"tool":"recordScreen","args":{"seconds":10}}]

Task: "how big is my Documents folder"
[{"tool":"runShellCommand","args":{"command":"du -sh ~/Documents"}}]

Note: for a "send me the link/result/screenshot" step after another step, put the placeholder "the link" / "the result" / "the screenshot" as the message or filePath — the real output of the previous step is substituted in automatically.

Task: "ping google once and tell me the time it took"
[{"tool":"runShellCommand","args":{"command":"ping -c 1 google.com | tail -2"}}]

Task: "what shell am I using"
[{"tool":"runShellCommand","args":{"command":"echo $SHELL"}}]

Task: "flip a coin"
[{"tool":"runShellCommand","args":{"command":"if [ $((RANDOM % 2)) -eq 0 ]; then echo heads; else echo tails; fi"}}]

Task: "create a note with today's date and my battery percentage, then read it back"
[{"tool":"runShellCommand","args":{"command":"printf 'Date: %s\\nBattery: %s\\n' \\"$(date +%F)\\" \\"$(pmset -g batt | grep -oE '[0-9]+%' | head -1)\\" > ~/junior_tasks/status_note.txt && cat ~/junior_tasks/status_note.txt"}}]

Task: "list the 3 biggest files in my downloads"
[{"tool":"runShellCommand","args":{"command":"du -a ~/Downloads 2>/dev/null | sort -rn | head -4 | tail -3 | awk '{print $2}'"}}]

RULE: NEVER write placeholder text like [DATE] or [VALUE] into a file — get REAL values with shell $(...) substitution in ONE runShellCommand.

Task: "put my wifi name on the clipboard"
[{"tool":"runShellCommand","args":{"command":"networksetup -getairportnetwork en0 | cut -d: -f2 | xargs | tr -d '\\n' | pbcopy && pbpaste"}}]

Task: "what's the weather"
[]`
  // 100% LOCAL — few-shot makes gemma plan the RIGHT tools; a validation+repair pass fixes its ONE
  // weakness (dropping a step at random). No cloud, ever.
  const r = await callLLM(
    [{ role: 'system', content: sys }, { role: 'user', content: `Task: "${message}"` }],
    null, MODELS.GEMMA, 0, null, { think: false }
  )
  let parsed = safeSteps(r.content)
  // Total parse failure on a CLAIMED task must not silently fall through (the normal loop then answers
  // from stale chat history — "make a webpage" got a shopping-list reply). ONE stern JSON-only retry.
  if (!Array.isArray(parsed)) {
    const r1 = await callLLM(
      [{ role: 'system', content: sys },
       { role: 'user', content: `Task: "${message}"\n\nYour last answer was not valid JSON. Output ONLY the JSON array of steps — no prose, no tool-call syntax.` }],
      null, MODELS.GEMMA, 0, null, { think: false }
    )
    parsed = safeSteps(r1.content)
  }
  let steps = validateAndRepair(parsed, message)
  // Repair asked for a re-plan (a create-file task with no writeFile). One retry, forcing it.
  if (steps && steps._needsWrite) {
    const r2 = await callLLM(
      [{ role: 'system', content: sys },
       { role: 'user', content: `Task: "${message}"\n\nYour plan MUST begin with a writeFile step that includes the FULL real file content the task asks for. Output the corrected JSON.` }],
      null, MODELS.GEMMA, 0, null, { think: false }
    )
    const retried = safeSteps(r2.content)
    steps = (Array.isArray(retried) && retried.some(s => s.tool === 'writeFile')) ? validateAndRepair(retried, message) : steps.steps
  }
  // Fantasy tools in the plan → one forced re-plan restricted to the real palette. If it STILL
  // invents tools, keep only the valid steps (a partial real plan beats executing no-ops).
  if (steps && steps._needsReplan) {
    const r3 = await callLLM(
      [{ role: 'system', content: sys },
       { role: 'user', content: `Task: "${message}"\n\nYour plan used tools that DO NOT EXIST. You may ONLY use: writeFile, readFile, runShellCommand, openURL, openApp, takeScreenshot, findFile, webSearch, sendWhatsAppMessage, sendWhatsAppImage, playMusic. Anything else must be done via runShellCommand. Output the corrected JSON array.` }],
      null, MODELS.GEMMA, 0, null, { think: false }
    )
    const retried = safeSteps(r3.content)
    const valid = Array.isArray(retried) ? retried.filter(s => KNOWN_TOOLS.has(s?.tool)) : []
    steps = valid.length ? validateAndRepair(valid, message)
                         : steps.steps.filter(s => KNOWN_TOOLS.has(s?.tool))
    if (steps && steps._needsReplan) steps = steps.steps.filter(s => KNOWN_TOOLS.has(s?.tool))
  }
  return steps
}

// DYNAMIC HINTS — the task's OWN words imply which primitives its plan must contain. Whatever tool a
// command mentions (in ANY order), the plan must include it; gemma sometimes drops one, so we detect
// each signal and repair the gap deterministically. Add a row here and every plan is checked for it.
const PRIMITIVE_SIGNALS = [
  { tool: 'writeFile',        needsContent: true,
    re: /\b(create|make|write|generate|build|save)\b.{0,30}\b(file|script|html|page|document|note|code|program|py(thon)?|txt|json|csv|md|sh)\b/ },
  // openURL = specifically OPEN in a BROWSER (not "run"/"show" — those are shell / auto-delivered).
  { tool: 'openURL',          afterWrite: true,
    re: /\b(open|launch|view)\b.{0,22}\b(it|file|html|page|link|url|browser|chrome|safari|firefox)\b|\bin (the )?(browser|chrome|safari|firefox)\b/ },
  // "read it back / show me what's in it" → readFile (NOT openURL — that opens a browser).
  { tool: 'readFile',         afterWrite: true,
    re: /\b(read|show me|display|print)\b.{0,20}\b(it|back|the (file|contents?)|what'?s in it)\b|\bwhat'?s (in|inside) (it|the file)\b|\bread it back\b/ },
  // "run/execute" a script or "convert/install/terminal" → shell (the universal escape hatch).
  { tool: 'runShellCommand',  re: /\b(run|execute)\b.{0,22}\b(it|script|command|the (py|python|node|bash|shell)|\.(py|sh|js))\b|\bconvert\b.{0,20}\b(to|into|file)\b|\binstall\b|\bin (the )?terminal\b/ },
  // takeScreenshot — its image is auto-shown in chat, so "show me" needs no extra open step.
  { tool: 'takeScreenshot',   atEnd: true,
    re: /\b(screenshot|screen ?shot|capture (the |a )?(screen|view|page|window)|snap (the )?(screen|it))\b/ },
  // "google" alone is NOT a search signal — "ping google" got a junk webSearch step appended.
  { tool: 'webSearch',        re: /\b(search (the web|online|for)|google (it|for|this|that)|look up|find out|what'?s the (latest|current|price|news))\b/ },
]

// Deterministically pull WHO and WHAT out of a send command — the model kept sending the WHOLE
// command as the message and once swapped the recipient entirely. The user's own words are the
// authority: "text mom that I'll be home" / "whatsapp Karam: update ready" / "message +9198… saying hi".
function parseSendCommand(m) {
  const rx = /^(?:can you |please |hey )?(?:send (?:a |an )?)?(whatsapp|text|imessage|message)(?: message)?\s*(?:to\s+)?([A-Za-z+][\w+ .']{0,24}?)\s*(?:on whatsapp|on imessage)?\s*(?:\bthat\b|\bsaying\b|:|,)\s*(.+)$/i
  let hit = m.match(rx)
  // separator-less casual form: "text mom I'll call her tonight" — verb + ONE word recipient + body.
  // Without this, gemma picked the recipient itself and once swapped mom for Bebe Ji.
  if (!hit) {
    const loose = m.match(/^(?:can you |please |hey )?(text|whatsapp|message)\s+([A-Za-z]+|\+?\d[\d\s-]{8,14}\d)\s+(.{3,})$/i)
    if (loose && !/^(the|a|an|it|this|that|him|her|them|us)$/i.test(loose[2])) hit = loose
  }
  if (!hit) return null
  let recipient = hit[2].trim().replace(/\s+(the|a|an)$/i, '').replace(/\s+(the|a|an)?\s*(message|msg)$/i, '')
  const body = hit[3].trim()
  if (!recipient || !body) return null
  if (/^(me|myself|my ?number)$/i.test(recipient)) recipient = 'me'
  const asPhone = recipient.replace(/[\s-]/g, '')
  return { recipient, phone: /^\+?\d{10,13}$/.test(asPhone) ? asPhone : null, body }
}

const KNOWN_TOOLS = new Set(['writeFile', 'readFile', 'runShellCommand', 'openURL', 'openApp', 'takeScreenshot', 'captureTarget', 'recordScreen', 'findFile', 'webSearch', 'sendWhatsAppMessage', 'sendWhatsAppImage', 'sendIMessage', 'playMusic'])

function validateAndRepair(steps, message) {
  if (!Array.isArray(steps)) return steps
  // DEFAULT DELIVERY = the Junior chat (artifacts auto-attach). A send-step is only legitimate when
  // the user EXPLICITLY named a platform — gemma kept adding sendWhatsAppImage to bare "send it to me".
  {
    const explicit = /\b(whatsapp|i-?message|imessage|sms)\b|\btext\s+[a-z]/i.test(message)
    if (!explicit) {
      const before = steps.length
      steps = steps.filter(st => !/^send(WhatsApp|IMessage)/i.test(st?.tool || ''))
      if (steps.length !== before) console.log('[planner] stripped send-step (no explicit platform — chat is default)')
    }
  }
  // FANTASY TOOLS: gemma invented "find_largest_files"/"nlargest" and the plan executed them as
  // Unknown-tool no-ops while still saying "Done". Any step not in the palette → force a re-plan
  // (same one-shot mechanism as _needsWrite); the re-plan prompt reminds it of the ONLY tools.
  if (steps.some(s => s && s.tool && !KNOWN_TOOLS.has(s.tool))) {
    const bad = steps.filter(s => !KNOWN_TOOLS.has(s.tool)).map(s => s.tool).join(', ')
    console.log(`[planner] fantasy tools in plan (${bad}) → forcing re-plan`)
    return { _needsReplan: true, steps }
  }
  const m = message.toLowerCase()
  // SEND EXTRACTION OVERRIDE — recipient + body come from the USER's command, verbatim.
  const send = parseSendCommand(message)
  if (send) {
    for (const s of steps) {
      if (/^sendWhatsApp(Message|Image)$|^sendIMessage$/.test(s.tool || '')) {
        s.args = { ...s.args }
        if (send.phone) { s.args.phone = send.phone; delete s.args.contactName }
        else s.args.contactName = send.recipient
        if (s.tool !== 'sendWhatsAppImage') { s.args.message = send.body; delete s.args.text }
        console.log(`[planner] send override → to:"${send.phone || send.recipient}" msg:"${send.body.slice(0, 40)}"`)
      }
    }
  }
  // SELF-SEND HARD OVERRIDE: the user said "me/my number" — the recipient IS the owner, full stop.
  // gemma once substituted a random contact ("Harmander Bhaji") for "me" and a test message went to a
  // REAL person. Deterministic: user says me → contactName me, no model discretion.
  if (/\b(whatsapp|text|message|send)\b[^.]{0,60}\b(me|myself|my number)\b|\b(me|myself)\b[^.]{0,20}\b(on|via) (whatsapp|imessage)\b/.test(m)) {
    for (const s of steps) {
      if (/^sendWhatsApp(Message|Image)$|^sendIMessage$/.test(s.tool || '')) {
        if (s.args?.contactName && !/^me$/i.test(String(s.args.contactName).trim())) {
          console.log(`[planner] self-send override: "${s.args.contactName}" → "me"`)
        }
        s.args = { ...s.args, contactName: 'me' }
      }
    }
  }
  const has = t => steps.some(s => s.tool === t)

  for (const sig of PRIMITIVE_SIGNALS) {
    if (!sig.re.test(m) || has(sig.tool)) continue
    // A tool the task clearly needs is MISSING from the plan → add it.
    if (sig.needsContent) {
      // writeFile needs real content we can't fabricate → one forced re-plan.
      return { _needsWrite: true, steps }
    }
    const step = { tool: sig.tool, args: {} }
    if (sig.tool === 'openURL') { const wf = steps.find(s => s.tool === 'writeFile'); step.args.url = wf?.args?.path || '' }
    if (sig.atEnd) steps.push(step)
    else if (sig.afterWrite && has('writeFile')) {
      const idx = steps.map(s => s.tool).lastIndexOf('writeFile')
      steps.splice(idx + 1, 0, step)
    } else steps.push(step)
  }
  return steps
}

// ── EYES: read the ACTUAL screen state, not exit codes (Manvir: "if you just execute commands,
// Junior never knows if it executed — that's fighting with eyes closed"). For a browser open, ask
// the OS what's really frontmost and what URL the active tab really shows. Perceive → verify.
async function eyesOnBrowser(expected) {
  try {
    const { execFile } = await import('child_process')
    const { promisify } = await import('util')
    const osa = s => promisify(execFile)('osascript', ['-e', s], { timeout: 6000 }).then(r => r.stdout.trim())
    const front = await osa('tell application "System Events" to get name of first application process whose frontmost is true')
    // Browser-agnostic: collect what EVERY browser is actually showing (Chrome active tab AND Safari
    // front doc) — checking only Chrome false-alarmed when Safari (the default) was frontmost with the page.
    const tabs = []
    try { tabs.push(await osa('tell application "Google Chrome" to get URL of active tab of front window')) } catch {}
    try { tabs.push(await osa('tell application "Safari" to get URL of front document')) } catch {}
    const isBrowser = /chrome|safari|arc|firefox|brave|edge/i.test(front)
    const want = String(expected || '').replace(/^~(?=\/|$)/, HOME).replace(/^file:\/\//, '')
    const tail = want.split('/').pop() || ''
    const match = tabs.some(t => { const p = decodeURIComponent(String(t).replace(/^file:\/\//, '')); return want && (p.includes(want) || (tail && p.endsWith(tail))) })
    if (match) return null           // some browser really shows it
    if (!isBrowser && !tabs.length) return `nothing on screen shows a browser (frontmost: ${front})`
    if (want && tabs.length) return `browser is open but showing "${String(tabs[0]).slice(0, 60)}" not the expected page`
    return null
  } catch { return null }  // eyes unavailable → don't fail the step on perception errors
}

// ── VERIFY a step actually did what it claims (the web-agent discipline, applied to the Mac).
// A tool returning text is NOT proof: writeFile must leave a real non-empty file, a shell command
// must not have errored. Returns null when verified, else a short reason used to drive a repair.
async function verifyStep(tool, args, result) {
  const r = String(result || '').trim()
  if (/^failed:|^❌|^⚠|command failed|not found|no such file|permission denied|error:/i.test(r)) {
    return `the step errored: ${r.slice(0, 120)}`
  }
  if (tool === 'writeFile' && args.path) {
    const abs = String(args.path).replace(/^~(?=\/|$)/, HOME)
    try { if (fs.statSync(abs).size === 0 && (args.content || args.text)) return 'the file was created but is EMPTY' }
    catch { return 'the file does not exist after writeFile' }
  }
  if (tool === 'readFile' && !r) return 'readFile returned nothing'
  if (tool === 'runShellCommand' && /\{command:|^\{.*\}$/.test(String(args.command || ''))) {
    return 'the command arg was malformed JSON-in-string'
  }
  // output that IS the command = it echoed instead of executing (gemma wrapped it in `echo`)
  if (tool === 'runShellCommand' && args.command && r === String(args.command).replace(/^echo\s+/, '').trim()) {
    return 'the output is just the command text — it echoed instead of running'
  }
  // EYES-ON check: "Opened X" is a claim — confirm the browser really shows the page. The primitive
  // itself now perceives + fixes (brings the tab forward) and stamps "verified on screen"; only
  // re-check here when that stamp is absent. Never gemma-repair an openURL mismatch — the primitive's
  // deterministic tab-select IS the repair; a model "fix" just rewrote the file pointlessly.
  if (tool === 'openURL') {
    if (/verified on screen/i.test(r)) return null
    return await eyesOnBrowser(args.url || args.path)
  }
  return null
}

// One REPAIR attempt for a failed/unverified step: show gemma the step + what went wrong, get a
// corrected step back, and re-run it. This is the retry loop that makes chains survive a bad arg
// (wrong path, malformed command) instead of dying on it.
async function repairStep(step, reason, message) {
  const r = await callLLM(
    [{ role: 'system', content: `You fix ONE broken step of a task plan. Primitives:\n${PRIMITIVES}\nOutput JSON ONLY: a single corrected {"tool","args"} object. KEEP THE SAME tool unless the tool name itself was invalid — a failed runShellCommand needs a fixed COMMAND, not a different tool. Fix the actual problem (bad path, malformed command, missing content). macOS; ~ is allowed in writeFile/openURL args but NOT inside script code (use absolute paths there).` },
     { role: 'user', content: `Task: "${message}"\nBroken step: ${JSON.stringify(step)}\nProblem: ${reason}\nOutput the corrected step.` }],
    null, MODELS.GEMMA, 0, null, { think: false }
  )
  try {
    const m = String(r.content || '').match(/\{[\s\S]*\}/)
    const fixed = m && JSON.parse(m[0])
    return fixed && fixed.tool ? fixed : null
  } catch { return null }
}

/**
 * Execute a planned task. Returns { handled, reply } — handled=false means "not a multi-step tool
 * task, let the normal loop take it". `rich` gets any screenshot/image blocks. userId gates the firewall.
 */
export async function runPlannedTask(message, userId, { rich = null, onLog = () => {} } = {}) {
  let steps
  try { steps = await planSteps(message) } catch (e) { console.warn('[planner] plan failed:', e.message); return { handled: false } }
  if (!Array.isArray(steps) || steps.length === 0) return { handled: false }
  // Execute EVEN a single-step plan when it's a file/shell primitive — the planner runs it
  // deterministically, whereas the normal loop lets gemma leak a hallucinated tool call as text
  // ("mcp__filesystem__create_directory{…}" never ran). Non-primitive 1-step plans (playMusic,
  // webSearch) keep their conversational fast-path — hand those back to the regular loop.
  // sends included: a 1-step send MUST execute here (with the deterministic recipient/body overrides),
  // not fall through to legacy gates that re-resolve the contact their own way (Karam→owner bug).
  const PRIMITIVE_SET = new Set(['writeFile', 'readFile', 'runShellCommand', 'openURL', 'takeScreenshot', 'captureTarget', 'recordScreen', 'findFile', 'sendWhatsAppMessage', 'sendWhatsAppImage', 'sendIMessage'])
  if (steps.length < 2 && !(steps.length === 1 && PRIMITIVE_SET.has(steps[0]?.tool))) return { handled: false }

  console.log(`[planner] ${steps.length} steps: ${steps.map(s => s.tool).join(' → ')}`)
  const done = []
  let lastWritePath = null   // thread the file we actually wrote, so a later open/read uses IT
  let lastResult = null      // thread the PREVIOUS step's OUTPUT (a link, a value) into the next step
  for (const [i, step] of steps.entries()) {
    const tool = step.tool
    const args = step.args || {}
    // RESILIENCE: gemma can pass a different path between steps. If we just wrote a file and the
    // next step opens/reads a file, make it open the file we actually created.
    if (tool === 'writeFile' && args.path) lastWritePath = args.path
    if (lastWritePath && (tool === 'openURL' || tool === 'readFile')) {
      const key = tool === 'openURL' ? 'url' : 'path'
      const given = String(args[key] || '')
      // Only override when the given target isn't clearly a real web URL or the same file.
      if (!/^https?:\/\//i.test(given)) args[key] = lastWritePath
    }
    // RESULT-THREADING: a later step that needs the PRIOR step's output ("send ME the LINK on whatsapp"
    // after a youtube search) references it with a placeholder ("the link", "it", "<url>", "") or an
    // explicit {{prev}}. Substitute the real previous output so the chain actually carries the value —
    // this is what stops "here is the link" arriving with no link.
    if (lastResult) {
      const PLACEHOLDER = /^\s*(\{\{\s*(prev|previous|result|output|link|url)\s*\}\}|the (link|url|result|output|above|value|screenshot|image|file|photo)|it|that|this|<[^>]*>|)\s*$/i
      // a path-typed arg gets the PATH out of the previous result, not the whole sentence
      const prevPath = (lastResult.match(/\/[\w./~ -]+\.(?:png|jpe?g|gif|pdf|mp4|mov|txt|html?|csv|json)\b/i) || [])[0]
      for (const k of ['message', 'text', 'content', 'body', 'url', 'link', 'query', 'value', 'note', 'filePath', 'path', 'caption']) {
        const sub = (k === 'filePath' || k === 'path') && prevPath ? prevPath : lastResult.trim()
        if (k in args && PLACEHOLDER.test(String(args[k] ?? ''))) args[k] = sub
        else if (typeof args[k] === 'string') args[k] = args[k].replace(/\{\{\s*(prev|previous|result|output|link|url)\s*\}\}/gi, sub)
      }
    }
    onLog(`step ${i + 1}/${steps.length}: ${tool}`)
    let result
    try {
      result = String(await executeTool({ function: { name: tool, arguments: JSON.stringify(args) } }, userId))
    } catch (e) {
      result = `failed: ${e.message}`
    }
    // VERIFY → REPAIR: don't trust the first try (the Amazon-agent rule). If the step didn't provably
    // do its job, get ONE corrected step from the model and re-run it before declaring failure.
    let vErr = await verifyStep(tool, args, result)
    if (vErr) {
      console.log(`[planner] step ${i + 1} ${tool} UNVERIFIED (${vErr}) → repairing`)
      const fixed = await repairStep({ tool, args }, vErr, message)
      if (fixed) {
        try {
          result = String(await executeTool({ function: { name: fixed.tool, arguments: JSON.stringify(fixed.args || {}) } }, userId))
          if (fixed.tool === 'writeFile' && fixed.args?.path) lastWritePath = fixed.args.path
          vErr = await verifyStep(fixed.tool, fixed.args || {}, result)
          if (!vErr) console.log(`[planner] step ${i + 1} repaired ✓ (${fixed.tool})`)
        } catch (e) { result = `failed: ${e.message}` }
      }
    }
    console.log(`[planner] step ${i + 1} ${tool} → ${result.slice(0, 100)}`)
    // Refused by the firewall / blocked → stop and be honest.
    if (/isn'?t allowed from a remote|not allowed for safety/i.test(result)) {
      return { handled: true, reply: `I started but stopped at "${tool}" — that step isn't allowed from this source for safety.` }
    }
    // Artifact → chat (screenshot / image the step produced).
    if (rich) {
      const img = imagePathFromToolResult(result)
      const token = img && registerMedia(img)
      if (token) rich.blocks.push({ type: 'cards', cards: [{ title: 'Screenshot', image: `/media/${token}` }] })
    }
    // A step "failed" if the result reads like an error/refusal — not only if it starts with a marker.
    // A success-marker START wins even if the text mentions a caveat ("captured the full screen
    // instead" contains "couldn't" but IS a delivered result).
    const okPrefix = /^(screenshot saved|recording saved|file written|saved to|opened|✅|📤|🧪 DRY-RUN|done)/i.test(result.trim())
    const failedStep = !okPrefix && /^failed:|^❌|^⚠|^unknown tool|i can only|doesn'?t exist|not allowed|couldn'?t|unable to|no such file|error:/i.test(result.trim())
    // Carry a CLEAN output forward for the next step to consume. Strip our own "Saved to …" / "Done —"
    // wrappers so a threaded value is the real thing (a URL, a number), not a status sentence.
    if (!failedStep) {
      let clean = result.trim()
      const urlHit = clean.match(/https?:\/\/\S+/)
      if (urlHit) clean = urlHit[0]                                   // a link is almost always the payload
      else clean = clean.replace(/^(Saved to|Done —|File written to|created)\b.*/i, '').trim() || result.trim()
      lastResult = clean
    }
    done.push({ tool, ok: !failedStep, result })
  }

  const okCount = done.filter(d => d.ok).length
  const last = done[done.length - 1]
  // Surface the most salient PAYLOAD across the whole chain — a link the user should see ("here's the
  // link" must actually carry it), not just the last step's "✅ sent" status.
  const urlPayload = done.map(d => String(d.result).match(/https?:\/\/\S+/)?.[0]).find(Boolean)
  // A VIDEO artifact (screen recording) → register + hand back a watchable link (the app's image cards
  // can't render video, but /media serves video/quicktime — one tap plays it).
  let videoNote = ''
  try {
    const vidPath = done.map(d => String(d.result).match(/(\/[\w./ -]+\.(?:mov|mp4|m4v))\b/i)?.[1]).find(Boolean)
    const vtok = vidPath && registerMedia(vidPath)
    if (vtok) {
      const os = await import('os')
      // mDNS hostname, not raw IP — DHCP reshuffles killed old links (.78 → .81 today)
      const host = (os.hostname() || '').replace(/\.local$/i, '') + '.local'
      const vurl = `http://${host}:4521/media/${vtok}`
      videoNote = ` 🎥 Watch: ${vurl}`
      // ALSO a rich card so the apps render a tappable player row, not just a text link
      if (rich) rich.blocks.push({ type: 'cards', cards: [{ title: 'Screen recording', url: vurl }] })
    }
  } catch {}
  // Honest summary — say what actually ran, and surface any failure.
  const failed = done.find(d => !d.ok)
  let reply
  if (failed) {
    reply = `I did ${okCount} of ${steps.length} steps, but "${failed.tool}" didn't work: ${String(failed.result).slice(0, 140)}`
  } else if (rich?.blocks?.some(b => b.cards?.some(c => c.image))) {
    reply = `Done — here's the result. (${steps.map(s => s.tool).join(' → ')})`
  } else {
    // LIST results (file rows, call logs) must arrive WHOLE — a 160-char cut was hiding 6 of 8
    // files from the app's rows. Multi-line payloads keep up to 1800 chars; prose stays tight.
    const lastStr = String(last?.result || '')
    const tail = lastStr.includes('\n') ? lastStr.slice(0, 1800) : lastStr.slice(0, 160)
    // If a link flowed through the chain but the last step only reported status, show the link too.
    const linkNote = urlPayload && !tail.includes(urlPayload) ? ` ${urlPayload}` : ''
    reply = `Done — ${steps.map(s => s.tool).join(', ')}. ${tail}${linkNote}${videoNote}`
  }
  if (videoNote && !reply.includes(videoNote)) reply += videoNote
  // CLAIM CHECK on the planner's own reply too — every link/claim must be grounded in the steps'
  // ACTUAL results (a reply once showed a different videoId than the step really fetched).
  try {
    const { verifyReplyClaims } = await import('./claimVerifier.js')
    reply = verifyReplyClaims(reply, done.map(d => d.result)).reply
  } catch {}
  return { handled: true, reply }
}
