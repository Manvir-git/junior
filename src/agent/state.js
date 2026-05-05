import fs from 'fs'
import path from 'path'
import os from 'os'

const STATE_DIR = path.join(os.homedir(), '.junior')
const STATE_FILE = path.join(STATE_DIR, 'state.json')

const DEFAULT_STATE = {
  conversation: [],
  pendingDraft: null,
  lastEmailCheck: null,
  lastFetchedResults: [],
}

function loadState() {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true })
  if (!fs.existsSync(STATE_FILE)) return { ...DEFAULT_STATE }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return { ...DEFAULT_STATE }
  }
}

function saveState(state) {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
}

export { loadState, saveState }