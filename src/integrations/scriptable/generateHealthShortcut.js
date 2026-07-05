#!/usr/bin/env node
/**
 * Generates JuniorHealth.shortcut — queries Apple Health and saves
 * health_snapshot.json to iCloud Drive/Scriptable/Junior/.
 *
 * Metrics: heartRate, steps, activeEnergy, restingHR, bloodOxygen,
 *          respiratoryRate, hrv
 *
 * Usage:   node src/integrations/scriptable/generateHealthShortcut.js
 * Output:  /tmp/JuniorHealth.shortcut
 *
 * Install: AirDrop to iPhone → "Add Shortcut"
 *          On first run: Save File asks where → iCloud Drive → Scriptable → Junior
 *          Automation: Shortcuts → New → Time of Day 07:00 → Run Immediately
 *
 * iOS 26 notes (learned from inspecting user's manually-built shortcut in DB):
 *   - Action identifier: is.workflow.actions.filter.health.quantity
 *     (NOT is.workflow.actions.health.quantity.find — that's wrong for iOS 26)
 *   - Type names are human-readable strings, not HKQuantityTypeIdentifier* constants
 *   - Date range: Operator 1002, Unit 16 (days), Number "7" → last 7 days
 *   - varRef inside WFTextTokenString.attachmentsByRange: bare {Type, VariableName}
 *     (no Value wrapper, no WFSerializationType — confirmed from Music Quiz shortcut)
 */

import { execSync } from 'child_process'
import { writeFileSync, statSync } from 'fs'
import { randomUUID } from 'crypto'
import { buildBinary } from 'plist'

const uid = () => randomUUID().toUpperCase()

const ID = {
  getDate:     uid(),
  formatDate:  uid(),
  hrFilter:    uid(),
  hrStats:     uid(),
  stepsFilter: uid(),
  stepsStats:  uid(),
  energyFilter: uid(),
  energyStats:  uid(),
  restHRFilter: uid(),
  restHRStats:  uid(),
  spo2Filter:   uid(),
  spo2Stats:    uid(),
  respFilter:   uid(),
  respStats:    uid(),
  hrvFilter:    uid(),
  hrvStats:     uid(),
  buildText:   uid(),
  saveFile:    uid(),
}

// ── Reference helpers ─────────────────────────────────────────────────────────

// Reference a previous action's output (used in action parameters like WFInput, WFDate)
const outRef = (uuid, name = 'WFResult') => ({
  Value: { OutputUUID: uuid, Type: 'ActionOutput', OutputName: name },
  WFSerializationType: 'WFTextTokenAttachment',
})

// Reference a named variable inside WFTextTokenString.attachmentsByRange.
// Confirmed format from Music Quiz (working iOS 26 shortcut): bare {Type, VariableName},
// NO outer Value wrapper or WFSerializationType field.
const varRef = (name) => ({
  Type: 'Variable',
  VariableName: name,
})

// Build WFTextTokenString with variable interpolation.
// parts: mix of plain strings and { v: 'VarName' } objects.
function buildText(parts) {
  let str = ''
  const ranges = {}
  for (const p of parts) {
    if (typeof p === 'string') { str += p; continue }
    ranges[`{${[...str].length}, 1}`] = varRef(p.v)
    str += '￼'
  }
  return {
    Value: { string: str, attachmentsByRange: ranges },
    WFSerializationType: 'WFTextTokenString',
  }
}

// ── Action builders ───────────────────────────────────────────────────────────

const setVar = (name, fromUUID) => ({
  WFWorkflowActionIdentifier: 'is.workflow.actions.setvariable',
  WFWorkflowActionParameters: {
    WFVariableName: name,
    WFInput: outRef(fromUUID),
  },
})

