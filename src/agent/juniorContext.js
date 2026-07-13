// juniorContext — the SHARED CONSCIOUSNESS every faculty draws on.
//
// Manvir: "integrate all tools with each other — whatever we can use together — that's basically
// everything. A single mind using its whole body, not one finger at a time."
//
// So instead of each tool acting blind, this assembles ONE structured picture of what Junior knows
// right now — who Manvir is, where he is, the time/weather, what he likes, his budget habits, what
// he's focused on, who matters to him — pulled from ALL his memory/state files. Any faculty (web
// agent, product reasoning, messaging, planning) injects the relevant slice so its decisions are
// informed by the whole of Junior, and its results can feed back. Every source is best-effort: a
// missing file just drops that slice, never breaks the caller.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const J = (name) => { try { return JSON.parse(fs.readFileSync(path.join(homedir(), '.junior', name), 'utf8')) } catch { return null } }

// Gather everything relevant into one object. Cached briefly so repeated reads in a task are cheap.
let _cache = null, _at = 0
export async function assembleContext({ fresh = false } = {}) {
  if (!fresh && _cache && Date.now() - _at < 10000) return _cache
  const ctx = {}

  // Identity (profile.js — the one source of truth for "who owns this Junior")
  try { const { getProfile } = await import('../profile.js'); const p = getProfile(); ctx.identity = { name: p.name, city: p.city, email: p.email, phone: p.phone } } catch {}

  // Where / when / weather (world_state)
  const w = J('world_state.json')
  if (w) {
    ctx.place = w.location?.area || w.location?.district || ctx.identity?.city || ''
    ctx.coords = (w.location?.lat && w.location?.lon) ? { lat: w.location.lat, lon: w.location.lon } : null
    ctx.weather = w.weather ? (w.weather.summary || w.weather.condition || `${w.weather.temp ?? ''}${w.weather.temp != null ? '°C' : ''}`.trim()) : ''
    ctx.calendarNext = (Array.isArray(w.calendar) ? w.calendar[0] : w.calendar?.next) || null
    ctx.activity = w.activity?.current || w.activity || ''
  }

  // Who he is right now + what he likes (the live personal model)
  const mp = J('manvir_profile.json')
  if (mp) {
    ctx.focus = mp.current_focus || ''
    ctx.mood = mp.mood_today || ''
    ctx.projects = mp.active_projects || []
    ctx.people = mp.key_people || []
    ctx.interests = mp.purchase_interests || []
    ctx.spending = mp.spending_signals || mp.spending || []
    ctx.patterns = mp.patterns || []
    ctx.openItems = mp.open_items || []
  }

  // Settings/preferences (tone, etc.)
  const prefs = J('preferences.json')
  if (prefs) ctx.prefs = { emailTone: prefs.email?.tone, draftMode: prefs.email?.draftMode }

  // Working memory (current focus/mood/decisions this session)
  try { const wm = await import('../memory/workingMemory.js'); if (wm.getWorking) { const g = wm.getWorking(); if (g) ctx.working = { focus: g.focus, mood: g.mood, followUps: g.followUps } } } catch {}

  _cache = ctx; _at = Date.now()
  return ctx
}

// Render a COMPACT context slice for injecting into an LLM prompt. `purpose` tunes what's surfaced so
// prompts stay small: 'shopping' leads with budget/interests + delivery place; 'general'/'web' leads
// with identity + place + current focus.
// Coerce any memory field (array / object / string) into a short list of strings for a prompt.
function toList(v, n = 4) {
  if (!v) return []
  let items = Array.isArray(v) ? v : (typeof v === 'object' ? Object.values(v) : [v])
  return items.map(x => typeof x === 'string' ? x : (x?.name || x?.label || JSON.stringify(x))).filter(Boolean).map(s => String(s).slice(0, 60)).slice(0, n)
}

export async function contextForPrompt(purpose = 'general', { ctx = null } = {}) {
  const c = ctx || await assembleContext()
  const L = []
  const who = [c.identity?.name, c.place && `in ${c.place}`].filter(Boolean).join(', ')
  if (who) L.push(`User: ${who}.`)

  if (purpose === 'web') {
    // Minimal — just enough for form-fills (name/city/delivery) without distracting a small model.
    if (c.place || c.identity?.city) L.push(`City/delivery: ${c.place || c.identity.city}.`)
    return L.join(' ')
  }
  if (purpose === 'shopping' || purpose === 'buy') {
    if (c.place || c.identity?.city) L.push(`Deliver to: ${c.place || c.identity.city}.`)
    const interests = toList(c.interests, 6); if (interests.length) L.push(`Interested in: ${interests.join(', ')}.`)
    const spend = toList(c.spending, 3); if (spend.length) L.push(`Spending signals: ${spend.join('; ')}.`)
    L.push(`Budget-conscious; values good ratings and value for money.`)
  } else {
    if (c.focus) L.push(`Focused on: ${c.focus}.`)
    const proj = toList(c.projects, 3); if (proj.length) L.push(`Projects: ${proj.join(', ')}.`)
    if (c.weather) L.push(`Weather: ${c.weather}.`)
    const ppl = toList(c.people, 4); if (ppl.length) L.push(`Key people: ${ppl.join(', ')}.`)
  }
  return L.join(' ')
}
