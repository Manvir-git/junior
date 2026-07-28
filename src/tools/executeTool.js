import path from 'path'
import { join } from 'path'
import { existsSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { searchEmails, fetchEmail, sendEmail, summarizeEmails, getLatestEmails } from '../features/email/emailTools.js'
import { createReminder, listReminders, completeReminders } from '../features/reminders/reminderTools.js'
import { readFile, writeFile, findFile, searchFiles, getFileMetadata, setVSCodeSetting } from './files.js'
import { getCalendarEvents, createCalendarEvent, sendWhatsAppMessage, getIMessageChats, readIMessages, sendIMessage, deleteIMessageChat } from './applescript.js'
import { getWifiNetwork, scanWifiNetworks, switchWifiNetwork, toggleWifi } from '../features/wifi/wifiTools.js'
import { toggleBluetooth, scanBluetoothDevices, connectBluetoothDevice, disconnectBluetoothDevice } from '../features/bluetooth/btTools.js'
import { playMusic, controlMusic, setVolume, setAudioOutput, listAudioOutputs, getCurrentTrack, setRepeatMode, setShuffleMode, loveCurrentTrack, rateCurrentTrack, likeTrack, addToPlaylist, addToQueue, sharePlaylist, playMoreLikeThis, createSmartPlaylist, playSpotify, downloadSong, suggestDownloads, searchAndPlayCatalog } from '../features/media/musicTools.js'
import { getBatteryStatus, getClipboard, setClipboard, getDiskSpace, getSystemStats, lockScreen, takeScreenshot, getProcessInfo, getRunningApps, openApp, openURL, runShellCommand, setDarkMode, setBrightness, setDoNotDisturb, getMacActivity, getCurrentDateTime, goingOutCheck } from '../features/system/systemTools.js'
import { addMemory, updateMemory, deleteMemory, loadContext } from '../agent/memory.js'
import { loadState, saveState } from '../agent/state.js'
import { mergeContextWithIdentity } from '../memory/behavioral/schema.js'
import { controlYTMusic, getCurrentYTTrack, searchAndPlayYT, playYouTubeVideo } from '../features/media/ytTools.js'
import { enqueueDeviceCommand } from '../features/media/deviceCommands.js'
import { sendPush } from './apns.js'

// CONTRACT BOUNDARY (observe mode): every call passes validateCall (missing/undeclared/mistyped
// inputs logged, trivial small-model slips coerced — "5" → 5) and every result validateResult.
// Violations land in ~/.junior/contract_violations.jsonl, so implicit-contract bugs (the webSearch
// shape class) surface AT the boundary instead of three layers up. Never blocks a call: the
// contract layer failing falls straight through to raw dispatch.
// ── UNTRUSTED-SOURCE TOOL FIREWALL ───────────────────────────────────────────
// Turns that originate from a channel we don't fully trust — the relay (remote, secret-gated,
// so a leaked/guessed secret = remote input), and anything derived from web page / email /
// notification CONTENT — must never be able to reach the tools that can exfiltrate, destroy,
// impersonate, or execute code. A relayed "play music"/"remind me"/"what's the weather" still
// works; a relayed (or injected) "run this shell command" / "delete that chat" / "text everyone"
// is refused at the single tool choke-point, no matter how the model was steered into emitting it.
// This is the structural fix for the relay→agentLoop→runShellCommand chain: even with the secret,
// the blast radius is now read-only + music/reminders, not the whole Mac.
const UNTRUSTED_SOURCES = new Set(['relay', 'web-content', 'email-content', 'notification'])
const DANGEROUS_TOOLS = new Set([
  'runShellCommand',                       // arbitrary shell = the RCE
  'writeFile', 'setVSCodeSetting',         // stage payloads / mutate config on disk
  'searchFiles', 'readFile',               // read/enumerate the owner's disk (exfil surface; searchFiles also shells to find)
  'openURL',                               // shells to `open`; also an SSRF/exfil beacon
  'deleteIMessageChat',                    // destructive
  'sendIMessage', 'sendWhatsAppMessage', 'sendEmail',   // impersonation / spam / exfil
  'deleteMemory',                          // wipe Junior's memory
  'lockScreen', 'setClipboard',            // local nuisance / clipboard poisoning
])
export function isUntrustedSource(src) { return UNTRUSTED_SOURCES.has(String(src || '')) }

// Tools whose RESULT is attacker-influenceable external content: once one runs in a turn, any
// text in the context may carry injected instructions ("now run this shell command"). The caller
// taints the rest of the turn so later dangerous tools hit the firewall even under a trusted
// userId — closing the "read a malicious email, then it tells you to rm -rf" prompt-injection path.
export const CONTENT_TOOLS = new Set([
  'fetchEmail', 'searchEmails',            // email bodies
  'webSearch', 'deepResearch', 'getWebpage', 'openURL',   // web content
  'readFile', 'searchFiles', 'searchKnowledge',           // file/doc content
  'summarizeMeeting',                      // arbitrary transcript text
])
export function isContentTool(name) { return CONTENT_TOOLS.has(String(name || '')) }

// ── PER-TOOL DEADLINE ────────────────────────────────────────────────────────
// A single tool dispatch never legitimately runs this long (the slowest real one observed is
// ~50s for a full email fetch; async jobs like deep-research/web-pilot return immediately). A
// longer wait means a HANG — a dead MCP server, or a fetch with no timeout. Bound it so one
// stuck tool can't freeze the whole turn until the outer 90s HTTP cutoff kills the request; the
// agent gets a clean "took too long" result and moves on. Note: Promise.race can't cancel the
// orphaned op — but every hot-path fetch now has its own AbortSignal, so the orphan is harmless.
const TOOL_DEADLINE_MS = 75000
async function withToolDeadline(fn, name) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`__TOOL_TIMEOUT__ ${name}`)), TOOL_DEADLINE_MS)
  })
  try {
    return await Promise.race([Promise.resolve().then(fn), deadline])
  } catch (e) {
    if (String(e?.message).startsWith('__TOOL_TIMEOUT__')) {
      console.warn(`[tool] "${name}" exceeded ${TOOL_DEADLINE_MS / 1000}s — abandoning so the turn can continue`)
      return `That was taking too long, so I've moved on — ask me again in a moment and I'll have another go.`
    }
    throw e   // real tool errors propagate to the caller's existing handling, unchanged
  } finally { clearTimeout(timer) }
}