// iOS 26 health filter action — extracted from user's manually-built shortcut.
// Uses WFContentItemFilter predicate with human-readable type name strings.
// "last 7 days" (Operator:1002, Unit:16=days, Number:"7") matches what iOS 26 sets
// by default when you add a health filter action in the Shortcuts editor.
const healthFilter = (uuid, typeName) => ({
  WFWorkflowActionIdentifier: 'is.workflow.actions.filter.health.quantity',
  WFWorkflowActionParameters: {
    UUID: uuid,
    WFContentItemFilter: {
      Value: {
        WFActionParameterFilterPrefix: 1,
        WFActionParameterFilterTemplates: [
          {
            Bounded: true,
            Operator: 4,           // equals
            Property: 'Type',
            Removable: false,
            Values: {
              Enumeration: {
                Value: typeName,
                WFSerializationType: 'WFStringSubstitutableState',
              },
            },
          },
          {
            Bounded: true,
            Operator: 1002,        // is in the last
            Property: 'Start Date',
            Removable: false,
            Values: {
              Number: '7',
              Unit: 16,            // days
            },
          },
        ],
        WFContentPredicateBoundedDate: false,
      },
      WFSerializationType: 'WFContentPredicateTableTemplate',
    },
    WFContentItemSortOrder: 'Latest First',
    WFContentItemSortProperty: 'Start Date',
  },
})

const stats = (uuid, inputUUID, op) => ({
  WFWorkflowActionIdentifier: 'is.workflow.actions.statistics',
  WFWorkflowActionParameters: {
    UUID: uuid,
    WFStatisticsOperation: op,
    Input: outRef(inputUUID),
  },
})

// ── Full action list ──────────────────────────────────────────────────────────

const actions = [
  // Current date → ISO 8601 formatted string
  {
    WFWorkflowActionIdentifier: 'is.workflow.actions.date',
    WFWorkflowActionParameters: { UUID: ID.getDate },
  },
  {
    WFWorkflowActionIdentifier: 'is.workflow.actions.format.date',
    WFWorkflowActionParameters: {
      UUID: ID.formatDate,
      CustomOutputName: 'ISODate',
      WFDateFormatStyle: 'Custom',
      WFDateFormat: "yyyy-MM-dd'T'HH:mm:ssXXXXX",
      WFDate: outRef(ID.getDate, 'Date'),
    },
  },
  setVar('ISODate', ID.formatDate),

  // Heart Rate — average over last 7 days
  healthFilter(ID.hrFilter,    'Heart Rate'),
  stats(ID.hrStats,     ID.hrFilter,    'Average'),
  setVar('HeartRate',      ID.hrStats),

  // Step Count — sum over last 7 days
  healthFilter(ID.stepsFilter, 'Steps'),
  stats(ID.stepsStats,  ID.stepsFilter, 'Sum'),
  setVar('Steps',          ID.stepsStats),

  // Active Calories — sum over last 7 days
  healthFilter(ID.energyFilter, 'Active Calories'),
  stats(ID.energyStats, ID.energyFilter, 'Sum'),
  setVar('ActiveEnergy',   ID.energyStats),

  // Resting Heart Rate — average over last 7 days
  healthFilter(ID.restHRFilter, 'Resting Heart Rate'),
  stats(ID.restHRStats, ID.restHRFilter, 'Average'),
  setVar('RestingHR',      ID.restHRStats),

  // Oxygen Saturation (Blood Oxygen) — average over last 7 days
  healthFilter(ID.spo2Filter,   'Oxygen Saturation'),
  stats(ID.spo2Stats,   ID.spo2Filter,   'Average'),
  setVar('BloodOxygen',    ID.spo2Stats),

  // Respiratory Rate — average over last 7 days
  healthFilter(ID.respFilter,   'Respiratory Rate'),
  stats(ID.respStats,   ID.respFilter,   'Average'),
  setVar('RespiratoryRate', ID.respStats),

  // Heart Rate Variability — average over last 7 days
  healthFilter(ID.hrvFilter,    'Heart Rate Variability'),
  stats(ID.hrvStats,    ID.hrvFilter,    'Average'),
  setVar('HRV',            ID.hrvStats),

  // Build JSON text (varRef uses bare {Type, VariableName} format per iOS 26)
  {
    WFWorkflowActionIdentifier: 'is.workflow.actions.gettext',
    WFWorkflowActionParameters: {
      UUID: ID.buildText,
      CustomOutputName: 'HealthJSON',
      WFTextActionText: buildText([
        '{\n  "sampledAt": "',      { v: 'ISODate' },
        '",\n  "heartRate": ',      { v: 'HeartRate' },
        ',\n  "steps": ',           { v: 'Steps' },
        ',\n  "activeEnergy": ',    { v: 'ActiveEnergy' },
        ',\n  "restingHR": ',       { v: 'RestingHR' },
        ',\n  "bloodOxygen": ',     { v: 'BloodOxygen' },
        ',\n  "respiratoryRate": ', { v: 'RespiratoryRate' },
        ',\n  "hrv": ',             { v: 'HRV' },
        '\n}',
      ]),
    },
  },

  // Save to iCloud Drive — asks where on first run → navigate Scriptable/Junior
  {
    WFWorkflowActionIdentifier: 'is.workflow.actions.documentpicker.save',
    WFWorkflowActionParameters: {
      UUID: ID.saveFile,
      WFFileStorageService: 'iCloud Drive',
      WFSaveFileOverwrite: true,
      WFAskWhereToSave: true,
      WFFilename: {
        Value: { string: 'health_snapshot.json', attachmentsByRange: {} },
        WFSerializationType: 'WFTextTokenString',
      },
      WFInput: outRef(ID.buildText, 'HealthJSON'),
    },
  },
]

