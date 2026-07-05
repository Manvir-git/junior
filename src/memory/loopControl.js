#!/usr/bin/env node
// Manual loop control — inspect and close open interaction loops
// Usage:
//   node src/memory/loopControl.js list
//   node src/memory/loopControl.js close <n>
//   node src/memory/loopControl.js ignore <n>

import { getOpenItems, logInteraction, recordFeedback } from './interactionLedger.js'

const [,, cmd, arg] = process.argv

function printItem(item, i) {
  const age = Math.round((Date.now() - new Date(item.ts).getTime()) / 3600000)
  const msg = (item.message || '(no message)').slice(0, 100)
  console.log(`${i + 1}. [${item.topicKey}]`)
  console.log(`   "${msg}"`)
  console.log(`   ${age}h ago — type: ${item.triggerType || 'unknown'}, via: ${item.deliveredVia || '?'}`)
}

if (cmd === 'list') {
  const items = getOpenItems()
  if (items.length === 0) {
    console.log('No open loops.')
    process.exit(0)
  }
  console.log(`${items.length} open loop(s):\n`)
  items.forEach(printItem)

} else if (cmd === 'close' || cmd === 'ignore') {
  const n = parseInt(arg)
  const items = getOpenItems()
  if (!arg || isNaN(n) || n < 1 || n > items.length) {
    console.error(`Invalid number. Run 'list' first — ${items.length} item(s) available (1–${items.length}).`)
    process.exit(1)
  }
  const item = items[n - 1]
  if (cmd === 'close') {
    logInteraction({ type: 'closure', topicKey: item.topicKey, closedBy: 'manual' })
    recordFeedback(item.topicKey, 'acted_on')
    console.log(`✅ Closed: ${item.topicKey}`)
  } else {
    recordFeedback(item.topicKey, 'dismissed')
    console.log(`🚫 Ignored: ${item.topicKey}`)
  }

} else {
  console.log('Usage:')
  console.log('  node src/memory/loopControl.js list')
  console.log('  node src/memory/loopControl.js close <n>')
  console.log('  node src/memory/loopControl.js ignore <n>')
  process.exit(1)
}
