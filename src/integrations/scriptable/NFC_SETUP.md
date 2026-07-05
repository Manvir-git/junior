# NFC Tag Setup for Junior

## Shopping List

**NTAG213 NFC tags** — search Amazon India "NFC tags NTAG213"  
Pack of 10: ₹150–200. No battery, lifetime use.

---

## Tags to Set Up (priority order)

### Tag 1: Desk
**URL:** `scriptable:///run/Junior%20Logger?tag=desk`  
**Place:** Corner of your desk — tap when starting a work session  
**Logs:** `work/work_session_start` + health snapshot

### Tag 2: Gym
**URL (start):** `scriptable:///run/Junior%20Logger?tag=gym`  
**URL (done):** `scriptable:///run/Junior%20Logger?tag=gym_done`  
**Place:** Gym bag zipper or gym entrance wall  
Use two separate tags — one for start, one for done  
**Logs:** `workout/workout_start` and `workout/workout_end`

### Tag 3: Door (two tags)
**Leave URL:** `scriptable:///run/Junior%20Logger?tag=door_leave`  
**Arrive URL:** `scriptable:///run/Junior%20Logger?tag=door_arrive`  
**Place:** One tag inside your door, one just outside  
**Logs:** `location/left_home` and `location/arrived_home`

### Tag 4: Bedside (two tags)
**Sleep URL:** `scriptable:///run/Junior%20Logger?tag=bed`  
**Wake URL:** `scriptable:///run/Junior%20Logger?tag=wake`  
**Place:** Two tags on bedside table, or one you flip  
**Logs:** `sleep/sleep_start` and `sleep/wake`

---

## How to Write NFC Tags

1. Install **NFC Tools** (free) from the App Store
2. Open NFC Tools → **Write** → **Add a record** → **URL**
3. Paste the URL scheme from above
4. Tap iPhone to tag → done in 2 seconds
5. Tap the tag again to test — Scriptable opens and runs Junior Logger

---

## What Each Tap Does

| Tag | Event logged | Extra data captured |
|-----|-------------|---------------------|
| `desk` | work_session_start | location, health snapshot |
| `gym` | workout_start | location, heart rate |
| `gym_done` | workout_end | steps, heart rate |
| `door_leave` | left_home | battery level |
| `door_arrive` | arrived_home | battery level |
| `bed` | sleep_start | location (home) |
| `wake` | wake | health snapshot, steps |

Junior calculates workout duration from `workout_start` → `workout_end` timestamps.

---

## Fallback (no tap needed)

Junior still collects data without NFC taps:

- **Health + sleep**: HealthKit binary runs nightly (or iPhone Shortcuts webhook)
- **Location**: widget refreshes every ~15 min with coarse location
- **Music**: Last.fm ingest every night at 23:30 IST
- **NFC just adds precision**: exact timestamps, real-time signals instead of nightly batch

---

## Troubleshooting

**Tag not opening Scriptable:**  
→ Make sure script is named exactly "Junior Logger" in Scriptable  
→ Try tapping more slowly and holding for 1–2 seconds

**Location permission denied:**  
→ Settings → Privacy → Location Services → Scriptable → "While Using"

**HealthKit not returning data:**  
→ Settings → Health → Data Access → Scriptable → enable Heart Rate + Steps

**iCloud not syncing:**  
→ Settings → [your name] → iCloud → Scriptable → toggle on
