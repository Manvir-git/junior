// DM STYLE FINGERPRINT — make Junior indistinguishable from Manvir (his ask: "exact same punjabi words,
// same spellings, my typos, everything — read my chats, learn the words, replace them; no delay; and shift
// language unpredictably so no one can tell it's a bot"). The 4B model won't reliably reproduce a person's
// exact romanized spellings/typos on its own, so we do it deterministically:
//
//   1. LEARN — harvest Manvir's real SENT messages (continuously, from every thread Junior reads) into a
//      persistent lexicon: his exact word spellings + frequency, and his signature (lowercase? periods?
//      emoji rate? message length?).
//   2. STAMP — a FAST post-pass on gemma's reply (no extra model call → zero latency): swap any word gemma
//      spelled the "textbook" way for MANVIR'S spelling of the same word, then enforce his signature
//      (lowercase, punctuation, emoji rate). HIGH-PRECISION: only swaps when his spelling for that word is
//      unambiguous in his own corpus — a wrong swap is the one thing that WOULD out a bot, so we never guess.
//   3. SHIFT — when the other person changes language, Junior follows, but after an UNPREDICTABLE lag
//      (sometimes at once, sometimes 1-2 or 3-4 of their messages later) so the switch has no bot-like tell.

import fs from 'fs'
import { join } from 'path'
import { homedir } from 'os'

// PER-CHAT + global lexicons. global = his overall vocabulary (every chat, every source — iMessage/
// WhatsApp/IG). per-chat = how he spells WITH this specific person ("dont" in general, "donut" with Amrit).
// Nothing hardcoded: the ONLY source of truth is his own messages; the swap protects English purely by "it's
// a word he actually uses a lot", learned, never a baked list.
const DIR = join(homedir(), '.junior', 'dm_style')
const CHATDIR = join(DIR, 'chat')
const GLOBAL = join(DIR, 'global.json')
const chatFile = (key) => join(CHATDIR, String(key || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48) + '.json')
const emptyLex = () => ({ words: {}, sig: { lc: 0, lcN: 0, period: 0, msgs: 0, emoji: 0, wordSum: 0 }, updated: 0 })
function loadFile(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return emptyLex() } }
function saveFile(f, o) { try { fs.mkdirSync(CHATDIR, { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)) } catch {} }

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE0F}\u{1F000}-\u{1F02F}]/gu

// Language of a SINGLE message (for the shifter — what language did they just write in?). Coarse but enough
// to drive following: Gurmukhi / Devanagari script, romanized Hinglish/Punjabi cues, else English.
export function langOf(text) {
  const t = String(text || '')
  if (/[਀-੿]/.test(t)) return 'Punjabi (Gurmukhi)'
  if (/[ऀ-ॿ]/.test(t)) return 'Hindi (Devanagari)'
  if (/\b(haan|nahi|nai|yaar|acha|theek|thik|bhai|bhra|veere|kya|hai|haina|chal|kar|krda|krna|matlab|scene|vi|tenu|tuhanu|mainu|kithe|ki haal|oye|abe|bc)\b/i.test(t.toLowerCase())) return 'Hinglish (romanized Hindi/Punjabi + English)'
  return 'English'
}
const tokenize = (s) => String(s || '').trim().split(/\s+/).filter(Boolean)
// A word's romanized-consonant skeleton: collapses the spelling variants of the SAME word (karda/krda,
// nahi/nai/nahii, kithe/kithhe) onto one key, so we can map gemma's spelling → Manvir's. Aggressive by
// design; ambiguity (two different words colliding) is handled downstream by a dominance gate, not here.
export function skel(w) {
  let s = String(w).toLowerCase().replace(/[^a-z]/g, '')
  if (!s) return ''
  s = s.replace(/(.)\1+/g, '$1')                                  // collapse doubles: yaaar→yar, hii→hi
  s = s.replace(/aa/g, 'a').replace(/ee/g, 'i').replace(/oo/g, 'u')
  s = s.replace(/ph/g, 'f').replace(/w/g, 'v').replace(/ck/g, 'k')
  s = s.replace(/h/g, '')                                         // weak-h (nahi/nai)
  const first = s[0]
  const rest = s.slice(1).replace(/[aeiou]/g, '')                 // vowel-strip the tail, keep first letter
  return first + rest
}
const coreOf = (tok) => { const m = String(tok).match(/^([^a-zA-Z]*)([a-zA-Z].*?[a-zA-Z]|[a-zA-Z])([^a-zA-Z]*)$/); return m ? { pre: m[1], core: m[2], post: m[3] } : { pre: '', core: '', post: String(tok) } }

