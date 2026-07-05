import { createReadStream, readFileSync, writeFileSync, existsSync } from 'fs'
import { createRequire } from 'module'
import path from 'path'
import { homedir } from 'os'
import { loadBehavioralModel, saveBehavioralModel, updateField } from '../memory/behavioral/schema.js'

const require = createRequire(import.meta.url)
const sax     = require('sax')

const JUNIOR_DIR   = path.join(homedir(), '.junior')
const HISTORY_FILE = path.join(JUNIOR_DIR, 'health_history.json')
const SUMMARY_FILE = path.join(JUNIOR_DIR, 'health_summary.json')
const XML_FILE     = path.join(homedir(), 'Downloads', 'apple_health_export', 'export.xml')

// Record types we care about
const HR_TYPE         = 'HKQuantityTypeIdentifierHeartRate'
const RESTING_HR_TYPE = 'HKQuantityTypeIdentifierRestingHeartRate'
const HRV_TYPE        = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
const STEPS_TYPE      = 'HKQuantityTypeIdentifierStepCount'
const SLEEP_TYPE      = 'HKCategoryTypeIdentifierSleepAnalysis'
const ENERGY_TYPE     = 'HKQuantityTypeIdentifierActiveEnergyBurned'
const BODY_MASS_TYPE  = 'HKQuantityTypeIdentifierBodyMass'
const SPO2_TYPE       = 'HKQuantityTypeIdentifierOxygenSaturation'
const RESP_RATE_TYPE  = 'HKQuantityTypeIdentifierRespiratoryRate'

const ASLEEP_VALUES = new Set([
  'HKCategoryValueSleepAnalysisAsleep',
  'HKCategoryValueSleepAnalysisAsleepUnspecified',
  'HKCategoryValueSleepAnalysisAsleepREM',
  'HKCategoryValueSleepAnalysisAsleepCore',
  'HKCategoryValueSleepAnalysisAsleepDeep',
])

const WORKOUT_TYPE_MAP = {
  HKWorkoutActivityTypeHighIntensityIntervalTraining: 'HIIT',
  HKWorkoutActivityTypeRunning:                       'Running',
  HKWorkoutActivityTypeWalking:                       'Walking',
  HKWorkoutActivityTypeCycling:                       'Cycling',
  HKWorkoutActivityTypeFunctionalStrengthTraining:    'Strength',
  HKWorkoutActivityTypeYoga:                          'Yoga',
  HKWorkoutActivityTypeCoreTraining:                  'Core',
  HKWorkoutActivityTypeSwimming:                      'Swimming',
  HKWorkoutActivityTypeMixedCardio:                   'Cardio',
  HKWorkoutActivityTypeOther:                         'Other',
}

function isoToDate(s) { return s?.slice(0, 10) ?? null }

function mean(values) {
  if (!values.length) return null
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10
}

function dateRange(byDate) {
  const keys = Object.keys(byDate).sort()
  return { from: keys[0] ?? null, to: keys[keys.length - 1] ?? null }
}

function modeHour(hours) {
  if (!hours.length) return null
  const counts = {}
  for (const h of hours) counts[h] = (counts[h] || 0) + 1
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  return best ? `${String(best[0]).padStart(2, '0')}:00` : null
}

function dayOfWeek(dateStr) {
  return new Date(dateStr + 'T12:00:00').getDay()  // 0=Sun … 6=Sat
}

function avg30(byDate, field, now = new Date()) {
  const cutoff = new Date(now - 30 * 86400000).toISOString().slice(0, 10)
  const vals = Object.entries(byDate)
    .filter(([d]) => d >= cutoff)
    .map(([, v]) => v[field])
    .filter(x => x != null && Number.isFinite(x))
  return mean(vals)
}

function avg7(byDate, field, now = new Date()) {
  const cutoff = new Date(now - 7 * 86400000).toISOString().slice(0, 10)
  const vals = Object.entries(byDate)
    .filter(([d]) => d >= cutoff)
    .map(([, v]) => v[field])
    .filter(x => x != null && Number.isFinite(x))
  return mean(vals)
}

