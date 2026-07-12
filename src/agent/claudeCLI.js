// Call Claude via the Claude Code CLI — runs on the MAX SUBSCRIPTION, not the pay-per-token
// API (same mechanism repairAgent.js uses). The trading 'claude' lane routes here so qualitative
// / research answers cost nothing beyond the subscription AND get full agentic capability.
// Always 'plan' permission mode: Claude can read/analyse but never edits files or runs
// destructive commands — safe for an assistant answering a market question.
import { spawn, execSync } from 'child_process'

let _bin
function claudeBin() {
  if (_bin !== undefined) return _bin
  _bin = process.env.CLAUDE_CODE_EXECPATH
    || (() => { try { return execSync('which claude', { encoding: 'utf8', timeout: 5000 }).trim() } catch { return '' } })()
    || ''
  return _bin
}

/** Run a one-shot Claude prompt on the subscription. Returns { ok, text } or { ok:false, error }. */
export function claudeCLI(prompt, { model = 'claude-sonnet-5', timeout = 120000, cwd = undefined } = {}) {
  const bin = claudeBin()
  if (!bin) return Promise.resolve({ ok: false, error: 'claude CLI not found (set CLAUDE_CODE_EXECPATH)' })
  return new Promise((resolve) => {
    let out = '', err = '', done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    let proc
    try {
      // cwd puts the target files inside the CLI's workspace — plan mode reads freely there
      // but prompts (and thus fails headless) for paths outside it.
      proc = spawn(bin, ['-p', prompt, '--model', model, '--permission-mode', 'plan'], { timeout, cwd })
    } catch (e) { return finish({ ok: false, error: e.message }) }
    proc.stdout.on('data', d => { out += d })
    proc.stderr.on('data', d => { err += d })
    proc.on('close', () => finish(out.trim()
      ? { ok: true, text: out.trim() }
      : { ok: false, error: (err.trim() || 'empty response').slice(0, 300) }))
    proc.on('error', e => finish({ ok: false, error: e.message }))
  })
}
