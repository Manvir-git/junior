// Persistent Kokoro TTS process manager — mirrors audio.js's STT server. Loads the model once and
// keeps it warm so each spoken reply pays only synthesis time, not a ~1-3s model reload. Requests
// are serialized (one synth at a time, which is all we ever need — Junior speaks one reply).
import { spawn } from 'child_process'
import { existsSync } from 'fs'
import path from 'path'
import os from 'os'
import { fileURLToPath } from 'url'

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'kokoro_server.py')
const KOKORO_MODEL  = path.join(os.homedir(), '.junior', 'kokoro', 'kokoro-v1.0.onnx')
const KOKORO_VOICES = path.join(os.homedir(), '.junior', 'kokoro', 'voices-v1.0.bin')

export const KOKORO_AVAILABLE = existsSync(KOKORO_MODEL) && existsSync(KOKORO_VOICES)

let _proc = null
let _ready = false
let _queue = []          // FIFO of pending {resolve, reject}
let _booting = false

function getProc() {
  if (_proc && !_proc.killed) return _proc
  if (!KOKORO_AVAILABLE) return null
  _ready = false
  _proc = spawn('python3', [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] })

  let buf = ''
  _proc.stdout.on('data', d => {
    buf += d.toString()
    const lines = buf.split('\n')
    buf = lines.pop()
    for (const line of lines) {
      const text = line.trim()
      if (text === 'READY') { _ready = true; console.log('[tts] Kokoro server warm and ready'); continue }
      if (!text) continue
      const job = _queue.shift()
      if (!job) continue
      if (text.startsWith('DONE\t')) job.resolve(text.slice(5))
      else job.reject(new Error(text.replace(/^ERR\t/, '')))
    }
  })
  _proc.stderr.on('data', d => {
    const msg = d.toString().trim()
    if (msg && !/Warning/i.test(msg)) console.error('[tts]', msg.slice(0, 120))
  })
  _proc.on('exit', () => { _proc = null; _ready = false; for (const j of _queue) j.reject(new Error('tts server exited')); _queue = [] })
  return _proc
}

async function ensureReady(timeoutMs = 20000) {
  if (_ready) return
  getProc()
  if (!_proc) throw new Error('Kokoro not available')
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('TTS server startup timeout')), timeoutMs)
    const iv = setInterval(() => { if (_ready) { clearTimeout(t); clearInterval(iv); resolve() } }, 50)
  })
}

// Synthesize `text` to `outPath` (wav). Resolves with the written path.
export async function synthToFile(text, outPath, { timeout = 20000 } = {}) {
  await ensureReady()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('TTS synth timeout')) }, timeout)
    _queue.push({
      resolve: (p) => { clearTimeout(timer); resolve(p) },
      reject:  (e) => { clearTimeout(timer); reject(e) },
    })
    _proc.stdin.write(`${outPath}\t${String(text).replace(/[\t\n\r]+/g, ' ')}\n`)
  })
}

// Boot the model. NOT called on import — that would spawn a 325MB Kokoro process inside every
// module that merely imports tts.js. Only the processes that actually speak (junior-api,
// junior-voice-watcher) call warmTts() at startup; otherwise synthToFile lazy-boots on first use.
export function warmTts() { try { getProc() } catch {} }
