#!/usr/bin/env node
/**
 * Interactive sample capture for fine-tuning dataset.
 * Usage: node scripts/capture_samples.js
 *
 * Each command you give gets saved to scripts/dataset/raw_captures.jsonl
 * with the full tool trajectory: input → tool_calls → results → response
 * Later run: node scripts/build_dataset.js to convert to training format
 */

import fs from 'fs'
import path from 'path'
import readline from 'readline'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_FILE  = path.join(__dirname, 'dataset', 'raw_captures.jsonl')
const API_BASE  = 'http://localhost:4521'
const API_TOKEN = '5cf785aa7e6a32c2728b2c95b709b30ed5591630169612d2a425777bdd8bc274'

// ── Auth ──────────────────────────────────────────────────────────────────────

async function getJWT() {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: API_TOKEN }),
  })
  const data = await res.json()
  if (!data.token) throw new Error('Auth failed: ' + JSON.stringify(data))
  return data.token
}

// ── PM2 log tail — captures tool calls + results from junior-api ──────────────

import { exec } from 'child_process'
import { promisify } from 'util'
const execAsync = promisify(exec)

async function getLogs(sinceMs, lines = 80) {
  try {
    const { stdout } = await execAsync(`pm2 logs junior-api --lines ${lines} --nostream`)
    return stdout
  } catch { return '' }
}

function parseToolsFromLogs(logText, sinceMs) {
  const calls = []
  const lines = logText.split('\n')
  const relevantLines = lines // pm2 logs don't have timestamps in easy format, take last N

  let i = 0
  while (i < relevantLines.length) {
    const line = relevantLines[i]

    // tool call detected
    const toolMatch = line.match(/\[ollama\].*tool_calls: (\d+)/)
    if (toolMatch && parseInt(toolMatch[1]) > 0) {
      // look for content line nearby
      const contentLine = relevantLines[i + 1] || ''
      calls.push({ raw: line.trim() })
    }

    // direct dispatch lines
    const dispatchMatch = line.match(/\[agent\] direct dispatch: (\w+)/)
    if (dispatchMatch) calls.push({ dispatch: dispatchMatch[1] })

    // tool result markers
    const musicMatch   = line.match(/\[music\] (.+)/)
    const spotifyMatch = line.match(/\[spotify\] (.+)/)
    const ytMatch      = line.match(/\[ytmusic\] (.+)/)
    if (musicMatch)   calls.push({ tool_log: 'playMusic',           detail: musicMatch[1] })
    if (spotifyMatch) calls.push({ tool_log: 'playSpotifyAlbum',    detail: spotifyMatch[1] })
    if (ytMatch)      calls.push({ tool_log: 'searchAndPlayYT',     detail: ytMatch[1] })

    i++
  }
  return calls
}

// ── Category tracker ──────────────────────────────────────────────────────────

const CATEGORIES = {
  music: 0, system: 0, messaging: 0, email: 0,
  reminders: 0, memory: 0, files: 0, conversation: 0,
  toolchain: 0, error: 0, worldstate: 0,
}

