import HealthKit
import Foundation

guard HKHealthStore.isHealthDataAvailable() else {
    print("{\"error\": \"HealthKit not available on this device\"}")
    exit(1)
}

let store = HKHealthStore()
let iso = ISO8601DateFormatter()

let typesToRead: Set<HKObjectType> = [
    HKQuantityType.quantityType(forIdentifier: .stepCount)!,
    HKQuantityType.quantityType(forIdentifier: .heartRate)!,
    HKQuantityType.quantityType(forIdentifier: .heartRateVariabilitySDNN)!,
    HKQuantityType.quantityType(forIdentifier: .restingHeartRate)!,
    HKQuantityType.quantityType(forIdentifier: .activeEnergyBurned)!,
    HKQuantityType.quantityType(forIdentifier: .appleExerciseTime)!,
    HKQuantityType.quantityType(forIdentifier: .distanceWalkingRunning)!,
    HKQuantityType.quantityType(forIdentifier: .respiratoryRate)!,
    HKQuantityType.quantityType(forIdentifier: .oxygenSaturation)!,
    HKCategoryType.categoryType(forIdentifier: .sleepAnalysis)!,
    HKObjectType.workoutType()
]

let authSem = DispatchSemaphore(value: 0)
store.requestAuthorization(toShare: nil, read: typesToRead) { _, _ in authSem.signal() }
authSem.wait()

let now = Date()
let sevenDaysAgo = Calendar.current.date(byAdding: .day, value: -7, to: now)!
let predicate = HKQuery.predicateForSamples(withStart: sevenDaysAgo, end: now, options: .strictStartDate)
let sortDesc = [NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: false)]

var output: [String: Any] = ["exportedAt": iso.string(from: now)]
let group = DispatchGroup()
let lock = NSLock()

func put(_ key: String, _ value: Any) { lock.lock(); output[key] = value; lock.unlock() }

func dateStr(_ d: Date) -> String {
    let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd"; return f.string(from: d)
}

// ── Heart Rate ─────────────────────────────────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKQuantityType.quantityType(forIdentifier: .heartRate)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    put("heartRate", (s as? [HKQuantitySample] ?? []).map {
        ["ts": iso.string(from: $0.startDate), "bpm": Int($0.quantity.doubleValue(for: HKUnit(from: "count/min")))] as [String: Any]
    }); group.leave()
})

// ── HRV ───────────────────────────────────────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKQuantityType.quantityType(forIdentifier: .heartRateVariabilitySDNN)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    put("hrv", (s as? [HKQuantitySample] ?? []).map {
        ["ts": iso.string(from: $0.startDate), "ms": $0.quantity.doubleValue(for: HKUnit.secondUnit(with: .milli))] as [String: Any]
    }); group.leave()
})

// ── Resting HR ─────────────────────────────────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKQuantityType.quantityType(forIdentifier: .restingHeartRate)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    put("restingHR", (s as? [HKQuantitySample] ?? []).map {
        ["date": dateStr($0.startDate), "bpm": Int($0.quantity.doubleValue(for: HKUnit(from: "count/min")))] as [String: Any]
    }); group.leave()
})

// ── Steps (aggregated by day) ──────────────────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKQuantityType.quantityType(forIdentifier: .stepCount)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    var byDay: [String: Double] = [:]
    for q in (s as? [HKQuantitySample] ?? []) { let d = dateStr(q.startDate); byDay[d] = (byDay[d] ?? 0) + q.quantity.doubleValue(for: .count()) }
    put("steps", byDay.sorted { $0.key > $1.key }.map { ["date": $0.key, "count": Int($0.value)] as [String: Any] }); group.leave()
})

// ── Active Calories (aggregated by day) ───────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKQuantityType.quantityType(forIdentifier: .activeEnergyBurned)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    var byDay: [String: Double] = [:]
    for q in (s as? [HKQuantitySample] ?? []) { let d = dateStr(q.startDate); byDay[d] = (byDay[d] ?? 0) + q.quantity.doubleValue(for: .kilocalorie()) }
    put("activeCalories", byDay.sorted { $0.key > $1.key }.map { ["date": $0.key, "kcal": Int($0.value)] as [String: Any] }); group.leave()
})

