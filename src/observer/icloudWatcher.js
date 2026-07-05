import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { updateHealth, updateLocation, updateMusic } from '../state/currentState.js'

const JUNIOR_DIR = path.join(homedir(), '.junior')
const ICLOUD_JUNIOR = path.join(
  homedir(), 'Library', 'Mobile Documents',
  'iCloud~dk~simonbs~Scriptable', 'Documents', 'Junior'
)

function readCurrentActivity() {
  try {
    return JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'current_activity.json'), 'utf8'))
  } catch { return {} }
}

function writeCurrentActivity(data) {
  try {
    data.updatedAt = new Date().toISOString()
    fs.writeFileSync(path.join(JUNIOR_DIR, 'current_activity.json'), JSON.stringify(data, null, 2))
  } catch {}
}

function loadBehavioralModel() {
  try {
    return JSON.parse(fs.readFileSync(path.join(JUNIOR_DIR, 'memory', 'behavioral_model.json'), 'utf8'))
  } catch { return {} }
}

function readHealthSnapshot() {
  const candidates = [
    path.join(ICLOUD_JUNIOR, 'health_snapshot.json'),
    path.join(ICLOUD_JUNIOR, 'health_snapshot.txt'),
    path.join(ICLOUD_JUNIOR, '{.txt'),
  ]
  for (const filePath of candidates) {
    try {
      const raw  = fs.readFileSync(filePath, 'utf8')
      // Shortcut writes invalid JSON when HealthKit returns nil: `"field": ,`
      // Coerce those to null so JSON.parse succeeds
      const cleaned = raw.replace(/:\s*,/g, ': null,').replace(/:\s*\n/g, ': null\n')
      const snap = JSON.parse(cleaned)
      // Use file mtime if sampledAt/writtenAt is missing or empty
      const ts   = (snap.writtenAt || snap.sampledAt || '').trim() || fs.statSync(filePath).mtime.toISOString()
      // No age filter — app shows "last updated X days ago" banner instead
      return {
        writtenAt:       ts,
        heartRate:       snap.heartRate       ?? snap.heart_rate    ?? null,
        restingHR:       snap.restingHR       ?? snap.resting_hr    ?? null,
        hrv:             snap.hrv             ?? null,
        steps:           snap.steps           ?? null,
        activeCalories:  snap.activeCalories  ?? snap.activeEnergy  ?? null,
        bloodOxygen:     snap.bloodOxygen     ?? snap.blood_oxygen  ?? null,
        respiratoryRate: snap.respiratoryRate ?? null,
      }
    } catch {}
  }
  return null
}

