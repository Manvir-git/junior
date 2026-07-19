// mediaRegistry.js — lets a TOOL's on-disk artifact (a screenshot, a generated image/chart) be shown
// IN the chat. A tool returns a local path; we register it → a short token; the app loads it from
// /media/<token>. Without this, "take a screenshot and send it to me" had nowhere to put the image.
//
// PERSISTENT (2026-07-18): the first version was in-memory with a 15-MINUTE TTL — every app restart
// or history scroll showed dead images ("phone shows nothing" — Manvir). Now each artifact is COPIED
// into ~/.junior/chat_media/ and the token map lives in index.json: chat images survive restarts and
// stay loadable for 30 days, like a real messenger.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { homedir } from 'os'

const DIR = path.join(homedir(), '.junior', 'chat_media')
const INDEX = path.join(DIR, 'index.json')
const TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX = 500

function loadIndex() {
  try { return JSON.parse(fs.readFileSync(INDEX, 'utf8')) } catch { return {} }
}
function saveIndex(ix) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(INDEX, JSON.stringify(ix)) } catch {}
}
function prune(ix) {
  const now = Date.now()
  const entries = Object.entries(ix).sort((a, b) => b[1].at - a[1].at)
  for (const [k, v] of entries) {
    const dead = now - v.at > TTL_MS || entries.indexOf([k, v]) >= MAX
    if (now - v.at > TTL_MS) { try { fs.unlinkSync(v.path) } catch {}; delete ix[k] }
  }
  // cap count
  const alive = Object.entries(ix).sort((a, b) => b[1].at - a[1].at)
  for (const [k, v] of alive.slice(MAX)) { try { fs.unlinkSync(v.path) } catch {}; delete ix[k] }
  return ix
}

/** Register a local media path → token. COPIES the file into the persistent store. */
export function registerMedia(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null
    fs.mkdirSync(DIR, { recursive: true })
    const token = crypto.randomBytes(24).toString('base64url')
    const ext = path.extname(filePath) || '.bin'
    const dest = path.join(DIR, token + ext)
    fs.copyFileSync(filePath, dest)
    const ix = prune(loadIndex())
    ix[token] = { path: dest, orig: filePath, at: Date.now() }
    saveIndex(ix)
    return token
  } catch { return null }
}

/** Resolve a token → { path, contentType } or null. Disk-backed: survives restarts. */
export function resolveMedia(token) {
  const ix = loadIndex()
  const v = ix[String(token || '')]
  if (!v || !fs.existsSync(v.path)) return null
  const ext = (v.path.split('.').pop() || '').toLowerCase()
  const contentType = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/mp4' }[ext] || 'application/octet-stream'
  return { path: v.path, contentType }
}

/** The most recent registered artifact (optionally filtered: "video"/"image") — for "save that". */
export function lastArtifact(kind = null) {
  const ix = loadIndex()
  const entries = Object.values(ix).sort((a, b) => b.at - a.at)
  for (const v of entries) {
    if (!fs.existsSync(v.path)) continue
    const isVid = /\.(mov|mp4|m4v)$/i.test(v.path)
    if (kind && /vid|record/i.test(kind) && !isVid) continue
    if (kind && /im(g|age)|photo|screen ?shot|pic/i.test(kind) && isVid) continue
    return v.path
  }
  return null
}

/** Pull a screenshot/image path out of a tool's text result, if it produced one. */
export function imagePathFromToolResult(result) {
  const s = String(result || '')
  const m = s.match(/([\/~][\w./ -]+\.(?:png|jpe?g|gif|webp))/i)
  return m ? m[1].replace(/^~/, process.env.HOME || '') : null
}
