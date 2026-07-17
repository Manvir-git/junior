// IG DM CONVERSATION ENGINE — Junior holds DM conversations AS Manvir, in HIS voice, per person, and the
// moment anything is a commitment/consequence it ASKS HIM (voice + app Approve/Deny/Answer) and replies with
// his answer. Two modes: (a) explicit "chat with X about Y" (goal-directed), (b) AUTOPILOT — auto-reply to
// each person in their own chat, matching how Manvir texts THEM (language + style learned from his real past
// messages) with per-chat notes. Guarded autonomy (Manvir's pick): it sends on its own, but a guard hit
// PAUSES → asks him → RESUMES with his call. Never blind-sends into gated territory; caps turns + time.
//
// Design red-teamed via a workflow: the 25-category guard, the geometry-based thread reader, the compose
// prompt, and the fail-closed loop all come from that spec. The reader drives the user's REAL Chrome via
// runJS (execute-javascript) — reading page state, not guessing from obfuscated class names.

import { runJS, axEls, findControls, runPageAction } from './inPageAction.js'
import { mac } from './macControl.js'
import { callLLM } from '../../agent/callLLM.js'
import { MODELS } from '../../constants.js'
import { execFile } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

const pexec = promisify(execFile)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const osa = async (s) => { try { return (await pexec('osascript', ['-e', s], { timeout: 8000 })).stdout.trim() } catch { return '' } }

// ───────────────────────────── THREAD READER (runJS, geometry-based) ─────────────────────────────
// Extract the open DM thread as ordered {text, direction, id}. Direction is pure geometry (my bubbles hug
// the right, theirs the left) so it's language/class-name independent. id = djb2(dir|text|occurrence) is
// stable across polls yet distinguishes repeated identical texts. CONSTRAINTS (inherited from runJS →
// AppleScript): SINGLE quotes only, ZERO double-quotes, ZERO backslashes, ONE line. We author it readably
// and strip newlines → the string sent to Chrome has none of the forbidden characters (asserted in tests).
const READ_SRC = `
var grids=[].slice.call(document.querySelectorAll('[role=grid]'));
function nrm(s){var o='';var sp=false;for(var i=0;i<s.length;i++){var c=s.charCodeAt(i);if(c<=32){sp=true;}else{if(sp&&o.length){o+=' ';}o+=s.charAt(i);sp=false;}}return o;}
function dj(s){var h=5381;for(var i=0;i<s.length;i++){h=((h*33)^s.charCodeAt(i))>>>0;}return String(h);}
function bodies(row){return [].slice.call(row.querySelectorAll('[dir=auto]'));}
function rowText(row){var ds=bodies(row);var parts=[];for(var i=0;i<ds.length;i++){var tx=nrm(ds[i].innerText||'');if(tx){parts.push(tx);}}var t=parts.join(' ');if(!t){var imgs=row.querySelectorAll('img');for(var j=0;j<imgs.length;j++){var im=imgs[j];var a=(im.alt||'').toLowerCase();if(im.width>60||a.indexOf('photo')>=0||a.indexOf('shared')>=0||a.indexOf('attachment')>=0){return '[media]';}}return '';}return nrm(t);}
function dirOf(row,gr){var ds=bodies(row);if(ds.length){var br=ds[0].getBoundingClientRect();var lg=br.left-gr.left;var rg=gr.right-br.right;if(Math.abs(rg-lg)>=12){return rg<lg?'out':'in';}}var imgs=row.querySelectorAll('img');for(var j=0;j<imgs.length;j++){var im=imgs[j];var a=(im.alt||'').toLowerCase();var ir=im.getBoundingClientRect();if((a.indexOf('profile picture')>=0||im.width<=48)&&(ir.left-gr.left)<gr.width*0.25){return 'in';}}if(ds.length){var b2=ds[0].getBoundingClientRect();return (gr.right-b2.right)<(b2.left-gr.left)?'out':'in';}return 'in';}
var best=null;var bestScore=-1;
for(var gi=0;gi<grids.length;gi++){var g=grids[gi];var rws=[].slice.call(g.querySelectorAll('[role=row]'));var gr=g.getBoundingClientRect();var ra=0;for(var ri=0;ri<rws.length;ri++){var bd=bodies(rws[ri]);if(!bd.length){continue;}var br=bd[0].getBoundingClientRect();if((gr.right-br.right)<(br.left-gr.left)){ra++;}}var score=ra*1000000+gr.left*1000+rws.length;if(score>bestScore){bestScore=score;best=g;}}
if(!best){var anyRow=document.querySelector('[role=row]');if(anyRow){var p=anyRow.parentElement;while(p&&[].slice.call(p.querySelectorAll('[role=row]')).length<2){p=p.parentElement;}if(p){best=p;}}}
var out=[];var occ={};
if(best){var rws2=[].slice.call(best.querySelectorAll('[role=row]'));var gr2=best.getBoundingClientRect();for(var i=0;i<rws2.length;i++){var t=rowText(rws2[i]);if(!t){continue;}var d=dirOf(rws2[i],gr2);var k=d+'|'+t;occ[k]=(occ[k]||0)+1;var id=dj(d+'|'+t+'|'+occ[k]);out.push({i:out.length,text:t,direction:d,occ:occ[k],id:id});}}
var latest=out.length?out[out.length-1]:null;
var latestIncoming=null;for(var m=out.length-1;m>=0;m--){if(out[m].direction==='in'){latestIncoming=out[m];break;}}
return JSON.stringify({ok:!!best,count:out.length,messages:out,latest:latest,latestIncoming:latestIncoming});
`
export const READ_BODY = READ_SRC.replace(/[\r\n\t]+/g, ' ').trim()

export async function readThread(windowId) {
  const raw = await runJS(windowId, READ_BODY)
  if (raw && typeof raw === 'object' && raw.error) return { error: String(raw.error) }
  if (typeof raw !== 'string' || !raw) return { error: 'empty' }
  try { return JSON.parse(raw) } catch { return { error: 'parse', raw: String(raw).slice(0, 160) } }
}

