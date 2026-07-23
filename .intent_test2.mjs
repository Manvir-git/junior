import { classifyIntent } from './src/agent/intentRouter.js'
const cases = [
  ["turn up the volume","device_control"],
  ["remind me to drink water at 4pm","reminder_set"],
  ["what's on my calendar this week","calendar_query"],
  ["any new emails i should know about","email"],
  ["text Karam that i'll be late","message_send"],
  ["how much have i spent this month","money_query"],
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
console.log(`\nbatch2: ${ok}/${cases.length}`)