function ensureDay(byDate, date) {
  if (!byDate[date]) {
    byDate[date] = {
      avgHR: null, restingHR: null, hrv: null,
      steps: 0, activeCalories: 0,
      sleepMinutes: 0, sleepStart: null, sleepEnd: null,
      workouts: [], bloodOxygen: null, respiratoryRate: null,
      _hrSum: 0, _hrCount: 0,
    }
  }
  return byDate[date]
}

export async function importHealthHistory() {
  if (!existsSync(XML_FILE)) throw new Error(`export.xml not found at ${XML_FILE}`)

  const byDate = {}
  let totalRecords = 0
  let sleepHours = []    // hours of sleep starts (asleep stage) for pattern detection
  let wakeHours  = []    // hours of sleep ends

  return new Promise((resolve, reject) => {
    const parser = sax.createStream(true, { trim: true, normalize: true })
    const stream = createReadStream(XML_FILE, { highWaterMark: 512 * 1024 })

    parser.on('opentag', (node) => {
      const { name, attributes: a } = node

      if (name === 'Record') {
        totalRecords++
        if (totalRecords % 10000 === 0) {
          process.stdout.write(`[health import] processed ${totalRecords.toLocaleString()} records...\n`)
        }

        const type  = a.type
        const val   = parseFloat(a.value)
        const date  = isoToDate(a.startDate)
        // Sleep records have categorical values (non-numeric) — don't skip them
        if (!date) return
        if (isNaN(val) && type !== SLEEP_TYPE) return

        const day = ensureDay(byDate, date)

        if (type === HR_TYPE) {
          day._hrSum   += val
          day._hrCount += 1
        } else if (type === RESTING_HR_TYPE) {
          day.restingHR = val
        } else if (type === HRV_TYPE) {
          day.hrv = val
        } else if (type === STEPS_TYPE) {
          day.steps += val
        } else if (type === ENERGY_TYPE) {
          day.activeCalories += val
        } else if (type === SPO2_TYPE) {
          day.bloodOxygen = val * 100  // stored as fraction (0-1), convert to %
        } else if (type === RESP_RATE_TYPE) {
          day.respiratoryRate = val
        } else if (type === BODY_MASS_TYPE) {
          day.bodyMass = val
        } else if (type === SLEEP_TYPE) {
          const stageVal   = a.value ?? ''
          const startDate  = a.startDate
          const endDate    = a.endDate
          if (!startDate || !endDate) return

          const startMs  = new Date(startDate).getTime()
          const endMs    = new Date(endDate).getTime()
          if (isNaN(startMs) || isNaN(endMs)) return

          const durMin = (endMs - startMs) / 60000
          if (durMin <= 0 || durMin > 960) return  // skip bogus entries

          if (ASLEEP_VALUES.has(stageVal)) {
            day.sleepMinutes  += durMin
            const startHour    = new Date(startDate).getHours()
            const endHour      = new Date(endDate).getHours()
            sleepHours.push(startHour)
            wakeHours.push(endHour)

            if (!day.sleepStart || startDate < day.sleepStart) day.sleepStart = startDate
            if (!day.sleepEnd   || endDate   > day.sleepEnd)   day.sleepEnd   = endDate
          }
        }
      } else if (name === 'Workout') {
        totalRecords++
        const date  = isoToDate(a.startDate)
        if (!date) return
        const day = ensureDay(byDate, date)

        const rawType    = a.workoutActivityType ?? ''
        const wType      = WORKOUT_TYPE_MAP[rawType] ?? rawType.replace('HKWorkoutActivityType', '')
        const durationMs = new Date(a.endDate).getTime() - new Date(a.startDate).getTime()
        const durMin     = isNaN(durationMs) ? (parseFloat(a.duration) || 0) : durationMs / 60000

        day.workouts.push({
          type:            wType,
          durationMinutes: Math.round(durMin),
          calories:        parseFloat(a.totalEnergyBurned) || null,
        })
      }
    })

    parser.on('error', (err) => {
      // sax throws on malformed XML; resume on recoverable errors
      parser._parser.error = null
      parser._parser.resume()
    })

    parser.on('end', () => {
      // Finalise daily averages
      for (const day of Object.values(byDate)) {
        if (day._hrCount > 0) {
          day.avgHR = Math.round(day._hrSum / day._hrCount)
        }
        day.steps          = Math.round(day.steps)
        day.activeCalories = Math.round(day.activeCalories * 10) / 10
        day.sleepMinutes   = Math.round(day.sleepMinutes)
        if (day.bloodOxygen != null) day.bloodOxygen = Math.round(day.bloodOxygen * 10) / 10
        delete day._hrSum
        delete day._hrCount
      }

      const now        = new Date()
      const range      = dateRange(byDate)
      const totalDays  = Object.keys(byDate).length

      // ── Compute all-time averages ────────────────────────────────────────────
      const allHR       = Object.values(byDate).map(d => d.avgHR).filter(Number.isFinite)
      const allResting  = Object.values(byDate).map(d => d.restingHR).filter(Number.isFinite)
      const allHRV      = Object.values(byDate).map(d => d.hrv).filter(Number.isFinite)
      const allSteps    = Object.values(byDate).map(d => d.steps).filter(v => v > 0)
      const allSleep    = Object.values(byDate).map(d => d.sleepMinutes).filter(v => v > 0)
      const allWorkouts = Object.values(byDate).flatMap(d => d.workouts)

      const workoutTypeCounts = {}
      for (const w of allWorkouts) {
        workoutTypeCounts[w.type] = (workoutTypeCounts[w.type] || 0) + 1
      }
      const mostCommonWorkout = Object.entries(workoutTypeCounts)
        .sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

      // ── 30-day window ────────────────────────────────────────────────────────
      const cutoff30 = new Date(now - 30 * 86400000).toISOString().slice(0, 10)
      const last30Days = Object.entries(byDate).filter(([d]) => d >= cutoff30)

      const l30HR      = last30Days.map(([, v]) => v.avgHR).filter(Number.isFinite)
      const l30Resting = last30Days.map(([, v]) => v.restingHR).filter(Number.isFinite)
      const l30HRV     = last30Days.map(([, v]) => v.hrv).filter(Number.isFinite)
      const l30Steps   = last30Days.map(([, v]) => v.steps).filter(v => v > 0)
      const l30Sleep   = last30Days.map(([, v]) => v.sleepMinutes).filter(v => v > 0)
      const l30Cals    = last30Days.map(([, v]) => v.activeCalories).filter(Number.isFinite)
      const l30WDays   = last30Days.filter(([, v]) => v.workouts.length > 0).length
      const l30WTypes  = [...new Set(last30Days.flatMap(([, v]) => v.workouts.map(w => w.type)))]

      // ── 7-day window ─────────────────────────────────────────────────────────
      const cutoff7 = new Date(now - 7 * 86400000).toISOString().slice(0, 10)
      const last7Days = Object.entries(byDate).filter(([d]) => d >= cutoff7)

      const l7HR      = last7Days.map(([, v]) => v.avgHR).filter(Number.isFinite)
      const l7Resting = last7Days.map(([, v]) => v.restingHR).filter(Number.isFinite)
      const l7HRV     = last7Days.map(([, v]) => v.hrv).filter(Number.isFinite)
      const l7Steps   = last7Days.map(([, v]) => v.steps).filter(v => v > 0)
      const l7Sleep   = last7Days.map(([, v]) => v.sleepMinutes).filter(v => v > 0)
      const l7WDays   = last7Days.filter(([, v]) => v.workouts.length > 0).length

      // ── Patterns ─────────────────────────────────────────────────────────────
      const typicalSleepTime = modeHour(sleepHours)
      const typicalWakeTime  = modeHour(wakeHours)

      // Best HRV day of week
      const dayHRV = [[], [], [], [], [], [], []]
      for (const [d, v] of Object.entries(byDate)) {
        if (v.hrv != null) dayHRV[dayOfWeek(d)].push(v.hrv)
      }
      const dayAvgHRV = dayHRV.map(mean)
      const dayNames  = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      const bestHRVIdx = dayAvgHRV.reduce((best, v, i) => (v != null && (best === -1 || v > dayAvgHRV[best])) ? i : best, -1)
      const peakHRVDay = bestHRVIdx >= 0 ? dayNames[bestHRVIdx] : null

      // Most active day of week
      const daySteps = [[], [], [], [], [], [], []]
      for (const [d, v] of Object.entries(byDate)) {
        if (v.steps > 0) daySteps[dayOfWeek(d)].push(v.steps)
      }
      const dayAvgSteps = daySteps.map(mean)
      const bestStepsIdx = dayAvgSteps.reduce((best, v, i) => (v != null && (best === -1 || v > dayAvgSteps[best])) ? i : best, -1)
      const mostActiveDay = bestStepsIdx >= 0 ? dayNames[bestStepsIdx] : null

      // Workout frequency per week
      const weeksTracked = Math.max(1, Math.ceil(totalDays / 7))
      const workoutFreqPerWeek = Math.round((allWorkouts.length / weeksTracked) * 10) / 10

      const summary = {
        totalDays,
        dateRange:          range,
        allTimeAvgHR:       mean(allHR),
        allTimeAvgHRV:      mean(allHRV),
        allTimeAvgSteps:    mean(allSteps),
        allTimeAvgSleep:    mean(allSleep),
        allTimeAvgRestingHR: mean(allResting),
        workoutCount:       allWorkouts.length,
        mostCommonWorkout,
        last30: {
          avgHR:            mean(l30HR),
          avgHRV:           mean(l30HRV),
          avgSteps:         mean(l30Steps),
          avgSleep:         mean(l30Sleep),
          avgRestingHR:     mean(l30Resting),
          avgActiveCalories: mean(l30Cals),
          workoutDays:      l30WDays,
          workoutTypes:     l30WTypes,
        },
        last7: {
          avgHR:        mean(l7HR),
          avgHRV:       mean(l7HRV),
          avgSteps:     mean(l7Steps),
          avgSleep:     mean(l7Sleep),
          avgRestingHR: mean(l7Resting),
          workoutDays:  l7WDays,
        },
        patterns: {
          typicalSleepTime,
          typicalWakeTime,
          peakHRVDay,
          mostActiveDay,
          workoutFrequencyPerWeek: workoutFreqPerWeek,
        },
      }

      writeFileSync(HISTORY_FILE, JSON.stringify(byDate, null, 2))
      writeFileSync(SUMMARY_FILE, JSON.stringify(summary, null, 2))

      console.log(
        `[health import] complete — ${totalDays} days, ` +
        `${totalRecords.toLocaleString()} records, ` +
        `from ${range.from} to ${range.to}`
      )

      resolve(summary)
    })

    stream.pipe(parser)
    stream.on('error', reject)
  })
}

