#!/usr/bin/env node
/**
 * Phase 2: augment seed captures into full variation matrix
 * Input:  ~/.junior/captures.jsonl  (your real captures)
 * Output: scripts/dataset/augmented.jsonl
 *
 * For each captured sample, generates:
 *  - 6 input rephrasing variations (casual/formal/Punjabi/typo/implied/urgent)
 *  - reasoning trace for the tool call
 *  - context-matrix expansion for hardware/system tools
 *
 * Usage: node scripts/augment_samples.js [--dry-run]
 */

import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CAPTURES_FILE  = path.join(homedir(), '.junior', 'captures.jsonl')
const AUGMENTED_FILE = path.join(__dirname, 'dataset', 'augmented.jsonl')
const OLLAMA_URL     = 'http://localhost:11434/api/chat'
const MODEL          = 'qwen2.5:14b'
const DRY_RUN        = process.argv.includes('--dry-run')

function readJsonl(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim().split('\n')
      .filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

async function ollama(prompt) {
  const res = await fetch(OLLAMA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
      options: { temperature: 0.7 },
    }),
    signal: AbortSignal.timeout(30000),
  })
  const data = await res.json()
  return data.message?.content?.trim() || ''
}

// ── Variation generator ───────────────────────────────────────────────────────

async function generateVariations(message, toolName, toolResult) {
  const prompt = `You are generating training data for a personal AI assistant called Junior.

Original command: "${message}"
Tool called: ${toolName}
Tool result: ${toolResult}

Generate exactly 6 rephrased versions of the original command. Each must have the SAME intent but different style.
Cover these styles in order:
1. Very minimal / shorthand (1-3 words)
2. Casual English
3. Formal English
4. Punjabi (Roman script, how young Punjabis actually type)
5. Mixed Punjabi-English (Hinglish/Punjlish style)
6. Implied / indirect (doesn't directly state the action but means the same thing)

Return ONLY a JSON array of 6 strings, nothing else. Example format:
["short version", "casual version", "formal version", "ਪੰਜਾਬੀ version", "mixed version", "implied version"]`

  try {
    const raw = await ollama(prompt)
    const match = raw.match(/\[[\s\S]*\]/)
    if (!match) return null
    const variations = JSON.parse(match[0])
    return Array.isArray(variations) ? variations.slice(0, 6) : null
  } catch { return null }
}

// ── Reasoning generator ───────────────────────────────────────────────────────

async function generateReasoning(message, toolName, toolArgs, toolResult) {
  const prompt = `You are generating <think> reasoning traces for a personal AI assistant called Junior.

User said: "${message}"
Junior called: ${toolName}(${toolArgs})
Tool returned: "${toolResult}"

Write a SHORT internal reasoning trace (2-4 sentences) that Junior would think BEFORE calling the tool.
Explain: what the user actually wants, why this tool was the right choice, what to expect from the result.
Then write 1 sentence of POST-tool reasoning: does the result match the intent? How should Junior respond?

Format:
PRE: [reasoning before tool call]
POST: [reasoning after seeing result]

Keep it natural and conversational, as if Junior is actually thinking. Use "I" perspective.`

  try {
    const raw = await ollama(prompt)
    return raw.trim()
  } catch { return null }
}

// ── Context matrix for hardware tools ────────────────────────────────────────

const CONTEXT_MATRICES = {
  getBatteryStatus: [
    { mock_result: '2% — not charging',   expected_response: '2% — unplug karo usse aur lagao abhi, serious hai.' },
    { mock_result: '5% — not charging',   expected_response: '5% — abhi charge lagao.' },
    { mock_result: '15% — not charging',  expected_response: '15% — soon charge krlo.' },
    { mock_result: '45% — not charging',  expected_response: '45%, theek aa.' },
    { mock_result: '80% — not charging',  expected_response: '80%, good.' },
    { mock_result: '100% — charging',     expected_response: 'Full charge aa — unplug kr sakte ho.' },
    { mock_result: '67% — charging',      expected_response: '67%, charging chal ri aa.' },
  ],
  getWifiStatus: [
    { mock_result: 'Connected: JioFiber_5G (strong)',    expected_response: 'JioFiber_5G pe connected, strong signal.' },
    { mock_result: 'Connected: Mobile_Hotspot (weak)',   expected_response: 'Hotspot pe ho, signal weak aa.' },
    { mock_result: 'Not connected',                      expected_response: 'WiFi off aa ya connected nahi.' },
  ],
}

