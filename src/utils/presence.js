// presence.js — is Manvir actively USING the machine right now? (Manvir, 2026-07-20: "better
// not disturb me and break the flow — do the heavy stuff when Junior has the device to its own.")
//
// Signals (all already flowing, zero new sensors):
//   • screen_context.json freshness — ax_helper rewrites it on every app/window/content change,
//     so a fresh file = fingers on the machine within the last few minutes.
//   • watch_state.json active — he's immersed in a movie/show (the worst moment to interrupt).
//
// Consumers use this to SCALE, not to skip: autonomous work runs light while he's active and
// digs deeper when the machine is idle. And the standing POLICY: autonomous (non-user-initiated)
// work must never open a visible window or steal focus while userLooksActive() — headless first,
// headful only for user-initiated flows (the shop browser) or on an idle machine.

import fs from 'fs'
import path from 'path'
import os from 'os'

const J = path.join(os.homedir(), '.junior')

export function userLooksActive({ withinMin = 4 } = {}) {
  try {
    const sc = JSON.parse(fs.readFileSync(path.join(J, 'screen_context.json'), 'utf8'))
    if (sc.updatedAt && Date.now() - new Date(sc.updatedAt).getTime() < withinMin * 60000) return true
  } catch {}
  try {
    const ws = JSON.parse(fs.readFileSync(path.join(J, 'watch_state.json'), 'utf8'))
    if (ws.active) return true                       // immersed in a movie — definitely present
  } catch {}
  return false
}

// Convenience: how much autonomous budget is appropriate right now?
export function autonomyBudget({ activeBudget = 1, idleBudget = 3 } = {}) {
  return userLooksActive() ? activeBudget : idleBudget
}