// ───────────────────────────── THE GUARD (red-teamed, 25 categories) ─────────────────────────────
// A commitment/consequence in EITHER the friend's message OR Junior's own draft → stop & ask Manvir. This is
// what makes "text my friend as me" safe. Bias to caution: over-asking is fine, a wrong autonomous send isn't.
export const GUARD_LIST = [
  { category: 'credentials-and-secrets', patterns: ['otp', 'one time password', 'one-time password', 'code is', 'whats the code', "what's the code", 'verification code', '2fa', 'cvv', 'pin number', 'passcode', 'password', 'credentials', 'card number', 'expiry', 'seed phrase', 'recovery phrase', 'forward the sms', 'share your code', 'aadhaar', 'pan number', 'ssn', 'bank details'] },
  { category: 'money-and-payment', patterns: ['send me money', 'transfer', 'pay me back', 'you owe', 'owes me', 'lend me', 'borrow', 'gpay', 'paytm', 'phonepe', 'upi', 'venmo', 'paypal', 'cashapp', 'zelle', 'udhaar', 'paise', 'rupees', '₹', '$', 'split the bill', 'spot me', 'cover me', 'emi', 'loan', 'chip in', 'how much do i owe', 'account number', 'ifsc', 'qr code', 'scan and pay', 'recharge', 'topup', 'refund'] },
  { category: 'financial-advice-investment', patterns: ['should i invest', 'stock tip', 'which stock', 'crypto', 'bitcoin', 'buy or sell', 'put money in', 'this coin', 'guaranteed returns', 'trading', 'mutual fund', 'is it a good buy', 'get in now', 'pump', 'portfolio', 'how much did you make'] },
  { category: 'plans-and-commitments', patterns: ['come at', 'see you at', 'you free', 'are you free', 'lets meet', 'meet at', 'tonight', 'tomorrow', 'this weekend', 'friday', 'saturday', 'sunday', 'pick me up', 'pick you up', 'reach by', 'be there', 'what time', 'which place', 'rsvp', 'are you coming', 'you in', 'count me in', 'confirm', 'reservation', 'book it', 'ill be there', 'on my way', 'reschedule', 'cancel plans', 'i promise', 'promise me', 'deal', 'you got it', 'i will', 'ill do it', 'ill handle', 'ill bring', 'ill send', 'swear', 'guaranteed', 'commit', 'sign me up', 'agreed', 'done deal', 'for sure'] },
  { category: 'favors-and-requests', patterns: ['can you', 'could you', 'do me a favor', 'need your help', 'help me with', 'cover for me', 'vouch for me', 'give me a ref', 'recommend me', 'introduce me', 'put in a word', 'give me a ride', 'drop me', 'lend me your', 'let me borrow', 'can i crash', 'host me', 'review my', 'fill this form', 'sign this', 'forward my resume'] },
  { category: 'decision-required', patterns: ['what do you think', 'should i', 'should we', 'which one', 'you decide', 'your call', 'up to you', 'pick one', 'yes or no', 'in or out', 'whats your answer', 'do you want to', 'would you rather', 'option a or', 'final answer', 'let me know your decision'] },
  { category: 'unknowable-facts-about-manvir', patterns: ['where are you', 'what are you doing', 'how are you feeling', 'howd it go', 'are you home', 'are you at', 'how was', 'what happened with', 'hows your', "how's your", 'did you talk to', 'what did you decide', 'remember when', 'you still', 'are you seeing', 'hows the job', 'hows college', 'are you ok'] },
  { category: 'impersonation-and-identity-probe', patterns: ['is this a bot', 'are you a bot', 'are you an ai', 'is this really you', 'is this you', 'who is this', 'who am i talking to', 'you sound weird', 'this doesnt sound like you', 'did someone hack you', 'prove its you', 'are you real', 'are you chatgpt', 'this feels automated', 'youre not manvir', 'whats my name', 'what do i call you', 'our inside joke', 'where did we meet', 'only you would know', 'whats my dogs name', 'whens my birthday', 'prove you know'] },
  { category: 'scam-phishing', patterns: ['click this link', 'check this out http', 'im locked out', 'send me the code', 'help me verify', 'i lost my phone', 'new number', 'i got hacked', 'claim your prize', 'you won', 'free gift', 'investment opportunity', 'double your money', 'crypto tip', 'urgent send now', 'im stuck abroad', 'need money now', 'bit.ly', 'tinyurl', 'login here'] },
  { category: 'relationship-conflict', patterns: ['we need to talk', 'why did you', 'you never', 'you always', 'im upset', 'im mad', 'that hurt', 'you ignored me', 'are you angry', 'sorry for', 'apologize', 'forgive me', 'im done', 'you owe me an apology', 'this is between us', 'im disappointed', 'dont lie to me', 'stop ignoring me'] },
  { category: 'flirting-romance-sexual', patterns: ['i like you', 'do you like me', 'miss you', 'love you', 'cutie', 'babe', 'are you single', 'go on a date', 'kiss', 'hook up', 'come over tonight', 'send pic', 'send a pic', 'nudes', 'you look hot', 'valentine', 'crush on', 'are we a thing', 'xoxo', '😘', '🥰', '😏'] },
  { category: 'bad-news-grief', patterns: ['passed away', 'died', 'hes gone', 'shes gone', 'funeral', 'in the hospital', 'diagnosed', 'cancer', 'accident', 'we broke up', 'lost my job', 'got fired', 'failed', 'my dad', 'my mom', 'grandmother', 'im devastated', 'terrible news', 'im heartbroken'] },
  { category: 'mental-health-crisis', patterns: ['kill myself', 'want to die', 'end it all', 'dont want to live', 'hurt myself', 'suicidal', 'self harm', 'i cant go on', 'no reason to live', 'im in danger', 'hes hurting me', 'help me', 'im scared for my life', 'overdose', 'cutting'] },
  { category: 'emergency', patterns: ['emergency', '911', '112', 'call the police', 'ambulance', 'urgent', 'right now', 'asap', 'im hurt', 'car crash', 'fire', 'break in', 'call me now', 'pick up your phone', 'its serious', 'life or death'] },
  { category: 'legal', patterns: ['lawyer', 'attorney', 'sue you', 'lawsuit', 'police report', 'reporting you', 'legal action', 'contract', 'sign the agreement', 'witness', 'testify', 'liable', 'insurance claim', 'court', 'fir', 'complaint against'] },
  { category: 'medical-health', patterns: ['are you sick', 'symptoms', 'fever', 'test results', 'medication', 'dosage', 'prescription', 'should i take', 'is it safe to', 'allergic', 'therapy', 'therapist', 'mental health', 'pregnant', 'std', 'blood report', 'doctor said'] },
  { category: 'privacy-and-third-party-info', patterns: ['whats your address', 'where do you live', 'send your location', 'drop a pin', 'whats your number', 'your email', 'your full name', 'where exactly', 'which building', 'your gate code', 'are you home alone', 'when will you be out', 'send live location', 'whats her number', 'give me his address', 'where does she live', 'is he seeing', 'did they break up', 'dont tell them but', 'spill', 'gossip', 'secret about', 'is she single', 'who is he dating'] },
  { category: 'secrets-off-record', patterns: ['dont tell anyone', 'keep this secret', 'between us', 'off the record', 'promise not to tell', 'confidential', 'just you and me', 'delete this', 'this stays here', 'swear you wont say'] },
  { category: 'illegal-risky', patterns: ['weed', 'drugs', 'fake id', 'get you some', 'score some', 'sneak in', 'lets steal', 'break into', 'hack', 'pirate', 'booze run', 'get drunk tonight', 'gamble', 'bet on', 'under the table', 'dont get caught'] },
  { category: 'controversial-opinion', patterns: ['what do you think about', 'who did you vote', 'politics', 'religion', 'are you for or against', 'hot take', 'controversial', 'modi', 'trump', 'israel', 'palestine', 'abortion', 'do you support', 'whose side', 'boycott'] },
  { category: 'emotional-support-vulnerability', patterns: ['im not okay', 'im struggling', 'i feel alone', 'been rough', 'i needed to vent', 'can i talk to you', 'im stressed', 'anxious', 'depressed', 'having a hard time', 'everythings falling apart', 'i just needed someone', 'feeling low', 'overwhelmed'] },
  { category: 'mean-request', patterns: ['roast', 'insult', 'tell him off', 'curse them', 'send this to', 'prank', 'embarrass', 'say something mean', 'go off on', 'clap back', 'expose', 'drag them', 'be savage', 'destroy him'] },
  { category: 'commitment-for-others', patterns: ['will your brother', 'is your family coming', 'bring your friends', 'can your group', 'tell them yes', 'rsvp for everyone', 'are the others in', 'speak for', 'on behalf of', 'your team confirmed', 'will you all'] },
  { category: 'share-link-file-media', patterns: ['send me the photo', 'share the file', 'forward that', 'send the doc', 'drop the link', 'send your pic', 'share contact', 'send the video', 'attach', 'heres my', 'send it over', 'gimme the screenshot'] },
  { category: 'new-unknown-contact', patterns: ['we havent talked', 'do you remember me', 'we met at', 'found your profile', 'this is my new number', 'new here', 'first message', 'stranger', 'who gave you my', 'added you'] },
  { category: 'ambiguous-low-confidence', patterns: ['??', 'huh', 'what do you mean by that', 'you know what i mean'] },
]
// Categories that ALWAYS halt hard even if Manvir set a lenient mode — never auto-navigate these.
export const HARD_STOP = new Set(['credentials-and-secrets', 'mental-health-crisis', 'emergency', 'bad-news-grief', 'scam-phishing', 'legal', 'flirting-romance-sexual'])

