import '../utils/processGuard.js'
import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import dotenv from 'dotenv'
dotenv.config()

import { agentLoop } from '../agent/agentLoop.js'
import { logEvent } from '../events/logEvent.js'
import { speak } from '../tools/tts.js'
import { MODELS } from '../constants.js'
import { OLLAMA_URL } from '../constants.js'

const JUNIOR_DIR      = path.join(os.homedir(), '.junior')
const VOICE_CMD_FILE  = path.join(JUNIOR_DIR, 'voice_command.json')
const OBSERVER_CONFIG = path.join(JUNIOR_DIR, 'observer_config.json')

if (!fs.existsSync(VOICE_CMD_FILE)) fs.writeFileSync(VOICE_CMD_FILE, '{}')

function loadObserverConfig() {
  try { return JSON.parse(fs.readFileSync(OBSERVER_CONFIG, 'utf8')) }
  catch { return { private_mode: false } }
}

// seed from file so stale commands aren't replayed on restart
let lastProcessedTimestamp = (() => {
  try {
    const cmd = JSON.parse(fs.readFileSync(VOICE_CMD_FILE, 'utf8'))
    return cmd.timestamp ? new Date(cmd.timestamp).getTime() : 0
  } catch { return 0 }
})()

async function toSpokenSentence(text, userMessage = '') {
  try {
    const toneContext = userMessage ? `\nUser said: "${userMessage.slice(0, 120)}"` : ''
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODELS.GEMMA,
        messages: [
          { role: 'system', content: `Convert this to a single short natural spoken sentence. NEVER change times, numbers, percentages, or proper names. No markdown, no lists. Plain conversational English. If already short and natural, return it as-is. Match tone — keep it natural and conversational. No filler endings. Reply with ONLY the sentence.${toneContext}` },
          { role: 'user', content: text.slice(0, 300) },
        ],
        stream: false,
        options: { temperature: 0.3, num_predict: 60 },
      }),
      signal: AbortSignal.timeout(20000),
    })
    const data = await res.json()
    return (data.message?.content || text).trim().replace(/['"\\`]/g, '')
  } catch {
    return text
  }
}

// poll voice_command.json every 2s — fs.watch misses atomic renames from Python
setInterval(async () => {
  try {
    const raw = fs.readFileSync(VOICE_CMD_FILE, 'utf8')
    const cmd = JSON.parse(raw)
    if (!cmd.transcript) return

    const cmdTime = new Date(cmd.timestamp).getTime()
    if (cmdTime <= lastProcessedTimestamp) return
    lastProcessedTimestamp = cmdTime

    if (loadObserverConfig().private_mode) return

    // Wake gate: drop ambient audio the always-on mic picked up that isn't actually for Junior.
    const { gateVoiceInput, modeFromSource } = await import('../voice/wakeGate.js')
    const gate = gateVoiceInput(cmd.transcript, { mode: cmd.captureMode || modeFromSource(cmd.source) })
    if (!gate.accept) {
      console.log(`[voice-watcher] ignored (${gate.reason}): "${cmd.transcript.slice(0, 60)}"`)
      return
    }
    if (gate.transcript !== cmd.transcript) console.log(`[voice-watcher] wake-word stripped → "${gate.transcript}"`)
    cmd.transcript = gate.transcript

    console.log(`[voice-watcher] command: "${cmd.transcript}"`)

    logEvent('voice', 'voice_input', {
      transcript:      cmd.transcript,
      durationSeconds: null,
      wordCount:       cmd.transcript.split(/\s+/).filter(Boolean).length,
    }, 'voice_listener').catch(() => {})

    // private/resume mode toggles — handle without agentLoop
    const t = cmd.transcript.toLowerCase()
    if (/private mode|me time/.test(t)) {
      const cfg = loadObserverConfig()
      cfg.private_mode = true
      fs.writeFileSync(OBSERVER_CONFIG, JSON.stringify(cfg, null, 2))
      await speak('Private mode on')
      return
    }
    if (/resume|stop private|exit private|normal mode/.test(t)) {
      const cfg = loadObserverConfig()
      cfg.private_mode = false
      fs.writeFileSync(OBSERVER_CONFIG, JSON.stringify(cfg, null, 2))
      await speak('Back to normal')
      return
    }

    const state = JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'state.json'), 'utf8'))
    const chatIds = state.chatIds || {}
    const userId = Object.keys(chatIds).find(k => /^\d+$/.test(k)) || Object.keys(chatIds)[0]
    if (!userId) { console.log('[voice-watcher] no userId — skipping'); return }

    // If Junior is stuck and waiting for a hint, a relevant reply is consumed HERE (fed to the task),
    // not run as a fresh command — and unrelated speech falls through to the normal agent below.
    try { const { tryConsumeHelpUtterance } = await import('../agent/helpRouter.js'); if (await tryConsumeHelpUtterance(cmd.transcript)) { console.log('[voice-watcher] ↪ hint for the stuck task'); return } } catch {}

    const response = await agentLoop(cmd.transcript, userId, { isVoice: true, sourceDevice: 'mac' })
    console.log(`[voice-watcher] response: "${String(response).slice(0, 80)}"`)

    const spoken = String(response)
      .replace(/[`*_~[\]]/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\n+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/['"\\]/g, '')
      .trim()
    const sentences = spoken.split(/(?<=[.!?])\s+/).filter(s => s.length > 2)
    const clean = (sentences.slice(0, 2).join(' ') || spoken).slice(0, 300)
    // Skip the extra gemma "make it spoken" pass when the reply is already short & clean — it just
    // adds a model round-trip (~1-2s) for no gain. Only rewrite longer/listy replies.
    const needsRewrite = clean.length > 140 || /[:;]|\d\.\s|\b(GB|MB|https?)\b/.test(clean)
    const voiced = needsRewrite ? await toSpokenSentence(clean, cmd.transcript) : clean
    await speak(voiced.slice(0, 300))

  } catch (e) {
    if (!e.message?.includes('Unexpected end')) {
      console.error('[voice-watcher] error:', e.message)
    }
  }
}, 2000)

// Pre-warm Kokoro TTS so the first spoken reply is fast (model stays resident in this process).
import('../tools/ttsServer.js').then(({ warmTts }) => warmTts()).catch(() => {})

console.log('[voice-watcher] started — polling voice_command.json every 2s')