function readTodayIphoneLog() {
  try {
    const today = new Date().toISOString().split('T')[0]
    const files = fs.readdirSync(ICLOUD_JUNIOR).filter(f => f.startsWith(`iphone_log_${today}`))
    if (!files.length) return []
    const latest = files.sort().pop()
    const raw = fs.readFileSync(path.join(ICLOUD_JUNIOR, latest), 'utf8')
    return raw.trim().split('\n').filter(Boolean).map(l => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch { return [] }
}

function readNowPlaying() {
  try {
    const np = JSON.parse(fs.readFileSync(path.join(ICLOUD_JUNIOR, 'now_playing.json'), 'utf8'))
    const ageMs = Date.now() - new Date(np.writtenAt ?? 0).getTime()
    if (ageMs > 10 * 60000) return null
    return np
  } catch { return null }
}

async function checkHealthThresholds(snap) {
  if (!snap?.heartRate) return
  const model = loadBehavioralModel()
  const baseline = model?.health?.avgRestingHR
  if (!baseline) return

  // Elevated HR at rest (140% of baseline, and not a workout context)
  if (snap.heartRate > baseline * 1.4) {
    const activity = readCurrentActivity()
    if (activity?.now?.classification === 'workout') return

    try {
      const { sendProactiveMessage } = await import('./activitySynthesizer.js')
      await sendProactiveMessage(
        `HR at ${Math.round(snap.heartRate)}bpm — elevated vs your ${Math.round(baseline)}bpm baseline. Everything okay?`,
        'high'
      )
    } catch {}
  }
}

export function startICloudWatcher() {
  if (!fs.existsSync(ICLOUD_JUNIOR)) {
    console.log('[icloud-watcher] Scriptable folder not found — skipping')
    return
  }

  // Read current state on startup — fs.watch only sees changes after it starts
  const snap = readHealthSnapshot()
  if (snap) {
    const activity = readCurrentActivity()
    activity.context = activity.context ?? {}
    activity.context.health = snap
    writeCurrentActivity(activity)
    console.log(`[icloud-watcher] health snapshot loaded on startup (HR: ${snap.heartRate ?? '?'}, steps: ${snap.steps ?? '?'})`)
  }
  const iphoneEntries = readTodayIphoneLog()
  const latestIphone  = iphoneEntries[iphoneEntries.length - 1]
  if (latestIphone) {
    const activity = readCurrentActivity()
    activity.context = activity.context ?? {}
    activity.context.iphone = {
      location: latestIphone.place ?? latestIphone.location ?? null,
      battery:  latestIphone.battery ?? null,
      charging: latestIphone.charging ?? null,
      lastSeen: latestIphone.ts,
    }
    writeCurrentActivity(activity)
  }

  // Debounce map: filename → pending timer. iCloud fires 100s of metadata events
  // per sync cycle — we only process after 5s of silence per file.
  const _debounceTimers = {}

  function debounced(filename, fn) {
    clearTimeout(_debounceTimers[filename])
    _debounceTimers[filename] = setTimeout(fn, 5000)
  }

  fs.watch(ICLOUD_JUNIOR, (eventType, filename) => {
    if (!filename) return

    if (filename === 'health_snapshot.json' || filename === 'health_snapshot.txt' || filename === '{.txt') {
      debounced(filename, () => {
        const snap = readHealthSnapshot()
        if (snap) {
          const activity = readCurrentActivity()
          activity.context = activity.context ?? {}
          activity.context.health = snap
          writeCurrentActivity(activity)
          updateHealth(snap)
          checkHealthThresholds(snap).catch(() => {})
          console.log(`[icloud-watcher] health snapshot updated (HR: ${snap.heartRate ?? '?'})`)
          // Closure: significant active calories indicate a workout happened
          const calories = snap.activeCalories ?? snap.activeEnergy ?? 0
          if (snap.workoutType || snap.exerciseMinutes > 10 || calories > 200) {
            import('./closureMatcher.js').catch(() => import('../memory/closureMatcher.js'))
              .then(m => m.checkClosure({ kind: 'workout', ts: new Date().toISOString() }).catch(() => {}))
              .catch(() => {})
          }
        }
      })
    }

    if (filename.startsWith('iphone_log_')) {
      debounced(filename, () => {
        const entries = readTodayIphoneLog()
        const latest  = entries[entries.length - 1]
        if (latest) {
          const activity = readCurrentActivity()
          activity.context = activity.context ?? {}
          activity.context.iphone = {
            location:  latest.place ?? latest.location ?? null,
            battery:   latest.battery ?? null,
            charging:  latest.charging ?? null,
            lastSeen:  latest.ts,
          }
          writeCurrentActivity(activity)
          const loc = latest.place ?? latest.location
          if (loc) updateLocation({ ...loc, lastSeen: latest.ts })
        }
      })
    }

    if (filename === 'now_playing.json') {
      debounced(filename, () => {
        const np = readNowPlaying()
        const activity = readCurrentActivity()
        activity.context = activity.context ?? {}
        activity.context.music = np
        writeCurrentActivity(activity)
        if (np) updateMusic({ title: np.title, artist: np.artist, source: 'icloud' })
      })
    }
  })

  console.log('[icloud-watcher] watching Scriptable iCloud folder')
}
