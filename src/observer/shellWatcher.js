import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { logEvent } from '../events/logEvent.js'

const HIST_PATH = path.join(homedir(), '.zsh_history')

function classifyCommand(cmd) {
  if (/^git commit/.test(cmd))                              return 'commit'
  if (/^git /.test(cmd))                                    return 'git'
  if (/^npm |^node |^npx /.test(cmd))                      return 'node'
  if (/^pm2 /.test(cmd))                                    return 'process_management'
  if (/^python|^pip/.test(cmd))                             return 'python'
  if (/^curl /.test(cmd))                                   return 'network'
  if (/^brew /.test(cmd))                                   return 'system'
  if (/^(cd|ls|pwd|mkdir|rm|cp|mv|cat|find|grep) /.test(cmd)) return 'navigation'
  return 'other'
}

function updateActivityFromShell(cmd, category) {
  try {
    const actFile = path.join(homedir(), '.junior', 'current_activity.json')
    const activity = fs.existsSync(actFile)
      ? JSON.parse(fs.readFileSync(actFile, 'utf8'))
      : {}

    const shellCtx = activity.shellContext ?? {}
    shellCtx.lastCommand = cmd
    shellCtx.lastCategory = category
    shellCtx.lastTs = new Date().toISOString()

    if (category === 'commit') {
      const msg = cmd.replace(/^git commit\s+-[a-zA-Z]+\s*"?/, '').replace(/"$/, '').trim()
      shellCtx.lastCommitMessage = msg
      shellCtx.justCompleted = true
      shellCtx.completionTs = new Date().toISOString()
    }

    activity.shellContext = shellCtx
    activity.updatedAt = new Date().toISOString()
    fs.writeFileSync(actFile, JSON.stringify(activity, null, 2))
  } catch {}
}

export function startShellWatcher() {
  if (!fs.existsSync(HIST_PATH)) {
    console.log('[shell-watcher] ~/.zsh_history not found — skipping')
    return
  }

  let lastSize = fs.statSync(HIST_PATH).size

  fs.watch(HIST_PATH, (eventType) => {
    if (eventType !== 'change') return
    try {
      const newSize = fs.statSync(HIST_PATH).size
      if (newSize <= lastSize) return

      const fd = fs.openSync(HIST_PATH, 'r')
      const buffer = Buffer.alloc(newSize - lastSize)
      fs.readSync(fd, buffer, 0, buffer.length, lastSize)
      fs.closeSync(fd)
      lastSize = newSize

      const newCommands = buffer.toString('utf8')
        .split('\n')
        .map(l => l.replace(/^: \d+:\d+;/, '').trim())
        .filter(l => l && !l.startsWith(':'))

      for (const cmd of newCommands) {
        const category = classifyCommand(cmd)
        logEvent('work', 'shell_command', {
          command: cmd,
          category,
        }, 'shell_watcher').catch(() => {})

        if (category !== 'navigation') {
          updateActivityFromShell(cmd, category)
        }

        console.log(`[shell-watcher] ${category}: ${cmd.slice(0, 80)}`)
      }
    } catch {}
  })

  console.log('[shell-watcher] watching ~/.zsh_history')
}
