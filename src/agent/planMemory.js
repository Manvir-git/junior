// planMemory — the PLAN is the invariant, not the UI. Manvir's insight: "gemma can plan the future steps
// by seeing how it did it before — the UI structure changes but login ALWAYS needs id + pass (no AI can
// log in without them). Give gemma the prior plan so it ADAPTS it to the current page — that's as reliable
// as a human. Only a truly new task needs planning from scratch."
//
// So we store the WORKING sub-step PLAN per task-type (semantic, UI-agnostic) and hand it to the planner as
// a template. This is learn-and-replay at the PLAN level (more robust than selector-level, because plans
// barely change across sites). Keyed by task-type; domain kept only as a hint.

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const FILE = path.join(homedir(), '.junior', 'plan_memory.json')

// SEEDED invariants — the essence of common web tasks, so gemma has a known-good skeleton even the FIRST
// time (it adapts the wording to whatever the site shows). These are semantic, not selectors.
const SEED = {
  login: ['enter the email / phone number / username into the login field', 'click Continue or Next if such a button appears', 'if the site offers "Sign in with OTP" / "Login with OTP", pick it and enter the one-time code read from the messages; otherwise enter the password', 'click Sign in / Log in / Continue to submit', 'enter the OTP if one is then requested'],
  buy: ['type the product name in the search box and press Enter', 'open the best matching product from the results', 'choose any required options (size / colour)', 'click Add to cart', 'click Proceed to checkout / Buy now'],
  checkout: ['go to the cart', 'click Proceed to checkout / Place order', 'choose the delivery address if asked', 'choose the payment method'],
  search: ['type the query in the search box and press Enter', 'open the most relevant result'],
}

const readAll = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} } }
const writeAll = (m) => { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(m, null, 2)) } catch {} }

// Classify a goal into a task-type key (cheap, deterministic). Falls back to 'general'.
export function taskKey(goal) {
  const g = String(goal || '').toLowerCase()
  if (/\b(sign|log)\s?in(to)?\b|\bsignin\b|\blogin\b|\bsign\s?up\b|authenticat/.test(g)) return 'login'
  if (/\b(check ?out|place order|proceed to (buy|checkout)|pay(ment)?)\b/.test(g)) return 'checkout'
  if (/\b(buy|order|purchase|add to (cart|bag)|shop)\b/.test(g)) return 'buy'
  if (/\b(search|find|look for|open the first)\b/.test(g)) return 'search'
  return 'general'
}

// The best plan to hand the planner for this task-type: what WORKED last time, else the seeded invariant.
export function priorPlan(key) {
  const learned = readAll()[key]?.plan
  return (learned && learned.length) ? learned : (SEED[key] || null)
}

// Record a plan that actually completed the task, so next time it's the template (learn-and-replay).
export function savePlan(key, plan) {
  if (!key || !Array.isArray(plan) || !plan.length) return
  const m = readAll()
  m[key] = { plan: plan.map(String).slice(0, 12), hits: (m[key]?.hits || 0) + 1, updatedAt: Date.now() }
  writeAll(m)
}