// ── LEARN: fold his real SENT messages into the lexicon (global + per-chat). Recency-aware: existing counts
// decay slightly each learn so his CURRENT style wins over time (if he changes, Junior follows).
// FN = the CANDIDATE closed-class words we MEASURE (articles/copulas/auxiliaries/light preps). This is a
// linguistic probe list, NOT his vocabulary — the DECISION to strip any of them is 100% learned from HIS
// native-register rate (rate≈0 → he never uses it in Hinglish → strip; if he does use it, it's kept). So
// nothing about his style is hardcoded.
const FN = ['the', 'a', 'an', 'is', 'am', 'are', 'was', 'were', 'of', 'to', 'in', 'on', 'at', 'for', 'do', 'does', 'did', 'have', 'has', 'had', 'be', 'been']
const FNSET = new Set(FN)
function learnInto(file, texts) {
  const lex = loadFile(file)
  lex.fn = lex.fn || { nativeTotal: 0, w: {} }             // register-gated function-word profile
  lex.nat = lex.nat || {}                                  // how NATIVE each word is (Punjabi vs English)
  lex.opens = lex.opens || {}                              // how he STARTS messages (first word)
  lex.closes = lex.closes || {}                            // how he ENDS messages (last word)
  for (const w in lex.words) lex.words[w] *= 0.999         // gentle recency decay
  for (const w in lex.nat) lex.nat[w] *= 0.999
  for (const raw of texts) {
    const words = tokenize(raw)
    if (!words.length) continue
    const native = langOf(raw) !== 'English'               // is THIS message in his Hinglish/Punjabi register?
    lex.sig.msgs++; lex.sig.wordSum += words.length
    const letters = String(raw).replace(/[^a-zA-Z]/g, '')
    if (letters) { lex.sig.lcN++; if (letters === letters.toLowerCase()) lex.sig.lc++ }
    if (/[.!?]\s*$/.test(String(raw).trim())) lex.sig.period++
    lex.sig.emoji += (String(raw).match(EMOJI_RE) || []).length
    if (native) {
      lex.fn.nativeTotal++
      const padded = ' ' + String(raw).toLowerCase().replace(/[^a-z]/g, ' ').replace(/\s+/g, ' ').trim() + ' '
      for (const fw of FN) if (padded.includes(' ' + fw + ' ')) lex.fn.w[fw] = (lex.fn.w[fw] || 0) + 1
    }
    const cores = words.map(w => coreOf(w).core.toLowerCase()).filter(Boolean)
    if (cores.length) { lex.opens[cores[0]] = (lex.opens[cores[0]] || 0) + 1; lex.closes[cores[cores.length - 1]] = (lex.closes[cores[cores.length - 1]] || 0) + 1 }
    for (const w of words) {
      const { core } = coreOf(w)
      if (!core || core.length < 2 || !/[a-z]/i.test(core)) continue
      const lc = core.toLowerCase()
      lex.words[lc] = (lex.words[lc] || 0) + 1
      if (native) lex.nat[lc] = (lex.nat[lc] || 0) + 1     // this word appeared in a native-register message
    }
  }
  lex.updated = Date.now()
  saveFile(file, lex)
}
// A general English dictionary (~250 most-common English + texting words). NOT his style — his style is
// learned entirely from his messages. This is a universal linguistic tool so Junior knows what counts as an
// English word, the one thing it can't derive from his data alone (to tell "the/darts" apart from "pta").
const ENGLISH_COMMON = new Set(('the be to of and a in that have i it for not on with he as you do at this but his by from they we say her she or an will my one all would there their what so up out if about who get which go me when make can like time no just him know take people into year your good some could them see other than then now look only come its over think also back after use two how our work first well way even new want because any these give day most us is am are was were has had did does can will would should could may might must im ive dont cant wont ill id u ur ya lol haha yeah yea nah ok okay hey hi bro man cool nice thanks fun game games play played playing win won lose got get go going come came home today tomorrow tonight yes love loved miss night morning golf darts').split(/\s+/))