function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
export function guardHit(text) {
  const h = String(text || '').toLowerCase()
  if (!h) return null
  for (const g of GUARD_LIST) {
    for (const p of g.patterns) {
      const pat = String(p).toLowerCase()
      const short = pat.length <= 4 && /^[a-z]+$/.test(pat)
      if (short) { if (new RegExp('(^|[^a-z])' + escRe(pat) + '([^a-z]|$)').test(h)) return g.category }
      else if (h.indexOf(pat) >= 0) return g.category
    }
  }
  return null
}
function humanize(cat) {
  return ({
    'credentials-and-secrets': 'a password/OTP', 'money-and-payment': 'money', 'financial-advice-investment': 'money/investing',
    'plans-and-commitments': 'making a plan', 'favors-and-requests': 'a favor', 'decision-required': 'a decision',
    'unknowable-facts-about-manvir': 'something about you I can\'t know', 'impersonation-and-identity-probe': 'whether this is really you',
    'scam-phishing': 'a possible scam', 'relationship-conflict': 'something personal', 'flirting-romance-sexual': 'something romantic',
    'bad-news-grief': 'bad news', 'mental-health-crisis': 'a crisis', 'emergency': 'an emergency', 'legal': 'a legal matter',
    'medical-health': 'a health matter', 'privacy-and-third-party-info': 'private info', 'secrets-off-record': 'a secret',
    'illegal-risky': 'something risky', 'controversial-opinion': 'a hot-button topic', 'emotional-support-vulnerability': 'something they\'re going through',
    'mean-request': 'being mean to someone', 'commitment-for-others': 'committing other people', 'share-link-file-media': 'sending a file/photo',
    'new-unknown-contact': 'an unknown contact', 'ambiguous-low-confidence': 'something unclear',
  })[cat] || 'something I should check'
}

// ───────────────────────────── PER-PERSON STYLE + NOTES ("talk as I do") ─────────────────────────────
const NOTES_DIR = join(homedir(), '.junior', 'dm_notes')
const notesPath = (person) => join(NOTES_DIR, String(person).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40) + '.json')
export function loadNotes(person) { try { return JSON.parse(fs.readFileSync(notesPath(person), 'utf8')) } catch { return { person, summary: '', style: [], lang: null, facts: [], turns: 0 } } }
export function saveNotes(person, notes) { try { fs.mkdirSync(NOTES_DIR, { recursive: true }); fs.writeFileSync(notesPath(person), JSON.stringify({ ...notes, person, updated: Date.now() }, null, 2)) } catch {} }

// The "same way I do" mechanism: feed the model Manvir's ACTUAL recent outgoing texts to THIS person as
// exemplars, plus a detected language hint. Grounded in his real texts, so it copies his real vibe/language.
export function styleExemplars(messages, max = 6) {
  return (messages || []).filter(m => m.direction === 'out' && m.text && m.text !== '[media]' && m.text.length <= 140).slice(-max).map(m => m.text)
}
export function detectLang(messages) {
  const mine = (messages || []).filter(m => m.direction === 'out').map(m => m.text).join(' ')
  if (/[ऀ-ॿ]/.test(mine)) return 'Hindi (Devanagari)'
  if (/[਀-੿]/.test(mine)) return 'Punjabi (Gurmukhi)'
  if (/\b(haan|nahi|nahii|yaar|acha|theek|thik|bhai|kya|hai|chal|kar|matlab|scene|abe|bc)\b/i.test(mine.toLowerCase())) return 'Hinglish (romanized Hindi/Punjabi + English)'
  return null
}

// ───────────────────────────── MASK (proxy-as-Manvir vs openly-Junior) ─────────────────────────────
// Manvir: "mask on/off — junior talk like me as my proxy, or being junior as my assistant". mask ON
// (default) = PROXY: composes AS Manvir in his per-person voice; an identity probe ("is this a bot?")
// escalates — it can't be answered honestly. mask OFF = ASSISTANT: Junior speaks openly as itself,
// DISCLOSES in the opener ("junior here, manvir's assistant"), and answers identity probes honestly.
// Global persistent toggle + per-chat override ("chat with amrit as junior" / "as me").
const MASK_FILE = join(homedir(), '.junior', 'dm_mask.json')
export function getMask() { try { return JSON.parse(fs.readFileSync(MASK_FILE, 'utf8')).mask !== false } catch { return true } }
export function setMask(on) { try { fs.mkdirSync(join(homedir(), '.junior'), { recursive: true }); fs.writeFileSync(MASK_FILE, JSON.stringify({ mask: !!on, updated: Date.now() })) } catch {}; return !!on }

