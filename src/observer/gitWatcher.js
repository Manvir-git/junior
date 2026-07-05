import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { logEvent } from '../events/logEvent.js'

const JUNIOR_DIR = path.join(homedir(), '.junior')

function updateCurrentActivity(patch) {
  try {
    const actFile = path.join(JUNIOR_DIR, 'current_activity.json')
    const activity = fs.existsSync(actFile)
      ? JSON.parse(fs.readFileSync(actFile, 'utf8'))
      : {}
    Object.assign(activity, patch)
    activity.updatedAt = new Date().toISOString()
    fs.writeFileSync(actFile, JSON.stringify(activity, null, 2))
  } catch {}
}

function startGitWatcher(repoPath) {
  const commitMsgPath = path.join(repoPath, '.git', 'COMMIT_EDITMSG')
  if (!fs.existsSync(commitMsgPath)) return

  let lastMsg = ''
  try { lastMsg = fs.readFileSync(commitMsgPath, 'utf8').trim() } catch {}

  fs.watch(commitMsgPath, () => {
    try {
      const msg = fs.readFileSync(commitMsgPath, 'utf8').trim()
      // Skip empty, comment-only, or identical messages
      if (!msg || msg === lastMsg) return
      const firstLine = msg.split('\n').find(l => l && !l.startsWith('#'))?.trim()
      if (!firstLine) return
      if (firstLine === lastMsg) return
      lastMsg = firstLine

      const repo = path.basename(repoPath)
      logEvent('work', 'git_commit', {
        message:  firstLine,
        repo,
        fullMessage: msg.slice(0, 500),
      }, 'git_watcher').catch(() => {})

      // Append to today's completed list
      try {
        const actFile = path.join(JUNIOR_DIR, 'current_activity.json')
        const activity = fs.existsSync(actFile)
          ? JSON.parse(fs.readFileSync(actFile, 'utf8'))
          : {}
        const today = activity.today ?? {}
        const completed = today.completedThings ?? []
        if (!completed.includes(firstLine)) completed.push(firstLine)
        today.completedThings = completed.slice(-20)
        activity.today = today
        activity.shellContext = {
          ...(activity.shellContext ?? {}),
          lastCommitMessage: firstLine,
          justCompleted: true,
          completionTs: new Date().toISOString(),
        }
        activity.updatedAt = new Date().toISOString()
        fs.writeFileSync(actFile, JSON.stringify(activity, null, 2))
      } catch {}

      console.log(`[git-watcher] commit in ${repo}: ${firstLine}`)
    } catch {}
  })

  console.log(`[git-watcher] watching ${path.basename(repoPath)}`)
}

export function startAllGitWatchers() {
  const repos = [
    path.join(homedir(), 'Documents', 'junior'),
  ]

  // Also watch any repos recently seen in focus_events (opportunistic — tail only)
  try {
    const focusFile = path.join(JUNIOR_DIR, 'focus_events.jsonl')
    const today = new Date().toISOString().split('T')[0]
    const stat  = fs.statSync(focusFile)
    const readSize = Math.min(32 * 1024, stat.size)  // 32KB tail — enough for recent events
    const buf = Buffer.alloc(readSize)
    const fd  = fs.openSync(focusFile, 'r')
    fs.readSync(fd, buf, 0, readSize, stat.size - readSize)
    fs.closeSync(fd)
    const lines = buf.toString('utf8').split('\n').filter(Boolean)
    const docPaths = new Set()
    for (const l of (stat.size > readSize ? lines.slice(1) : lines)) {
      try {
        const e = JSON.parse(l)
        if (!e.ts?.startsWith(today)) continue
        const doc = e.document
        if (doc && !doc.includes('/.git/')) {
          const gitRoot = doc.replace(/\/[^/]+$/, '')
          if (fs.existsSync(path.join(gitRoot, '.git'))) docPaths.add(gitRoot)
        }
      } catch {}
    }
    for (const p of docPaths) {
      if (!repos.includes(p)) repos.push(p)
    }
  } catch {}

  for (const repo of repos) {
    if (fs.existsSync(path.join(repo, '.git'))) {
      startGitWatcher(repo)
    }
  }
}