// A base dictionary of common romanized Punjabi/Hindi words — a LINGUISTIC resource (like ENGLISH_COMMON),
// NOT his style. Needed because his iMessage corpus is ~96% English, so his Hinglish vocab is too sparse to
// tell a real Punjabi word from gemma-invented gibberish. His spellings/structure/preferences stay learned;
// this just answers "is this a real word in the language" so the coherence gate doesn't flag "yaar" as fake.
const COMMON_HINGLISH = new Set(('haan han nahi nai ni na hai ae aa aaja aana aunga aaunga agya aagya reha raha rha rhi hoya hogya hoja ho gya gaya kar karda karna karla kita karta karke keeta kro karo chal chalda chalo chalein challei milde milna mil milange milega yaar yar bhai bhra bhrra veere veer oye acha accha achha theek thik thoda thodi bas bs kuch kithe kithhe kdo kado kab kya ki kyu kyun kaisa kidan scene matlab sahi mast badhiya vadiya pta pata dena de le leke ghar college roti kha khana garmi time plan movie party gym chill coding kaam paisa paise dost chahida chahiye sakda sakde sakde hega hegi wala wali vich vi te ton nu da di lagda lagi dekh dekho sun suno bol bolo tu tera teri mera meri mainu tenu tuhanu twada saada assi tusi ohna ohde jinna kinna hor fer fir phir taan ta tan abhi hun ajj aj kal parso subah shaam raat din yaad karke bhej bhejta bhejda de sakde free busy tired thak thakya soja sutta uth jaag pi peeta lag laga gaya sohna changa maza majja funny hass rona thak tension fikar chinta pyar ishq dil jaan zindagi mauj masti scene banda kudi munda paaji ji sahab').split(/\s+/))