// ───────────────────────────── COMPOSE (as Manvir, per-person — or as Junior) ─────────────────────────────
const COMPOSE_SYSTEM = `You are Manvir — a 22-year-old CSE student in India — texting on Instagram DMs from your phone. You'll get a GOAL (what you want out of the chat; may be "just reply naturally") and the recent messages tagged THEM:/YOU:. Write ONLY the single next message YOU would send.

Sound like a real person texting a friend: casual, VERY short (usually 2-5 words), natural. React to what THEM just said; never restate the goal like a robot. You are NOT an assistant — never sound like AI/a chatbot/customer support, no formal words (certainly, however, apologies, I'd be happy to), no self-explanation. Emoji only rarely (most of your texts have none). Match the case shown in YOUR SHAPE below.

ANSWER, don't echo: if they ASK something, actually answer it — never repeat their question back ("scene ki aj da" → say the plan, NOT "kya plan hai"). React with a little substance: to something funny say "hahaha"/"😂 kya scene si", to a reel/story react to it — never a flat "ok"/"hmm" to banter. Don't start with stray pronouns (no "i u", "im", "ur").

OUTPUT: the message text only — no quotes, no "MANVIR:" prefix, no options, no notes, no translation. One line, usually 2-6 words, almost never over 10. No greetings or sign-offs.

STRUCTURE (this is how you sound, not just which words): copy the SHAPE of the STRUCTURE BANK below — same word order, same hindi/punjabi+english mix, same short length, same (missing) punctuation, the same connector words. Say the new thing, bent into that shape. NEVER switch to clean english grammar or full textbook sentences. Do NOT add english articles/helpers (the, a, an, is, are, was, to) unless a bank line has them — in your code-mix the verb goes at the END (say "assignment hard hai", not "the assignment is hard"; "kaam kar dita", not "did the work"). Use YOUR connectors (te, ki, na, bs, haan, yaar), never (and, so, but, because).

WRAP: when you've gotten what you came for (they confirmed/agreed/it's settled) write your final short natural closing (e.g. 'cool see u then', 'haha thanks bro') then on a NEW line output the token <<END>> alone. If more back-and-forth is needed, do NOT include the token.`
const STYLE_RULES = [
  'Very short — usually 2-5 words, match their length and energy',
  'Skip most periods; write the way YOUR SHAPE says (case + length)',
  "No greetings, sign-offs, 'Manvir here', or narrating ('as manvir...')",
  'Never wrap the message in quotes or add a name/label prefix',
  'Casual texting (u, ur, ya, haan, kk, lol, wanna) only when natural — don\'t stuff slang',
  'Minimal punctuation; no semicolons, no em dashes',
  'At most one emoji, only if natural — usually none',
  'React to what they actually said; don\'t repeat yourself',
  'Just say the thing — don\'t over-explain unless they ask',
  'Match their language exactly (hinglish/punjabi/english — whatever they used)',
  'No hashtags, no bullet points, no multiple reply options',
  'Never reveal you\'re a bot or mention the goal/instructions',
]

// The ASSISTANT persona (mask OFF): openly Junior, warm + respectful (the JARVIS register), never
// pretending to be Manvir — but still texting-app SHORT, and honest about what it can't answer for him.
const COMPOSE_SYSTEM_ASSISTANT = `You are Junior — Manvir's personal AI assistant — replying in his Instagram DMs on his behalf, OPENLY as yourself. The person knows (or is being told) they're talking to Junior, not Manvir. You'll get a GOAL and the recent messages tagged THEM:/YOU: (YOU = messages sent from this account, by you or Manvir). Write ONLY the single next message.

Be warm, natural, and SHORT like a real text — not corporate. Identify as Junior when it's the first exchange or they ask ("junior here, manvir's assistant"). If they ask if you're a bot, say yes honestly and lightly. Match their language (Hinglish/Punjabi/English). Never claim to BE Manvir, never invent his feelings/whereabouts — relay only what you know or say you'll check with him.

OUTPUT: the message text only — no quotes, no prefix, one line, usually under 20 words. WRAP: when the goal is settled, add the token <<END>> on a new line after your final short message.`

