import '../utils/processGuard.js'
import express from 'express'
import cors from 'cors'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { logEvent } from '../events/logEvent.js'
import { onIphonePing, updateIphoneBatteryCache } from '../observer/proactiveHooks.js'

const app = express()
const PORT = 3847
const JUNIOR_DIR = path.join(homedir(), '.junior')

app.use(cors())
app.use(express.json())

// POST /health — iPhone/Watch health events (sleep, HR, steps, HRV)
app.post('/health', (req, res) => {
  const body = req.body || {}
  const entry = { ...body, ts: new Date().toISOString() }
  fs.appendFileSync(path.join(JUNIOR_DIR, 'mobile_events.jsonl'), JSON.stringify(entry) + '\n')

  // If sleep data is present, also write to current_context.json so getCurrentState() picks it up
  if (body.sleepStart || body.sleepEnd || body.sleepDuration) {
    try {
      const ctx = { source: 'iphone', event: 'health_dump', sleepStart: body.sleepStart,
        sleepEnd: body.sleepEnd, sleepDuration: body.sleepDuration, sleepQuality: body.sleepQuality,
        steps: body.steps, activeEnergy: body.activeEnergy, standHours: body.standHours,
        restingHR: body.restingHR, hrv: body.hrv, receivedAt: entry.ts }
      fs.writeFileSync(path.join(JUNIOR_DIR, 'current_context.json'), JSON.stringify(ctx, null, 2))
    } catch {}
  }

  console.log(`[webhook] POST /health — ${JSON.stringify({ event: body.event ?? body.type ?? 'health_data' })}`)
  logEvent('health', 'health_ping', body, 'shortcuts').catch(() => {})
  // proactive: check iPhone battery + context on every ping
  if (body.battery?.level != null) {
    updateIphoneBatteryCache(body.battery.level)
    onIphonePing({ ...body, ts: entry.ts }).catch(() => {})
  }
  res.json({ ok: true })
})

// POST /context — iPhone Shortcuts context events (wake, sleep, focus, location, app_opened, etc.)
app.post('/context', (req, res) => {
  const body = req.body || {}
  const entry = { source: body.source ?? 'iphone', event: body.event, value: body.value,
    metadata: body.metadata ?? null, receivedAt: new Date().toISOString() }

  // Append to event log
  fs.appendFileSync(path.join(JUNIOR_DIR, 'context_events.jsonl'), JSON.stringify(entry) + '\n')

  // Overwrite current snapshot — routineObserver reads this immediately
  fs.writeFileSync(path.join(JUNIOR_DIR, 'current_context.json'), JSON.stringify(entry, null, 2))

  console.log(`[webhook] POST /context — ${entry.source}:${entry.event} = ${String(entry.value).slice(0, 60)}`)
  const contextDomain = ['wake', 'sleep'].includes(body.event) ? 'sleep'
    : ['workout_started', 'workout_ended'].includes(body.event) ? 'workout'
    : body.event === 'location' ? 'location'
    : 'mobile'
  logEvent(contextDomain, body.event ?? 'context_event', body, 'shortcuts').catch(() => {})
  res.json({ ok: true })

  // Phone wake signal (6S+ unlock/wake Shortcut) → feedWakeSignal, same path as Mac activity
  if (body.event === 'wake') {
    import('../recommendations/wakeDetector.js').then(m =>
      m.feedWakeSignal({ kind: 'phone_wake', ts: body.ts ?? new Date().toISOString() })
    ).catch(() => {})
  }
})

// POST /notify — notification text from iPhone Shortcuts
app.post('/notify', (req, res) => {
  const body = req.body || {}
  const entry = { ...body, ts: new Date().toISOString() }
  fs.appendFileSync(path.join(JUNIOR_DIR, 'notifications.jsonl'), JSON.stringify(entry) + '\n')
  console.log(`[webhook] POST /notify — ${JSON.stringify({ app: body.app ?? 'unknown', text: String(body.text ?? '').slice(0, 60) })}`)
  res.json({ ok: true })
})

// ── Junior → iPhone action queue (Layer 3) ────────────────────────────────────
// Junior writes pending actions; Scriptable polls this endpoint and executes them.

const ACTIONS_FILE = path.join(JUNIOR_DIR, 'pending_iphone_actions.json')

function loadActions() {
  try { return JSON.parse(fs.readFileSync(ACTIONS_FILE, 'utf8')) } catch { return [] }
}
function saveActions(arr) {
  fs.writeFileSync(ACTIONS_FILE, JSON.stringify(arr, null, 2))
}

// Scriptable polls this — returns first undelivered action
app.get('/action/pending', (_req, res) => {
  const actions = loadActions()
  const pending = actions.find(a => !a.delivered)
  if (!pending) return res.json({ action: null })
  // Mark as delivered (Scriptable confirms with /action/complete)
  pending.deliveredAt = new Date().toISOString()
  pending.delivered = true
  saveActions(actions)
  res.json({ action: pending })
})

// Scriptable calls this after executing an action
app.post('/action/complete', (req, res) => {
  const { id, result } = req.body ?? {}
  const actions = loadActions()
  const a = actions.find(x => x.id === id)
  if (a) {
    a.completed = true
    a.completedAt = new Date().toISOString()
    a.result = result ?? 'ok'
    saveActions(actions)
    console.log(`[webhook] action complete: ${id} → ${result}`)
  }
  res.json({ ok: true })
})

// Junior calls this to queue an action for iPhone
app.post('/action/queue', (req, res) => {
  const { type, payload, label } = req.body ?? {}
  if (!type) return res.status(400).json({ error: 'type required' })
  const action = {
    id:        Date.now().toString(36),
    type,
    payload:   payload ?? {},
    label:     label ?? type,
    queuedAt:  new Date().toISOString(),
    delivered: false,
    completed: false,
  }
  const actions = loadActions()
  // Keep only last 20, remove completed ones older than 1h
  const cutoff = Date.now() - 3600000
  const pruned = actions.filter(a => !a.completed || new Date(a.completedAt).getTime() > cutoff)
  pruned.push(action)
  saveActions(pruned.slice(-20))
  console.log(`[webhook] action queued: ${type} — ${label}`)
  res.json({ ok: true, id: action.id })
})

// GET /ping — health check
app.get('/ping', (_req, res) => {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
  const h = ist.getUTCHours(), m = ist.getUTCMinutes()
  const time = `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'} IST`
  res.json({ ok: true, time })
})

app.listen(PORT, () => console.log(`[webhook] listening on port ${PORT}`))
