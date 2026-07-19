// normalizeMsg — canonicalize common typos and Hindi/Punjabi romanization variants BEFORE any
// dispatcher regex sees the message. One fix here covers every resolver at once, instead of
// bloating each regex with every misspelling. Conservative by design: only unambiguous,
// word-boundary swaps; anything context-dependent stays out.
//
// Replacements preserve the rest of the message untouched (SSIDs, song names, contact names
// keep their casing) — only the matched keyword is rewritten.

const SWAPS = [
  // ── STT artifacts on command verbs ──
  // Sarvam/whisper render "play kar X" as "player X" — a leading "player" (or after the wake
  // word) is always the verb, never the noun.
  [/^(\s*(?:junior[,.! ]+)?)player\b/i, '$1play'],

  // ── English device/tool words ──
  [/\b(battry|batery|bettery|battary|batttery)\b/gi, 'battery'],
  [/\b(volum|volumne|vloume|voulme|volumee)\b/gi, 'volume'],
  [/\b(blutooth|bluetooh|bluethooth|blootooth|bluetooth?e)\b/gi, 'bluetooth'],
  [/\b(screenshoot|screnshot|screeenshot|sceenshot|screensht)\b/gi, 'screenshot'],
  [/\b(brightnes|britness|brigthness|brightnss)\b/gi, 'brightness'],
  [/\b(wify|wiifi|wifii|wiffi|wfi)\b/gi, 'wifi'],
  [/\b(conect|connct|conncet|connekt)\b/gi, 'connect'],
  [/\b(remnd|remid|remnid|rmind|remaind|remimd)\b/gi, 'remind'],
  [/\b(remindr|remainder)\b/gi, 'reminder'],
  [/\b(musci|musik|muisc)\b/gi, 'music'],
  [/\b(pasue|puase|pausee)\b/gi, 'pause'],
  [/\bnxt\b/gi, 'next'],
  [/\b(prev|previos|previuos)\b/gi, 'previous'],
  [/\b(emial|emali|emaill|gmial)\b/gi, 'email'],
  [/\b(calender|calandar|calander)\b/gi, 'calendar'],
  [/\b(wether|wheather|weathr|wheter)\b/gi, 'weather'],
  [/\b(proccess|proces|processe)\b/gi, 'process'],
  [/\b(clipbord|clipboad)\b/gi, 'clipboard'],
  [/\b(playlst|playist)\b/gi, 'playlist'],
  [/\b(serach|saerch|searhc|seach)\b/gi, 'search'],

  // ── Info-query nouns: misspellings, short forms & half-spells ──
  // (news/sleep spellings that could be real song/band names live in GUARDED_SWAPS below.)
  [/\b(hedlines?|headlnes?|headlins?|hedline)\b/gi, 'headlines'],
  [/\b(slpt|slept?t|selpt)\b/gi, 'slept'],
  [/\b(storag|storrage|stroage|storge|storagee|storag e)\b/gi, 'storage'],
  [/\b(helth|halth|heatlh|healt|healht|heelth)\b/gi, 'health'],
  [/\b(stps|stpeps|setps|step count)\b/gi, 'steps'],
  [/\b(heartrate|hartrate|hart rate|heart rte|hrt rate|heard rate)\b/gi, 'heart rate'],
  [/\b(workot|wrkout|workut|wokout|worout)\b/gi, 'workout'],
  [/\b(excercise|exercize|excersize|exercse|exersize|excersise)\b/gi, 'exercise'],
  [/\b(forcast|forecst|forecas|forecaste|foracast)\b/gi, 'forecast'],
  [/\b(humidty|humdity|humidiy|humidityy)\b/gi, 'humidity'],
  [/\b(summarise|sumarize|summrize|summarize?e|sumrize|summerize)\b/gi, 'summarize'],
  [/\b(recomend|reccomend|reccommend|recomm end|recomand)\b/gi, 'recommend'],
  [/\b(schedual|schedle|shedule|scedule|schedual e)\b/gi, 'schedule'],
  [/\b(disc space|dsk space|disk spce)\b/gi, 'disk space'],
  [/\b(wai[\s-]?fai|wy[\s-]?fy)\b/gi, 'wifi'],
  [/\b(screen shot|screan shot|scrn shot)\b/gi, 'screenshot'],
  [/\b(missd|mised|misssed)\s+(calls?|call)\b/gi, 'missed calls'],
  [/\b(call log|cal log|calls log|caller log)\b/gi, 'call log'],
  [/\b(notifs?|notifcations?|notifiction|notifcation)\b/gi, 'notifications'],
  [/\b(temprature|temperatur|tempature|temperatue)\b/gi, 'temperature'],
  [/\b(verfy|verifiy|verifie|veryfy)\b/gi, 'verify'],
  [/\b(fetchh|fecth|fetc|feth)\b/gi, 'fetch'],

  // ── Common short forms / txt-speak abbreviations (whole-word, safe) ──
  [/\bconvos\b/gi, 'conversations'],
  [/\bconvo\b/gi, 'conversation'],
  [/\bmsgs\b/gi, 'messages'],
  [/\bmsg\b/gi, 'message'],
  [/\bpics\b/gi, 'photos'],
  [/\bpic\b/gi, 'photo'],
  [/\bvids\b/gi, 'videos'],
  [/\bvid\b/gi, 'video'],
  [/\bnotif(s)?\b/gi, 'notifications'],
  [/\b(tmrw|tmrrw|tmr|tomo|2moro|tomoro)\b/gi, 'tomorrow'],
  [/\b(tonite|2nite|tonit)\b/gi, 'tonight'],
  [/\byest\b/gi, 'yesterday'],
  [/\bappt\b/gi, 'appointment'],
  [/\bappts\b/gi, 'appointments'],
  [/\bfavs?\b/gi, 'favorite'],
  [/\b(pls|plz|plss|plzz|pleez|pleeze)\b/gi, 'please'],
  [/\b(thx|thnx|thnks|tysm)\b/gi, 'thanks'],
  [/\bcalc\b/gi, 'calculate'],
  [/\baddy\b/gi, 'address'],
  [/\bconfig\b/gi, 'configuration'],
  [/\brn\b/gi, 'right now'],
  [/\basap\b/gi, 'as soon as possible'],
  [/\bppl\b/gi, 'people'],
  [/\b(recc?s|recos)\b/gi, 'recommendations'],

  // ── Hindi romanization variants ──
  [/\b(gana|ganna|gaanaa)\b/gi, 'gaana'],
  [/\bbnd\b/gi, 'band'],
  [/\bkro\b/gi, 'karo'],
  [/\bkrdo\b/gi, 'kar do'],
  [/\bkrde\b/gi, 'kar de'],
  [/\b(chlao|calao|chalaao|chaleo)\b/gi, 'chalao'],
  [/\b(ktni|kitini)\b/gi, 'kitni'],
  [/\b(ktna|kitina)\b/gi, 'kitna'],
  [/\b(mosam|mausham|maussam)\b/gi, 'mausam'],
  [/\byad\b/gi, 'yaad'],
  [/\b(rokk|rokko)\b/gi, 'rok'],
  [/\bbdha\b/gi, 'badha'],
  [/\b(zyda|jyada|zada|jada)\b/gi, 'zyada'],
  [/\b(agle|aglaa)\s+gaana\b/gi, 'agla gaana'],

  // ── Punjabi romanization variants ──
  [/\bkini\b/gi, 'kinni'],
  [/\b(wadha|vadhaa)\b/gi, 'vadha'],
  [/\b(sabto|sab to)\b/gi, 'sabto'],
  [/\b(labh de|labhde)\b/gi, 'labh de'],
  [/\bpichhla\b/gi, 'pichla'],

  // ── Native script → romanized (command words only) ──
  // Whisper auto-detect now transcribes pure Hindi/Punjabi speech in Devanagari/Gurmukhi (that's
  // what fixed "doesn't work for pa/hi at all"). The gates are all romanized, so map just the
  // high-value COMMAND words; content words stay native for gemma, which reads both scripts.
  [/गाना|ਗਾਣਾ/g, 'gaana'],
  [/चलाओ|ਚਲਾਓ/g, 'chalao'],
  [/बंद करो|ਬੰਦ ਕਰੋ/g, 'band karo'],
  [/अगला|ਅਗਲਾ/g, 'agla'],
  [/पिछला|ਪਿਛਲਾ/g, 'pichla'],
  [/रोको|ਰੋਕੋ/g, 'rok'],
  [/याद दिलाना|ਯਾਦ ਕਰਵਾਈਂ/g, 'yaad dilana'],
  [/मौसम|ਮੌਸਮ/g, 'mausam'],
  [/बैटरी|ਬੈਟਰੀ/g, 'battery'],
  [/कितनी|ਕਿੰਨੀ/g, 'kitni'],
  [/आवाज़|आवाज|ਆਵਾਜ਼/g, 'volume'],
]