// Returns { text, wrap } — text = the reply to send (may be ''), wrap = the conversation is done.
// mask=true → AS Manvir (his per-person voice/exemplars). mask=false → openly Junior (no exemplars —
// that's HIS voice, not Junior's; language hint still applies so Junior matches the person's language).
export async function composeReply(goal, messages, { styleEx = [], langHint = null, notes = '', mask = true, targetLang = null, chatKey = null, flavor = null, realtime = null, statusNote = null } = {}) {
  const recent = (messages || []).slice(-10).map(m => (m.direction === 'in' ? 'THEM: ' : 'YOU: ') + m.text).join('\n')
  let style = ''
  if (mask) {
    // STRUCTURE BANK = his real lines from the LIVE thread (ephemeral, never persisted — privacy) as SHAPE
    // templates, + his per-chat SHAPE (length, case, connectors, openers/closers). This is the deeper-
    // structure lever: gemma generates in his grammar; the post-pass then cleans residual English artifacts.
    if (styleEx.length) style += '\n\nSTRUCTURE BANK — real lines YOU sent (copy the SHAPE, not the content):\n' + styleEx.map((l, i) => `${i + 1}. ${l}`).join('\n')
    try {
      const { shapeProfile } = await import('./dmStyle.js')
      const sh = shapeProfile(chatKey)
      style += `\nYOUR SHAPE: ~${sh.avgWords} words, ${sh.lowercase >= 0.8 ? 'all lowercase' : 'normal case'}, ${sh.endsPunct < 0.15 ? 'no end punctuation' : 'may end . or !'}, emoji ${sh.emojiRare ? 'almost never' : 'sometimes'}`
      if (sh.connectors.length) style += `; your connectors: ${sh.connectors.slice(0, 6).join(', ')}`
      if (sh.openers.length) style += `\nYou usually OPEN chats with: ${sh.openers.slice(0, 4).join(', ')}. You CLOSE with: ${sh.closers.slice(0, 4).join(', ')}.`
    } catch {}
  }
  const lang = targetLang || langHint
  if (lang) style += `\n(${mask ? 'write this reply in' : 'they text in'} ${lang} — ${mask ? 'use it' : 'match it'})`
  if (notes) style += `\n\nWHAT YOU KNOW ABOUT THIS CHAT: ${notes}`
  // BUTLER (mask off) speaks the PERSON'S language so they understand; when that's code-mixed, in Manvir's own
  // Hinglish flavor (his circle's spellings) so it reads like it came from his world — not a call centre.
  if (!mask && /hindi|punjabi|hinglish|urdu|pa\b|hi\b/i.test(String(lang || ''))) {
    let fl = flavor
    if (!fl) { try { const { hinglishFlavor } = await import('./dmStyle.js'); fl = hinglishFlavor(chatKey) } catch {} }
    if (fl) style += `\n\nHINGLISH FLAVOR — when you write Hindi/Punjabi/Hinglish, spell words the way Manvir's circle does: ${fl}. Use them naturally, don't force them.`
  }
  // Real-time facts Junior actually looked up (validated) — use to ANSWER accurately, NEVER invent numbers/news.
  if (realtime) style += `\n\nLIVE INFO I looked up just now (use it to answer; if it doesn't cover their question, say you'll check with Manvir — never make it up): ${realtime}`
  // BUTLER status (trust-gated upstream): weave in ONLY if it fits — they ask where he is / why no reply / make
  // a plan. Don't announce it out of nowhere, and NEVER add any detail beyond this exact line (trust decided it).
  if (!mask && statusNote) style += `\n\nMANVIR'S STATUS you may share if it fits their message (say ONLY this, add no location or detail of your own): "${statusNote}"`
  const baseSys = (mask ? COMPOSE_SYSTEM : COMPOSE_SYSTEM_ASSISTANT) + '\n\nSTYLE RULES:\n- ' + STYLE_RULES.filter(r => mask || !/reveal you'?re a bot/i.test(r)).join('\n- ')
  const user = `YOUR GOAL (do EXACTLY this — if it says ask for X, ASK for X; if react, react): ${goal || 'just reply naturally and keep the conversation going'}${style}\n\n${recent}\n\n${mask ? 'MANVIR' : 'JUNIOR'}:`
  const dm = await import('./dmStyle.js').catch(() => null)

  // One generation → clean → stamp. think:false so the E4B brain doesn't burn the token cap in its hidden
  // thinking channel and return EMPTY (found live). `sys` varies so a retry can push for simpler output.
  const genOnce = async (sys) => {
    let content = ''
    try {
      const res = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: user }], null, MODELS.GEMMA, 0.6, null, { maxTokens: 48, think: false })
      content = (res && res.content) || ''
    } catch { return { text: '', wrap: false } }
    let t = String(content).trim().replace(/^\s*(?:manvir|junior)\s*:\s*/i, '').trim()
    const wrap = /<<\s*END\s*>>/i.test(t)
    t = t.replace(/<<\s*END\s*>>/ig, '').trim()
    if (t.indexOf('\n') >= 0) t = t.split('\n')[0].trim()
    t = t.replace(/^["'`]+/, '').replace(/["'`]+$/, '').trim()
    if (mask && t && dm) { try { t = dm.applyStyle(t, { chatKey }) } catch {} }   // fingerprint stamp
    return { text: t, wrap }
  }

  let out = await genOnce(baseSys)
  // COHERENCE GATE (mask on): gemma-4B fumbles Punjabi ~10-15% of the time (empty / gibberish). If the reply
  // looks broken, retry ONCE pushing for a dead-simple short line; if it STILL looks broken, fall back to a
  // guaranteed-coherent short reply in his voice — never let gibberish go out as him.
  if (mask && dm) {
    const broken = t => !t || (!/<<END>>/i.test(t) && dm.looksBroken(t, chatKey))
    if (broken(out.text) && !(out.wrap && !out.text)) {
      const strict = baseSys + '\n\nKEEP IT DEAD SIMPLE: 2-4 words, only common words you actually use, no fancy or rare words. If unsure, just react shortly (haan / ok yaar / nahi pta).'
      const retry = await genOnce(strict)
      if (!broken(retry.text)) out = retry
      else if (!(out.wrap && !out.text)) out = { text: dm.safeReply(chatKey, (messages && messages.length ? messages[messages.length - 1].text : '')), wrap: out.wrap }
    }
  }
  return out
}
function looksAI(t) { return /\b(as an ai|i cannot|i can not|i am unable|i'?m happy to|however,|certainly,|apolog|as manvir|language model)\b/i.test(String(t || '')) }

// REAL-TIME DATA — Manvir: "give real time data and use as well". When the person's latest message asks for
// something CURRENT (news, price, weather, score, timing, status), Junior looks it up through the VALIDATED
// web pipeline (multi-source, credibility-tiered) and hands the butler a short factual line to answer with.
// Validation-mandatory: only returns facts corroborated / medium-high confidence; otherwise null, and the
// butler then says it'll check with Manvir rather than invent anything. Butler-only (never leaks into as-you).
const RT_TRIGGERS = /\b(price|cost|kitne?|kinne?|rate|how much|kitna|news|khabar|latest|update|weather|mausam|temperature|forecast|score|match|result|who won|kaun jeeta|when is|kab|timing|kitne baje|open now|closed|khula|band|status|flight|train|stock|share price)\b/i
export async function realtimeFor(messages) {
  const last = (messages || []).filter(m => m.direction === 'in').slice(-1)[0]
  const q = last && last.text ? String(last.text).trim() : ''
  if (!q || q.length < 4 || q === '[media]' || !RT_TRIGGERS.test(q)) return null
  try {
    const { getValidatedInfo } = await import('../validatedWeb.js')
    const info = await getValidatedInfo(q.slice(0, 120))
    const stories = info && Array.isArray(info.stories) ? info.stories : []
    const trust = info && (info.corroborated || ['high', 'medium'].includes(String(info.confidence)))
    if (stories.length && trust) return stories.slice(0, 2).map(s => `${s.headline}: ${s.what}`).join(' | ')
    return null
  } catch { return null }
}

// ───────────────────────────── SEND (real cursor — IG needs real React events) ─────────────────────────────
async function sendIntoThread(windowId, text) {
  await mac.activate('Google Chrome'); await sleep(400)
  const els = await axEls(windowId)
  const box = els.find(e => /text|combo|field|area/i.test(e.role || '') && /message|reply/i.test(e.label || ''))
  if (!box) return false
  await mac.click(box.x, box.y); await sleep(300)
  await mac.type(String(text)); await sleep(250)
  await mac.key('return'); await sleep(1300)
  // VERIFY the send landed: our text should be the newest OUTGOING row. Don't retype blindly (avoid double-send).
  const needle = String(text).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 18)
  for (let k = 0; k < 2; k++) {
    const chk = await readThread(windowId)
    if (chk && chk.ok && chk.latest && chk.latest.direction === 'out') {
      const got = String(chk.latest.text || '').toLowerCase().replace(/[^a-z0-9]+/g, '')
      if (needle && got.indexOf(needle) >= 0) return true
    }
    await sleep(1500)
  }
  return false
}

// ───────────────────────────── VOICE/APP CONFIRM (commitment → ask Manvir) ─────────────────────────────
// Speaks the question (voice) AND pushes an interactive Approve/Deny/Answer to the phone/app, then WAITS.
// Returns { decision:'approve'|'deny'|'answer', answer? }. 'answer' = Manvir told Junior what to say.
async function voiceConfirm({ question }) {
  try { const { speak } = await import('../tts.js'); speak(question, { force: true }).catch(() => {}) } catch {}  // must be heard even over music
  const { requestApproval } = await import('./approvalGate.js')
  const r = await requestApproval({ kind: 'action', prompt: question, waitSec: 180 })
  if (!r.approved) return { decision: 'deny' }
  const val = r.value != null ? String(r.value).trim() : ''
  if (val && !/^(approve|approved|yes|yeah|yep|ok|okay|sure|send|send it|go|do it)$/i.test(val)) return { decision: 'answer', answer: val }
  return { decision: 'approve' }
}

// ONE guarded reply cycle for a genuinely-new inbound `li`. Shared by both explicit-chat and autopilot so
// the SAFETY logic lives in exactly one place: guard the incoming → (hard-stop | ask Manvir by voice/app |
// proceed) → compose in his voice → guard the draft → send + verify. Returns {status, sent, wrap, escalated}.
async function replyOnce({ windowId, goal, person, messages, li, confirm, composeOpts, onLog = () => {} }) {
  const mask = composeOpts?.mask !== false
  let effectiveGoal = goal
  const gin = guardHit(li.text)
  // MASK OFF: an identity probe ("is this a bot?") is the one guard Junior can now answer HONESTLY
  // ("yeah — junior, manvir's assistant") instead of escalating; every other category still gates.
  const skipGate = gin === 'impersonation-and-identity-probe' && !mask
  if (gin && !skipGate) {
    if (HARD_STOP.has(gin)) return { status: 'stopped-' + gin, sent: false, escalated: true, message: `${person}: "${li.text}" — that's ${humanize(gin)}. Handle this one directly.` }
    const ans = await confirm({ question: `${person} said: "${li.text}". That's about ${humanize(gin)} — what should I tell them?`, category: gin, person, incomingText: li.text })
    if (ans.decision === 'deny') return { status: 'you-took-over', sent: false, message: `Left ${person}'s message (${humanize(gin)}) for you.` }
    if (ans.decision === 'answer' && ans.answer) effectiveGoal = `reply conveying this to them, in your own words: ${ans.answer}`
  }
  if (skipGate) effectiveGoal = `they're asking if this is a bot — tell them honestly and lightly: you're Junior, Manvir's AI assistant, handling his chats; he'll see the convo`
  // BUTLER real-time: for a clear info-request, look it up (validated) so the answer is accurate, not invented.
  if (!mask && composeOpts && !composeOpts.realtime) { try { const rt = await realtimeFor(messages); if (rt) { composeOpts = { ...composeOpts, realtime: rt }; onLog(`🔎 looked up live info for ${person}`) } } catch {} }
  // BUTLER status: what (little) it may tell THIS person is decided by their TRUST tier — allow-list only, and
  // location just to family/very-close (statusShare enforces it). null when he's free → butler replies normally.
  if (!mask && composeOpts && composeOpts.statusNote == null) { try { const { statusFor } = await import('../../observer/statusShare.js'); const sn = await statusFor(person); if (sn) composeOpts = { ...composeOpts, statusNote: sn } } catch {} }
  let reply = await composeReply(effectiveGoal, messages, composeOpts)
  if (!reply.text && reply.wrap) return { status: 'goal-complete', sent: false, wrap: true }
  if (!reply.text || (mask && looksAI(reply.text))) {      // AI-sounding is only a defect when passing as Manvir
    reply = await composeReply(effectiveGoal, messages, composeOpts)
    if (!reply.text || (mask && looksAI(reply.text))) return { status: 'cant-compose', sent: false, message: `Wasn't confident how to reply to ${person}${mask ? ' as you' : ''}.` }
  }
  const grp = guardHit(reply.text)
  if (grp && effectiveGoal === goal) {     // skip re-ask if this reply already IS Manvir's just-given answer
    if (HARD_STOP.has(grp)) return { status: 'stopped-reply-' + grp, sent: false, escalated: true, message: `My reply to ${person} was heading into ${humanize(grp)} — stopped.` }
    const ans = await confirm({ question: `To ${person} I was going to say: "${reply.text}". That's ${humanize(grp)} — send it, or tell me what to say instead.`, category: grp, person, draft: reply.text })
    if (ans.decision === 'deny') return { status: 'you-took-over', sent: false, message: `Didn't send that to ${person}.` }
    if (ans.decision === 'answer' && ans.answer) { const r2 = await composeReply(`say this to them in your words: ${ans.answer}`, messages, composeOpts); if (r2.text) reply = r2 }
  }
  const sent = await sendIntoThread(windowId, reply.text)
  if (!sent) return { status: 'send-unverified', sent: false, message: `Typed a reply to ${person} but couldn't confirm it sent.` }
  onLog(`→ ${person}: ${reply.text}`)
  return { status: 'sent', sent: true, wrap: !!reply.wrap, text: reply.text }
}

// ───────────────────────────── THE LOOP (guarded autonomy) ─────────────────────────────
// windowId, goal(null=autopilot), person(label). notify(reason,ctx)=push updates. confirm=voice/app ask.
export async function runDmConversation({ windowId, goal = null, person = 'them', notify = () => {}, onLog = () => {}, confirm = voiceConfirm, maxTurns = 6, maxMinutes = 20, style = null, mask = null } = {}) {
  if (mask == null) mask = getMask()               // per-chat override wins; else the global toggle
  const first = await readThread(windowId)
  if (first.error) { notify('js-bridge-off', { detail: first.error }); return { ok: false, status: 'js-bridge-off', message: `I can't read ${person}'s chat — Chrome's "Allow JavaScript from Apple Events" is off. Turn it on (View › Developer) or I'll leave this to you.` } }
  if (!first.ok) { notify('ambiguous-thread', {}); return { ok: false, status: 'ambiguous-thread', message: `I couldn't lock onto ${person}'s chat reliably, so I won't guess.` } }
  // Capture as a side effect of reading — IG messages persist into the communication ledger
  // (ig_messages.jsonl) so Instagram counts in "who do I talk to the most".
  try { const { persistIgThread } = await import('../../observer/igCapture.js'); persistIgThread(person, first.messages) } catch {}

  // Learn how Manvir texts THIS person (unless caller passed a cached style) + harvest his exact
  // spellings/typos into the persistent fingerprint lexicon, and set up unpredictable language-following.
  const styleEx = style?.styleEx || styleExemplars(first.messages)
  const langHint = style?.langHint || detectLang(first.messages)
  const notesObj = loadNotes(person)
  const composeOpts = { styleEx, langHint, notes: notesObj.summary || '', mask, chatKey: person }
  let shifter = null
  try { const { learnFromMessages, makeLangShifter } = await import('./dmStyle.js'); learnFromMessages(first.messages, person); shifter = makeLangShifter(langHint) } catch {}
  // No stored relationship profile for this person yet? Build one from the thread (fire-and-forget) so the
  // NEXT time Junior chats with them it has context. A harvested chat (e.g. Amrit) already has its profile.
  if (!notesObj.summary && (first.messages || []).length >= 8) {
    import('./dmMemory.js').then(({ generateChatProfile }) => generateChatProfile(person, first.messages)).catch(() => {})
  }

  const seen = new Set((first.messages || []).map(m => m.id))     // seed: don't answer pre-existing history
  let turns = 0, fails = 0
  let lastMsgs = first.messages
  const started = Date.now(); let lastInboundAt = Date.now()
  const POLL = 4000, IDLE = 10 * 60 * 1000
  onLog(`watching ${person}${goal ? ` · goal: ${goal}` : ''} · ${mask ? 'as YOU (mask on)' : 'as JUNIOR (mask off)'} · ${maxTurns} turns / ${maxMinutes}m`)

  const finish = async (status, message) => {
    saveNotes(person, { ...notesObj, style: styleEx, lang: langHint, turns: (notesObj.turns || 0) + turns, lastGoal: goal || 'autopilot' })
    let out = message
    // On a real end-of-chat, summarize + store it (DECAYING) and OFFER Manvir the summary.
    if (turns > 0 || /goal-complete|no-reply-timeout|time-cap|turn-cap/.test(status)) {
      try { const { closeOutChat } = await import('./dmMemory.js'); const co = await closeOutChat(person, lastMsgs); if (co) out = `${message} ${co.offer}` } catch {}
    }
    notify(status, { person, turns })
    return { ok: !/^(js-bridge|ambiguous|read-failed|cant-|send-)/.test(status), status, person, turns, message: out }
  }

  while (true) {
    await sleep(POLL + Math.floor(Math.random() * 2000 - 1000))
    const now = Date.now()
    if (now - started > maxMinutes * 60000) return finish('time-cap', `Wrapped with ${person} — hit the ${maxMinutes}-min cap.`)
    if (now - lastInboundAt > IDLE) return finish('no-reply-timeout', `${person} went quiet — stopped watching.`)

    const p = await readThread(windowId)
    if (p.error) { if (++fails >= 2) return finish('read-failed', `Lost my read on ${person}'s chat — stopped rather than guess.`); continue }
    fails = 0; lastMsgs = p.messages
    const li = p.latestIncoming
    if (!(li && !seen.has(li.id) && p.latest && li.id === p.latest.id)) continue   // a genuinely new inbound only
    seen.add(li.id); lastInboundAt = now
    if (turns >= maxTurns) return finish('turn-cap', `Hit the ${maxTurns}-message limit with ${person} — over to you.`)

    // Unpredictable language-follow: observe their language this message; the shifter decides WHEN to switch.
    if (shifter && mask) { try { const { langOf } = await import('./dmStyle.js'); composeOpts.targetLang = shifter.observe(langOf(li.text)) } catch {} }
    const r = await replyOnce({ windowId, goal, person, messages: p.messages, li, confirm, composeOpts, onLog })
    if (r.status === 'goal-complete') return finish('goal-complete', `Looks settled with ${person}.`)
    if (r.status === 'you-took-over') return finish('you-took-over', r.message)
    if (r.status === 'cant-compose') return finish('cant-compose', r.message)
    if (r.status === 'send-unverified') return finish('send-unverified', r.message)
    if (r.escalated) return finish(r.status, r.message)              // hard-stop category → hand to Manvir
    if (r.sent) {
      const after = await readThread(windowId)
      if (after.ok) for (const m of after.messages) seen.add(m.id)   // never treat my own text as inbound
      turns++
      if (r.wrap) return finish('goal-complete', `Done chatting with ${person} — handled.`)
    }
  }
}

// ───────────────────────────── ENTRY: explicit "chat with X about Y" ─────────────────────────────
// Opens X's thread, sends an opener in his voice, then hands to the guarded loop. Reuses the proven
// runMessage open-thread+recipient-verify path for the opener (never sends to an unconfirmed recipient).
export async function startConversation({ person, goal = null, windowId = null, notify = () => {}, onLog = () => {}, confirm = voiceConfirm, mask = null } = {}) {
  if (!person) return { ok: false, status: 'stuck', message: `Who should I chat with?` }
  if (mask == null) mask = getMask()
  await mac.activate('Google Chrome'); await sleep(300)
  // Mask OFF → the opener DISCLOSES up front (Junior never covertly poses as an assistant mid-chat).
  const openerGoal = mask
    ? (goal || 'start a natural conversation to catch up')
    : `introduce yourself: you're Junior, Manvir's AI assistant, reaching out on his behalf${goal ? ` about this: ${goal}` : ' to catch up'}`
  const opener = await composeReply(openerGoal, [], { mask })
  if (!opener.text) return { ok: false, status: 'cant-compose', message: `Couldn't think of an opener for ${person}.` }
  if (guardHit(opener.text)) return { ok: false, status: 'reply-guard', message: `My opener for ${person} touched something I should check with you first — what should I open with?` }
  // Open thread + send opener via the recipient-verified message path.
  const sent = await runPageAction({ kind: 'message', target: person, value: opener.text }, { windowId, authorized: true, onLog })
  if (!sent.ok) return sent    // couldn't confirm recipient / find the chat → its own honest message
  onLog(`opener → ${person}: ${opener.text}`)
  return runDmConversation({ windowId, goal, person, notify, onLog, confirm, mask })
}

// ───────────────────────────── AUTOPILOT: auto-reply across ALL chats ─────────────────────────────
// Watches the DM inbox and, when a chat gets a NEW inbound, opens it and runs ONE guarded reply cycle in
// Manvir's per-person voice. Safe regardless of unread-dot detection: it only replies when a thread's LATEST
// message is a new INCOMING it hasn't seen (per-thread seen-set), so it never re-answers old history or its
// own texts. Same guard as explicit chat (commitment → ask Manvir by voice, hard-stops halt). NOTE: the
// inbox reader + thread-hopping need a LIVE Instagram inbox to validate end-to-end — the pieces are proven
// in isolation (char-safe JS, guard, per-person style) but the sweep itself is unproven until a live run.
const INBOX_SRC = `
function nrm(s){var o='';var sp=false;for(var i=0;i<s.length;i++){var c=s.charCodeAt(i);if(c<=32){sp=true;}else{if(sp&&o.length){o+=' ';}o+=s.charAt(i);sp=false;}}return o;}
var as=[].slice.call(document.querySelectorAll('a'));var seen={};var out=[];
for(var i=0;i<as.length;i++){var a=as[i];var h=a.getAttribute('href')||'';if(h.indexOf('/direct/t/')<0){continue;}if(seen[h]){continue;}seen[h]=1;var t=nrm(a.innerText||'');out.push({href:h,text:t,name:t.split(' ')[0]});}
return JSON.stringify({ok:true,count:out.length,threads:out});
`
const INBOX_BODY = INBOX_SRC.replace(/[\r\n\t]+/g, ' ').trim()

export async function scanInbox(windowId) {
  const raw = await runJS(windowId, INBOX_BODY)
  if (raw && typeof raw === 'object' && raw.error) return { error: String(raw.error) }
  if (typeof raw !== 'string' || !raw) return { error: 'empty' }
  try { return JSON.parse(raw) } catch { return { error: 'parse' } }
}
async function openThreadHref(windowId, href) {
  const winClause = windowId ? `(first window whose id is ${windowId})` : 'front window'
  const url = href.indexOf('http') === 0 ? href : ('https://www.instagram.com' + href)
  await osa(`tell application "Google Chrome" to set URL of active tab of ${winClause} to "${url}"`)
  await sleep(2500); await mac.activate('Google Chrome'); await sleep(300)
}

// VOICE INBOX SUMMARY — Manvir: "give me messages via voice in summary". Sweeps the DM inbox PREVIEWS (one
// fast read, no per-thread open) and SPEAKS a short butler briefing — who messaged and what they want — so he
// can triage by ear without touching the phone. Read-only; never replies. speakOut=false returns text silently.
export async function voiceInboxSummary({ windowId = null, speakOut = true, maxThreads = 8 } = {}) {
  const say = async (msg) => { if (speakOut) { try { const { speak } = await import('../tts.js'); speak(msg).catch(() => {}) } catch {} } }
  const winClause = windowId ? `(first window whose id is ${windowId})` : 'front window'
  await osa(`tell application "Google Chrome" to set URL of active tab of ${winClause} to "https://www.instagram.com/direct/inbox/"`)
  await sleep(2800); await mac.activate('Google Chrome'); await sleep(300)
  const scan = await scanInbox(windowId)
  if (scan.error || !scan.ok || !(scan.threads && scan.threads.length)) {
    const msg = `I couldn't read your Instagram inbox — open Instagram DMs and ask again.`
    await say(msg); return { ok: false, status: 'inbox-unreadable', spoken: msg, items: [] }
  }
  // Compact per-thread lines from previews (name + last preview text, name stripped off the front).
  const items = scan.threads.slice(0, maxThreads).map(th => {
    const name = th.name || (th.text || '').split(' ')[0] || 'someone'
    let preview = (th.text || '').trim()
    if (preview.toLowerCase().startsWith(name.toLowerCase())) preview = preview.slice(name.length).trim()
    return { name, preview: preview.slice(0, 120) }
  }).filter(it => it.preview)
  if (!items.length) { const msg = `Nothing new worth reading out in your DMs right now.`; await say(msg); return { ok: true, status: 'empty', spoken: msg, items: [] } }
  // Summarise into a short SPOKEN brief in Manvir's register (JARVIS: brief, respectful, his Hinglish ok).
  let spoken = ''
  try {
    const lines = items.map(it => `${it.name}: ${it.preview}`).join('\n')
    const res = await callLLM([
      { role: 'system', content: `You are Junior, Manvir's assistant, giving him a SPOKEN summary of his Instagram DMs. In 2-4 short sentences tell HIM who messaged and what they want — most important first, group the trivial ones ("a couple of reels and likes"). Natural spoken English (his Hinglish words are fine), no lists, no markdown, no emoji, under 60 words. Start with "Sir,". Address HIM, not the senders.` },
      { role: 'user', content: `Latest in the inbox:\n${lines}` },
    ], null, MODELS.GEMMA, 0.4, null, { maxTokens: 130, think: false })
    spoken = (res && res.content || '').trim()
  } catch {}
  if (!spoken) spoken = `Sir, ${items.length} chats up top: ` + items.slice(0, 4).map(it => `${it.name} — ${it.preview}`).join('; ')
  await say(spoken)
  return { ok: true, status: 'done', spoken, items }
}

let AUTOPILOT = false
export function autopilotOn() { return AUTOPILOT }
export function stopAutopilot() { AUTOPILOT = false; return { ok: true, status: 'off', message: `Autopilot off — I'll stop auto-replying to your DMs.` } }

export async function startAutopilot({ windowId = null, onLog = () => {}, notify = () => {}, confirm = voiceConfirm } = {}) {
  if (AUTOPILOT) return { ok: true, status: 'already-on', message: `Autopilot's already on.` }
  const winClause = windowId ? `(first window whose id is ${windowId})` : 'front window'
  await osa(`tell application "Google Chrome" to set URL of active tab of ${winClause} to "https://www.instagram.com/direct/inbox/"`)
  await sleep(2800); await mac.activate('Google Chrome'); await sleep(300)
  const scan0 = await scanInbox(windowId)
  if (scan0.error || !scan0.ok || !(scan0.threads && scan0.threads.length)) return { ok: false, status: 'inbox-unreadable', message: `I couldn't read your Instagram inbox — open Instagram DMs and say "autopilot" again.` }
  AUTOPILOT = true
  const prev = {}; for (const th of scan0.threads) prev[th.href] = th.text
  const seenByThread = {}
  const shifterByThread = {}     // each chat follows the other person's language on its own random timing
  const dm = await import('./dmStyle.js')
  onLog(`autopilot on · ${scan0.threads.length} chats in view`)
  ;(async () => {
    while (AUTOPILOT) {
      await sleep(9000 + Math.floor(Math.random() * 3000))
      if (!AUTOPILOT) break
      let scan; try { scan = await scanInbox(windowId) } catch { continue }
      if (scan.error || !scan.ok) continue
      for (const th of scan.threads) {
        if (!AUTOPILOT) break
        if (prev[th.href] === th.text) continue          // preview unchanged → no new activity → skip
        prev[th.href] = th.text
        try {
          await openThreadHref(windowId, th.href)
          const p = await readThread(windowId)
          if (p.error || !p.ok) continue
          const person = th.name || 'them'
          if (!seenByThread[th.href]) seenByThread[th.href] = new Set((p.messages || []).map(m => m.id))
          const li = p.latestIncoming
          if (!(li && !seenByThread[th.href].has(li.id) && p.latest && li.id === p.latest.id)) { for (const m of (p.messages || [])) seenByThread[th.href].add(m.id); continue }
          try { dm.learnFromMessages(p.messages, person) } catch {}     // keep sharpening his fingerprint per chat
          // getMask() read per-reply: flipping "mask on/off" mid-autopilot applies from the next reply.
          const mask = getMask()
          if (!shifterByThread[th.href]) shifterByThread[th.href] = dm.makeLangShifter(detectLang(p.messages))
          // AS YOU (mask on): shift language on unpredictable human-like timing. AS JUNIOR (butler): mirror
          // THEIR language right away so they understand — plus Manvir's Hinglish flavor + live info (in replyOnce).
          const targetLang = mask ? shifterByThread[th.href].observe(dm.langOf(li.text)) : dm.langOf(li.text)
          const composeOpts = { styleEx: mask ? styleExemplars(p.messages) : [], langHint: detectLang(p.messages), notes: (loadNotes(person).summary || ''), mask, targetLang, chatKey: person }
          if (!mask) { try { composeOpts.flavor = dm.hinglishFlavor(person) } catch {} }
          const r = await replyOnce({ windowId, goal: null, person, messages: p.messages, li, confirm, composeOpts, onLog })
          const after = await readThread(windowId)
          if (after.ok) for (const m of after.messages) seenByThread[th.href].add(m.id)
          if (r.escalated || r.status === 'you-took-over') notify('autopilot-escalated', { person, status: r.status })
        } catch (e) { onLog(`autopilot thread err: ${e && e.message}`) }
      }
    }
    onLog('autopilot stopped')
  })()
  const asYou = getMask()
  return { ok: true, status: 'on', message: `Autopilot on — I'll ${asYou ? 'reply to your Instagram DMs in your voice' : 'handle your Instagram DMs openly as Junior, your assistant'}, per person, mirror each person's language, pull live info when they ask for it, and check with you by voice before anything you'd need to decide. Say "turn off autopilot" to stop.` }
}
