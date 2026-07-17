// REPO FETCH RAIL — "search a repo, download the code, use it on my Mac." Deterministic end-to-end:
// GitHub API search (public, no auth) → shallow git clone into ~/JuniorCode → detect the toolchain →
// optionally install dependencies (only when the user asked to "set it up") → open the folder.
// SECURITY BOUNDARY (same shape as the ordering rail's "ask once before pay"):
//   - clone + inspect are always safe (no code from the repo executes)
//   - npm installs run with --ignore-scripts (no arbitrary postinstall code)
//   - Junior NEVER runs the repo itself — it reports HOW to run it and leaves execution to Manvir.
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import os from 'os'
import { join } from 'path'

const pexec = promisify(execFile)

export async function searchRepo(query) {
  const res = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=5`,
    { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'junior-assistant' } })
  if (!res.ok) throw new Error(`GitHub search failed (${res.status})`)
  const j = await res.json()
  return (j.items || []).map(r => ({
    name: r.full_name, url: r.html_url, clone: r.clone_url,
    stars: r.stargazers_count, desc: (r.description || '').slice(0, 140), lang: r.language,
  }))
}

export function codeDir() { const d = join(os.homedir(), 'JuniorCode'); fs.mkdirSync(d, { recursive: true }); return d }

export async function cloneRepo(cloneUrl, fullName) {
  const name = String(fullName || 'repo').split('/').pop().replace(/[^a-zA-Z0-9._-]/g, '')
  let dest = join(codeDir(), name)
  if (fs.existsSync(dest)) dest = join(codeDir(), `${name}-${Date.now().toString(36)}`)
  await pexec('git', ['clone', '--depth', '1', cloneUrl, dest], { timeout: 300000 })
  return dest
}

// What kind of project is this, how does one set it up, and how would Manvir run it?
export function detectStack(dir) {
  const has = (f) => fs.existsSync(join(dir, f))
  if (has('package.json')) {
    let run = null
    try { const pkg = JSON.parse(fs.readFileSync(join(dir, 'package.json'), 'utf8')); const s = pkg.scripts || {}; run = s.start ? 'npm start' : s.dev ? 'npm run dev' : Object.keys(s).length ? `npm run ${Object.keys(s)[0]}` : null } catch {}
    return { stack: 'node', setupCmd: ['npm', ['install', '--ignore-scripts']], setupHuman: 'npm install (scripts disabled for safety)', run }
  }
  if (has('requirements.txt')) return { stack: 'python', setupCmd: ['python3', ['-m', 'pip', 'install', '-r', 'requirements.txt']], setupHuman: 'pip install -r requirements.txt', run: 'python3 <entry>.py' }
  if (has('pyproject.toml')) return { stack: 'python', setupCmd: ['python3', ['-m', 'pip', 'install', '-e', '.']], setupHuman: 'pip install -e .', run: null }
  if (has('Cargo.toml')) return { stack: 'rust', setupCmd: ['cargo', ['build']], setupHuman: 'cargo build', run: 'cargo run' }
  if (has('go.mod')) return { stack: 'go', setupCmd: ['go', ['build', './...']], setupHuman: 'go build ./...', run: null }
  return { stack: 'plain files', setupCmd: null, setupHuman: null, run: null }
}

async function setupRepo(dir, stack) {
  if (!stack.setupCmd) return { ok: true, skipped: true }
  try {
    const [cmd, args] = stack.setupCmd
    const { stdout, stderr } = await pexec(cmd, args, { cwd: dir, timeout: 300000, maxBuffer: 8 * 1024 * 1024 })
    return { ok: true, tail: String(stdout || stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 200) }
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) } }
}

// The rail. setup=true only when the user asked ("set it up"/"install"/"use it").
export async function fetchRepoRail(query, { setup = false, open = true, onLog = () => {} } = {}) {
  onLog(`searching GitHub for "${query}"`)
  const items = await searchRepo(query)
  if (!items.length) return { ok: false, message: `I searched GitHub but found nothing for "${query}".` }
  const top = items[0]
  onLog(`top result: ${top.name} ★${top.stars} — cloning`)
  const dir = await cloneRepo(top.clone, top.name)
  const stack = detectStack(dir)
  let setupRes = null
  if (setup && stack.setupCmd) { onLog(`setting up (${stack.setupHuman})`); setupRes = await setupRepo(dir, stack) }
  if (open) { try { await pexec('open', [dir], { timeout: 8000 }) } catch {} }
  const alts = items.slice(1, 3).map(r => `${r.name} ★${r.stars}`).join(', ')
  const lines = [
    `Done — got ${top.name} (★${top.stars}${top.lang ? ', ' + top.lang : ''}): ${top.desc}`,
    `Cloned to ${dir} (opened in Finder).`,
    stack.stack !== 'plain files' ? `It's a ${stack.stack} project.` : `No standard toolchain files — plain code.`,
    setupRes ? (setupRes.ok ? `Dependencies installed ✓ (${stack.setupHuman}).` : `Setup hit a problem: ${setupRes.error}`) : (setup ? '' : stack.setupHuman ? `Say "set it up" and I'll run ${stack.setupHuman}.` : ''),
    stack.run ? `To run it: cd ${dir} && ${stack.run} — I don't execute repo code myself; that stays your call.` : '',
    alts ? `(Other matches: ${alts} — tell me if you meant one of those.)` : '',
  ].filter(Boolean)
  return { ok: true, repo: top, dir, stack: stack.stack, setup: setupRes, message: lines.join('\n') }
}
