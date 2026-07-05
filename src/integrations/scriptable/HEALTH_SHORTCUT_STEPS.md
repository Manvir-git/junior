# Junior Health — Manual Shortcut Build Guide

Build time: ~3 minutes. Open **Shortcuts** app on iPhone → tap **+** → name it **"Junior Health"**.

---

## Actions (add in this exact order)

### 1. Current Date
Search: `Current Date`  
No settings needed.

---

### 2. Format Date
Search: `Format Date`  
- Date: tap the field → Magic Variable → pick **Current Date** (from step 1)  
- Format: **Custom**  
- Custom format: `yyyy-MM-dd'T'HH:mm:ssXXXXX`  
- Output name: `ISODate` (tap action header → Rename)

---

### 3. Set Variable
Search: `Set Variable`  
- Variable name: **ISODate**  
- Value: pick **Format Date Result** (from step 2)

---

### 4. Find Health Samples — Heart Rate
Search: `Find Health Samples`  
- Type: **Heart Rate**  
- Date range: **Today**  
- Sort: **Latest first**

### 5. Calculate Statistics
Search: `Calculate Statistics`  
- Input: Magic Variable → **Health Samples** (from step 4)  
- Operation: **Average**

### 6. Set Variable
- Variable name: **HeartRate**  
- Value: **Statistics Result** (from step 5)

---

### 7. Find Health Samples — Step Count
Search: `Find Health Samples`  
- Type: **Step Count**  
- Date range: **Today**

### 8. Calculate Statistics
- Input: **Health Samples** (step 7)  
- Operation: **Sum**

### 9. Set Variable: **Steps**

---

### 10. Find Health Samples — Active Energy
Search: `Find Health Samples`  
- Type: **Active Energy Burned**  
- Date range: **Today**

### 11. Calculate Statistics → **Sum** → Set Variable: **ActiveEnergy**

---

### 12. Find Health Samples — Resting Heart Rate
- Type: **Resting Heart Rate** · Today

### 13. Calculate Statistics → **Average** → Set Variable: **RestingHR**

---

### 14. Find Health Samples — Blood Oxygen
- Type: **Oxygen Saturation** (Blood Oxygen) · Today

### 15. Calculate Statistics → **Average** → Set Variable: **BloodOxygen**

---

### 16. Find Health Samples — Respiratory Rate
- Type: **Respiratory Rate** · Today

### 17. Calculate Statistics → **Average** → Set Variable: **RespiratoryRate**

---

### 18. Find Health Samples — HRV
- Type: **Heart Rate Variability** · Today

### 19. Calculate Statistics → **Average** → Set Variable: **HRV**

---

### 20. Text (build JSON)
Search: `Text`  
Type this exactly, inserting variables by tapping the field and choosing **Insert Variable**:

```
{
  "sampledAt": "[ISODate]",
  "heartRate": [HeartRate],
  "steps": [Steps],
  "activeEnergy": [ActiveEnergy],
  "restingHR": [RestingHR],
  "bloodOxygen": [BloodOxygen],
  "respiratoryRate": [RespiratoryRate],
  "hrv": [HRV]
}
```

Where `[VarName]` means: tap in the text field → **Insert Variable** → pick from the list.  
`"sampledAt": "` then **ISODate** variable then `"`.  
For numeric fields: no quotes around the variable.

---

### 21. Save File
Search: `Save File`  
- File: **Text Result** (from step 20)  
- Destination: tap → iCloud Drive → Scriptable → Junior  
- Filename: `health_snapshot.json`  
- Overwrite: **ON** (toggle)  
- Ask where to save: **OFF**

---

## Automation

Shortcuts → Automation → New → **Time of Day**  
- Time: 07:00  
- Repeat: **Daily**  
- Run: **Immediately** (Ask Before Running: OFF)  
- Action: Run Shortcut → **Junior Health**

---

## Result file path on Mac

```
~/Library/Mobile Documents/iCloud~dk~simonbs~Scriptable/Documents/Junior/health_snapshot.json
```

Sample output:
```json
{
  "sampledAt": "2026-05-11T07:15:00+05:30",
  "heartRate": 68,
  "steps": 0,
  "activeEnergy": 12,
  "restingHR": 55,
  "bloodOxygen": 98.2,
  "respiratoryRate": 15.4,
  "hrv": 44.1
}
```

---

## Why "Unknown Action" appears on Mac

The Find Health Samples action is **iOS-only** — it doesn't exist in macOS Shortcuts.  
When macOS syncs a shortcut containing iOS-only actions, it displays them as "Unknown Action" in the editor.  
This is expected and harmless. The shortcut runs correctly on iPhone.