function loadExisting() {
  if (!fs.existsSync(OUT_FILE)) return []
  return fs.readFileSync(OUT_FILE, 'utf8').trim().split('\n')
    .filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

function printStats() {
  const samples = loadExisting()
  const counts = {}
  for (const s of samples) counts[s.category] = (counts[s.category] || 0) + 1
  const total = samples.length
  console.log(`\n── ${total} samples captured ───────────────────────────────`)
  const targets = { music: 60, system: 40, messaging: 60, email: 40, reminders: 30, memory: 60, files: 20, conversation: 100, toolchain: 75, error: 75, worldstate: 30, punjabi_commands: 50, punjabi_context: 50 }
  for (const [cat, target] of Object.entries(targets)) {
    const n = counts[cat] || 0
    const bar = '█'.repeat(Math.round(n / target * 20)).padEnd(20, '░')
    const pct = Math.round(n / target * 100)
    console.log(`  ${cat.padEnd(12)} ${bar} ${n}/${target} (${pct}%)`)
  }
  console.log('')
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('┌─────────────────────────────────────────────────────────┐')
  console.log('│  Junior Sample Capture — Fine-tuning Dataset Builder    │')
  console.log('├─────────────────────────────────────────────────────────┤')
  console.log('│  Commands:                                               │')
  console.log('│    <message>          — send to Junior + capture        │')
  console.log('│    /cat <category>    — set current category            │')
  console.log('│    /skip              — discard last capture            │')
  console.log('│    /stats             — show balance chart              │')
  console.log('│    /topics            — print all topic areas           │')
  console.log('│    /quit              — exit                            │')
  console.log('└─────────────────────────────────────────────────────────┘')
  console.log('')
  console.log('Categories: music, system, messaging, email, reminders, memory, files,')
  console.log('            conversation, toolchain, error, worldstate')
  console.log('')

  let jwt
  try {
    jwt = await getJWT()
    console.log('✓ Connected to Junior API\n')
  } catch (e) {
    console.error('✗ Cannot connect to Junior API:', e.message)
    process.exit(1)
  }

  printStats()

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  let currentCategory = 'conversation'
  let lastCapture = null

  const prompt = () => rl.question(`[${currentCategory}] > `, async (input) => {
    const trimmed = input.trim()
    if (!trimmed) return prompt()

    // commands
    if (trimmed.startsWith('/cat ')) {
      currentCategory = trimmed.slice(5).trim()
      console.log(`  → category set to: ${currentCategory}`)
      return prompt()
    }
    if (trimmed === '/stats') { printStats(); return prompt() }
    if (trimmed === '/skip') {
      if (lastCapture) {
        const samples = loadExisting()
        samples.pop()
        fs.writeFileSync(OUT_FILE, samples.map(s => JSON.stringify(s)).join('\n') + (samples.length ? '\n' : ''))
        console.log('  → last capture deleted')
        lastCapture = null
      }
      return prompt()
    }
    if (trimmed === '/topics') { printTopics(); return prompt() }
    if (trimmed === '/quit') { rl.close(); process.exit(0) }

    // /context — simulate Junior reading a Punjabi message (wraps it in a read-context prompt)
    if (trimmed.startsWith('/context ')) {
      const msgText = trimmed.slice(9).trim()
      const wrapped = `I just received this message: "${msgText}" — what's happening here and do I need to do anything?`
      console.log(`  → testing context understanding: ${wrapped.slice(0, 80)}`)
      // inject as if user typed the wrapped version
      rl.emit('line', wrapped)
      return
    }

    // send to Junior
    const tStart = Date.now()
    process.stdout.write('  sending...')

    let reply = ''
    try {
      const res = await fetch(`${API_BASE}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${jwt}` },
        body: JSON.stringify({ message: trimmed, userId: 'dataset_capture' }),
        signal: AbortSignal.timeout(45000),
      })
      const data = await res.json()
      reply = data.reply || data.error || JSON.stringify(data)
    } catch (e) {
      reply = `ERROR: ${e.message}`
    }

    const elapsed = Date.now() - tStart
    process.stdout.write(`\r  `)

    // grab logs from the last elapsed+500ms window
    await new Promise(r => setTimeout(r, 300))
    const logText = await getLogs(tStart)
    const toolInfo = parseToolsFromLogs(logText)

    // build capture record
    const capture = {
      id: `cap_${Date.now()}`,
      ts: new Date().toISOString(),
      category: currentCategory,
      message: trimmed,
      response: reply,
      ms: elapsed,
      tool_signals: toolInfo.slice(-10), // last 10 relevant log lines
      valid: true, // mark as valid, /skip to remove
    }

    fs.appendFileSync(OUT_FILE, JSON.stringify(capture) + '\n')
    lastCapture = capture

    console.log(`  Junior: ${reply}`)
    console.log(`  [${elapsed}ms | category: ${currentCategory} | /skip to discard]\n`)

    prompt()
  })

  prompt()
}

