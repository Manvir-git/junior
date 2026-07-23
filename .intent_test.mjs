import { classifyIntent } from './src/agent/intentRouter.js'
const cases = [
  ["what's 12 times 12","answer_fact"],
  ["show me the india cricket score on screen","web_display"],
  ["pull up the standings","web_display"],
  ["put on Oppenheimer on jiohotstar","ott_play"],
  ["play some punjabi music","music_play"],
  ["pause the music","media_control"],
  ["find a good wireless mouse under 1500","shop"],
  ["log into my leetcode","web_action"],
  ["how many problems have i solved on leetcode","web_action"],
  ["like the top post on instagram","in_page_action"],
  ["what's on my screen right now","screen_read"],
  ["what's my phone battery at","device_query"],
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
  const hit = r.capability===exp
  if(hit) ok++
  console.log((hit?"✓":"✗")+" "+String(r.capability).padEnd(17)+" (exp "+exp.padEnd(16)+" conf "+(r.confidence||0).toFixed(2)+") | "+cmd)
}
console.log(`\nACCURACY: ${ok}/${cases.length} = ${Math.round(ok/cases.length*100)}%`)
