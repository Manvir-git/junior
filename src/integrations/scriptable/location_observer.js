// ── JUNIOR LOCATION — paste into Scriptable on iPhone ────────────────────────
// Script name: Junior Location
//
// Set up as: Shortcuts automation → Significant Location Change
// OR run manually when you move somewhere new.
// Uses kilometre accuracy to minimise battery impact.

const FOLDER = "Junior"
const fm = FileManager.iCloud()
const docsDir = fm.documentsDirectory()
const juniorDir = docsDir + "/" + FOLDER

if (!fm.fileExists(juniorDir)) fm.createDirectory(juniorDir, true)

// ── Location (lowest accuracy = least battery drain) ──────────────────────────
let location = { available: false }
try {
  Location.setAccuracyToKilometer()
  const loc = await Location.current()
  const geo = await Location.reverseGeocode(loc.latitude, loc.longitude)
  location = {
    area:      geo[0]?.locality    || geo[0]?.subLocality || "unknown",
    district:  geo[0]?.subLocality || null,
    lat:       Math.round(loc.latitude  * 10) / 10,
    lon:       Math.round(loc.longitude * 10) / 10,
    available: true,
  }
} catch(e) {}

// ── Entry ─────────────────────────────────────────────────────────────────────
const entry = {
  ts:       new Date().toISOString(),
  type:     "location_update",
  location,
  battery:  {
    level:    Math.round(Device.batteryLevel() * 100) / 100,
    charging: Device.isCharging(),
  },
}

// ── Write to iCloud JSONL ─────────────────────────────────────────────────────
const today   = new Date().toISOString().split("T")[0]
const logPath = juniorDir + "/iphone_log_" + today + ".jsonl"

let existing = ""
if (fm.fileExists(logPath)) {
  await fm.downloadFileFromiCloud(logPath)
  existing = fm.readString(logPath) || ""
}
fm.writeString(logPath, existing + JSON.stringify(entry) + "\n")

Script.complete()
