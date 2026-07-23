import { classifyIntent } from './src/agent/intentRouter.js'
const cases = [
  ["how did i sleep last night","health_query"],
  ["i want to fix my sleep schedule","habit_capture"],
  ["what did we talk about recently","memory_recall"],
  ["what do you know about Karam","people_query"],
  ["should i go for a run right now","reasoning_advice"],
  ["research the best gaming laptops under 80k","research"],
  ["write hello world to a file then show me what's in it","plan_task"],
  ["who are you and what can you do","general_chat"],
]
let ok=0
for (const [cmd,exp] of cases){
  const r = await classifyIntent(cmd)
  const hit = r.capability===exp; if(hit) ok++
  console.log((hit?"✓":"✗")+" "+String(r.capability).padEnd(17)+" (exp "+exp.padEnd(16)+" conf "+(r.confidence||0).toFixed(2)+") | "+cmd)
}
console.log(`\nhard batch: ${ok}/${cases.length}`)