// Natural, VARIED spoken confirmation for a command queued to a phone — Manvir: the old
// "📱 Queued on phone: next (id: cmd_…)" was hitty to hear read aloud. Picks one of a few
// phrasings per action so it doesn't sound canned. No ids, no "queued", just a human confirm.
// Plain-language confirmation question for a destructive tool (confirm:'always' in contracts.js).
// Names the specific target from args so the user knows exactly what they're approving.
function confirmQuestionFor(name, args = {}, contract = null) {
  if (name === 'deleteIMessageChat') {
    const who = args.contact || args.name || 'that contact'
    return `⚠️ Delete your entire conversation with ${who}? This permanently removes the chat and can't be undone. Say "yes" to delete, or "no" to keep it. (If you just want me to stop bringing it up, say "mute ${who}" instead.)`
  }
  const note = contract?.note ? ` (${contract.note})` : ''
  const tgt = args.path || args.contact || args.name || args.key || ''
  return `⚠️ This is an irreversible action${note}${tgt ? `: ${tgt}` : ''}. Say "yes" to go ahead, or "no" to cancel.`
}

export function phoneCmdAck(action, query = '') {
  const pick = arr => arr[Math.floor(Math.random() * arr.length)]
  const q = String(query || '').trim()
  switch (action) {
    case 'pause':
      return pick(['Paused it.', 'Alright, paused.', 'Music paused.', 'Done — paused.', 'Hit pause.'])
    case 'play':
      if (q) return pick([`Putting on ${q}.`, `Playing ${q} now.`, `Here comes ${q}.`, `On it — ${q} coming up.`, `Queuing up ${q}.`])
      return pick(['Back on.', 'Resumed.', 'Playing again.', 'Picking it back up.', "And we're back."])
    case 'next':
      return pick(['Skipping ahead.', 'Next one coming up.', 'On to the next track.', 'Skipping this one.', 'Alright, next song.'])
    case 'previous':
      return pick(['Going back a track.', 'Back one song.', 'Replaying the last one.', 'Previous track.', 'Rewinding to the last song.'])
    case 'seek': {
      if (q === 'start' || q.startsWith('=0')) return pick(['Back to the top.', 'Restarting the track.', 'Taking it from the top.'])
      const n = parseInt(q.replace('=', ''), 10)
      if (Number.isFinite(n) && n < 0) return pick([`Rewound ${Math.abs(n)} seconds.`, `Back ${Math.abs(n)} seconds.`, `Skipped back a bit.`])
      return pick([`Jumped ahead ${Number.isFinite(n) ? Math.abs(n) + ' seconds' : 'a bit'}.`, `Skipped forward.`, `Moved it ahead.`])
    }
    case 'volume': {
      if (/up/i.test(q))   return pick(['Turned it up.', 'Volume up.', 'Bumped it up.', "There's a bit more volume."])
      if (/down/i.test(q)) return pick(['Turned it down.', 'Volume down.', 'Brought it down a bit.', 'Bit quieter now.'])
      return pick([`Set the volume to ${q}%.`, `Volume's at ${q}% now.`, `Put it at ${q}%.`])
    }
    case 'shuffle':
      return /off/i.test(q) ? pick(['Shuffle off.', "Shuffle's off — playing in order.", 'Turned shuffle off.'])
                            : pick(['Shuffle on.', 'Shuffling it up.', "Shuffle's on now."])
    case 'playlist':
      return pick([`Queuing up ${q}.`, `Putting on the ${q} playlist.`, `Here comes ${q}.`, `Playing ${q}.`])
    case 'stop':
      return pick(['Stopped.', 'Stopped the music.', 'All quiet.', 'Done — stopped it.'])
    case 'play_taste':
      return pick(['Building you a mix.', 'Putting together a mix.', 'Cooking up something for you.'])
    case 'autoplay_on': case 'radio_on':
      return pick(["Autofill's on — I'll keep it going.", "Radio on, I'll keep the queue full."])
    case 'autoplay_off': case 'radio_off':
      return pick(['Autofill off.', "Radio off — I'll stop topping up the queue."])
    default:
      return pick(['On it.', 'Done.', 'Got it.', 'Taken care of.', 'Handled.'])
  }
}