export async function updateBehavioralModelFromHealth() {
  if (!existsSync(SUMMARY_FILE)) throw new Error('health_summary.json not found — run importHealthHistory() first')

  const summary = JSON.parse(readFileSync(SUMMARY_FILE, 'utf8'))
  const model   = loadBehavioralModel()
  if (!model) throw new Error('behavioral model not found')

  const l30 = summary.last30
  const pat  = summary.patterns

  if (l30.avgRestingHR       != null) updateField(model, 'health.avgRestingHR',            l30.avgRestingHR)
  if (l30.avgHRV             != null) updateField(model, 'health.avgHRV',                  l30.avgHRV)
  if (l30.avgSteps           != null) updateField(model, 'health.avgDailySteps',            l30.avgSteps)
  if (l30.avgSleep           != null) updateField(model, 'health.avgSleepMinutes',          l30.avgSleep)
  if (l30.workoutDays        != null) updateField(model, 'health.workoutFrequencyPerWeek',  Math.round((l30.workoutDays / 4) * 10) / 10)
  if (summary.mostCommonWorkout)      updateField(model, 'health.mostCommonWorkout',         summary.mostCommonWorkout)
  if (pat.typicalSleepTime)           updateField(model, 'sleep.typicalSleepTime',           pat.typicalSleepTime)
  if (pat.typicalWakeTime)            updateField(model, 'sleep.typicalWakeTime',            pat.typicalWakeTime)
  if (summary.allTimeAvgHR   != null) updateField(model, 'health.allTimeAvgHR',             summary.allTimeAvgHR)
  if (summary.allTimeAvgHRV  != null) updateField(model, 'health.allTimeAvgHRV',            summary.allTimeAvgHRV)
  updateField(model, 'health.totalDaysTracked', summary.totalDays)

  saveBehavioralModel(model)

  console.log(
    `[health] behavioral model updated with ${summary.totalDays} days of real health history\n` +
    `  30d avg: HRV ${l30.avgHRV}ms | steps ${l30.avgSteps}/day | sleep ${l30.avgSleep}min | resting HR ${l30.avgRestingHR}bpm`
  )

  return summary
}
