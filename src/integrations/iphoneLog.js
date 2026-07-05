import fs from 'fs'
import path from 'path'
import os from 'os'
import { logEvent } from '../events/logEvent.js'

const ICLOUD_BASE = path.join(
  os.homedir(),
  'Library/Mobile Documents/iCloud~dk~simonbs~Scriptable/Documents/Junior'
)

// SCRIPTABLE_ICLOUD_DIR env var overrides iCloud path for testing / local dev
export function getICloudDir() {
  if (process.env.SCRIPTABLE_ICLOUD_DIR) {
    const override = process.env.SCRIPTABLE_ICLOUD_DIR
    if (fs.existsSync(override)) return override
  }
  if (!fs.existsSync(ICLOUD_BASE)) return null
  return ICLOUD_BASE
}

function todayStr() {
  return new Date().toISOString().split('T')[0]
}

function readLog(dir, date) {
  try {
    const file = path.join(dir, `iphone_log_${date}.jsonl`)
    return fs.readFileSync(file, 'utf8')
      .trim().split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

function readNowPlaying(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'now_playing.json'), 'utf8')
    const np  = JSON.parse(raw)
    const ageMs = Date.now() - new Date(np.writtenAt).getTime()
    if (ageMs > 10 * 60 * 1000) return null  // stale
    return { title: np.title, artist: np.artist, app: np.app || 'apple_music' }
  } catch { return null }
}

function readHealthSnapshot(dir) {
  const candidates = [
    path.join(dir, 'health_snapshot.txt'),
    path.join(dir, 'health_snapshot.json'),
  ]
  for (const filePath of candidates) {
    try {
      const raw  = fs.readFileSync(filePath, 'utf8')
      const snap = JSON.parse(raw)
      // Use file mtime as fallback when sampledAt/writtenAt is missing or empty
      const ts = (snap.writtenAt || snap.sampledAt) || fs.statSync(filePath).mtime.toISOString()
      const ageMs = Date.now() - new Date(ts).getTime()
      if (ageMs > 24 * 60 * 60 * 1000) continue  // older than 24h → try next
      return {
        writtenAt:      ts,
        heartRate:      snap.heartRate      ?? snap.heart_rate     ?? null,
        restingHR:      snap.restingHR      ?? snap.resting_hr     ?? null,
        hrv:            snap.hrv            ?? null,
        steps:          snap.steps          ?? null,
        activeCalories: snap.activeCalories ?? snap.activeEnergy   ?? null,
        bloodOxygen:    snap.bloodOxygen    ?? snap.blood_oxygen   ?? null,
        respiratoryRate: snap.respiratoryRate ?? null,
        source:         'icloud_health_snapshot',
      }
    } catch {}
  }
  return null
}

export async function readTodayIphoneLog() {
  const dir = getICloudDir()
  if (!dir) return []
  return readLog(dir, todayStr())
}

function readHealthFromLog(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const h = entries[i].health
    if (!h || h.available === false) continue
    if (h.heartRate == null && h.steps == null) continue
    return {
      writtenAt:       entries[i].ts,
      heartRate:       h.heartRate       ?? null,
      restingHR:       h.restingHR       ?? null,
      hrv:             h.hrv             ?? null,
      steps:           h.steps           ?? null,
      activeCalories:  h.activeCalories  ?? h.activeEnergy ?? null,
      bloodOxygen:     h.bloodOxygen     ?? null,
      respiratoryRate: h.respiratoryRate ?? null,
      source:          'iphone_log',
    }
  }
  return null
}

export async function getLatestIphoneSnapshot() {
  const entries = await readTodayIphoneLog()
  if (!entries.length) return null

  const last = entries[entries.length - 1]
  const ageMinutes = Math.round((Date.now() - new Date(last.ts).getTime()) / 60000)

  const dir = getICloudDir()
  const currentlyPlaying = dir ? readNowPlaying(dir) : null
  const healthSnap = (dir ? readHealthSnapshot(dir) : null) ?? readHealthFromLog(entries)

  return {
    ...last,
    ageMinutes,
    stale: ageMinutes > 120,
    currentlyPlaying,
    healthSnap,
  }
}

export async function ingestIphoneLog(date = todayStr()) {
  const dir = getICloudDir()
  if (!dir) return { workouts: 0, locations: 0, songs: 0 }

  const entries = readLog(dir, date)
  if (!entries.length) return { workouts: 0, locations: 0, songs: 0 }

  const counts = { workouts: 0, locations: 0, songs: 0 }
  let prev = null

  for (const entry of entries) {
    // MUSIC — only log entries where the Shortcut wrote a fresh track
    const curMusic = entry.music
    if (curMusic?.fresh && curMusic?.title && curMusic?.artist) {
      const prevMusic = prev?.music
      const changed = !prevMusic?.fresh ||
        prevMusic.title  !== curMusic.title ||
        prevMusic.artist !== curMusic.artist
      if (changed) {
        await logEvent('music', 'song_played', {
          title:    curMusic.title,
          artist:   curMusic.artist,
          source:   'iphone_shortcut',
          app:      curMusic.app || 'apple_music',
          playedAt: entry.ts,
        }, 'iphone_log').catch(() => {})
        counts.songs++
      }
    }

    // LOCATION change detection
    const prevArea = prev?.location?.area
    const curArea  = entry.location?.area
    if (curArea && curArea !== 'unknown' && curArea !== prevArea) {
      await logEvent('location', 'location_update', {
        area:     entry.location.area,
        district: entry.location.district ?? null,
        lat:      entry.location.lat,
        lon:      entry.location.lon,
      }, 'iphone_log').catch(() => {})
      counts.locations++
    }

    // HEALTH snapshot — from Scriptable HealthKit read
    if (entry.health && entry.health.available !== false) {
      await logEvent('health', 'health_snapshot', {
        heartRate: entry.health.heartRate,
        steps:     entry.health.steps,
        source:    'scriptable_healthkit',
      }, 'iphone_log').catch(() => {})
    }

    // WORKOUT from explicit workout field
    if (entry.workout) {
      await logEvent('workout', 'workout_session', {
        ...entry.workout,
      }, 'iphone_log').catch(() => {})
      counts.workouts++
    }

    // NFC workout events
    if (entry.nfcEvent?.domain === 'workout') {
      await logEvent('workout', entry.nfcEvent.event, {
        source: 'nfc_tag',
        ts:     entry.ts,
      }, 'iphone_log').catch(() => {})
      if (entry.nfcEvent.event === 'workout_start') counts.workouts++
    }

    // LOW BATTERY
    if (entry.battery?.level != null && !entry.battery.charging) {
      const pct = entry.battery.level <= 1
        ? entry.battery.level * 100
        : entry.battery.level
      if (pct < 20) {
        await logEvent('mobile', 'low_battery', {
          level: Math.round(pct),
        }, 'iphone_log').catch(() => {})
      }
    }

    prev = entry
  }

  return counts
}
