// IN-PAGE ACTION — Junior's HANDS for any on-screen action (Manvir: "control everything, every minor
// detail, when I say so"). Where navigation (siteMap/reasoned-leaf) gets you TO a place, this DOES things
// there: unmute a reel, like, scroll, type, message someone. The flow is the same reliable spine as
// navigation — classify the command → GROUND the control by reading the page → ACT via mac_control — but
// gated by the STRICT BOUNDARY: reversible things (scroll, mute, type-in-field) happen freely; a COMMIT
// (send a DM, post, follow) pauses for your yes; secrets (password/OTP) are never auto-typed. This is the
// cursor-when-watched layer — the interesting part you actually want to see happen.
import { mac } from './macControl.js'
import { classifyAction } from './actionSafety.js'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
const pexec = promisify(execFile)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
const BIN = () => join(process.cwd(), 'src', 'tools', 'screen', 'mac_control')

// Synonyms that name the CONTROL to click for a toggle-style action (the aria-labels sites actually use).
const TOGGLE_TARGETS = {
  unmute: ['audio', 'sound', 'unmute', 'volume', 'toggle audio'],
  mute: ['audio', 'sound', 'mute', 'volume', 'toggle audio'],
  like: ['like'],
  unlike: ['unlike', 'like'],
  save: ['save', 'bookmark'],
  unsave: ['saved', 'remove'],
  follow: ['follow'],
  unfollow: ['following', 'unfollow'],
  play: ['play'],
  pause: ['pause'],
  share: ['share'],
  next: ['next'],
  previous: ['previous', 'prev', 'back'],
}

