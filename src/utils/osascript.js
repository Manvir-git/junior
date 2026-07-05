import { execSync, exec } from 'child_process'

export function run(script, timeout = 10000) {
  try {
    return execSync(`osascript -e '${script.replace(/'/g, "'\\''")}'`, { timeout, encoding: 'utf8', stdio: 'pipe' }).trim()
  } catch (err) {
    const msg = (typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString?.() || '') || err.message || 'AppleScript error'
    throw new Error(msg.split('\n')[0])
  }
}

export function runScriptAsync(path, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = exec(`osascript "${path}"`, { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || 'AppleScript error').split('\n')[0]
        reject(new Error(err.killed ? `Music script timed out after ${timeoutMs}ms` : msg))
      } else {
        resolve((stdout || '').trim())
      }
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', () => clearTimeout(timer))
  })
}
