# iPhone Shortcuts Guide for Junior

Base URL: `http://<YOUR_MAC_IP>:3847`

Find your Mac IP: open Terminal → `ipconfig getifaddr en0`

All requests use `Content-Type: application/json`.

---

## Shortcuts to Build

### 1. Morning Wake
**Trigger:** Personal Automation → First Unlock → after 5:00 AM  
**Action:** Get Current Time → URL Request

```json
POST /context
{
  "source": "iphone",
  "event": "wake",
  "value": "07:23"
}
```
*Use "Format Date" action to get current time as HH:mm string.*

---

### 2. Sleep
**Trigger:** Personal Automation → Shortcut → "Sleep Mode" OR Charger Connected after 10 PM  
*(No reliable fully-automatic trigger — run this manually before bed, or set a time-based trigger at 11:30 PM)*  
**Action:** URL Request

```json
POST /context
{
  "source": "iphone",
  "event": "sleep",
  "value": "23:30"
}
```

---

### 3. Focus Mode Changed
**Trigger:** Personal Automation → Focus → [Each Focus mode] → Turned On  
**Action:** URL Request (create one automation per Focus mode)

```json
POST /context
{
  "source": "iphone",
  "event": "focus_mode",
  "value": "Do Not Disturb"
}
```
*Replace value with the actual focus name: "Work", "Sleep", "Personal", etc.*

---

### 4. Left Home
**Trigger:** Personal Automation → Location → Leave → [your home address]  
**Action:** URL Request

```json
POST /context
{
  "source": "iphone",
  "event": "location",
  "value": "left_home"
}
```

---

### 5. Arrived Gym
**Trigger:** Personal Automation → Location → Arrive → [gym address]  
**Action:** URL Request

```json
POST /context
{
  "source": "iphone",
  "event": "location",
  "value": "arrived_gym"
}
```

---

### 6. Workout Started
**Trigger:** Personal Automation → Workout → Started  
**Action:** URL Request

```json
POST /context
{
  "source": "iphone",
  "event": "workout",
  "value": "started"
}
```

---

### 7. Workout Ended
**Trigger:** Personal Automation → Workout → Ended  
**Action:** Get Workout Details (duration, active calories, workout type) → URL Request

```json
POST /context
{
  "source": "iphone",
  "event": "workout",
  "value": "ended",
  "metadata": {
    "duration": 45,
    "calories": 320,
    "type": "Running"
  }
}
```
*Use Shortcuts variables to fill in duration/calories/type from the workout data.*

---

### 8. Morning Health Dump
**Trigger:** Personal Automation → Time of Day → 8:00 AM (Daily)  
**Action:** Get Health Samples (Sleep Analysis for last night, Resting HR) → URL Request

```json
POST /health
{
  "sleepStart": "23:15",
  "sleepEnd": "07:20",
  "sleepDuration": 485,
  "sleepQuality": "good",
  "restingHR": 58,
  "hrv": 42
}
```
*Use "Get Details of Health Sample" to extract sleep start/end from Sleep Analysis.*  
*sleepDuration is in minutes.*

---

### 9. Evening Health Dump
**Trigger:** Personal Automation → Time of Day → 9:00 PM (Daily)  
**Action:** Get Health Samples (Steps, Active Energy, Stand Hours) → URL Request

```json
POST /health
{
  "steps": 8420,
  "activeEnergy": 510,
  "standHours": 10
}
```

---

### 10. Distraction Alert (App Opened)
**Trigger:** Personal Automation → App → YouTube or Instagram → Opened  
**Action:** URL Request

```json
POST /context
{
  "source": "iphone",
  "event": "app_opened",
  "value": "YouTube"
}
```
*Create a separate automation for each distracting app.*

---

## How to Build a Shortcut (step-by-step)

1. Open **Shortcuts** app → tap **+** → **Add Action**
2. Search for **"URL"** → add a URL action → enter `http://<MAC_IP>:3847/context`
3. Add **"Get Contents of URL"** action
   - Method: **POST**
   - Headers: `Content-Type` = `application/json`
   - Request Body: **JSON** → add the key/value pairs from the JSON above
4. Go to **Automation** tab → **+** → **Personal Automation** → pick your trigger
5. Add your shortcut as the action → **turn off "Ask Before Running"**

## Testing

Send a test request from Terminal on your Mac:
```bash
curl -X POST http://localhost:3847/context \
  -H "Content-Type: application/json" \
  -d '{"source":"iphone","event":"wake","value":"08:00"}'
```

Check it was received:
```bash
tail -5 ~/.junior/context_events.jsonl
cat ~/.junior/current_context.json
```