// ── Build training sample ─────────────────────────────────────────────────────

function buildSample(message, toolName, toolArgs, toolResult, reasoning = null) {
  const toolCall = toolArgs && toolArgs !== '{}'
    ? `{"tool":"${toolName}","args":${toolArgs}}`
    : `{"tool":"${toolName}"}`

  const messages = [
    {
      role: 'system',
      content: `You are Junior — Manvir's personal AI assistant running on his Mac. Direct, specific, never generic. Manvir is 22, CSE at LPU, Punjab. Mix of English and Punjabi responses based on how he asked. 1-2 sentences max.`,
    },
    { role: 'user', content: message },
  ]

  if (reasoning) {
    // multi-turn format with thinking + tool + result + response
    messages.push({ role: 'assistant', content: reasoning.pre ? `<think>${reasoning.pre}</think>` : '', tool_calls: [{ type: 'function', function: { name: toolName, arguments: toolArgs || '{}' } }] })
    messages.push({ role: 'tool', content: toolResult })
    if (reasoning.post) messages.push({ role: 'assistant', content: toolResult }) // final response after reasoning
  } else {
    // simple format: assistant calls tool directly
    messages.push({ role: 'assistant', content: toolCall })
  }

  return { messages }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const captures = readJsonl(CAPTURES_FILE)
  if (!captures.length) {
    console.log('No captures found at', CAPTURES_FILE)
    console.log('Run: node scripts/capture_samples.js  first')
    process.exit(1)
  }

  console.log(`Found ${captures.length} captured samples`)
  console.log(`DRY_RUN: ${DRY_RUN}`)
  console.log('')

  const output = []
  let processed = 0

  for (const cap of captures) {
    if (!cap.tool_steps?.length) {
      // conversational sample — keep as-is, no tool call
      output.push(buildSample(cap.message, null, null, null))
      continue
    }

    const { tool, args, result } = cap.tool_steps[0]
    console.log(`[${++processed}/${captures.length}] ${cap.message.slice(0, 50)} → ${tool}`)

    // 1. Original sample
    output.push(buildSample(cap.message, tool, args, result))

    if (DRY_RUN) continue

    // 2. Generate 6 variations
    console.log('  generating variations...')
    const variations = await generateVariations(cap.message, tool, result)
    if (variations) {
      for (const v of variations) {
        if (v && v.trim()) output.push(buildSample(v, tool, args, result))
      }
      console.log(`  ✓ ${variations.length} variations`)
    }

    // 3. Context matrix (for hardware tools)
    const matrix = CONTEXT_MATRICES[tool]
    if (matrix) {
      for (const ctx of matrix) {
        output.push(buildSample(cap.message, tool, args, ctx.mock_result))
      }
      console.log(`  ✓ ${matrix.length} context variants`)
    }

    // 4. Generate reasoning trace
    console.log('  generating reasoning...')
    const reasoningRaw = await generateReasoning(cap.message, tool, args, result)
    if (reasoningRaw) {
      const preMatch  = reasoningRaw.match(/PRE:\s*(.+?)(?=POST:|$)/s)
      const postMatch = reasoningRaw.match(/POST:\s*(.+?)$/s)
      const reasoning = {
        pre:  preMatch?.[1]?.trim() || '',
        post: postMatch?.[1]?.trim() || '',
      }
      output.push(buildSample(cap.message, tool, args, result, reasoning))
      console.log('  ✓ reasoning trace')
    }

    // brief pause to avoid hammering Ollama
    await new Promise(r => setTimeout(r, 200))
  }

  // write output
  fs.writeFileSync(AUGMENTED_FILE, output.map(s => JSON.stringify(s)).join('\n') + '\n')

  console.log('')
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`)
  console.log(`Input:  ${captures.length} captures`)
  console.log(`Output: ${output.length} training samples`)
  console.log(`Ratio:  ${(output.length / captures.length).toFixed(1)}x expansion`)
  console.log(`File:   ${AUGMENTED_FILE}`)
}

main().catch(console.error)