// Guarded swaps — corrections whose misspelling COULD be a real song/band/contact name (e.g. the
// band "Sleep Token" ≈ "sleap token"; a track "Newz"). Applied ONLY when the message isn't a content
// command, so "play newz by badshah" keeps "newz" but "fetch newz on tesla" → "news".
const GUARDED_SWAPS = [
  [/\b(newz|newes|neews|nwes|nuze|nws)\b/gi, 'news'],
  [/\b(slepp|sleap|sleeep|sleepp|slep|slpe)\b/gi, 'sleep'],
  // txt-speak pronouns — expanded only OUTSIDE content commands (a song/contact literally named "U").
  [/\bu\b/gi, 'you'],
  [/\bur\b/gi, 'your'],
  [/\bwat\b/gi, 'what'],
  [/\bwats\b/gi, "what's"],
  [/\bwut\b/gi, 'what'],
  [/\bhw\b/gi, 'how'],
]

// ── Fuzzy corrector — the safety net for typos/half-spells the dictionary above doesn't list ──
// Snaps a near-miss token to a CANON command word (edit-distance ≤1, or ≤2 for long words; same
// first letter; length within 2). Curated to command-INTENT words only, so it corrects toward what
// Junior can act on and won't mangle ordinary prose. Unambiguous short-forms map directly.
const CANON = [
  'battery', 'weather', 'sleep', 'slept', 'news', 'headlines', 'wifi', 'bluetooth', 'volume',
  'brightness', 'storage', 'screenshot', 'recording', 'reminder', 'remind', 'calendar', 'email',
  'music', 'playlist', 'health', 'workout', 'exercise', 'steps', 'calls', 'missed', 'pause', 'resume',
  'previous', 'shuffle', 'download', 'summarize', 'headline', 'forecast', 'humidity', 'storage',
  'network', 'connect', 'disconnect', 'brightness', 'temperature', 'notifications', 'schedule',
  'reminder', 'recommend', 'verify', 'weather', 'search', 'screenshot', 'charging', 'wireless',
]
const CANON_SET = new Set(CANON)
// Unambiguous short-forms (deliberately NOT temp/bt/ss/hr — those collide with real words/names).
const SHORTFORMS = { batt: 'battery', batry: 'battery', wthr: 'weather', brihtness: 'brightness',
                     stor: 'storage', notif: 'notifications', notifs: 'notifications' }
