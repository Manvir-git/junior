import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const JUNIOR_DIR         = path.join(homedir(), '.junior')
const SCREEN_CONTEXT_FILE = path.join(JUNIOR_DIR, 'screen_context.json')
const CURRENT_STATE_FILE  = path.join(JUNIOR_DIR, 'current_state.json')
const FOCUS_EVENTS_FILE   = path.join(JUNIOR_DIR, 'focus_events.jsonl')

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) }
  catch { return null }
}

export function getTimeOfDay(hour) {
  if (hour >= 6  && hour <= 11) return 'morning'
  if (hour >= 12 && hour <= 17) return 'afternoon'
  if (hour >= 18 && hour <= 22) return 'evening'
  return 'night'
}

export function getActivityLevel(screenContext, timeSinceLastEventMs) {
  if (screenContext?.isTyping === true) return 'typing'
  if (timeSinceLastEventMs < 3 * 60 * 1000) return 'active'
  return 'stale'
}

function getTimeSinceLastFocusEvent() {
  try {
    const content = fs.readFileSync(FOCUS_EVENTS_FILE, 'utf8')
    const lines   = content.trim().split('\n').filter(Boolean)
    if (!lines.length) return 999999
    const last    = JSON.parse(lines[lines.length - 1])
    const ts      = last.ts ?? last.timestamp
    if (!ts) return 999999
    return Date.now() - new Date(ts).getTime()
  } catch {
    return 999999
  }
}

export function captureContext() {
  const screenContext  = readJson(SCREEN_CONTEXT_FILE) ?? {}
  const currentState   = readJson(CURRENT_STATE_FILE)  ?? {}
  const now            = new Date()
  const hour           = now.getHours()
  const timeSinceLast  = getTimeSinceLastFocusEvent()

  return {
    timestamp:       now.toISOString(),
    timeOfDay:       getTimeOfDay(hour),
    hour,
    activeApp:       screenContext.app          ?? null,
    appContext:      screenContext.contentType  ?? null,
    windowTitle:     screenContext.windowTitle  ?? null,
    isTyping:        screenContext.isTyping      ?? false,
    activityLevel:   getActivityLevel(screenContext, timeSinceLast),
    musicWasPlaying: currentState.music?.playing ?? false,
    previousTrack:   currentState.music?.title   ?? null,
  }
}
