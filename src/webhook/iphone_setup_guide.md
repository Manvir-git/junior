# Junior iPhone Setup Guide

Mac IP: `192.168.1.68`  
Webhook: `http://192.168.1.68:3847`  
Dashboard / Control app: `http://192.168.1.68:3848/mobile`

---

## Layer 1 — Install the PWA Control App

1. Open Safari on iPhone → go to `http://192.168.1.68:3848/mobile`
2. Tap Share → **Add to Home Screen** → "Junior"
3. Open it — you now have a control panel app on your home screen

---

## Layer 2 — Automatic iPhone → Junior Data

Build these automations in the **Shortcuts** app. They run silently in the background.

### A. "Junior Hourly Ping" (most important)
**Trigger:** Automation → Time of Day → Every Hour (6am–1am)  
**Action:** Get Battery Level → Get Steps → `URL Request`:

```
POST http://192.168.1.68:3847/context
{
  "source": "iphone",
  "event": "hourly_ping",
  "value": "ok",
  "metadata": {
    "battery": [Battery Level output],
    "steps": [Steps output],
    "time": [Current Date formatted as HH:mm]
  }
}
```
*Junior will always know your battery and steps without you doing anything.*

---

### B. "Junior Wake" (morning signal)
**Trigger:** Automation → Personal → First Unlock → After 5:00 AM  
**Action:** `URL Request`:

```
POST http://192.168.1.68:3847/context
{
  "source": "iphone",
  "event": "wake",
  "value": [Current Date as HH:mm]
}
```

---

### C. "Junior Sleep" (night signal)
**Trigger:** Automation → Personal → Shortcut (name it "Sleep Mode")  
**OR:** Trigger → Charger Connected after 10 PM  
**Action:** `URL Request`:

```
POST http://192.168.1.68:3847/context
{
  "source": "iphone",
  "event": "sleep",
  "value": [Current Date as HH:mm]
}
```

---

### D. "Junior Focus Changed" (one per Focus mode)
**Trigger:** Personal Automation → Focus → [mode] → Turned On  
Create one for each Focus mode you use (Do Not Disturb, Personal, Work, Sleep, etc.)

```
POST http://192.168.1.68:3847/context
{
  "source": "iphone",
  "event": "focus_on",
  "value": "Do Not Disturb"
}
```

---

### E. "Junior Location Home/Away"
**Trigger:** Personal Automation → Arrive at [Home address]  

```
POST http://192.168.1.68:3847/context
{
  "source": "iphone",
  "event": "location",
  "value": "home"
}
```

**Trigger:** Leave [Home address]:
```json
{ "source": "iphone", "event": "location", "value": "away" }
```

---

### F. "Junior Action Check" (Layer 3 — Junior → iPhone)
**Trigger:** Automation → Time of Day → Every 10 Minutes  
**Action:** Run Scriptable Script → "Junior Action Runner"

This is what allows Junior to trigger things on your iPhone.

---

### G. "Junior Health Dump" (daily health data)
**Trigger:** Automation → Personal → Shortcut → run after health sync OR at 7am  
**Action:** Get Health Samples (Steps, HRV, Resting HR, Sleep Analysis) → `URL Request`:

```
POST http://192.168.1.68:3847/health
{
  "event": "daily_health",
  "steps": [Steps],
  "hrv": [HRV Average],
  "restingHR": [Resting HR],
  "sleepStart": [Sleep Start],
  "sleepEnd": [Sleep End],
  "sleepDuration": [Sleep Duration in minutes]
}
```

---

## Layer 3 — Junior → iPhone Actions

Once the "Junior Action Check" shortcut runs every 10 min, Junior can:

| Action type | What happens on iPhone |
|---|---|
| `notification` | Local push notification |
| `reminder` | Creates a Reminder |
| `open_app` | Opens Spotify, Maps, YouTube, etc. |
| `run_shortcut` | Triggers any Shortcut you've created |
| `set_focus` | Activates a Focus mode |

**Junior triggers these automatically** when relevant (e.g., "Book Manali hotel" → opens Maps, "Reminder: gym" → sets a Reminder).

---

## Quick test

From Mac terminal:
```bash
# Test action queue
curl -X POST http://localhost:3847/action/queue \
  -H "Content-Type: application/json" \
  -d '{"type":"notification","payload":{"title":"Junior","body":"Test from Mac"},"label":"Test notification"}'
```
Then run "Junior Action Runner" in Scriptable → you should get a notification.
