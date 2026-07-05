import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { resolveMood } from './moodResolver.js'
import { captureContext } from './contextCapture.js'
import { writeJsonAtomic } from '../utils/atomicWrite.js'

const CURRENT_STATE_FILE = path.join(homedir(), '.junior', 'current_state.json')

export async function updateMoodSignal(trackEvent) {
  const context = captureContext()
  const { primary, all, source } = await resolveMood(
    trackEvent.title,
    trackEvent.artist,
    context
  )

  try {
    const raw          = fs.readFileSync(CURRENT_STATE_FILE, 'utf8')
    const currentState = JSON.parse(raw)

    if (!currentState.music) currentState.music = {}
    currentState.music.currentMood  = primary ?? null
    currentState.music.allMoods     = all ?? []
    currentState.music.moodSource   = source
    currentState.music.moodContext  = {
      timeOfDay:     context.timeOfDay,
      activeApp:     context.activeApp,
      activityLevel: context.activityLevel,
    }
    currentState.music.moodUpdatedAt = new Date().toISOString()

    // Race-safe: current_state.json is also written by state/currentState.js in another process.
    // Unique-temp atomic write prevents the .tmp rename collision (ENOENT) that was dropping writes.
    writeJsonAtomic(CURRENT_STATE_FILE, currentState)

    console.log(`[moodWriter] ${trackEvent.artist} → mood: ${primary} (${source})`)
  } catch (err) {
    console.warn('[moodWriter] failed to write current_state:', err.message)
  }

  return { primary, all, source }
}
