#!/usr/bin/env node
/**
 * Interactive curation CLI for fine-tuning dataset.
 *
 * Reads: ~/.junior/captures.jsonl (raw real interactions)
 * Writes: ~/.junior/curated_captures.jsonl (annotated, ready for export)
 *
 * Usage: node scripts/curate.js
 *        node scripts/curate.js --all     (re-review already annotated entries)
 *        node scripts/curate.js --stats   (show curation progress)
 */

import fs from 'fs'
import path from 'path'
import readline from 'readline'
import { homedir } from 'os'

const CAPTURES_FILE = path.join(homedir(), '.junior', 'captures.jsonl')
const CURATED_FILE  = path.join(homedir(), '.junior', 'curated_captures.jsonl')
const RE_REVIEW     = process.argv.includes('--all')
const STATS_ONLY    = process.argv.includes('--stats')

// ── ANSI colours ─────────────────────────────────────────────────────────────
const R = s => `\x1b[0m${s}\x1b[0m`
const B = s => `\x1b[1m${s}\x1b[0m`
const G = s => `\x1b[32m${s}\x1b[0m`
const Y = s => `\x1b[33m${s}\x1b[0m`
const C = s => `\x1b[36m${s}\x1b[0m`
const D = s => `\x1b[2m${s}\x1b[0m`
const RED = s => `\x1b[31m${s}\x1b[0m`

// ── File helpers ──────────────────────────────────────────────────────────────
function readJsonl(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim().split('\n')
      .filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

function writeJsonl(p, entries) {
  fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n')
}

// ── Stats ─────────────────────────────────────────────────────────────────────
function showStats() {
  const raw     = readJsonl(CAPTURES_FILE)
  const curated = readJsonl(CURATED_FILE)
  const approved = curated.filter(e => e.approved)
  const skipped  = curated.filter(e => e.skipped)

  console.log(B('\n── Dataset Curation Stats ──────────────────'))
  console.log(`Raw captures:   ${B(raw.length)}`)
  console.log(`Curated:        ${B(curated.length)} (${G(approved.length + ' approved')}, ${RED(skipped.length + ' skipped')})`)
  console.log(`Pending:        ${Y(raw.length - curated.length)}`)

  const totalVariations = approved.reduce((n, e) => n + (e.variations?.length ?? 0), 0)
  console.log(`Total examples: ${B(approved.length + totalVariations)} (base + variations)`)

  const byTool = {}
  for (const e of approved) {
    for (const s of e.tool_steps ?? []) {
      byTool[s.tool] = (byTool[s.tool] ?? 0) + 1
    }
  }
  if (Object.keys(byTool).length) {
    console.log(B('\nBy tool:'))
    for (const [tool, count] of Object.entries(byTool).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${tool.padEnd(28)} ${count}`)
    }
  }
  console.log()
}

// ── Readline prompt ───────────────────────────────────────────────────────────
const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
const ask = (q, def = '') => new Promise(res => {
  rl.question(q, ans => res(ans.trim() || def))
})

// ── Display a capture ─────────────────────────────────────────────────────────
function display(entry, idx, total) {
  console.clear()
  console.log(B(`\n── Capture ${idx + 1}/${total} ` + D(new Date(entry.ts).toLocaleString())))
  console.log(C('USER: ') + B(entry.message))
  console.log(D(`intent: ${entry.intent} | tier: ${entry.tier}`))

  if (entry.tool_steps?.length) {
    console.log(Y('\nTOOL STEPS:'))
    for (const s of entry.tool_steps) {
      const args = typeof s.args === 'string' ? s.args : JSON.stringify(s.args)
      console.log(`  ${G(s.tool)}(${D(args)})`)
      console.log(`  → ${s.result.slice(0, 200)}`)
    }
  } else {
    console.log(RED('\nNO TOOL CALLS'))
  }

  console.log(C('\nRESPONSE: ') + entry.response)
  console.log()
}

// ── Main curation loop ────────────────────────────────────────────────────────
async function curate() {
  if (STATS_ONLY) { showStats(); rl.close(); return }

  const raw     = readJsonl(CAPTURES_FILE)
  const curated = readJsonl(CURATED_FILE)
  const curatedKeys = new Set(curated.map(e => e.ts))

  const pending = RE_REVIEW
    ? raw
    : raw.filter(e => !curatedKeys.has(e.ts))

  if (!pending.length) {
    console.log(G('\nAll captures already curated! Run with --all to re-review.'))
    showStats()
    rl.close()
    return
  }

  console.log(B(`\n${pending.length} captures to annotate. (s=skip, q=quit)\n`))
  console.log(D('think_before: why call this tool, what do you expect to get back'))
  console.log(D('think_after:  what does this result mean, is it correct, any caveats'))
  console.log(D('Press Enter to keep existing value.\n'))

  for (let i = 0; i < pending.length; i++) {
    const entry = pending[i]
    display(entry, i, pending.length)

    const action = await ask(B('[a]pprove / [s]kip / [q]uit: '), 'a')
    if (action === 'q') break
    if (action === 's') {
      // mark skipped
      const idx = curated.findIndex(e => e.ts === entry.ts)
      const skipped = { ...entry, skipped: true, approved: false }
      if (idx >= 0) curated[idx] = skipped
      else curated.push(skipped)
      writeJsonl(CURATED_FILE, curated)
      continue
    }

    // find existing curated entry for pre-filling
    const existing = curated.find(e => e.ts === entry.ts) ?? {}

    // --- think_before ---
    console.log(D('\nthink_before: why call this tool, what do you expect'))
    if (existing.think_before) console.log(D(`  existing: "${existing.think_before}"`))
    const thinkBefore = await ask('  > ', existing.think_before ?? '')

    // --- think_after ---
    if (entry.tool_steps?.length) {
      console.log(D('\nthink_after: what does result mean, is it right, any caveats'))
      if (existing.think_after) console.log(D(`  existing: "${existing.think_after}"`))
    }
    const thinkAfter = entry.tool_steps?.length
      ? await ask('  > ', existing.think_after ?? '')
      : ''

    // --- fix response ---
    console.log(D('\ncorrected_response (Enter to keep current):'))
    console.log(D(`  current: "${entry.response}"`))
    if (existing.corrected_response) console.log(D(`  existing correction: "${existing.corrected_response}"`))
    const corrected = await ask('  > ', existing.corrected_response ?? entry.response)

    // --- variations ---
    console.log(D('\nvariations (comma-separated rephrases, Enter to keep/skip):'))
    const existingVars = (existing.variations ?? []).join(', ')
    if (existingVars) console.log(D(`  existing: ${existingVars}`))
    const varInput = await ask('  > ', existingVars)
    const variations = varInput
      ? varInput.split(',').map(v => v.trim()).filter(Boolean)
      : (existing.variations ?? [])

    const annotated = {
      ...entry,
      think_before: thinkBefore || null,
      think_after: thinkAfter || null,
      corrected_response: corrected !== entry.response ? corrected : null,
      variations,
      approved: true,
      skipped: false,
      annotated_at: new Date().toISOString(),
    }

    const idx = curated.findIndex(e => e.ts === entry.ts)
    if (idx >= 0) curated[idx] = annotated
    else curated.push(annotated)

    writeJsonl(CURATED_FILE, curated)
    console.log(G('\n✓ Saved'))
    await new Promise(r => setTimeout(r, 300))
  }

  rl.close()
  showStats()
}

curate().catch(e => { console.error(e); rl.close() })