// Common real words that sit edit-distance-1 from a canon word — never "correct" these.
const FUZZY_STOP = new Set(['sweep', 'sweeps', 'steep', 'steeps', 'stops', 'buttery', 'wealth',
                            'whether', 'weaker', 'feather', 'leather', 'heather', 'column', 'assume',
                            'cause', 'because', 'newer', 'fewer', 'sewer', 'server', 'mimic', 'magic',
                            'healthy', 'wealthy', 'stealth', 'realm', 'reams'])

function lev(a, b) {
  const m = a.length, n = b.length
  if (Math.abs(m - n) > 2) return 3
  const dp = Array.from({ length: m + 1 }, (_, i) => i)
  for (let j = 1; j <= n; j++) {
    let prev = dp[0]; dp[0] = j
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i]
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1])
      prev = tmp
    }
  }
  return dp[m]
}
function fuzzyToken(raw) {
  const w = raw.toLowerCase()
  if (SHORTFORMS[w]) return SHORTFORMS[w]
  if (w.length < 4 || CANON_SET.has(w) || FUZZY_STOP.has(w)) return null   // canonical / stoplisted / too short
  for (const c of CANON) {
    if (c[0] !== w[0] || Math.abs(c.length - w.length) > 1) continue
    if (lev(w, c) <= 1) return c                          // edit-distance-1 ONLY — dist-2 snaps real words (regarding→recording)
  }
  return null
}
// Content commands (play/search/call/message a NAME) — a "typo" there is probably a real song /
// query / contact, so the fuzzy pass is skipped for them. Info queries get the full correction.
const CONTENT_CMD = /(?:^|\s)(?:play|search|find|open|call|text|message|dm|whatsapp|email|google|look\s*up|write|type|note)\s+\S/i

export function normalizeMsg(message) {
  if (typeof message !== 'string' || !message) return message
  let out = message
  for (const [re, rep] of SWAPS) out = out.replace(re, rep)
  // Guarded swaps + fuzzy correction — near-miss command words snapped to canon, but NOT inside a
  // content command's payload (song / search / contact names, where a "misspelling" is usually real).
  if (!CONTENT_CMD.test(out)) {
    for (const [re, rep] of GUARDED_SWAPS) out = out.replace(re, rep)
    out = out.replace(/[a-zA-Z][a-zA-Z']{2,}/g, (tok) => fuzzyToken(tok) ?? tok)
  }
  // collapse doubled spaces introduced by swaps
  return out.replace(/  +/g, ' ')
}