// Classify a natural in-page command → { kind, target, value }. Deterministic patterns first (0ms); the
// caller can fall back to the LOCAL model for anything odd. kind ∈ toggle | scroll | type | message | click.
export function classifyPageAction(cmd) {
  const t = String(cmd || '').trim()
  const n = norm(t)
  // SCROLL
  let m = n.match(/^(?:scroll|go|move)\s*(up|down|top|bottom)?/)
  if (/^scroll\b/.test(n) || /\bscroll (up|down|to top|to bottom)\b/.test(n)) {
    const dir = /\bup\b/.test(n) ? 'up' : /\btop\b/.test(n) ? 'top' : /\bbottom\b/.test(n) ? 'bottom' : 'down'
    return { kind: 'scroll', target: dir }
  }
  // VOICE BRIEF — Manvir: "give me messages via voice in summary". "read/summarize/recap my (insta) dms" /
  // "catch me up on my messages" / "any new messages". Anchored to end on dms/messages/inbox/chats so a
  // per-person "summarize my chat with X" still falls through to RECALL below.
  m = t.match(/^\s*(?:hey\s+junior[,: ]+)?(?:read|summar(?:y|ise|ize)|recap|brief\s+me\s+on|catch\s+me\s+up\s+on|go\s+(?:through|over)|check)\s+(?:me\s+)?(?:my\s+|the\s+)?(?:new\s+|unread\s+)?(?:insta(?:gram)?\s+|whatsapp\s+|ig\s+)?(?:dms?|messages|inbox|chats)\s*$/i)
  if (m || /^\s*any\s+new\s+(?:dms?|messages)\s*\??\s*$/i.test(t)) return { kind: 'voicebrief' }
  // RECALL a past chat (decaying memory) — "what did i talk to X about" / "summary of my chat with X" /
  // "recap X" / "remind me about my chat with X".
  // A chat-noun OR "with" is now MANDATORY before the target — otherwise "summarize those
  // headlines in 3 lines" (a news-card button) matched with target="those headlines…" and got
  // answered as DM-recall. Recall needs an explicit conversation reference.
  m = t.match(/^\s*(?:what did i (?:talk|chat|discuss|say) (?:to|with)\s+(.+?)\s+about|(?:summar(?:y|ise|ize)|recap|remind me)(?:\s+of)?(?:\s+my)?\s+(?:(?:chat|convo|conversation|talk|dms?|messages?)\s+(?:with\s+)?|with\s+)(.+?))\s*\??\s*$/i)
  if (m && (m[1] || m[2])) return { kind: 'recall', target: (m[1] || m[2]).replace(/\s+(?:on|in)\s+(?:insta(?:gram)?|whatsapp)\b.*$/i, '').trim() }
  // MASK — "mask on/off": ON = Junior chats AS Manvir (proxy, his voice); OFF = openly as Junior, his
  // assistant (discloses itself, answers "is this a bot?" honestly). Tight anchor so "mask" in ordinary
  // sentences can't trigger it.
  m = n.match(/^(?:turn\s+)?(?:the\s+)?mask\s+(on|off)$|^mask$/)
  if (m) return { kind: 'mask', on: m[1] !== 'off' }
  // STATUS TRUST — the allow-list of who hears Manvir's status. "trust amrit" / "amrit is family" /
  // "untrust amrit" / "who can see my status". Names 1-2 words + END-anchored so ordinary sentences don't fire.
  if (/^(?:who can (?:see|hear)|list)\s+(?:my\s+)?(?:status|trust)/i.test(t)) return { kind: 'trust', list: true }
  m = t.match(/^\s*([a-z]+(?:\s+[a-z]+)?)\s+(?:is|are)\s+(?:my\s+)?(?:family|closest|very\s+close|inner\s+circle)\s*$/i)
  if (m) return { kind: 'trust', target: m[1].trim(), level: 'inner' }
  m = t.match(/^\s*(?:untrust|revoke|stop\s+trusting)\s+([a-z]+(?:\s+[a-z]+)?)\s*$/i)
  if (m) return { kind: 'trust', target: m[1].trim(), level: 'none' }
  m = t.match(/^\s*(?:trust|allow)\s+([a-z]+(?:\s+[a-z]+)?)(?:\s+(?:with|for)\s+(?:my\s+)?status)?\s*$/i)
  if (m) return { kind: 'trust', target: m[1].trim(), level: 'allowed' }
  // MY STATUS — "set status driving" / "i'm eating" / "status: sleeping" / "status free/clear/back"
  m = t.match(/^\s*(?:set\s+(?:my\s+)?status(?:\s+to)?|status:?|i(?:'?m|\s+am)|im)\s+(driving|eating|sleeping|asleep|in\s+a\s+meeting|meeting|busy|out|away|free|available|back|clear)\s*$/i)
  if (m) return { kind: 'mystatus', value: m[1].toLowerCase().replace(/\s+/g, ' ') }
  // AUTOPILOT — "autopilot" / "auto-reply my dms" / "reply to my messages" (+ off/stop variants)
  if (/\bauto[\s-]?(?:pilot|reply|respond)\b/i.test(n) || /\b(?:reply to|handle|answer)\s+(?:all\s+)?my\s+(?:dms|messages|insta(?:gram)?|chats)\b/i.test(t)) {
    return { kind: 'autopilot', on: !/\b(off|stop|disable|pause|turn off)\b/i.test(n) }
  }
  // CONVERSE — "have a conversation with X" / "chat with X about Y" / "converse with X". A back-and-forth
  // conversation (Junior holds it AS Manvir), distinct from a single "message X …" send below.
  m = t.match(/^\s*(?:have\s+(?:a\s+)?(?:conversation|chat)\s+with|(?:start\s+)?(?:a\s+)?chat\s+with|converse\s+with|start\s+(?:a\s+)?conversation\s+with)\s+(.+?)(?:\s+(?:about|regarding|saying|and\s+(?:ask|tell)(?:\s+them)?)\s+(.+))?$/i)
  if (m && m[1]) {
    // Per-chat mask override: "chat with amrit AS JUNIOR" (openly assistant) / "AS ME" (proxy).
    let mask = null
    const stripMask = (s) => s.replace(/\s+as\s+(junior|yourself|the\s+assistant|my\s+assistant)\s*$/i, () => { mask = false; return '' })
                              .replace(/\s+as\s+(me|myself)\s*$/i, () => { mask = true; return '' }).trim()
    const target = stripMask(m[1].replace(/\s+(?:on|in|via)\s+(?:insta(?:gram)?|whatsapp|messenger|dm)\b.*$/i, '').trim())
    const value = m[2] ? stripMask(m[2].trim()) : null
    return { kind: 'converse', target, value: value || null, ...(mask != null ? { mask } : {}) }
  }
  // MESSAGE / DM — "message <person> saying <text>" / "dm <person> <text>" / "text <person> on … : <text>"
  m = t.match(/^\s*(?:message|dm|text|send (?:a )?message to|write to|reply to)\s+(.+?)(?:\s+(?:saying|that says|that|with)\s+(.+)|\s*[:—–-]\s*(.+))?$/i)
  if (m && m[1] && !/^(scroll|up|down)$/i.test(m[1].trim())) {
    // strip a trailing/mid "on <site>" ("text karam on insta") from the recipient
    const target = m[1].replace(/\s+(?:on|in|via)\s+(?:insta(?:gram)?|whatsapp|messenger|twitter|x|telegram|dm)\b.*$/i, '').trim()
    return { kind: 'message', target, value: (m[2] || m[3] || '').trim() }
  }
  // TYPE into a field — "type <text>" / "write <text> in <field>" / "search for <x>"
  m = t.match(/^\s*(?:type|enter|write|put)\s+(.+?)(?:\s+in(?:to)?\s+(?:the\s+)?(.+))?$/i)
  if (m && m[1]) return { kind: 'type', value: m[1].replace(/^["']|["']$/g, '').trim(), target: (m[2] || '').trim() || null }
  m = t.match(/^\s*search(?:\s+for)?\s+(.+)$/i)
  if (m && m[1]) return { kind: 'type', value: m[1].trim(), target: 'search', submit: true }
  // COMMENT / REPLY on the current post — "comment <text>" / "comment: <text>" / "comment saying <text>" /
  // "reply <text>". ("reply to <person> …" is a DM and is caught by the message rule above.)
  m = t.match(/^\s*(?:comment|reply)\b\s*(?:on\s+(?:this|it|the\s+\w+)\s*)?(?:saying|that\s+says)?\s*[:\-—]?\s*(.+)$/i)
  if (m && m[1] && m[1].trim() && !/^to\s+/i.test(m[1].trim())) return { kind: 'comment', value: m[1].replace(/^["']|["']$/g, '').trim() }
  // MEDIA (parameterised video control — driven straight on the <video> element, fast + reliable):
  // seek, volume level, playback speed, restart, fullscreen. Deterministic, 0ms — no LLM needed.
  {
    const secs = (() => { const s = n.match(/(\d+)\s*(?:seconds?|secs?|s)?\b/); return s ? parseInt(s[1], 10) : 10 })()
    if (/\b(forward|ahead|skip|fast ?forward|ff)\b/.test(n) && !/\bnext\b/.test(n)) return { kind: 'media', verb: 'forward', value: secs }
    if (/\b(back|rewind|backward|rewound|reverse)\b/.test(n)) return { kind: 'media', verb: 'back', value: secs }
    if (/\b(restart|replay|from (the )?start|from (the )?beginning|start over)\b/.test(n)) return { kind: 'media', verb: 'restart' }
    if (/\b(louder|volume up|turn (it )?up|increase volume)\b/.test(n)) return { kind: 'media', verb: 'volup' }
    if (/\b(quieter|softer|volume down|turn (it )?down|lower (the )?volume|decrease volume)\b/.test(n)) return { kind: 'media', verb: 'voldown' }
    const rate = n.match(/(\d(?:\.\d+)?)\s*x\b|\bspeed\s*(?:to\s*)?(\d(?:\.\d+)?)/)
    if (rate) return { kind: 'media', verb: 'speed', value: parseFloat(rate[1] || rate[2]) }
    if (/\b(speed up|faster|fast ?er)\b/.test(n)) return { kind: 'media', verb: 'faster' }
    if (/\b(slow ?down|slower)\b/.test(n)) return { kind: 'media', verb: 'slower' }
    if (/\b(normal speed|regular speed|1x)\b/.test(n)) return { kind: 'media', verb: 'speed', value: 1 }
    if (/\b(full ?screen|maximi[sz]e)\b/.test(n)) return { kind: 'media', verb: 'fullscreen' }
    // Captions / subtitles
    if (/\b(caption|subtitle|cc|sub)s?\b/.test(n)) {
      if (/\b(off|hide|disable|no|remove|band|hata)\b/.test(n)) return { kind: 'media', verb: 'captions_off' }
      return { kind: 'media', verb: 'captions_on' }
    }
    // Audio track / language switch
    if (/\b(audio|language|dub|track)\b/.test(n) && /\b(change|switch|next|other|another|badal|toggle)\b/.test(n)) return { kind: 'media', verb: 'audio_next' }
    // What controls does this video have?
    if (/\b(what|which)\b.*\b(control|setting|option)s?\b/.test(n) || /\bvideo (info|controls|settings)\b/.test(n)) return { kind: 'media', verb: 'inspect' }
  }
  // PLAY / PAUSE the on-page video — ONLY the BARE form: "play" / "pause" / "resume" (optionally
  // "the video" / "it" / "this"). A command that NAMES CONTENT — "play music", "play despacito",
  // "play some punjabi", "pause the song" — is a MUSIC command, not a page-video toggle, and MUST
  // fall through to the music routing. (Bug: Chrome frontmost + the bare word "play" hijacked every
  // music request into "I couldn't find a play control on this page".)
  if (/^(?:play|pause|resume|unpause)(?:\s+(?:the\s+)?(?:video|clip|playback|it|this))?$/.test(n)) {
    const verb = /^(?:pause)\b/.test(n) ? 'pause' : 'play'
    return { kind: 'toggle', verb, target: TOGGLE_TARGETS[verb] }
  }
  // TOGGLE — unmute/mute/like/save/follow… (play/pause handled above; skip so they can't match on
  // a stray "play"/"pause" word inside a longer music/other command).
  for (const [verb, targets] of Object.entries(TOGGLE_TARGETS)) {
    if (verb === 'play' || verb === 'pause') continue
    if (new RegExp(`\\b${verb}\\b`, 'i').test(n)) return { kind: 'toggle', verb, target: targets }
  }
  // CLICK a named control — "click/tap/press/open <label>"
  m = t.match(/^\s*(?:click|tap|press|hit|open|select)\s+(?:on\s+)?(?:the\s+)?["']?(.+?)["']?\s*(?:button|link|icon)?\s*$/i)
  if (m && m[1]) return { kind: 'click', target: m[1].trim() }
  return { kind: 'unknown', raw: t }
}

export async function axEls(winId) {
  try { const { stdout } = await pexec(BIN(), ['enumerate', '240'], { timeout: 15000 }); return JSON.parse(stdout.trim().split('\n').pop()).elements || [] } catch { return [] }
}
// Find an interactive control whose label matches any of `targets` (contains all words of a target).
// noLinks: a TOGGLE (mute/like/follow) is a Button/Checkbox/Slider — NEVER a navigation Link. Without this
// "unmute" matched Instagram's "Audio image" LINK (the audio attribution page) instead of the volume
// control, clicked it, and falsely claimed it unmuted.
export function findControls(els, targets, { noLinks = false } = {}) {
  let cand = (els || []).filter(e => e.interactive !== false && e.label && e.label.length > 1)
  if (noLinks) cand = cand.filter(e => !/link|statictext|image$/i.test(e.role || ''))
  for (const tg of targets.map(norm)) {
    const tw = tg.split(' ').filter(Boolean)
    const hits = cand.filter(e => { const l = norm(e.label); return tw.every(w => l.includes(w)) })
    if (hits.length) return hits            // first target-tier that matches wins ('like' before fallbacks)
  }
  return []
}
function findControl(els, targets, opts) { return findControls(els, targets, opts)[0] || null }
// When a label matches SEVERAL controls (the home feed shows a Like/Comment/Save on every post), the one
// Manvir means is the one he's LOOKING at — the post in the middle of the window. Pick the candidate whose
// y is nearest the viewport's vertical centre. On a reel / single post there's one match, so this is a
// no-op there.
export function nearestInView(cands, centerY) {
  if (!cands || cands.length <= 1) return (cands && cands[0]) || null
  if (centerY == null) return cands[0]
  return cands.slice().sort((a, b) => Math.abs((a.y || 0) - centerY) - Math.abs((b.y || 0) - centerY))[0]
}
// After a toggle the label FLIPS — we read it back to VERIFY (never a false "done"). Maps verb → the label
// we expect to SEE afterward near the same spot (any of these = confirmed applied).
export const POST_STATE = {
  like: ['unlike'], unlike: ['like'],
  save: ['remove', 'saved'], unsave: ['save'],
  follow: ['following', 'requested'], unfollow: ['follow'],
}
const osaGet = async (s) => { try { return (await pexec('osascript', ['-e', s], { timeout: 8000 })).stdout.trim() } catch { return '' } }
// Vertical centre of the Chrome window (screen points) — for picking the in-view control among duplicates.
async function winCenterY(winClause) {
  const b = await osaGet(`tell application "Google Chrome" to get bounds of ${winClause}`)
  const p = String(b).split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n))
  return p.length === 4 ? (p[1] + p[3]) / 2 : null
}

// MEDIA CONTROL via the HTML5 <video> element (the reliable technique the instagram-video-controls
// extension uses): Instagram's mute icon is an obfuscated, overlay-guarded SVG with no stable selector,
// so clicking it is fragile — but every reel/feed video IS a <video> whose .muted/.play() we can set
// directly. Junior drives the REAL Chrome, so it runs the JS in the tab. Picks the LARGEST on-screen
// video (the one in view). Needs Chrome › View › Developer › "Allow JavaScript from Apple Events" ON;
// if that's off the execute errors and the caller falls back to the button. JS uses single quotes only
// (so it nests cleanly inside the AppleScript double-quoted string).
// Junior's reliable-web READ+WRITE layer beyond AX: run JS in the active tab of the REAL Chrome and get its
// result back. Reads page state the AX tree can't give cleanly (a <video>'s .muted, a form's values, a DM
// thread's message text) and writes it (mute a video). `jsBody` must `return` a value and use SINGLE quotes
// ONLY — it nests inside the AppleScript double-quoted string — and be a SINGLE line (no literal newlines).
// For structured reads, JSON.stringify inside the body and JSON.parse the returned string. Needs Chrome ›
// View › Developer › "Allow JavaScript from Apple Events" ON; if off, returns {error} and callers fall back.
export async function runJS(windowId, jsBody) {
  const winClause = windowId ? `(first window whose id is ${windowId})` : 'front window'
  const js = `(function(){${jsBody}})()`
  try {
    const out = (await pexec('osascript', ['-e', `tell application "Google Chrome" to execute (active tab of ${winClause}) javascript "${js}"`], { timeout: 8000 })).stdout.trim()
    return out
  } catch (e) { return { error: String(e.message || e) } }
}

async function videoControl(windowId, action, value = null) {
  const pick = `var vs=[].slice.call(document.querySelectorAll('video'));var v=vs.filter(function(x){return x.offsetHeight>150}).sort(function(a,b){return b.offsetHeight-a.offsetHeight})[0]||vs[0];`
  const n = Number.isFinite(value) ? value : 10
  const body = {
    unmute: `${pick}if(!v)return 'no-video';v.muted=false;v.volume=1;if(v.play)v.play();return 'unmuted';`,
    mute: `${pick}if(!v)return 'no-video';v.muted=true;return 'muted';`,
    play: `${pick}if(!v)return 'no-video';if(v.play)v.play();return 'playing';`,
    pause: `${pick}if(!v)return 'no-video';if(v.pause)v.pause();return 'paused';`,
    // Parameterised controls — set the property directly (instant, no UI hunting).
    forward: `${pick}if(!v)return 'no-video';v.currentTime=Math.min((v.duration||1e9),v.currentTime+${n});return 'forward ${n}s';`,
    back: `${pick}if(!v)return 'no-video';v.currentTime=Math.max(0,v.currentTime-${n});return 'back ${n}s';`,
    restart: `${pick}if(!v)return 'no-video';v.currentTime=0;if(v.play)v.play();return 'restarted';`,
    volup: `${pick}if(!v)return 'no-video';v.muted=false;v.volume=Math.min(1,(v.volume||0)+0.2);return 'volume '+Math.round(v.volume*100)+'%';`,
    voldown: `${pick}if(!v)return 'no-video';v.volume=Math.max(0,(v.volume||0)-0.2);return 'volume '+Math.round(v.volume*100)+'%';`,
    speed: `${pick}if(!v)return 'no-video';v.playbackRate=${Number.isFinite(value) ? value : 1};return 'speed '+v.playbackRate+'x';`,
    faster: `${pick}if(!v)return 'no-video';v.playbackRate=Math.min(4,(v.playbackRate||1)+0.25);return 'speed '+v.playbackRate+'x';`,
    slower: `${pick}if(!v)return 'no-video';v.playbackRate=Math.max(0.25,(v.playbackRate||1)-0.25);return 'speed '+v.playbackRate+'x';`,
    fullscreen: `${pick}if(!v)return 'no-video';try{(v.requestFullscreen||v.webkitRequestFullscreen).call(v);}catch(e){}return 'fullscreen';`,
    // CAPTIONS via the standard TextTrack API — works on any HTML5 <video> with subtitle tracks.
    captions_on: `${pick}if(!v)return 'no-video';var tt=v.textTracks;if(!tt||!tt.length)return 'no-captions';for(var i=0;i<tt.length;i++)tt[i].mode=(tt[i].kind=='captions'||tt[i].kind=='subtitles')?'showing':'disabled';return 'captions on';`,
    captions_off: `${pick}if(!v)return 'no-video';var tt=v.textTracks;if(!tt)return 'no-captions';for(var i=0;i<tt.length;i++)tt[i].mode='disabled';return 'captions off';`,
    // AUDIO / LANGUAGE — cycle audioTracks where the browser exposes them (not all sites do).
    audio_next: `${pick}if(!v)return 'no-video';var at=v.audioTracks;if(!at||at.length<2)return 'no-audio-tracks';var cur=0;for(var i=0;i<at.length;i++){if(at[i].enabled)cur=i;}var nx=(cur+1)%at.length;for(var j=0;j<at.length;j++)at[j].enabled=(j==nx);return 'audio: '+(at[nx].language||at[nx].label||('track '+(nx+1)));`,
    // A best-effort readout of what controls this video actually exposes (captions? audio tracks?).
    inspect: `${pick}if(!v)return 'no-video';var tt=v.textTracks?v.textTracks.length:0;var at=v.audioTracks?v.audioTracks.length:0;return 'captions:'+tt+' audioTracks:'+at+' speed:'+v.playbackRate+'x vol:'+Math.round((v.volume||0)*100)+'%';`,
  }[action]
  if (!body) return null
  return runJS(windowId, body)
}

// Execute a classified action. approve(label,reason) → Promise<bool> for commits. Returns {ok,status,message}.
export async function runPageAction(spec, { windowId = null, onLog = () => {}, approve = null, authorized = false } = {}) {
  const winClause = windowId ? `(first window whose id is ${windowId})` : 'front window'
  const front = async () => { if (windowId) await osaGet(`tell application "Google Chrome" to set index of ${winClause} to 1`); await mac.activate('Google Chrome'); await sleep(400) }
  await front()

  if (spec.kind === 'scroll') {
    onLog(`🖱 scroll ${spec.target}`)
    if (spec.target === 'top') { await mac.key('cmd+up').catch(() => {}) }
    else if (spec.target === 'bottom') { await mac.key('cmd+down').catch(() => {}) }
    else { const dy = spec.target === 'up' ? 500 : -500; for (let i = 0; i < 3; i++) { await mac.scroll(0, dy); await sleep(250) } }
    return { ok: true, status: 'done', message: `Scrolled ${spec.target}.` }
  }

  // MEDIA toggles (mute/unmute/play/pause) → drive the <video> element directly (reliable), not the icon.
  if (spec.kind === 'toggle' && /^(mute|unmute|play|pause)$/.test(spec.verb || '')) {
    const res = await videoControl(windowId, spec.verb)
    if (typeof res === 'string' && /unmuted|muted|playing|paused/.test(res)) { onLog(`🔊 ${res} (via the video element)`); return { ok: true, status: 'done', message: `Done — ${res}.` } }
    if (res && res.error) onLog(`(direct video control unavailable — ${String(res.error).slice(0, 50)}; trying the on-screen control)`)
    else onLog(`(no video element found; trying the on-screen control)`)
    // fall through to the button/slider path below
  }

  // MEDIA parameterised (seek/volume/speed/restart/fullscreen) → set the <video> property directly.
  // Instant (~one JS round-trip, no on-screen control to find), so "skip 30 seconds" / "2x speed" /
  // "louder" happen immediately on whatever video is in view.
  if (spec.kind === 'media') {
    const res = await videoControl(windowId, spec.verb, spec.value)
    if (typeof res === 'string' && res !== 'no-video') { onLog(`⏩ ${res}`); return { ok: true, status: 'done', message: `Done — ${res}.` } }
    return { ok: false, status: 'no-video', message: "I couldn't find a video on the page to control." }
  }

  if (spec.kind === 'toggle' || spec.kind === 'click') {
    const verb = spec.verb || 'click'
    const targets = spec.kind === 'toggle' ? spec.target : [spec.target]
    const els = await axEls(windowId)
    const cands = findControls(els, targets, { noLinks: spec.kind === 'toggle' })   // a toggle is never a nav link
    if (!cands.length) return { ok: false, status: 'stuck', message: `I couldn't find a "${verb}" control on this page — point me at it and I'll remember.` }
    // Several matches (feed with many posts) → act on the one in the current viewport.
    const el = cands.length > 1 ? nearestInView(cands, await winCenterY(winClause)) : cands[0]
    // STRICT BOUNDARY — a secret is never auto-pressed; a commit (follow/like/…) normally waits for a yes,
    // BUT an explicit command from Manvir IS that yes: the gate exists to stop Junior acting on its OWN
    // initiative, not to re-ask when he directly said "follow". Money/secret commits are never auto-ok.
    const cls = classifyAction({ action: 'click', label: el.label })
    if (cls.level === 'forbidden') return { ok: false, status: 'needs_secret', message: `"${el.label}" is protected — you press that one.` }
    if (cls.level !== 'safe' && !authorized) {
      if (!approve) return { ok: false, status: 'needs_approval', message: `"${el.label}" ${cls.reason} — say "approve" and I'll do it.`, awaiting: { label: el.label } }
      if (!(await approve({ label: el.label, reason: cls.reason }))) return { ok: false, status: 'stopped', message: `Okay — I won't press "${el.label}".` }
    }
    onLog(`🖱 ${verb} "${String(el.label).slice(0, 30)}"`)
    await mac.click(el.x, el.y)   // a real OS click at the element's coords → fires the site's React handler
    await sleep(900)
    // VERIFY by reading the state back — a real toggle FLIPS its label (Like→Unlike, Follow→Following).
    const post = POST_STATE[verb]
    if (post) {
      const after = findControls(await axEls(windowId), post, { noLinks: true })
      const flipped = after.some(e => Math.abs((e.y || 0) - (el.y || 0)) < 140)
      if (flipped) { onLog(`✓ ${verb} confirmed`); return { ok: true, status: 'done', message: `Done — ${verb} confirmed.`, verified: true } }
      if (after.length) return { ok: true, status: 'done', message: `${verb[0].toUpperCase() + verb.slice(1)}d — it looks applied.`, verified: true }
      return { ok: true, status: 'unverified', message: `I pressed ${verb} but couldn't confirm it changed — take a look.`, verified: false }
    }
    return { ok: true, status: 'done', message: `Done — ${verb === 'click' ? 'pressed' : verb} ${el.label}.` }
  }

  if (spec.kind === 'comment') return runComment(spec, { windowId, onLog })

  if (spec.kind === 'type') {
    const els = await axEls(windowId)
    const field = spec.target
      ? findControl(els.filter(e => /text|search|field|combo/i.test(e.role || '')), [spec.target])
      : (els.find(e => /text|search|field|combo/i.test(e.role || '') && !/address and search/i.test(e.label || '')))
    if (!field) return { ok: false, status: 'stuck', message: `I couldn't find the ${spec.target || 'input'} field.` }
    // Never auto-type a secret field.
    if (classifyAction({ action: 'fill', fieldLabel: field.label }).level === 'forbidden') return { ok: false, status: 'needs_secret', message: `That's a ${field.label} field — you type that one.` }
    onLog(`⌨ type into "${String(field.label).slice(0, 24)}" ← "${String(spec.value).slice(0, 40)}"`)
    await mac.click(field.x, field.y); await sleep(300)
    await mac.type(String(spec.value)); await sleep(250)
    if (spec.submit) { await mac.key('return'); await sleep(800) }
    return { ok: true, status: 'done', message: `Typed "${String(spec.value).slice(0, 40)}"${spec.submit ? ' and submitted' : ''}.` }
  }

  if (spec.kind === 'message') return runMessage(spec, { windowId, onLog, approve, winClause, front, authorized })

  return { ok: false, status: 'unknown', message: `I'm not sure how to "${spec.raw || spec.kind}" here.` }
}

// COMMENT — type into the post's comment box and post it. Posting is a consequence (public), but an explicit
// "comment <text>" IS the go-ahead, and it's deletable. We locate the box (opening the comment panel first if
// needed), type, then press Post. Never types into a secret field.
async function runComment(spec, { windowId, onLog }) {
  const text = spec.value
  if (!text) return { ok: false, status: 'stuck', message: `What should the comment say?` }
  const boxOf = (els) => els.find(e => /text|combo|field|area/i.test(e.role || '') && /add a comment|comment|reply|leave a comment/i.test(e.label || ''))
  let els = await axEls(windowId)
  let box = boxOf(els)
  if (!box) {
    // The comment box may be hidden until the Comment button is pressed — open it, then re-find.
    const cbtn = findControl(els, ['comment'], { noLinks: true })
    if (cbtn) { await mac.click(cbtn.x, cbtn.y); await sleep(1200); els = await axEls(windowId); box = boxOf(els) }
  }
  if (!box) return { ok: false, status: 'stuck', message: `I couldn't find the comment box on this page.` }
  if (classifyAction({ action: 'fill', fieldLabel: box.label }).level === 'forbidden') return { ok: false, status: 'needs_secret', message: `That field is protected — you type that one.` }
  onLog(`💬 comment "${String(text).slice(0, 40)}"`)
  await mac.click(box.x, box.y); await sleep(300)
  await mac.type(String(text)); await sleep(300)
  const postBtn = findControl(await axEls(windowId), ['post'], { noLinks: true })
  if (postBtn) { await mac.click(postBtn.x, postBtn.y) } else { await mac.key('return') }
  await sleep(900)
  return { ok: true, status: 'done', message: `Commented "${String(text).slice(0, 40)}".` }
}

// MESSAGE / DM — a PROCEDURE: open the site's messages, find the person, type the text, then STOP at SEND
// (a commit — never blind-send). Manvir authorises the send with one "approve"/"send it" (or taps it on
// the app). Composing + finding the person is safe; only the final send is gated. Currently wired for
// Instagram (its DM shape); other sites reuse the same open-search-type-confirm spine.
async function runMessage(spec, { windowId, onLog, approve, winClause, front, authorized = false }) {
  const person = spec.target, text = spec.value
  if (!person) return { ok: false, status: 'stuck', message: `Who should I message?` }
  const url = async () => osaGet(`tell application "Google Chrome" to get URL of active tab of ${winClause}`)
  const nav = async (u) => { await osaGet(`tell application "Google Chrome" to set URL of active tab of ${winClause} to "${u}"`); await sleep(3000) }
  const cur = await url()
  onLog(`✉️ message ${person}${text ? ` — "${String(text).slice(0, 40)}"` : ''}`)
  // Instagram: go to the DM inbox, search the person, open the thread.
  if (/instagram\.com/i.test(cur) || /\binsta/i.test(person)) {
    await nav('https://www.instagram.com/direct/inbox/')
    await front()
    // Open the "new message" / search, type the name, pick the top match.
    let els = await axEls(windowId)
    const newMsg = findControl(els, ['new message', 'send message', 'compose'])
    if (newMsg) { try { await mac.findClick(newMsg.label) } catch { await mac.click(newMsg.x, newMsg.y) }; await sleep(1200) }
    els = await axEls(windowId)
    const search = els.find(e => /text|search|combo|field/i.test(e.role || '') && /search|to:|recipient/i.test(e.label || '')) || els.find(e => /text|search|combo|field/i.test(e.role || '') && !/address and search/i.test(e.label || ''))
    if (!search) return { ok: false, status: 'stuck', message: `I opened Instagram DMs but couldn't find the recipient search — show me and I'll remember.`, needsHelp: true }
    await mac.click(search.x, search.y); await sleep(300); await mac.type(person); await sleep(1500)
    // pick the first person result (a checkbox/row with the name)
    els = await axEls(windowId)
    const row = els.find(e => e.interactive !== false && norm(e.label).includes(norm(person)) && !/search/i.test(e.label || ''))
    let rowMatched = false
    if (row) { rowMatched = true; try { await mac.findClick(row.label) } catch { await mac.click(row.x, row.y) }; await sleep(600) }
    const next = findControl(await axEls(windowId), ['chat', 'next', 'done'])
    if (next) { try { await mac.findClick(next.label) } catch { await mac.click(next.x, next.y) }; await sleep(1500) }
    // type the message into the message box (never submit yet)
    if (text) {
      const box = (await axEls(windowId)).find(e => /text|combo|field/i.test(e.role || '') && /message|reply/i.test(e.label || ''))
      if (box) { await mac.click(box.x, box.y); await sleep(300); await mac.type(String(text)); await sleep(300) }
      else return { ok: false, status: 'stuck', message: `I set up the chat with ${person} but couldn't find the message box.` }
    }
    // CONFIRM THE RECIPIENT before sending — the real risk is a misheard name landing in the wrong thread.
    // The open thread's header should name the person we searched. If it does, the command already authorised
    // the send → send it. If we CAN'T confirm the recipient, we stop and ask (never send to the wrong person).
    const recipientOk = rowMatched && (await axEls(windowId)).some(e => /heading|link|button|statictext/i.test(e.role || '') && norm(e.label).includes(norm(person)))
    if (!(authorized && recipientOk)) {
      if (!approve) return { ok: false, status: 'needs_approval', message: recipientOk
        ? `Ready to send ${person}${text ? ` "${text}"` : ' your message'} on Instagram — say "send it" and I will.`
        : `I couldn't confirm this is ${person}'s chat — it's typed and waiting. Check it, then say "send it".`, awaiting: { send: true, person } }
      if (!(await approve({ label: `Send to ${person}`, reason: 'this sends the message' }))) return { ok: false, status: 'stopped', message: `Okay — didn't send. It's typed and waiting.` }
    }
    const sendBtn = findControl(await axEls(windowId), ['send'])
    if (sendBtn) { try { await mac.findClick(sendBtn.label) } catch { await mac.click(sendBtn.x, sendBtn.y) } } else { await mac.key('return') }
    await sleep(1000)
    return { ok: true, status: 'done', message: `Sent to ${person} on Instagram.` }
  }
  return { ok: false, status: 'stuck', message: `I can message on Instagram; for ${cur ? new URL(cur).hostname : 'this site'} show me the flow once and I'll learn it.` }
}
