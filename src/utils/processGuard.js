// Last-resort process safety net — import FIRST in every pm2 entry script.
//
// Node kills the process on any unhandled promise rejection (and always did on uncaught
// exceptions). pm2 restarts it, but the restart drops everything in flight: a half-written
// Telegram reply, the queued deep-research job, an observer batch. For Junior, logging the
// error and staying alive is strictly better than dying — the next turn still works, and the
// log tells us what to fix. (junior-api had this; every other service was one missed .catch
// away from a restart. See the 2026-06 restart-storm postmortem.)

const tag = (process.env.name || process.argv[1] || 'junior').split('/').pop()

process.on('unhandledRejection', (reason) => {
  console.error(`[${tag}] unhandledRejection:`, reason?.stack || reason)
})

process.on('uncaughtException', (err) => {
  console.error(`[${tag}] uncaughtException:`, err?.stack || err)
})