// ── Shortcut wrapper ──────────────────────────────────────────────────────────

const shortcut = {
  WFWorkflowClientVersion: '1155.4',
  WFWorkflowHasInputFallback: false,
  WFWorkflowHasShortcutInputVariables: false,
  WFWorkflowIcon: {
    WFWorkflowIconGlyphNumber: 59511,
    WFWorkflowIconStartColor: 946986751,
  },
  WFWorkflowImportQuestions: [],
  WFWorkflowInputContentItemClasses: [],
  WFWorkflowMinimumClientVersion: 900,
  WFWorkflowMinimumClientVersionString: '900',
  WFWorkflowName: 'Junior Health',
  WFWorkflowNoInputBehavior: { Name: 'RunImmediately', Parameters: {} },
  WFWorkflowOutputContentItemClasses: [],
  WFWorkflowSharingMode: 0,
  WFWorkflowTypes: [],
  WFWorkflowActions: actions,
}

// ── Build and sign ────────────────────────────────────────────────────────────

const unsigned = '/tmp/JuniorHealth_unsigned.shortcut'
const output   = '/tmp/JuniorHealth.shortcut'

const buf = buildBinary(shortcut)
writeFileSync(unsigned, buf)
console.log(`Unsigned: ${buf.length} bytes → ${unsigned}`)

try {
  execSync(
    `/usr/bin/shortcuts sign --mode anyone --input "${unsigned}" --output "${output}"`,
    { stdio: 'pipe' }
  )
  const size = statSync(output).size
  console.log(`Signed:   ${size} bytes → ${output}`)
} catch (err) {
  writeFileSync(output, buf)
  const size = statSync(output).size
  console.log(`Note: signing failed (${String(err.message).slice(0, 80)})`)
  console.log(`Output:   ${size} bytes → ${output} (unsigned)`)
  console.log(`To sign manually: /usr/bin/shortcuts sign --mode anyone --input "${unsigned}" --output "${output}"`)
}

console.log('\nInstall:')
console.log('  1. AirDrop /tmp/JuniorHealth.shortcut to iPhone → "Add Shortcut"')
console.log('  2. First run: Save File asks where → iCloud Drive → Scriptable → Junior')
console.log('  3. Automation: Shortcuts → New → Time of Day 07:00 → Run Immediately')
