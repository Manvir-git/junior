import { runWebTask, resumeWithCredentials } from './src/agent/webPilot.js'
const goal = 'On zee5.com, find the movie "Sutlej" and play it — search for it, open the title, and press play. If a login is needed, ask for it.'
const r1 = await runWebTask(goal, { startUrl:'https://www.zee5.com', onLog: s=>console.log('[STEP]',s) })
if (r1.status!=='awaiting_credentials'){console.log('[GO] phase1:',r1.status,r1.message);process.exit(0)}
console.log('[GO] phase 2 — number + AUTO-OTP (forwarding now on)')
const r2 = await resumeWithCredentials({ phone:'9056662843' })
console.log('\n[GO] FINAL:', r2.status, '| ok:', r2.ok, '|', (r2.message||r2.answer||'').slice(0,180))
await new Promise(r=>setTimeout(r,15000)); process.exit(0)
