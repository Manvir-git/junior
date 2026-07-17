import { exec, execSync } from 'child_process'
import { promisify } from 'util'
import { speakNumbers } from './speakNumbers.js'
import { writeFileSync, readFileSync, unlinkSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir, homedir } from 'os'

const execAsync = promisify(exec)

// Cross-process audio lock — prevents concurrent afplay from multiple pm2 processes
const AUDIO_LOCK = join(tmpdir(), 'junior_audio.lock')

function tryAcquireAudioLock() {
  try {
    writeFileSync(AUDIO_LOCK, String(process.pid), { flag: 'wx' })
    return true
  } catch {
    try {
      const pid = parseInt(readFileSync(AUDIO_LOCK, 'utf8'))
      process.kill(pid, 0)
      return false  // lock holder alive
    } catch {
      writeFileSync(AUDIO_LOCK, String(process.pid))  // stale lock, take it
      return true
    }
  }
}

function releaseAudioLock() {
  try { unlinkSync(AUDIO_LOCK) } catch {}
}

import { synthToFile, KOKORO_AVAILABLE } from './ttsServer.js'

// Synthesize via the persistent Kokoro server (model stays warm — no per-call reload), then play.
async function speakKokoro(text) {
  const wavFile = join(tmpdir(), `junior_kokoro_${process.pid}_${Date.now()}.wav`)
  try {
    await synthToFile(text, wavFile)
    // Retry up to 2x if afplay fails (AudioQueueStart -66681 = hardware briefly busy)
    for (const delay of [0, 1000, 2000]) {
      if (delay) await new Promise(r => setTimeout(r, delay))
      try {
        await execAsync(`afplay "${wavFile}"`, { timeout: 30000 })
        break
      } catch (e) {
        if (delay === 2000) throw e
      }
    }
  } finally {
    try { execSync(`rm -f "${wavFile}"`, { stdio: 'ignore' }) } catch {}
  }
}

// Everything Junior SPEAKS passes through here — the "sound like a person, not a log
// file" chokepoint (Manvir's standing rule since the day-story feedback). Exported so
// other surfaces (junior_help, deliver, future phone builds) reuse ONE voice instead of
// each growing its own cleanup regex.
export function toSpeakable(t) {
  let s = String(t || '')
    // labels a template might leak — a person doesn't say "Draft:" out loud
    .replace(/^(draft|reply|note|summary|update|alert|message)\s*:\s*/i, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{2300}-\u{23FF}\u{25A0}-\u{25FF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu, '')
    .replace(/\[[^\]]*\]/g, ' ')
    // urls are unreadable aloud — the full link stays in chat
    .replace(/\(?\bhttps?:\/\/[^\s)]+\)?/g, '(link in chat)')
    // bullet lists → flowing sentences ("• a\n• b" reads as "a. b.")
    .replace(/\s*[\n\r]+\s*[•\-–]\s*/g, '. ')
    .replace(/[\n\r]+/g, '. ')
    .replace(/[*_`#~>]/g, '')
    .replace(/([A-Za-z])\s*\/\s*([A-Za-z])/g, '$1 or $2')
    .replace(/\//g, ' ')
    .replace(/&/g, ' and ')
    .replace(/\s*·\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/:\s*\./g, ':')
    .replace(/\.\s*\./g, '.')
    .trim()
  // Verbalize numbers by TYPE (phone digit-by-digit, money as "…rupees", year, percent, plain
  // cardinal) so the TTS engine reads words, not its own guess.
  s = speakNumbers(s)
  // Speech has a budget chat doesn't: cut at a sentence boundary past ~320 chars
  if (s.length > 340) {
    const cut = s.slice(0, 340).lastIndexOf('. ')
    s = (cut > 120 ? s.slice(0, cut + 1) : s.slice(0, 320)) + ' Rest is in the chat.'
  }
  return s
}

// True when music is actively playing on the Mac right now (nowplaying watcher's last event). Used to keep
// Junior from talking OVER the user's music through the Mac speakers (Manvir: "I was playing music on mac and
// junior still spoke on mac — not good"). Fresh-guarded so stale state can't wrongly silence Junior.
function macMusicPlaying() {
  try {
    const raw = readFileSync(join(homedir(), '.junior', 'nowplaying_events.jsonl'), 'utf8')
    const tail = raw.slice(-4096)
    const last = tail.slice(tail.lastIndexOf('\n', tail.length - 2) + 1).trim()
    if (!last) return false
    const ev = JSON.parse(last)
    return !!ev.isPlaying && (Date.now() - new Date(ev.ts).getTime()) < 4 * 3600 * 1000
  } catch { return false }
}

export async function speak(rawText, { timeout = 15000, force = false } = {}) {
  try { const { getControl } = await import('../config/controls.js'); if (!getControl('voice.macTTS')) return } catch {}
  // Don't talk over the user's music on the Mac. Casual/proactive/command replies stay quiet on the Mac
  // (they still reach the phone via deliver()); only ESSENTIAL prompts (force:true — e.g. a voice-confirm
  // that needs an answer) speak through. This covers EVERY Mac speech path, not just one caller.
  if (!force && macMusicPlaying()) { console.log('[tts] skipped — Mac music playing (reply went to phone):', String(rawText).slice(0, 60)); return }
  const text = toSpeakable(rawText)
  if (!text) return
  // Record so the wake gate drops the phone hearing this (Mac TTS → phone mic feedback loop).
  try { const { recordSpoken } = await import('../voice/echoGuard.js'); recordSpoken(text) } catch {}
  if (!tryAcquireAudioLock()) return  // another pm2 process is already speaking

  try {
    if (KOKORO_AVAILABLE) {
      try {
        await speakKokoro(text)
        console.log('[tts] spoke via Kokoro:', text.slice(0, 80))
        return
      } catch (e) {
        console.error('[tts] Kokoro failed, falling back:', e.message, e.stderr ? `| stderr: ${String(e.stderr).slice(0,120)}` : '')
      }
    }
    await fallbackSay(text)
  } finally {
    releaseAudioLock()
  }
}

async function fallbackSay(text) {
  const textFile = join(tmpdir(), 'junior_say_input.txt')
  try {
    writeFileSync(textFile, text, 'utf8')
    await execAsync(`say -v 'Reed (English (US))' -r 175 -f "${textFile}"`, { timeout: 15000 })
    console.log('[tts] spoke via fallback say:', text.slice(0, 80))
  } catch (e) {
    try {
      await execAsync(`say -f "${textFile}"`, { timeout: 15000 })
      console.log('[tts] spoke via default say:', text.slice(0, 80))
    } catch (e2) {
      console.error('[tts] fallback say also failed:', e2.message)
    }
  }
}
