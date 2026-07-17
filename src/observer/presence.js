// Presence — which device is Manvir actually ON right now, so Junior talks back through THAT device
// (like a person turning to whoever's in the room). Two live signals:
//   • Mac:   HID idle time (seconds since last keyboard/mouse). Low = he's at the Mac.
//   • Phone: the app holds an SSE connection only while FOREGROUND, so isPhoneConnected() ≈ phone
//            in active use right now. (Locked/backgrounded → no SSE → we push via APNs instead.)
import { execSync } from 'child_process'
import { activePhone } from './devicePresence.js'

const MAC_ACTIVE_SEC = 120   // touched the Mac within 2 min = "at the Mac"

// Seconds since the last input on the Mac (Infinity if it can't be read).
export function macIdleSec() {
  try {
    const out = execSync("ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print $NF; exit}'", { encoding: 'utf8', timeout: 1500 }).trim()
    const ns = Number(out)
    return Number.isFinite(ns) ? ns / 1e9 : Infinity
  } catch { return Infinity }
}

export function isMacActive() { return macIdleSec() < MAC_ACTIVE_SEC }

// Resolve the device to deliver to. preferDevice ('phone'|'mac') breaks a tie when both are active.
// → 'phone-live' (speak in-app on the active phone) | 'mac' (speak here) | 'phone-push' (push, away).
//
// Prefers REAL self-reported device presence (lock + foreground app + last interaction) when a
// device has reported recently; falls back to the Mac-idle + SSE heuristic until the daemon/phone
// start reporting. "Speak aloud when free" = unlocked phone not in a focused/busy app → phone-live.
export function activeDevice({ phoneForeground = false, preferDevice = 'phone' } = {}) {
  const macActive = isMacActive()

  // 1) Real reported presence (the reliable path once the daemon/Swift report).
  const phone = activePhone()
  if (phone) {
    // ON A CALL (phone.busy: a real phone/FaceTime call, or a focused busy app) → NEVER speak on the
    // phone. If he's at his Mac, speak THERE instead so he still hears Junior without it talking into
    // his call; otherwise just push a silent notification. This is the cross-device call coordination.
    if (phone.busy) return macActive ? 'mac' : 'phone-push'
    if (macActive && preferDevice === 'mac') return 'mac'
    return 'phone-live'   // free → speak in-app on the phone
  }

  // 2) Fallback heuristic (no fresh presence reports yet).
  if (phoneForeground && macActive) return preferDevice === 'mac' ? 'mac' : 'phone-live'
  if (phoneForeground) return 'phone-live'
  if (macActive) return 'mac'
  return 'phone-push'
}
