import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WORKING_FILE = path.join(__dirname, 'working.json')

function readWorking() {
  try { return JSON.parse(fs.readFileSync(WORKING_FILE, 'utf8')) } catch { return blankWorking() }
}

function blankWorking() {
  return {
    date: new Date().toISOString().split('T')[0],
    currentFocus: null,
    todayPlan: [],
    pendingFollowUps: [],
    recentDecisions: [],
    activeContext: null,
    todayMoodSignal: null,
    lastInteractionSummary: null,
  }
}

function save(data) {
  fs.writeFileSync(WORKING_FILE, JSON.stringify(data, null, 2))
}

export function setFocus(what) {
  const w = readWorking()
  w.currentFocus = what
  save(w)
}

export function addFollowUp(item) {
  const w = readWorking()
  if (!Array.isArray(w.pendingFollowUps)) w.pendingFollowUps = []
  w.pendingFollowUps.push(item)
  save(w)
}

export function addDecision(decision) {
  const w = readWorking()
  if (!Array.isArray(w.recentDecisions)) w.recentDecisions = []
  w.recentDecisions.push(decision)
  if (w.recentDecisions.length > 5) w.recentDecisions = w.recentDecisions.slice(-5)
  save(w)
}

export function setMood(signal) {
  const w = readWorking()
  w.todayMoodSignal = signal
  save(w)
}

export function getWorking() {
  return readWorking()
}

export function clearWorking() {
  save(blankWorking())
  console.log('[working-memory] cleared for today')
}
