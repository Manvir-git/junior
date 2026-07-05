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

export function normalizeMsg(message) {
  if (typeof message !== 'string' || !message) return message
  let out = message
  for (const [re, rep] of SWAPS) out = out.replace(re, rep)
  // collapse doubled spaces introduced by swaps
  return out.replace(/  +/g, ' ')
}