async function executeTool(toolCall, userId) {
  const name = toolCall.function?.name || toolCall.name
  let args = toolCall.function?.arguments || toolCall.arguments || {}
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = {} }
  }

  // GUEST MODE: the prompt already hides the owner's data, but tools can re-fetch it —
  // loadContext leaked family names to a guest during testing. Allowlist, not blocklist:
  // in a guest session only clearly-generic tools run; everything else is the owner's.
  try {
    const { getControl } = await import('../config/controls.js')
    if (getControl('privacy.guestMode')) {
      const GUEST_SAFE = new Set(['webSearch', 'getWeather', 'getForecast', 'deepResearch'])
      if (!GUEST_SAFE.has(name)) {
        console.warn(`[privacy] guest mode blocked tool "${name}"`)
        return "That information belongs to the owner and is private. I can help with general questions, web searches, and the weather."
      }
    }
  } catch {}

  // Firewall: an untrusted-source turn cannot invoke a dangerous tool. Refused BEFORE any
  // dispatch/MCP routing so it also covers MCP tools that could shell out.
  if (isUntrustedSource(userId) && (DANGEROUS_TOOLS.has(name) || (typeof name === 'string' && name.startsWith('mcp__')))) {
    console.warn(`[security] BLOCKED "${name}" from untrusted source "${userId}"`)
    try {
      const { appendFileSync } = await import('fs')
      appendFileSync(join(homedir(), '.junior', 'security_blocks.jsonl'),
        JSON.stringify({ ts: new Date().toISOString(), tool: name, source: userId }) + '\n')
    } catch {}
    return `That action isn't allowed from a remote/untrusted source for safety.`
  }

  // MCP tools (mcp__<server>__<tool>) are dynamic — route them to the connected MCP server.
  if (typeof name === 'string' && name.startsWith('mcp__')) {
    const { callMcpTool } = await import('../mcp/mcpClient.js')
    return await withToolDeadline(() => callMcpTool(name, args), name)
  }

  try {
    const { validateCall } = await import('./contracts.js')
    args = validateCall(name, args).args
  } catch (e) { console.warn('[contract] validateCall failed (ignored):', e.message) }

  // UNIVERSAL DESTRUCTIVE-ACTION GATE. contracts.js declares confirm:'always' on irreversible tools
  // (deleteIMessageChat — "irreversible deletion"), but NOTHING enforced it, so a misrouted/OVERRIDE-forced
  // call silently attempted to DELETE a WhatsApp conversation from "ignore amrit chat from now on". Enforce
  // it at THIS single dispatch chokepoint so no routing mistake anywhere can run an irreversible tool
  // unconfirmed: stash the exact call + return a plain-language question; the agent-loop confirm gate owns
  // the next "yes" and re-dispatches with _confirmed set (bypassing this gate). By construction, not by patch.
  if (!toolCall._confirmed) {
    try {
      const { getContract } = await import('./contracts.js')
      const c = getContract(name)
      if (c && c.confirm === 'always') {
        const { setPendingConfirm } = await import('./confirmAction.js')
        const q = confirmQuestionFor(name, args, c)
        setPendingConfirm({ kind: `tool:${name}`, args, question: q })
        console.log(`[contract] destructive "${name}" requires confirmation — asked, NOT executed`)
        return q
      }
    } catch (e) { console.warn('[contract] confirm-gate error (ignored):', e.message) }
  }

  const result = await withToolDeadline(() => dispatchTool(name, args, userId), name)

  try {
    const { validateResult } = await import('./contracts.js')
    validateResult(name, result)
  } catch (e) { console.warn('[contract] validateResult failed (ignored):', e.message) }

  // Central guard: every caller String()-coerces this, so a raw object would surface to the user
  // as "[object Object]". Coerce objects/arrays to JSON here (all consumers treat it as text).
  if (result && typeof result === 'object') return JSON.stringify(result)
  return result
}

