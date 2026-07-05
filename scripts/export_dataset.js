#!/usr/bin/env node
/**
 * Export curated captures to Unsloth-compatible JSONL for fine-tuning.
 *
 * Reads:   ~/.junior/curated_captures.jsonl
 * Writes:  scripts/dataset/train_v2.jsonl
 *          scripts/dataset/valid_v2.jsonl
 *
 * Format per example (Unsloth messages format, Qwen2.5 compatible):
 *   system → user → assistant(tool_call+think) → tool(result) → assistant(response+think)
 *
 * For multi-step tools, each step gets its own assistant+tool turn.
 * For no-tool captures, format is: system → user → assistant(response)
 *
 * Usage: node scripts/export_dataset.js
 *        node scripts/export_dataset.js --dry-run   (print first 3 examples, don't write)
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'

const __dirname   = path.dirname(fileURLToPath(import.meta.url))
const CURATED     = path.join(homedir(), '.junior', 'curated_captures.jsonl')
const OUT_DIR     = path.join(__dirname, 'dataset')
const TRAIN_OUT   = path.join(OUT_DIR, 'train_v2.jsonl')
const VALID_OUT   = path.join(OUT_DIR, 'valid_v2.jsonl')
const DRY_RUN     = process.argv.includes('--dry-run')
const SPLIT_RATIO = 0.85  // 85% train, 15% valid

// Compact system prompt — baked into every training example.
// Mirrors the minimal system prompt used at inference.
const SYSTEM = `You are Junior — Manvir's personal AI assistant. Direct, specific, never generic.
Manvir: 22, CSE at LPU, Pathlawa, Punjab. Night owl (sleeps 1am+). Building Junior AI.
Style: 1-2 sentences max. No filler. Reference real context when available.
Call tools for any action or information needed — never fabricate results.`

// ── Helpers ───────────────────────────────────────────────────────────────────
function readJsonl(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim().split('\n')
      .filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

function normaliseArgs(args) {
  if (typeof args === 'string') {
    try { return JSON.parse(args) } catch { return { query: args } }
  }
  return args ?? {}
}

// ── Build one training example from a curated entry ───────────────────────────
// userMessage overrides entry.message (used for variations)
function buildExample(entry, userMessage = null) {
  const msg     = userMessage ?? entry.message
  const steps   = entry.tool_steps ?? []
  const response = entry.corrected_response ?? entry.response

  const messages = [{ role: 'system', content: SYSTEM }]
  messages.push({ role: 'user', content: msg })

  if (!steps.length) {
    // no tool call — direct knowledge / chat response
    const content = entry.think_after
      ? `<think>${entry.think_after}</think>${response}`
      : response
    messages.push({ role: 'assistant', content })
    return { messages }
  }

  // One assistant+tool turn per tool step.
  // think_before goes on the FIRST tool call.
  // think_after goes on the FINAL assistant response.
  for (let i = 0; i < steps.length; i++) {
    const step    = steps[i]
    const isFirst = i === 0
    const isLast  = i === steps.length - 1

    const thinkBlock = (isFirst && entry.think_before)
      ? `<think>${entry.think_before}</think>`
      : ''

    messages.push({
      role: 'assistant',
      content: thinkBlock || null,
      tool_calls: [{
        type: 'function',
        function: {
          name: step.tool,
          arguments: normaliseArgs(step.args),
        },
      }],
    })

    messages.push({
      role: 'tool',
      content: step.result,
    })

    if (isLast) {
      const finalContent = entry.think_after
        ? `<think>${entry.think_after}</think>${response}`
        : response
      messages.push({ role: 'assistant', content: finalContent })
    }
  }

  return { messages }
}

// ── Main ─────────────────────────────────────────────────────────────────────
function main() {
  const curated  = readJsonl(CURATED)
  const approved = curated.filter(e => e.approved && !e.skipped)

  if (!approved.length) {
    console.error('No approved captures found. Run: node scripts/curate.js')
    process.exit(1)
  }

  const examples = []

  for (const entry of approved) {
    // Base example
    examples.push(buildExample(entry))

    // Variation examples — same tool call + result, different user phrasing
    for (const variation of entry.variations ?? []) {
      if (variation.trim()) {
        examples.push(buildExample(entry, variation.trim()))
      }
    }
  }

  shuffle(examples)

  const splitAt = Math.floor(examples.length * SPLIT_RATIO)
  const train   = examples.slice(0, splitAt)
  const valid   = examples.slice(splitAt)

  if (DRY_RUN) {
    console.log(`\n── Dry run: ${examples.length} total examples (${train.length} train, ${valid.length} valid)\n`)
    console.log('── First 3 training examples:\n')
    for (const ex of train.slice(0, 3)) {
      console.log(JSON.stringify(ex, null, 2))
      console.log()
    }
    return
  }

  fs.mkdirSync(OUT_DIR, { recursive: true })
  fs.writeFileSync(TRAIN_OUT, train.map(e => JSON.stringify(e)).join('\n') + '\n')
  fs.writeFileSync(VALID_OUT, valid.map(e => JSON.stringify(e)).join('\n') + '\n')

  console.log(`\n✓ Exported dataset:`)
  console.log(`  train: ${train.length} examples → ${TRAIN_OUT}`)
  console.log(`  valid: ${valid.length} examples → ${VALID_OUT}`)
  console.log(`  total: ${examples.length} (${approved.length} base + ${examples.length - approved.length} variations)`)
}

main()