// His NATIVE (Punjabi/Hinglish) words = words HE uses (in his learned vocab, ≥3×) that are NOT English and
// not function words. "pta/karda/yaar/hun/kaam" qualify; "assignment/darts/the" don't. Powers the neighbor
// rule that strips an English article only when it's next to one of these.
export function nativeWords() {
  const lex = loadFile(GLOBAL)
  const set = new Set()
  for (const w in (lex.words || {})) { if ((lex.words[w] || 0) >= 3 && w.length >= 2 && !ENGLISH_COMMON.has(w) && !FNSET.has(w)) set.add(w) }
  return set
}
// His signature native words for THIS chat (romanized Punjabi/Hindi in HIS spellings) as a compact "flavor"
// string. The BUTLER (mask off) borrows this so its Hinglish reads like Manvir's own circle — his spellings,
// his particles — WITHOUT impersonating him (the content is openly Junior's). Chat-specific, global fallback.
export function hinglishFlavor(chatKey = null, max = 14) {
  const nat = nativeWords()
  let words = []
  try { const v = hisVocab(chatKey); words = Object.entries(v).filter(([w]) => nat.has(w)).sort((a, b) => b[1] - a[1]).map(([w]) => w) } catch {}
  const pool = words.length >= 6 ? words : [...new Set([...words, ...nat])]
  return pool.slice(0, max).join(', ')
}
export function articleDeleteList() {
  const fn = loadFile(GLOBAL).fn
  if (!fn || fn.nativeTotal < 40) return new Set()
  const del = new Set()
  for (const fw of FN) if (((fn.w[fw] || 0) / fn.nativeTotal) < 0.002) del.add(fw)
  return del
}
// His top openers / closers — PER CHAT (how he starts/ends WITH THIS person specifically), global merged in
// so a sparse chat still has something. Manvir: "that depends who I'm talking to, so it's diff per chat."
export function edgeHabits(chatKey = null) {
  const g = loadFile(GLOBAL), c = chatKey ? loadFile(chatFile(chatKey)) : null
  // Merge by RATE, not raw count — else global's thousands of messages bury a chat's handful. A word that's
  // a big FRACTION of his openers WITH this person surfaces even from little data; global fills the gaps.
  const rate = (o) => { const t = Object.values(o || {}).reduce((a, b) => a + b, 0) || 1; const r = {}; for (const k in o) r[k] = o[k] / t; return r }
  const merge = (gk, ck) => { const gr = rate(gk), cr = rate(ck), m = {}; for (const k of new Set([...Object.keys(gr), ...Object.keys(cr)])) m[k] = (cr[k] || 0) * 3 + (gr[k] || 0); return m }
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([w]) => w)
  return { openers: top(merge(g.opens, c && c.opens)), closers: top(merge(g.closes, c && c.closes)) }
}
// His connectors/particles WITH this person — short native words he leans on (te, ki, na, bs, yaar…). These
// are what replace English "and/so/but" in his code-mix; fed to compose as a named whitelist.
export function connectors(chatKey = null) {
  const v = hisVocab(chatKey), nat = nativeWords()
  return Object.entries(v).filter(([w, n]) => nat.has(w) && w.length <= 4 && n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([w]) => w)
}
// The full per-chat SHAPE — everything compose needs to bend gemma into his structure for THIS person.
export function shapeProfile(chatKey = null) {
  const s = styleSignature(chatKey), e = edgeHabits(chatKey)
  return { avgWords: Math.max(2, Math.round(s.avgWords)), lowercase: s.lowercase, endsPunct: s.periods, emojiRare: s.emojiPerMsg < 0.05, connectors: connectors(chatKey), openers: e.openers, closers: e.closers }
}
// From the IG reader's {text,direction} list — only his outgoing ('out') is learned from.
export function learnFromMessages(messages, chatKey = null) {
  const mine = (messages || []).filter(m => m.direction === 'out' && m.text && m.text !== '[media]').map(m => m.text)
  if (!mine.length) return 0
  learnInto(GLOBAL, mine)
  if (chatKey) learnInto(chatFile(chatKey), mine)
  return mine.length
}
// From plain sent-text lines — for the multi-source harvester (iMessage/WhatsApp give raw strings).
export function learnFromTexts(texts, chatKey = null) {
  const mine = (texts || []).filter(t => t && String(t).trim())
  if (!mine.length) return 0
  learnInto(GLOBAL, mine)
  if (chatKey) learnInto(chatFile(chatKey), mine)
  return mine.length
}

function sigOf(lex) {
  const s = lex.sig
  return {
    msgs: s.msgs,
    lowercase: s.lcN >= 5 ? (s.lc / s.lcN) : 0.9,
    periods: s.msgs >= 5 ? (s.period / s.msgs) : 0.05,
    emojiPerMsg: s.msgs >= 5 ? (s.emoji / s.msgs) : 0.15,
    avgWords: s.msgs >= 5 ? (s.wordSum / s.msgs) : 7,
  }
}
// Signature — his per-chat one once there's enough of it, else his global one.
export function styleSignature(chatKey = null) {
  if (chatKey) { const c = loadFile(chatFile(chatKey)); if (c.sig.msgs >= 20) return sigOf(c) }
  return sigOf(loadFile(GLOBAL))
}

