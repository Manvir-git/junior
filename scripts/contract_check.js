#!/usr/bin/env node
// Contract coverage check — run any time: node scripts/contract_check.js
//
// Cross-checks three sources that can silently drift:
//   1. tools/index.js       — the LLM-facing schemas (what the model is told)
//   2. tools/contracts.js   — the metadata registry (effects/confirm/output)
//   3. tools/executeTool.js — the dispatch switch (what actually runs)
// Any tool present in one but not the others is a live inconsistency of exactly the kind that
// produced the webSearch-shape / unknown-tool class of bugs.
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { tools }  = await import(join(root, 'src/tools/index.js'))
const { meta }   = await import(join(root, 'src/tools/contracts.js'))

const schemaNames   = tools.map(t => t.function.name)
const metaNames     = Object.keys(meta)
const dispatchSrc   = readFileSync(join(root, 'src/tools/executeTool.js'), 'utf8')
const dispatchNames = [...dispatchSrc.matchAll(/case '([A-Za-z]+)':/g)].map(m => m[1])

const problems = []
for (const n of schemaNames) {
  if (!metaNames.includes(n))     problems.push(`SCHEMA-ONLY   ${n} — model can call it, but no contract metadata`)
  if (!dispatchNames.includes(n)) problems.push(`NO-DISPATCH   ${n} — model can call it, but executeTool has no case → "Unknown tool"`)
}
for (const n of metaNames) {
  if (!schemaNames.includes(n) && !meta[n].internal)
    problems.push(`META-ONLY     ${n} — contract exists but model is never offered this tool`)
}
for (const n of dispatchNames) {
  if (!schemaNames.includes(n) && !meta[n]?.internal)
    problems.push(`DISPATCH-ONLY ${n} — executable but invisible to the model (dead or internal? mark internal:true if by design)`)
}

// Required-input sanity: required fields must exist in properties.
for (const t of tools) {
  const { name, parameters } = t.function
  for (const r of parameters?.required || []) {
    if (!parameters?.properties?.[r]) problems.push(`BAD-SCHEMA    ${name} — required "${r}" not in properties`)
  }
}

console.log(`tools in schema: ${schemaNames.length} | metadata: ${metaNames.length} | dispatch cases: ${dispatchNames.length}\n`)
if (problems.length === 0) {
  console.log('✓ all three sources agree — no contract drift')
} else {
  console.log(`✗ ${problems.length} inconsistencies:\n`)
  for (const p of problems.sort()) console.log('  ' + p)
  process.exitCode = 1
}
