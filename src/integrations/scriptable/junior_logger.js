// ── JUNIOR LOGGER — paste into Scriptable on iPhone ──────────────────────────
// Script name: Junior Logger
//
// Widget: shows current status. Runs on iOS widget refresh (~15 min).
// NFC tags use URL scheme: scriptable:///run/Junior%20Logger?tag=desk
// Valid tags: desk | gym | gym_done | door_leave | door_arrive | bed | wake

const FOLDER = "Junior"
const fm = FileManager.iCloud()
const docsDir = fm.documentsDirectory()
const juniorDir = docsDir + "/" + FOLDER

if (!fm.fileExists(juniorDir)) fm.createDirectory(juniorDir, true)

// ── Run mode ──────────────────────────────────────────────────────────────────
const queryParams = args.queryParameters
const nfcTag = queryParams.tag || null

// ── Location (coarse — 100m accuracy) ────────────────────────────────────────
let location = { available: false }
try {
  Location.setAccuracyToHundredMeters()
  const loc = await Location.current()
  const geo = await Location.reverseGeocode(loc.latitude, loc.longitude)
  location = {
    area:      geo[0]?.locality    || geo[0]?.subLocality || "unknown",
    district:  geo[0]?.subLocality || null,
    lat:       Math.round(loc.latitude  * 100) / 100,
    lon:       Math.round(loc.longitude * 100) / 100,
    available: true,
  }
} catch(e) {}

// ── Health via Scriptable HealthKit API ───────────────────────────────────────
let health = null
try {
  const healthTypes = [
    HealthType.heartRate(),
    HealthType.stepCount(),
    HealthType.activeEnergyBurned(),
  ]

  await Health.requestAuthorization(healthTypes)

  const now2 = new Date()
  const todayStart = new Date(now2.getFullYear(), now2.getMonth(), now2.getDate())

  const hrSamples = await Health.querySamples(
    HealthType.heartRate(),
    { startDate: todayStart, endDate: now2, limit: 1 }
  )

  const stepSamples = await Health.querySamples(
    HealthType.stepCount(),
    { startDate: todayStart, endDate: now2 }
  )

  const totalSteps = stepSamples.reduce((sum, s) => sum + s.quantity, 0)

  health = {
    heartRate:  hrSamples.length > 0 ? Math.round(hrSamples[0].quantity) : null,
    steps:      Math.round(totalSteps),
    sampledAt:  now2.toISOString(),
  }
} catch(e) {
  health = { available: false, error: e.message }
}

// ── Music via now_playing.json (written by "Junior Now Playing" Shortcut) ─────
let music = null
try {
  const nowPlayingPath = juniorDir + "/now_playing.json"
  if (fm.fileExists(nowPlayingPath)) {
    await fm.downloadFileFromiCloud(nowPlayingPath)
    const np = JSON.parse(fm.readString(nowPlayingPath))
    const ageMs = Date.now() - new Date(np.writtenAt).getTime()
    if (ageMs < 10 * 60 * 1000) {
      music = {
        title:  np.title,
        artist: np.artist,
        album:  np.album  || null,
        app:    np.app    || "apple_music",
        fresh:  true,
      }
    }
  }
} catch(e) {
  music = null
}

// ── Battery ───────────────────────────────────────────────────────────────────
const battery = {
  level:    Math.round(Device.batteryLevel() * 100) / 100,
  charging: Device.isCharging(),
  lowPower: typeof Device.isDischargedToLowPowerMode === "function"
    ? Device.isDischargedToLowPowerMode()
    : false,
}

// ── NFC tag mapping ───────────────────────────────────────────────────────────
const TAG_MAP = {
  desk:        { domain: "work",     event: "work_session_start" },
  gym:         { domain: "workout",  event: "workout_start" },
  gym_done:    { domain: "workout",  event: "workout_end" },
  door_leave:  { domain: "location", event: "left_home" },
  door_arrive: { domain: "location", event: "arrived_home" },
  bed:         { domain: "sleep",    event: "sleep_start" },
  wake:        { domain: "sleep",    event: "wake" },
}
const nfcEvent = nfcTag ? (TAG_MAP[nfcTag] || null) : null

