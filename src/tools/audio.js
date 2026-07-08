import { execSync, spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { fileURLToPath } from 'url'

const AUDIO_DIR  = path.join(os.homedir(), '.junior', 'audio')
const STT_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stt_server.py')

function ensureAudioDir() {
  fs.mkdirSync(AUDIO_DIR, { recursive: true })
}

// ── Persistent STT process (~350MB, saves 2s per voice command) ───────────────
let _proc = null
let _ready = false
let _pendingResolve = null

function getProc() {
  if (_proc && !_proc.killed) return _proc

  _ready = false
  _proc = spawn('python3', [STT_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] })

  let buf = ''
  _proc.stdout.on('data', d => {
    buf += d.toString()
    const lines = buf.split('\n')
    buf = lines.pop()
    for (const line of lines) {
      const text = line.trim()
      // Check READY first (before empty-line skip) — model signals ready with this exact string
      if (text === 'READY') {
        _ready = true
        console.log('[stt] model warm and ready')
        continue
      }
      // Empty lines from stt_server are valid transcripts (silence → empty string).
      // Must NOT skip them — doing so causes the pendingResolve to never fire → timeout.
      if (_pendingResolve) {
        const res = _pendingResolve
        _pendingResolve = null
        res(text)
      }
    }
  })

  _proc.stderr.on('data', d => {
    const msg = d.toString().trim()
    if (msg && !msg.includes('Warning') && !msg.includes('UserWarning')) {
      console.error('[stt]', msg.slice(0, 120))
    }
  })

  _proc.on('exit', () => { _proc = null; _ready = false })
  return _proc
}

// Boot eagerly — model warm before first voice command
getProc()

// The child speaks a strict one-line-in/one-line-out protocol on a single pipe, and
// _pendingResolve is a single slot. Concurrent callers overwrote it: command A received B's
// transcript and the other starved to the 15s timeout (field failure 2026-07-07 — interleaved
// ms=15002/model=null while neighbours succeeded). Serialize: one transcription in flight.
let _queue = Promise.resolve()

function transcribeAudio(filePath) {
  const run = _queue.then(() => _transcribeOne(filePath))
  _queue = run.catch(() => {})   // keep the chain alive after a failure
  return run
}

async function _transcribeOne(filePath) {
  ensureAudioDir()
  const proc = getProc()

  if (!_ready) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('STT server startup timeout')), 20000)
      const iv = setInterval(() => { if (_ready) { clearTimeout(t); clearInterval(iv); resolve() } }, 100)
    })
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      _pendingResolve = null
      reject(new Error('STT transcription timeout'))
    }, 15000)

    _pendingResolve = (text) => {
      clearTimeout(timer)
      try { fs.unlinkSync(filePath) } catch {}
      if (text.startsWith('ERROR:')) reject(new Error(text))
      else resolve(text)
    }

    proc.stdin.write(filePath + '\n')
  })
}

async function speakResponse(text) {
  ensureAudioDir()

  const wavPath  = path.join(AUDIO_DIR, 'response.wav')    // kokoro (soundfile needs .wav ext)
  const aiffPath = path.join(AUDIO_DIR, 'response.aiff')   // macOS `say` fallback
  const oggPath  = path.join(AUDIO_DIR, 'response.ogg')

  // clean up any leftover files from a previous run
  for (const p of [wavPath, aiffPath, oggPath]) { try { fs.unlinkSync(p) } catch {} }

  // Verbalize numbers by TYPE before synthesis so the TTS engine can't misread them (a phone number
  // as a billions cardinal, ₹ wrong, etc.): phone → "nine oh five…", money → "…rupees", year, etc.
  const { speakNumbers } = await import('./speakNumbers.js')
  const safe = speakNumbers(text).replace(/"/g, "'").slice(0, 4000)

  const { KOKORO_AVAILABLE, synthToFile } = await import('./ttsServer.js')
  let srcPath
  if (KOKORO_AVAILABLE) {
    // Persistent Kokoro server writes a wav directly (model stays warm — no per-call reload).
    await synthToFile(safe, wavPath)
    srcPath = wavPath
  } else {
    execSync(`say -v 'Reed (English (US))' -r 175 "${safe}" -o "${aiffPath}"`, { timeout: 60000 })
    srcPath = aiffPath
  }

  execSync(
    `ffmpeg -y -i "${srcPath}" -c:a libopus "${oggPath}"`,
    { timeout: 60000, stdio: 'pipe' }
  )

  try { fs.unlinkSync(srcPath) } catch {}

  return oggPath
}

export { transcribeAudio, speakResponse }