function printTopics() {
  const topics = `
── MUSIC (target: 60) ──────────────────────────────────────────
  play [artist]                        play arjan dhillon
  play [artist] on spotify/yt          cheema y wala song spotify pe lga
  play latest album                    diljit da naya album chlao
  play [mood]                          koi chill wali song lga
  next / pause / previous              agla song
  what's playing                       kya chl rha aa
  like this song                       ye song like kr
  play my workout playlist             mera gym wala playlist lga

── SYSTEM (target: 40) ─────────────────────────────────────────
  battery                              kitni battery bachi aa
  wifi                                 wifi on aa?
  storage                              disk kitna bcha aa
  RAM / CPU                            ram kitni use ho ri aa
  what apps are running                kya kya khula aa

── MESSAGING (target: 60) ──────────────────────────────────────
  send whatsapp to [person]            rahul nu msg kr — kal milna
  read messages from [person]          papa ne kya bheja
  reply to last whatsapp               hn bhai ok bol do
  check whatsapp from [person]         mama ka msg aaya

── EMAIL (target: 40) ──────────────────────────────────────────
  read latest emails                   inbox mein kya aa
  emails from [person/company]         google da koi email aaya
  compose email                        microsoft nu email bhej interview ke liye
  reply to [person]                    last email ka reply kr

── REMINDERS (target: 30) ──────────────────────────────────────
  set reminder                         kal subah 9 bje gym yaad krwao
  what are my reminders                aaj kya yaad krna aa
  remind me in [time]                  1 ghnte mein reminder set kr
  delete reminder                      gym wala reminder hta do

── MEMORY — personal (target: 30) ──────────────────────────────
  remember something                   yaad rakh mujhe chai nahi coffee pasand aa
  what do I prefer                     mujhe kya pasand aa khane mein
  update preference                    ab meri timing 8 bje aa gym ki
  forget something                     wo baat bhul ja

── MEMORY — people (target: 30) ────────────────────────────────
  who is [person]                      rahul kaun aa
  what do you know about [person]      mama ke baare mein kya pata aa
  remember about someone               yaad rakh karan di birthday 15 june aa
  last interaction                     karam se aakhri baar kab baat ki

── FILES (target: 20) ──────────────────────────────────────────
  find file                            mera CV dhundho
  find by type                         sab PDFs dikha downloads mein
  recent files                         kal ki screenshots kahan hain

── CONVERSATION (target: 100) ──────────────────────────────────
  general questions                    aaj kon sa din aa
  opinions                             deepseek kaisa model aa
  explain something                    LoRA kya hunda aa
  advice                               kya khaun aaj
  self-aware                           tu kya kr skda aa
  follow-up                            (after previous answer) aur batao

── TOOLCHAIN (target: 75) ──────────────────────────────────────
  read + summarize + reply             rahul da last msg pdh ke reply kr
  check + remind                       battery dekh — low hoe te reminder set kr
  find + read                          mera CV dhundh ke dekh kya skills hain
  email + compose                      last email pdh ke reply draft kr

── ERROR CASES (target: 75) ────────────────────────────────────
  spotify not open                     cheema y wala album spotify pe lga (close Spotify first)
  person not in contacts               ek unknown person nu msg bhej
  past reminder time                   kal 3 bje ka reminder set kr (it's 4pm)
  file not found                       ek non-existent file dhundh
  no context                           ye wala (no prior context)

── WORLD STATE (target: 30) ────────────────────────────────────
  current activity                     main hune kya kr rha aa
  time on task                         kitne der se ye app use kr rha aa
  what did I do earlier                aaj subah kya kiya si

── PUNJABI COMMANDS (target: 50) ───────────────────────────────
  Give EVERY intent in Punjabi/mixed Roman script:
  music                                cheema y wala song lga
                                       agla song / band kr
                                       koi sad wali lga yaar
  system                               battery check / wifi on aa?
                                       disk kitna bcha / screen lock kr
  messaging                            mama nu msg kr — kal aa jao
                                       rahul ne kya bheja / reply kr
  memory                               yaad rakh — mujhe chai nahi coffee pasand
                                       karan di birthday 15 june aa
  reminders                            kal 9 bje gym yaad krwao
                                       1 ghnte baad remind krna

── PUNJABI CONTEXT (target: 50) ────────────────────────────────
  Use: /context [whatsapp message text]
  Junior should extract: what happened, is action needed, urgency
  Examples to test:
  "yaar kal party aa ghar pe, aa jaio"         → social invite tomorrow
  "bro confirm krna tha june trip baare"        → pending reply needed
  "ho geya yaar bhej dita file"                → task completed, no action
  "koi nahi chaddo aaj nahi ho skda"           → cancelled/dropped
  "bhai 500 transfer kr de please"             → payment request, flag
  "chal kal pakka milange 5 bje"               → confirmed meeting tomorrow 5pm
  "yaar nahi aana kal, kuch aa geya"           → plans changed, cancellation
  "tu thak geya hoga yaar, rest kr"            → concern/check-in, no action
  "mama da call aaya si tenu"                  → missed call from mom, follow up
  "bhai interview aya aa tenu? congrats!"      → positive news, context update
`
  console.log(topics)
}

main().catch(console.error)