// ── Build log entry ───────────────────────────────────────────────────────────
const now = new Date()
const hour = now.getHours()
const entry = {
  ts: now.toISOString(),
  hour,
  timeOfDay: hour >= 5  && hour < 12 ? "morning"
           : hour >= 12 && hour < 17 ? "afternoon"
           : hour >= 17 && hour < 21 ? "evening"
           : "night",
  dayOfWeek: ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"][now.getDay()],
  location,
  music,
  health,
  battery,
  nfcEvent,
}

// ── Write to iCloud JSONL ─────────────────────────────────────────────────────
const today   = now.toISOString().split("T")[0]
const logPath = juniorDir + "/iphone_log_" + today + ".jsonl"

let existing = ""
if (fm.fileExists(logPath)) {
  await fm.downloadFileFromiCloud(logPath)
  existing = fm.readString(logPath) || ""
}
fm.writeString(logPath, existing + JSON.stringify(entry) + "\n")

// ── Music queue notification ──────────────────────────────────────────────────
const queuePath = juniorDir + "/music_queue.json"
if (fm.fileExists(queuePath)) {
  try {
    await fm.downloadFileFromiCloud(queuePath)
    const queue = JSON.parse(fm.readString(queuePath))
    const queueAgeMin = (now - new Date(queue.builtAt)) / 60000
    if (queueAgeMin < 120 && queue.queue && queue.queue.length > 0) {
      const notif   = new Notification()
      notif.title   = "Junior 🎵"
      notif.body    = queue.queue[0].title + " — " + queue.queue[0].artist
      notif.sound   = "default"
      await notif.schedule()
    }
  } catch(e) {}
}

// ── Widget UI ─────────────────────────────────────────────────────────────────
if (config.runsInWidget) {
  const widget = new ListWidget()
  widget.backgroundColor = new Color("#0f172a")

  const titleEl = widget.addText("Junior 🤖")
  titleEl.textColor = new Color("#60a5fa")
  titleEl.font = Font.boldSystemFont(13)

  widget.addSpacer(4)

  if (music) {
    const t = widget.addText("🎵 " + music.title)
    t.textColor = new Color("#e2e8f0")
    t.font = Font.systemFont(11)
    const a = widget.addText(music.artist || "")
    a.textColor = new Color("#94a3b8")
    a.font = Font.systemFont(10)
  }

  widget.addSpacer(4)

  const loc = widget.addText("📍 " + (location.area || "unknown"))
  loc.textColor = new Color("#e2e8f0")
  loc.font = Font.systemFont(11)

  if (location.district && location.district !== location.area) {
    const dist = widget.addText(location.district)
    dist.textColor = new Color("#94a3b8")
    dist.font = Font.systemFont(10)
  }

  widget.addSpacer(4)

  if (health && health.heartRate) {
    const hr = widget.addText("❤️ " + health.heartRate + " bpm")
    hr.textColor = new Color("#f87171")
    hr.font = Font.systemFont(10)
  }

  if (health && health.steps != null) {
    const steps = widget.addText("👟 " + health.steps.toLocaleString() + " steps")
    steps.textColor = new Color("#94a3b8")
    steps.font = Font.systemFont(10)
  }

  const bat = widget.addText(
    "🔋 " + Math.round(battery.level * 100) + "%" +
    (battery.charging ? " ⚡" : "") +
    (battery.lowPower ? " 🔴" : "")
  )
  bat.textColor = new Color("#94a3b8")
  bat.font = Font.systemFont(10)

  if (nfcEvent) {
    widget.addSpacer(2)
    const nfc = widget.addText("📲 " + nfcEvent.event.replace(/_/g, " "))
    nfc.textColor = new Color("#34d399")
    nfc.font = Font.systemFont(10)
  }

  widget.addSpacer(4)

  const ts = widget.addText(now.toLocaleTimeString())
  ts.textColor = new Color("#475569")
  ts.font = Font.systemFont(9)

  Script.setWidget(widget)
}

Script.complete()
