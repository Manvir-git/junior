import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const PERMISSIONS_FILE = path.join(homedir(), '.junior', 'reading_permissions.json')

const DEFAULT_PERMISSIONS = {
  mode: 'all',
  blocked: [],
  deepReadAll: true,
  updatedAt: null,
}

export function getPermissions() {
  try { return JSON.parse(fs.readFileSync(PERMISSIONS_FILE, 'utf8')) }
  catch { return { ...DEFAULT_PERMISSIONS } }
}

export function savePermissions(perms) {
  perms.updatedAt = new Date().toISOString()
  const dir = path.dirname(PERMISSIONS_FILE)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(PERMISSIONS_FILE, JSON.stringify(perms, null, 2))
}

export function blockApp(appName) {
  const perms = getPermissions()
  const normalized = appName.toLowerCase().trim()
  if (!perms.blocked.includes(normalized)) perms.blocked.push(normalized)
  savePermissions(perms)
}

export function unblockApp(appName) {
  const perms = getPermissions()
  const normalized = appName.toLowerCase().trim()
  perms.blocked = perms.blocked.filter(b => b !== normalized)
  savePermissions(perms)
}

export function clearAllBlocks() {
  savePermissions({ ...DEFAULT_PERMISSIONS })
}

export function setMode(mode) {
  const perms = getPermissions()
  perms.mode = mode
  savePermissions(perms)
}

export function canRead(appName) {
  const perms = getPermissions()
  if (perms.mode === 'blind') return false
  const normalized = appName.toLowerCase().trim()
  return !perms.blocked.some(b => normalized.includes(b) || b.includes(normalized))
}

export function getReadingStatus() {
  const perms = getPermissions()
  return {
    mode: perms.mode,
    blocked: perms.blocked,
    isReadingEverything: perms.blocked.length === 0 && perms.mode !== 'blind',
  }
}
