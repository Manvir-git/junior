// Family care engine — Junior acting on what it knows about the FAMILY, not just the user.
// (Manvir approved 2026-07-17: "family care engine — first feature where Junior cares for
// your family, not just you.")
//
// Sources: the confirmed family model (facts/relationships.json — relations, DOBs, health
// notes, who lives in the house). Everything is deterministic, bounded (max ONE family nudge
// per day) and deduped per period — care, not nagging.
//
//   • Health check-ins  — a family member with health_notes gets a gentle weekly reminder
//                         ("Bebe Ji's BP check this week?") — weekly, not daily.
//   • Month milestones  — a baby (age < 24 months by DOB) gets a monthly milestone note on
//                         her month-day ("Asees turns 5 months today").
//   • Birthdays         — any confirmed family member with a dob: nudge on the day + heads-up
//                         2 days before.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FACTS = path.join(homedir(), '.junior', 'memory', 'facts', 'relationships.json')
const STATE = path.join(homedir(), '.junior', 'family_care_state.json')

function loadRels() { try { return JSON.parse(fs.readFileSync(FACTS, 'utf8')) } catch { return {} } }
function loadState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} } }
function saveState(s) { try { fs.writeFileSync(STATE, JSON.stringify(s, null, 1)) } catch {} }

const todayIST = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

function monthsBetween(dobStr, now = new Date()) {
  const dob = new Date(dobStr)
  return (now.getFullYear() - dob.getFullYear()) * 12 + (now.getMonth() - dob.getMonth())
    - (now.getDate() < dob.getDate() ? 1 : 0)
}

export async function runFamilyCare(deliver) {
  const rels = loadRels()
  const state = loadState()
  const today = todayIST()
  if (state.lastNudgeDay === today) return null   // max one family nudge a day

  const family = Object.entries(rels)
    .filter(([, r]) => r?.family && r?.confirmed_by_user && r?.displayName && !r?.alias_of)

  const now = new Date()
  const candidates = []

  for (const [key, r] of family) {
    // Birthdays (full dob = birthday source; babies also get month milestones)
    if (r.dob) {
      const dob = new Date(r.dob)
      const mmdd = d => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(5)
      const todayMmdd = mmdd(now)
      const dobMmdd = r.dob.slice(5)
      const in2days = mmdd(new Date(now.getTime() + 2 * 86400000))
      if (dobMmdd === todayMmdd && state[`bday:${key}:${today.slice(0, 4)}`] == null) {
        const years = now.getFullYear() - dob.getFullYear()
        candidates.push({ pr: 1, stateKey: `bday:${key}:${today.slice(0, 4)}`,
          msg: years === 0 ? null : `${r.displayName}'s birthday today — turning ${years}. Want me to set a reminder to wish or plan something?` })
      } else if (dobMmdd === in2days && state[`bdaypre:${key}:${today.slice(0, 4)}`] == null) {
        candidates.push({ pr: 2, stateKey: `bdaypre:${key}:${today.slice(0, 4)}`,
          msg: `${r.displayName}'s birthday is in 2 days — heads up if you want to get something.` })
      }
      // Baby month-milestone on the month-day
      const months = monthsBetween(r.dob, now)
      if (months >= 1 && months < 24 && String(now.getDate()).padStart(2, '0') === r.dob.slice(8, 10)
          && state[`milestone:${key}:${months}`] == null) {
        candidates.push({ pr: 3, stateKey: `milestone:${key}:${months}`,
          msg: `${r.displayName} turns ${months} month${months > 1 ? 's' : ''} old today.` })
      }
    }

    // Weekly health check-in for members with health notes (7d+ since last, one member per week-slot)
    if (r.health_notes && (!state[`health:${key}`] || Date.now() - state[`health:${key}`] > 7 * 86400000)) {
      const firstIssue = String(r.health_notes).split(',')[0].trim()
      candidates.push({ pr: 4, stateKey: `health:${key}`, stateVal: Date.now(),
        msg: `It's been a while — how is ${r.displayName}'s ${firstIssue} doing? If her medicines or check-up need a reminder, tell me the schedule and I'll track it.` })
    }
  }

  if (!candidates.length) return null
  candidates.sort((a, b) => a.pr - b.pr)
  const pick = candidates.find(c => c.msg)
  if (!pick) return null

  state[pick.stateKey] = pick.stateVal ?? today
  state.lastNudgeDay = today
  saveState(state)
  await deliver(pick.msg, { topic: 'family', title: 'Junior · family' })
  console.log(`[familyCare] ${pick.msg}`)
  return pick.msg
}