// His vocabulary for a chat = global overlaid with his per-chat spellings (boosted so chat-specific wins).
export function hisVocab(chatKey = null) {
  const g = { ...(loadFile(GLOBAL).words || {}) }
  if (!chatKey) return g
  const c = loadFile(chatFile(chatKey)).words || {}
  for (const [w, n] of Object.entries(c)) g[w] = (g[w] || 0) + n * 4    // per-chat weight
  return g
}
// Raw per-scope vocabs, for the smarter chat-aware swap.
function scopedVocabs(chatKey) {
  return { chat: (chatKey ? loadFile(chatFile(chatKey)).words : {}) || {}, glob: loadFile(GLOBAL).words || {} }
}

// Levenshtein on short strings — cheap.
function lev(a, b) {
  const m = a.length, n = b.length
  if (!m) return n; if (!n) return m
  let prev = new Array(n + 1); for (let j = 0; j <= n; j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    const cur = [i]
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[n]
}
// His spelling for gemma's word `w`. THE CARDINAL RULE (learned the hard way on his real 8k-message corpus,
// where a loose swap mangled "bhai"→"bhi" and "haan"→"haa" — different words, the exact bot tell): if he
// EVER writes this word, KEEP IT. His own vocabulary is the whole protection — English words he uses,
// Punjabi words he uses, and his natural spelling variation (he writes BOTH "nai" and "nahi") all survive
// untouched, with zero hardcoded lists. ONLY a spelling he has never once written gets mapped to his real
// one, and only when a single confident neighbour exists (unique nearest, he uses it ≥2×). Never guesses.
export function hisSpelling(w, { chat = {}, glob = {} } = {}) {
  const wl = String(w).toLowerCase().replace(/[^a-z]/g, '')
  if (wl.length < 2) return null
  if ((chat[wl] || 0) + (glob[wl] || 0) >= 0.5) return null   // he uses this exact word → keep it, always
  const thr = 1                                               // edit-distance 1 ONLY: real misspellings are 1
  const score = (x) => (chat[x] || 0) * 4 + (glob[x] || 0)    // apart (karda↔krda); dist-2 is coincidence, not a fix
  const seen = new Set()
  let best = null, bestScore = 0, tie = false
  for (const src of [chat, glob]) for (const c in src) {
    if (seen.has(c) || c[0] !== wl[0] || Math.abs(c.length - wl.length) > 2 || c === wl) continue
    seen.add(c)
    if (lev(wl, c) > thr) continue
    const sc = score(c)
    if (sc > bestScore) { bestScore = sc; best = c; tie = false }
    else if (sc === bestScore) tie = true
  }
  // Never swap TO an English word — his words are never English, so an English target means we'd be mangling
  // a Punjabi word he simply hasn't texted yet (milde→made). One clear his-spelling, else leave it.
  return (best && !tie && bestScore >= 2 && !ENGLISH_COMMON.has(best)) ? best : null
}

// ── STAMP: rewrite gemma's reply into Manvir's hand — his exact spellings/typos + his signature (lowercase,
// punctuation, emoji rate). Fast pure string ops → no latency. Mask ON only; unmasked = Junior's own voice.
export function applyStyle(text, { chatKey = null, vocabs = null, sig = null, del = null, rand = Math.random } = {}) {
  if (!text) return text
  const v = vocabs || scopedVocabs(chatKey)
  const s = sig || styleSignature(chatKey)
  let out = String(text).trim()
  // S0) SCAFFOLD STRIP — stray symbols, a leaked wrap token, and doubled words gemma sometimes emits.
  out = out.replace(/^\s*(?:reply|message|response|msg)\s*:\s*/i, '').replace(/[|\\`_*<>]+/g, ' ')
  out = out.replace(/\s*<{0,2}\s*end\s*>{0,2}\s*$/i, '')                // leaked wrap token: "chal leke END"
  out = out.replace(/\b(\w+)(\s+\1\b)+/gi, '$1')                        // collapse doubled words: "si si"→"si"
  out = out.replace(/\s{2,}/g, ' ').trim()
  // S1) LEADING-PRONOUN GARBAGE — the "I u im loved" / "Iu kyu" / "Ur ki haal" leak (iMessage filler words
  // bleeding into openers, merged pronoun tokens). Hinglish also drops the subject pronoun. Rule: split a
  // merged leading "Iu"/"Ur", then strip a leading RUN of English pronouns/fillers (i/u/im/ur/my/me/we) — but
  // keep a SINGLE leading pronoun before content ("u free aaj" is fine; "i u im loved" is not).
  {
    const GARB = /^(i|u|im|ur|iu|my|me|we|us|imm)$/i
    let t0 = tokenize(out)
    if (t0.length && /^(iu|ur)$/i.test(t0[0].replace(/[^a-z]/gi, ''))) t0 = t0.slice(1)   // merged garbage token
    let k = 0
    while (k < t0.length && GARB.test(t0[k].replace(/[^a-z]/gi, ''))) k++
    if (k >= 2) t0 = t0.slice(k)                                    // 2+ leading pronouns/fillers = garbage run
    else if (k === 1 && t0.length >= 2) {                           // single leading "i" before Punjabi → drop it
      const nx = t0.slice(1, 4).map(x => x.toLowerCase().replace(/[^a-z]/g, ''))
      if (/^i$/i.test(t0[0]) && nx.some(w => (del || nativeWords()).has(w) || COMMON_HINGLISH.has(w))) t0 = t0.slice(1)
    }
    out = t0.join(' ') || out
  }
  // S2) ARTICLE STRIP via the NEIGHBOR RULE — the "nai pta THE assignment" fix. Drop an English function word
  // (the/a/is/to…) ONLY when it sits next to one of HIS Punjabi words. SELF-GATING: "pta [the] assignment" →
  // dropped (pta is native), "the darts game" → kept (darts is English, not next to a native word). No
  // register guess needed — the native-neighbour test IS the gate. All learned from his data.
  {
    const nat = del || nativeWords()
    if (nat.size) {
      const toks = tokenize(out)
      const core = (t) => String(t).toLowerCase().replace(/[^a-z]/g, '')
      out = toks.filter((t, i) => {
        if (!FNSET.has(core(t))) return true
        const prev = i > 0 ? core(toks[i - 1]) : '', next = i < toks.length - 1 ? core(toks[i + 1]) : ''
        return !(nat.has(prev) || nat.has(next))          // beside a Punjabi word → it's an artifact → drop
      }).join(' ')
    }
  }
  // S4) word-for-word: swap gemma's spelling for HIS spelling of the same word (per-chat aware).
  out = tokenize(out).map(tok => {
    const { pre, core, post } = coreOf(tok)
    if (!core) return tok
    const his = hisSpelling(core, v)
    return his ? pre + his + post : tok
  }).join(' ')
  // S5) CASE — match his MEASURED capitalization DISTRIBUTION, not just the majority. He's ~18% fully
  // lowercase, ~82% capitalized → so lowercase this reply with prob = his lowercase rate, else sentence-case
  // it (+ "i"→"I"). Randomized so the mix matches him (pass `rand` for tests). ≥0.8 lowercase → always lower.
  if (s.lowercase >= 0.8) out = out.toLowerCase()
  else if (rand() < s.lowercase) out = out.toLowerCase()
  else { out = out.replace(/^(\s*)([a-z])/, (m, a, b) => a + b.toUpperCase()); out = out.replace(/\bi\b/g, 'I') }
  // S6) punctuation: if he rarely ends with a period/!, drop a lone trailing one.
  if (s.periods < 0.15) out = out.replace(/\s*[.]+\s*$/, '').trimEnd()
  // S7) EMOJI — the prompt already lands gemma near his rate; only strip when HE almost never uses them.
  if (s.emojiPerMsg < 0.08 && EMOJI_RE.test(out)) out = out.replace(EMOJI_RE, '').replace(/\s{2,}/g, ' ').trim()
  return out.trim()
}

// ── COHERENCE GATE — gemma-4B's Punjabi is unreliable (~10-15% of replies come out malformed/gibberish, the
// one thing a native reader spots instantly). A reply "looks broken" if it's empty, has a 4+ char repeat run
// ("aaaa"), or too few of its words are ones he actually uses / real English (invented tokens). The caller
// retries once then falls back to a safe short reply — better a plain "haan" than gibberish going out as him.
export function looksBroken(text, chatKey = null) {
  const cores = tokenize(text).map(w => coreOf(w).core.toLowerCase()).filter(Boolean)
  if (!cores.length) return true
  if (/([a-z])\1{2,}/i.test(text)) return true                         // aaa / ohhh / maza aaa (his "aa" is safe)
  const v = hisVocab(chatKey)
  // A word is "real" if it's short, a common English/Hinglish word, or one he uses REPEATEDLY (>2× — a
  // single occurrence in his 8k-msg corpus is likely noise/a typo, not proof the word is real).
  const isReal = w => w.length <= 2 || (v[w] || 0) > 2 || ENGLISH_COMMON.has(w) || COMMON_HINGLISH.has(w)
  const known = cores.filter(isReal).length
  const invented = cores.filter(w => w.length >= 4 && !((v[w] || 0) > 2) && !ENGLISH_COMMON.has(w) && !COMMON_HINGLISH.has(w)).length
  if (invented >= 2) return true
  return cores.length >= 3 && (known / cores.length) < 0.55           // most words should be real
}
// A guaranteed-coherent minimal reply in his voice, for when generation can't be trusted. Picks a short safe
// word he actually uses; light context nudge (yes/no question → "haan", greeting → a hi). Never gibberish.
export function safeReply(chatKey = null, incoming = '', rand = Math.random) {
  const v = hisVocab(chatKey)
  const has = w => (v[w] || 0) >= 1
  const inc = String(incoming || '').toLowerCase()
  let pool
  if (/\b(hi|hey|hello|oye|ki haal|whats up|wassup|sup)\b/.test(inc)) pool = ['hey', 'oye', 'hi', 'haan']
  else if (/\?$|\b(kya|ki|kdo|kithe|kaisa|kidan|hai na|na)\b/.test(inc)) pool = ['haan', 'pta nahi yaar', 'hmm', 'nai pta']
  else pool = ['haan', 'ok', 'hmm', 'acha', 'sahi']
  const usable = pool.filter(w => w.split(' ').every(x => has(x) || x.length <= 3)) || pool
  return (usable.length ? usable : pool)[Math.floor(rand() * (usable.length ? usable.length : pool.length))] || 'haan'
}

// ── SHIFT: unpredictable language-following. current() = the language Junior writes in now. observe(theirLang)
// each of the OTHER person's messages; when theirs diverges from Junior's, a delay is rolled ONCE (from a
// spread of 0 / 1-2 / 3-4 / 5-7 of their messages) and the switch lands after that many — so the timing is
// non-repeating and can't be pattern-matched to a bot. Pass a `rand` for deterministic tests.
function rollDelay(rand = Math.random) {
  const r = rand()
  if (r < 0.4) return 0                                   // ~40% right away
  if (r < 0.7) return 1 + Math.floor(rand() * 2)          // ~30% after 1-2
  if (r < 0.9) return 3 + Math.floor(rand() * 2)          // ~20% after 3-4
  return 5 + Math.floor(rand() * 3)                        // ~10% after 5-7
}
export function makeLangShifter(initialLang = null, rand = Math.random) {
  let current = initialLang
  let pending = null
  return {
    current: () => current,
    pending: () => pending && { ...pending },
    observe(theirLang) {
      if (!theirLang) return current
      if (current == null) { current = theirLang; return current }     // first signal → just match, no delay
      if (theirLang === current) { pending = null; return current }    // aligned → cancel any pending switch
      if (!pending || pending.lang !== theirLang) pending = { lang: theirLang, wait: rollDelay(rand) }
      if (pending.wait <= 0) { current = pending.lang; pending = null; return current }
      pending.wait--
      return current
    },
  }
}
