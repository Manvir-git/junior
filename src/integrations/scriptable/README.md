# Scriptable Scripts for Junior

These scripts run on iPhone via the [Scriptable](https://scriptable.app) app.
They write data to iCloud, which the Mac reads automatically.

## Files

| File | Purpose |
|------|---------|
| `junior_logger.js` | Main script — widget + NFC handler. Logs location, music, health, battery. |
| `location_observer.js` | Lightweight location-only script for Shortcuts automation. |

## Setup

1. Install **Scriptable** from the App Store (free).
2. Open Scriptable → **+** → paste the script content → name it exactly as shown.
3. For the widget: long-press home screen → add Scriptable widget → pick *Junior Logger*.
4. For NFC: see `NFC_SETUP.md`.

## iCloud path on Mac

```
~/Library/Mobile Documents/iCloud~dk~simonbs~Scriptable/Documents/Junior/
```

Junior reads `iphone_log_YYYY-MM-DD.jsonl` from this folder every night
during the learning pass, and in real-time via `getLatestIphoneSnapshot()`.

## Data flow

```
iPhone Scriptable widget (every widget refresh, ~15min)
    → writes iphone_log_YYYY-MM-DD.jsonl to iCloud
    → iCloud syncs to Mac in seconds

Mac Junior (learningPass.js, nightly 23:30 IST)
    → reads log → ingestIphoneLog()
    → writes to events/{date}.jsonl (music, location, health, workout events)

Mac Junior (routineObserver.js, every recommendation check)
    → getLatestIphoneSnapshot() → state.iphone
    → used in system prompt, recommendation context
```