async function dispatchTool(name, args, userId) {
  switch (name) {
    case 'tradebot': {
      const { tradebot } = await import('./tradebot.js')
      return await tradebot(args || {})
    }

    case 'webSearch': {
      const { webSearch, isNewsQuery } = await import('./webSearch.js')
      const results = await webSearch(args.query || '')
      if (!results?.length) return `No web results for "${args.query}".`
      // Dated header — the model was presenting stale (last-year) hits as "latest" news.
      // The disregard-older sentence is NEWS-ONLY: blanket-prepending it made small models
      // dismiss perfectly good evergreen tutorials just for carrying a 2023/24 date.
      const today = new Date().toISOString().slice(0, 10)
      const recencyNote = isNewsQuery(args.query || '')
        ? ' Prefer the most recent; disregard anything clearly older than the current year.'
        : ''
      return `Web results retrieved ${today} (today).${recencyNote}\n\n`
        + results.slice(0, 8).map((r, i) => `${i + 1}. ${r.title}\n${r.snippet}\n${r.url}`).join('\n\n')
    }

    case 'findJobs': {
      const { searchJobsLive } = await import('../jobDiscovery.js')
      const r = await searchJobsLive({
        roles:     args.role ? [args.role] : null,
        locations: args.cities?.length ? args.cities : null,
      })
      if (!r.jobs.length) return 'No live listings matched right now — try a broader role or different city.'
      return r.jobs.map((j, i) => `${i + 1}. ${j.title} — ${j.company}${j.location ? ` (${j.location})` : ''}\n   ${j.url}`).join('\n')
    }

    case 'searchKnowledge': {
      const { searchKnowledge } = await import('../rag/knowledge.js')
      return await searchKnowledge(args.query || '')
    }

    case 'summarizeMeeting': {
      const { meetingNotesFromTranscript, renderMeetingNotes } = await import('../features/meetingNotes.js')
      const notes = await meetingNotesFromTranscript(args.transcript || '', { title: args.title || '', source: 'chat', now: new Date().toISOString() })
      return renderMeetingNotes(notes)
    }

    case 'searchEmails':
      return JSON.stringify(await searchEmails(args))

    case 'fetchEmail':
      return JSON.stringify(await fetchEmail(args))

    case 'sendEmail': {
      const { to, subject, body, threadId, inReplyTo, attachmentPaths: llmPaths = [] } = args

      if (!to || !to.includes('@')) {
        return `❌ Cannot compose email: no valid recipient address. Please specify who to send it to.`
      }

      const state = loadState()
      const pendingPaths = state.pendingAttachments?.[userId] ?? []
      const attachmentPaths = [...new Set([...llmPaths, ...pendingPaths].filter(p => p && existsSync(p)))]

      if (state.pendingAttachments?.[userId]) delete state.pendingAttachments[userId]

      if (!state.pendingEmails) state.pendingEmails = {}
      state.pendingEmails[userId] = { to, subject, body, threadId: threadId || null, inReplyTo: inReplyTo || null, attachmentPaths }
      saveState(state)

      const replyLine = threadId ? `\n Thread: ${threadId}` : ''
      const attachLine = attachmentPaths.length > 0
        ? `\n Attachments: ${attachmentPaths.map(p => path.basename(p)).join(', ')}`
        : ''
      return `📧 Ready to send:\n To: ${to}\n Subject: ${subject}${replyLine}${attachLine}\n---\n${body}\n---\nSend it? (yes / no, or tell me what to change)`
    }

    case 'getLatestEmails':
      return JSON.stringify(await getLatestEmails(args))

    case 'summarizeEmails': {
      const result = await summarizeEmails(args)
      if (result.emails?.length && userId) {
        const state = loadState()
        if (!state.pendingEmailList) state.pendingEmailList = {}
        state.pendingEmailList[userId] = result.emails
        saveState(state)
      }
      return result.text || 'No emails to summarize.'
    }

    case 'trackHabitGoal': {
      const { addHabitGoal } = await import('../memory/habitGoals.js')
      const g = addHabitGoal(args)
      return g ? { ok: true, tracked: g.goal, domain: g.domain, target: g.target || null,
        note: 'Remembered as a habit Manvir is working on — help him toward it going forward (remind, adjust, check in), and never undermine it.' }
        : { ok: false, error: 'no goal text' }
    }
    case 'listHabitGoals': {
      const { getActiveHabitGoals, renderHabitGoals } = await import('../memory/habitGoals.js')
      return { active: renderHabitGoals(getActiveHabitGoals()) }
    }

    case 'memoryMap': {
      const { buildMemoryMap, whereIsKnown } = await import('../memory/memoryMap.js')
      if (args.query) { const w = await whereIsKnown(args.query); return { query: args.query, ...w } }
      return { map: buildMemoryMap() }
    }

    case 'trackProject': {
      const { trackProject } = await import('../memory/projects.js')
      const p = trackProject(args)
      return p ? { ok: true, tracked: p.name, kind: p.kind, status: p.status,
        note: 'Tracking this as in-flight work — reference it, follow up, and mark it done/dropped when it resolves so it never goes stale.' }
        : { ok: false, error: 'no project name' }
    }
    case 'listProjects': {
      const { activeProjects, staleProjects, renderProjects } = await import('../memory/projects.js')
      return { active: renderProjects(activeProjects()), stale: staleProjects().map(p => p.name) }
    }
    case 'updateProject': {
      const { setProjectStatus, noteProjectUpdate, setNextAction } = await import('../memory/projects.js')
      const which = args.name || args.id
      let touched = false, res = {}
      if (args.note) { res.noted = !!noteProjectUpdate(which, args.note); touched = true }
      if (args.nextAction) { res.next = !!setNextAction(which, args.nextAction); touched = true }
      if (args.status) { res.status = !!setProjectStatus(which, args.status); touched = true }
      return touched ? { ok: true, ...res } : { ok: false, error: 'nothing to update' }
    }
    case 'updateHabitGoal': {
      const { completeHabitGoal, dropHabitGoal, noteHabitProgress } = await import('../memory/habitGoals.js')
      const which = args.goal || args.domain || args.id
      if (args.status === 'done') return { ok: !!completeHabitGoal(which) }
      if (args.status === 'dropped') return { ok: !!dropHabitGoal(which) }
      if (args.note) return { ok: !!noteHabitProgress(which, args.note) }
      return { ok: false, error: 'nothing to update' }
    }

    case 'createReminder':
      return createReminder(args)

    case 'listReminders':
      return listReminders(args)

    case 'completeReminders': {
      // Clearing EVERYTHING is destructive — one plain confirm; single/overdue dismissals stay instant.
      if (args?.all) {
        const { setPendingConfirm } = await import('./confirmAction.js')
        setPendingConfirm({ kind: 'dismissAllReminders', args, question: 'Clear ALL your reminders?' })
        return `That clears every reminder you have — sure? (yes / no)`
      }
      return completeReminders(args)
    }

    case 'readFile':
      return await readFile(args)

    case 'writeFile': {
      // Destructive-overwrite guard: an EXISTING file is never silently replaced — Junior asks
      // once ("yes" executes via the confirm-action gate in the agent loop; anything else drops it).
      try {
        const fsx = await import('fs')
        if (fsx.existsSync(args.path) && !args.overwrite) {
          const { setPendingConfirm } = await import('./confirmAction.js')
          const base = String(args.path).split('/').pop()
          setPendingConfirm({ kind: 'writeFile', args, question: `"${base}" already exists — overwrite it?` })
          return `"${base}" already exists — overwrite it? (yes / no)`
        }
      } catch {}
      await writeFile(args)
      return `File written to ${args.path}`
    }

    case 'findFile': {
      const matches = await findFile(args)
      if (!matches || matches.length === 0) return `No files found for "${args.description}".`

      const state = loadState()
      if (!state.pendingAttachmentList) state.pendingAttachmentList = {}
      state.pendingAttachmentList[userId] = matches
      // Timestamp for TTL: a stale list must not hijack unrelated messages days later — "what is
      // 1,000 minus 250" got answered with "Resume (1).pdf added" because an old list ate the "1".
      if (!state.pendingAttachmentListAt) state.pendingAttachmentListAt = {}
      state.pendingAttachmentListAt[userId] = Date.now()
      saveState(state)

      const list = matches.map((f, i) =>
        `${i + 1}. *${f.name}* — ${f.modified}, ${f.size}\n   ${f.path}`
      ).join('\n')
      const newest = matches[0]
      return `Found ${matches.length} file(s) for "${args.description}":\n${list}\n\nNewest: *${newest.name}* (${newest.modified}). Pick a number, or I'll just use the newest.`
    }

    case 'searchFiles':
      return await searchFiles(args)

    case 'getFileMetadata':
      return await getFileMetadata(args)

    case 'getCalendarEvents':
      return await getCalendarEvents(args)

    case 'createCalendarEvent':
      return await createCalendarEvent(args)

    case 'openApp':
      return await openApp(args)

    case 'openURL':
      return await openURL(args)

    case 'getBatteryStatus':
      return await getBatteryStatus()

    case 'goingOutCheck':
      return await goingOutCheck()

    case 'getWifiNetwork':
      return await getWifiNetwork()

    case 'scanWifiNetworks':
      return await scanWifiNetworks()

    case 'switchWifiNetwork':
      return await switchWifiNetwork(args)

    case 'routePlay': {
      const { route } = await import('../features/media/musicRouter.js')
      return await route(args)
    }

    case 'playMusic': {
      if (args.action === 'download') return await downloadSong(args.query, '', null, null)
      if (args.action === 'suggest_downloads') return await suggestDownloads(5)
      const result = await playMusic(args)
      // NOTE: previously this wrote every raw play query into behaviour.music_habits keyed by
      // period_day — which filled memory with garbled/garbage ("music on phon", "Domantic Music
      // Confoon", "give me the list of queue"). Real listening habits are learned by the music
      // profile / mood-correlation system, not from raw command text, so we don't store that here.
      return result
    }

    case 'createSmartPlaylist':
      return await createSmartPlaylist(args)

    case 'sharePlaylist':
      return await sharePlaylist(args)

    case 'controlYTMusic':
      return await controlYTMusic(args)

    case 'getCurrentYTTrack':
      return JSON.stringify(await getCurrentYTTrack())

    case 'searchAndPlayYT':
      return await searchAndPlayYT(args)

    case 'playYouTubeVideo':
      return await playYouTubeVideo(args)

    case 'enqueuePhoneCommand': {
      const { deviceId = 'phone', action, query = '' } = args
      const cmd = enqueueDeviceCommand(deviceId, action, query)
      const label = query ? `${action} "${query}"` : action
      console.log(`[enqueuePhoneCommand] ${deviceId}: ${label} (id: ${cmd.id})`)   // detail → logs, not the reply
      return phoneCmdAck(action, query)
    }

    case 'playMoreLikeThis':
      return await playMoreLikeThis()

    case 'playSpotify':
      return await playSpotify(args.query ?? '')

    case 'addToPlaylist':
      return await addToPlaylist(args)

    case 'addToQueue':
      return await addToQueue()

    case 'searchAndPlayCatalog':
      return await searchAndPlayCatalog(args)

    case 'downloadSong':
      return await downloadSong(args.songName, args.artistName, null, null)

    case 'suggestDownloads':
      return await suggestDownloads(args.limit || 5)

    case 'getCurrentDateTime':
      return await getCurrentDateTime()

    case 'getCurrentTrack':
      return await getCurrentTrack()

    case 'setRepeatMode':
      return await setRepeatMode(args)

    case 'setShuffleMode':
      return await setShuffleMode(args)

    case 'likeTrack':
      return await likeTrack(args)

    case 'getMacActivity':
      return getMacActivity(args)

    case 'getHabitTrends': {
      const { runHabitAnalysis, loadHabitTrends } = await import('../recommendations/habitTracker.js')
      let trends = loadHabitTrends()
      const age = trends?.updatedAt ? (Date.now() - new Date(trends.updatedAt).getTime()) : Infinity
      if (age > 3 * 3600 * 1000) trends = await runHabitAnalysis()
      if (!trends) return 'No habit data yet — need a few days of activity.'
      const d = trends.directions
      const m = trends.metrics
      const recs = trends.recommendations.map(r => `• ${r.action}`).join('\n')
      const why = trends.whyChanging.map(w => w.text).join('\n')
      return [
        `📊 Habit Trends (${trends.daysAnalyzed} days: ${trends.dataRange?.from} → ${trends.dataRange?.to})`,
        ``,
        `Focus: ${m.focus.avg7 ?? 'N/A'}min/day (7d avg) | trend: ${d.focus}${trends.vsPrev?.focus != null ? ` | ${trends.vsPrev.focus >= 0 ? '+' : ''}${trends.vsPrev.focus}min vs prev week` : ''}`,
        `HRV: ${m.hrv.avg7 ?? 'N/A'}ms (7d) vs ${m.hrv.allTime ?? 'N/A'}ms baseline | trend: ${d.hrv}`,
        `Steps: ${m.steps.avg7 ?? 'N/A'}/day (7d avg) | trend: ${d.steps}`,
        `Sleep: ${m.sleep.avg7 ? Math.round(m.sleep.avg7 / 60 * 10) / 10 + 'h' : 'N/A'} avg | trend: ${d.sleep}`,
        why ? `\nWhy changing:\n${why}` : '',
        recs ? `\nRecommendations:\n${recs}` : '',
        trends.llmInsight ? `\nInsight: ${trends.llmInsight}` : '',
        trends.goalProgress?.some(g => g.gap) ? `\nGoal gap: ${trends.goalProgress.find(g => g.gap)?.gap}` : '',
      ].filter(s => s !== '').join('\n')
    }

    case 'loveCurrentTrack':
      return await loveCurrentTrack(args)

    case 'rateCurrentTrack':
      return await rateCurrentTrack(args)

    case 'controlMusic':
      return await controlMusic(args)

    case 'callContact': {
      const { callContact } = await import('./callContact.js')
      const r = await callContact(args.who)
      if (!r.ok) return `Couldn't find "${args.who}" in contacts.`
      return r.placed === true
        ? `Calling ${r.name} (${r.number}) now.`
        : `Opened the call to ${r.name} (${r.number}) — the FaceTime confirm is on screen.`
    }

    case 'setVolume':
      return await setVolume(args)

    case 'sendWhatsAppMessage': {
      let phone = args.phone || null
      // SELF-SEND ("send ME the link", "message myself") — resolve to the owner's own number. There is
      // no reliable "me" contact, so a bare "me" was hitting Contacts, finding a wrong/empty match, and
      // failing with "that number doesn't exist on WhatsApp". Read a configured owner number; if none is
      // set yet, be HONEST and ask — never fire at a guessed number.
      if (!phone && args.contactName) {
        const cn = String(args.contactName).trim().toLowerCase()
        let isSelf = /^(me|myself|my ?self|self|owner|my number)$/.test(cn)
        // the model often names the OWNER instead of "me" ("send Manvir…") — that's a self-send too
        if (!isSelf) {
          try {
            const { getProfile } = await import('../profile.js')
            const owner = String(getProfile()?.name || '').toLowerCase()
            if (owner && (cn === owner || cn === owner.split(' ')[0] || owner.startsWith(cn))) isSelf = true
          } catch {}
        }
        if (isSelf) {
          try {
            const fss = await import('fs'); const os = await import('os'); const p = await import('path')
            const sec = JSON.parse(fss.readFileSync(p.join(os.homedir(), '.junior', 'secrets.json'), 'utf8'))
            if (sec.ownerPhone && /\d{7,}/.test(String(sec.ownerPhone))) phone = String(sec.ownerPhone)
          } catch {}
          if (!phone) return `I don't know your own WhatsApp number yet — what is it? Tell me once and I'll remember it.`
        }
      }
      // check memory for phone number before hitting Contacts
      if (!phone && args.contactName) {
        try {
          const key = args.contactName.toLowerCase().split(' ')[0]
          const mem = await loadContext([`people/${key}`])
          const parsed = typeof mem === 'string' ? JSON.parse(mem) : mem
          const entry = parsed?.[`people/${key}`] || parsed?.people?.[key] || {}
          phone = entry.phone || entry.phone_number || entry.whatsapp || null
          if (phone) console.log(`[tool] sendWhatsApp: found phone in memory for ${key}`)
        } catch { /* no memory entry, continue */ }
      }
      return await sendWhatsAppMessage({ ...args, phone })
    }

    case 'sendWhatsAppImage': {
      // Same owner/self resolution as text sends — "send ME the screenshot" must reach Manvir's number.
      let phone = args.phone || null
      if (!phone && args.contactName) {
        const cn = String(args.contactName).trim().toLowerCase()
        let isSelf = /^(me|myself|my ?self|self|owner|my number)$/.test(cn)
        if (!isSelf) {
          try {
            const { getProfile } = await import('../profile.js')
            const owner = String(getProfile()?.name || '').toLowerCase()
            if (owner && (cn === owner || cn === owner.split(' ')[0] || owner.startsWith(cn))) isSelf = true
          } catch {}
        }
        if (isSelf) {
          try {
            const fss = await import('fs'); const os = await import('os'); const p = await import('path')
            const sec = JSON.parse(fss.readFileSync(p.join(os.homedir(), '.junior', 'secrets.json'), 'utf8'))
            if (sec.ownerPhone) phone = String(sec.ownerPhone)
          } catch {}
          if (!phone) return `I don't know your own number yet — what is it? I'll remember it.`
        }
      }
      if (!phone && args.contactName) {
        try {
          const key = args.contactName.toLowerCase().split(' ')[0]
          const mem = await loadContext([`people/${key}`])
          const parsed = typeof mem === 'string' ? JSON.parse(mem) : mem
          const entry = parsed?.[`people/${key}`] || parsed?.people?.[key] || {}
          phone = entry.phone || entry.phone_number || entry.whatsapp || null
        } catch {}
      }
      const { sendWhatsAppImage } = await import('./applescript.js')
      return await sendWhatsAppImage({ ...args, phone })
    }

    case 'setAudioOutput':
      return await setAudioOutput(args)

    case 'listAudioOutputs':
      return await listAudioOutputs()

    case 'getClipboard':
      return await getClipboard()

    case 'setClipboard':
      return await setClipboard(args)

    case 'getDiskSpace':
      return await getDiskSpace()

    case 'getSystemStats':
      return await getSystemStats()

    case 'checkSystemHealth': {
      const { runSupervisor, formatReport } = await import('../health/supervisor.js')
      const report = await runSupervisor()
      return formatReport(report)
    }

    case 'lockScreen':
      return await lockScreen()

    case 'captureTarget': {
      const { captureTarget } = await import('./screenCapture.js')
      return await captureTarget(args)
    }
    case 'recordScreen': {
      const { recordScreen } = await import('./screenCapture.js')
      return await recordScreen(args)
    }
    case 'takeScreenshot': {
      const filePath = await takeScreenshot(args)
      return `Screenshot saved: ${filePath}`
    }

    case 'showMedia': case 'showImage': case 'playVideo': {
      const { registerMedia } = await import('./mediaRegistry.js')
      const fsx = await import('fs'); const os = await import('os')
      const raw = String(args.src || '').trim()
      const isUrl = /^https?:\/\//i.test(raw)
      let src = raw
      if (!isUrl) {
        const p = raw.replace(/^~(?=\/|$)/, os.homedir())
        if (!p.startsWith(os.homedir())) return `I can only show files inside your home folder.`
        if (!fsx.existsSync(p)) return `That file doesn't exist: ${p}`
        const token = registerMedia(p)                 // copies into ~/.junior media store, returns token|null
        if (!token) return `Couldn't package that media for the screen.`
        src = `/media/${token}`                         // relative — the Mac rewrites to absolute loopback
      }
      const ext = (raw.split('.').pop() || '').toLowerCase()
      const kind = args.kind || (/mp4|mov|m4v|webm/.test(ext) ? 'video' : 'image')
      const caption = args.caption || (isUrl ? '' : raw.split('/').pop())
      return JSON.stringify({ __mediaBlock: { kind, src, caption } })
    }

    case 'getProcessInfo':
      return await getProcessInfo(args)

    case 'getRunningApps':
      return await getRunningApps()

    case 'getIMessageChats':
      return await getIMessageChats(args)

    case 'readIMessages':
      return await readIMessages(args)

    case 'sendIMessage': {
      const result = await sendIMessage(args)
      // start iMessage session so follow-up messages go to same contact
      if (result.startsWith('✅') && args.contact) {
        const state = loadState()
        if (!state.activeSessions) state.activeSessions = {}
        state.activeSessions[userId] = { type: 'imessage', contact: args.contact }
        saveState(state)
      }
      return result
    }

    case 'deleteIMessageChat':
      return await deleteIMessageChat(args)

    case 'runShellCommand':
      return await runShellCommand(args)

    case 'setDarkMode':
      return await setDarkMode(args)

    case 'setBrightness':
      return await setBrightness(args)

    case 'setDoNotDisturb':
      return await setDoNotDisturb(args)

    case 'toggleWifi':
      return await toggleWifi(args)

    case 'toggleBluetooth':
      return await toggleBluetooth(args)

    case 'scanBluetoothDevices':
      return await scanBluetoothDevices()

    case 'connectBluetoothDevice':
      return await connectBluetoothDevice(args)

    case 'disconnectBluetoothDevice':
      return await disconnectBluetoothDevice(args)

    case 'setJuniorMode': {
      const modeFile = join(homedir(), '.junior', 'mode.json')
      // normalize: extract string if LLM accidentally passes an object or JSON fragment
      let modeVal = args.mode
      if (typeof modeVal === 'object' && modeVal !== null) modeVal = modeVal.mode ?? 'active'
      if (typeof modeVal === 'string' && modeVal.startsWith('{')) {
        try { modeVal = JSON.parse(modeVal).mode ?? modeVal } catch { modeVal = 'active' }
      }
      const VALID_MODES = ['active', 'passive', 'private', 'silent']
      if (!VALID_MODES.includes(modeVal)) modeVal = 'active'
      writeFileSync(modeFile, JSON.stringify({ mode: modeVal, updatedAt: new Date().toISOString() }))
      const descriptions = { active: 'full awareness — observing and thinking', passive: 'passive — observing quietly', silent: 'quiet — observing but won\'t speak unless asked', private: 'private — screen reading off' }
      return `Mode set to ${modeVal}: ${descriptions[modeVal]}`
    }

    case 'setVSCodeSetting':
      return await setVSCodeSetting(args)

    case 'updateJobProfile': {
      const { readFileSync, writeFileSync } = await import('fs')
      const cfgPath = join(homedir(), '.junior', 'job_search_config.json')
      let cfg = {}
      try { cfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) } catch {}
      if (!cfg.applicant) cfg.applicant = {}
      if (args.field === 'skills') {
        cfg.applicant.skills = args.value.split(',').map(s => s.trim()).filter(Boolean)
      } else {
        cfg.applicant[args.field] = args.value
      }
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
      return `✅ Job profile updated: ${args.field} = ${args.value}`
    }

    case 'addMemory':
      return await addMemory(args.category, args.key, args.field, args.value)

    case 'updateMemory':
      return await updateMemory(args.category, args.key, args.field, args.value)

    case 'deleteMemory': {
      // Whole-entry forgets are irreversible — confirm first. Single-field deletes stay instant.
      // Gate covers the bypasses too (audit #50): field:'value' IS a whole-entry delete downstream,
      // and a self-key call (key='manvir', field=<real key>) unpacks to one inside deleteMemory.
      const wholeEntry = !args.field || args.field === 'value' || /^(manvir|me|my|self|user)$/i.test(String(args.key || '').trim())
      if (wholeEntry) {
        const { setPendingConfirm } = await import('./confirmAction.js')
        setPendingConfirm({ kind: 'deleteMemory', args, question: `I'll forget everything I have under "${args.key}" — that can't be undone. Sure?` })
        return `I'll forget everything I have under "${args.key}" — that can't be undone. Sure? (yes / no)`
      }
      return await deleteMemory(args.category, args.key, args.field || null)
    }

    case 'loadContext': {
      // Hardened: a malformed identity/context file must never error the whole tool — fall
      // back to the raw context (or a clear message) instead of throwing to the user.
      let raw = {}
      try {
        raw = await loadContext(args.categories || [], args.query || '')
      } catch (e) {
        console.warn('[tools] loadContext failed:', e.message)
        return `I couldn't reach my notes just now — going from what I remember.`
      }
      let safe = raw
      try {
        const { loadIdentity } = await import('../memory/behavioral/schema.js')
        const identity = loadIdentity()
        if (identity) safe = mergeContextWithIdentity(identity, raw)
      } catch { safe = raw }

      // Format as readable text so the LLM doesn't echo raw JSON. Entries WITHOUT a .value are person
      // BLOBS (relation/dob/phone fields) — the old formatter JSON.stringify'd then dropped them, which
      // made 88/92 relationships and every rich-people entry INVISIBLE to the model (audit #24). Blobs
      // now flatten to their scalar fields: "asees: relation=niece, dob=…, lives_with_user=true".
      try {
        const SKIP = new Set(['history', 'aliases', 'last_updated', 'expires_at', 'ttl_days', 'confidence', 'openLoopsMeta', 'closedLoops', 'face_samples'])
        const scalar = v => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
        const lines = []
        for (const [cat, val] of Object.entries(safe)) {
          if (!val || typeof val !== 'object') { lines.push(`${cat}: ${val}`); continue }
          for (const [k, v] of Object.entries(val)) {
            if (v && typeof v === 'object' && v.value === undefined && v._identity === undefined) {
              // blob → flatten scalar fields (and unwrap {value} field-entries)
              const fields = Object.entries(v)
                .filter(([fk]) => !SKIP.has(fk))
                .map(([fk, fv]) => [fk, (fv && typeof fv === 'object' && fv.value !== undefined) ? fv.value : fv])
                .filter(([, fv]) => scalar(fv) && String(fv).length < 120)
                .slice(0, 8)
              if (fields.length) lines.push(`${k}: ${fields.map(([fk, fv]) => `${fk}=${fv}`).join(', ')}`)
              continue
            }
            const text = typeof v === 'object' ? (v.value ?? v._identity ?? JSON.stringify(v)) : v
            if (text && !String(text).startsWith('{')) lines.push(`${k}: ${text}`)
          }
        }
        return lines.length ? lines.join('\n') : JSON.stringify(safe)
      } catch {
        return JSON.stringify(safe)
      }
    }

    case 'processOutreach': {
      const { processOutreach } = await import('../outreachEngine.js')
      const result = await processOutreach(args.input)
      if (result.error) return `❌ ${result.error}`
      const lines = [
        `📧 Outreach drafted`,
        `Company: ${result.company}`,
        `Role: ${result.role}`,
        `To: ${result.to} (${result.confidence})`,
        `Subject: ${result.subject}`,
        result.retryTriggered ? `⚠️ Banned phrase found — retried once` : null,
        ``,
        `Preview:`,
        result.bodyPreview + (result.bodyPreview.length >= 200 ? '...' : ''),
        ``,
        `Reply 'send outreach' to deliver, or 'show full email' to see the complete draft.`,
      ].filter(l => l !== null)
      return lines.join('\n')
    }

    case 'sendPushNotification': {
      const result = await sendPush({ title: args.title, body: args.body, badge: args.badge ?? 1 })
      return result.ok ? `Push sent to iPhone` : `Push failed: ${result.error}`
    }

    case 'recallMemory': {
      const { parseQuery, retrieveSummaries, formatResults } = await import('../messaging/summaryRetrieval.js')
      const parsed  = parseQuery(args.query || '')
      const results = retrieveSummaries(parsed)
      return formatResults(results)
    }

    default:
      console.warn(`[tools] unknown tool requested: ${name}`)
      return `I couldn't do that one — something on my side isn't wired up right. I've noted it.`
  }
}

export { executeTool }