// ── Exercise Minutes (aggregated by day) ──────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKQuantityType.quantityType(forIdentifier: .appleExerciseTime)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    var byDay: [String: Double] = [:]
    for q in (s as? [HKQuantitySample] ?? []) { let d = dateStr(q.startDate); byDay[d] = (byDay[d] ?? 0) + q.quantity.doubleValue(for: .minute()) }
    put("exerciseMinutes", byDay.sorted { $0.key > $1.key }.map { ["date": $0.key, "minutes": Int($0.value)] as [String: Any] }); group.leave()
})

// ── Respiratory Rate ───────────────────────────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKQuantityType.quantityType(forIdentifier: .respiratoryRate)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    put("respiratoryRate", (s as? [HKQuantitySample] ?? []).map {
        ["date": dateStr($0.startDate), "value": $0.quantity.doubleValue(for: HKUnit(from: "count/min"))] as [String: Any]
    }); group.leave()
})

// ── Sleep ──────────────────────────────────────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKCategoryType.categoryType(forIdentifier: .sleepAnalysis)!,
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    put("sleep", (s as? [HKCategorySample] ?? []).map { sample -> [String: Any] in
        let stage: String
        switch sample.value {
        case HKCategoryValueSleepAnalysis.inBed.rawValue:  stage = "inBed"
        case HKCategoryValueSleepAnalysis.asleep.rawValue: stage = "asleep"
        case HKCategoryValueSleepAnalysis.awake.rawValue:  stage = "awake"
        case 3: stage = "asleep"   // asleepCore (iOS 16+)
        case 4: stage = "deep"     // asleepDeep (iOS 16+)
        case 5: stage = "rem"      // asleepREM  (iOS 16+)
        default: stage = "asleep"
        }
        return [
            "start": iso.string(from: sample.startDate),
            "end": iso.string(from: sample.endDate),
            "durationMinutes": Int(sample.endDate.timeIntervalSince(sample.startDate) / 60),
            "stage": stage
        ]
    }); group.leave()
})

// ── Workouts ───────────────────────────────────────────────────────────────────
group.enter()
store.execute(HKSampleQuery(sampleType: HKObjectType.workoutType(),
    predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: sortDesc) { _, s, _ in
    put("workouts", (s as? [HKWorkout] ?? []).map { w -> [String: Any] in
        let calories = w.totalEnergyBurned?.doubleValue(for: .kilocalorie()) ?? 0
        let distance = w.totalDistance?.doubleValue(for: .meter()) ?? 0
        var avgHR = 0
        if #available(macOS 13.0, *) {
            avgHR = Int(w.statistics(for: HKQuantityType.quantityType(forIdentifier: .heartRate)!)?
                .averageQuantity()?.doubleValue(for: HKUnit(from: "count/min")) ?? 0)
        }
        return [
            "type": w.workoutActivityType.commonName,
            "start": iso.string(from: w.startDate),
            "end": iso.string(from: w.endDate),
            "durationMinutes": Int(w.duration / 60),
            "calories": Int(calories),
            "distance": distance,
            "avgHR": avgHR
        ]
    }); group.leave()
})

group.wait()

if let data = try? JSONSerialization.data(withJSONObject: output, options: [.prettyPrinted, .sortedKeys]),
   let str = String(data: data, encoding: .utf8) {
    print(str)
}
exit(0)

// ── Workout type name ──────────────────────────────────────────────────────────
extension HKWorkoutActivityType {
    var commonName: String {
        switch self {
        case .running:                       return "Running"
        case .cycling:                       return "Cycling"
        case .walking:                       return "Walking"
        case .swimming:                      return "Swimming"
        case .yoga:                          return "Yoga"
        case .functionalStrengthTraining:    return "Strength Training"
        case .traditionalStrengthTraining:   return "Weight Training"
        case .highIntensityIntervalTraining: return "HIIT"
        case .basketball:                    return "Basketball"
        case .soccer:                        return "Football"
        case .cricket:                       return "Cricket"
        case .dance:                         return "Dance"
        case .hiking:                        return "Hiking"
        case .elliptical:                    return "Elliptical"
        case .rowing:                        return "Rowing"
        case .stairClimbing:                 return "Stair Climbing"
        default:                             return "Workout"
        }
    }
}
