#!/usr/bin/env node
// Regenerates ~/.junior/voice_training/punjabi_pairs.json — the COMPLETE recording script as
// Gurmukhi + romanized pairs (Manvir's scheme: Punjabi authored first, romanization derived,
// he reads the Gurmukhi verbatim → zero label drift). Song/artist names come from his REAL
// listening registry and stay in Latin inside both scripts (that's how they're actually said).
// The file stays fully editable afterwards — this only (re)seeds it.
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'

const OUT = path.join(homedir(), '.junior', 'voice_training', 'punjabi_pairs.json')

const cap = (s) => String(s).split(' ').map(w => w ? w[0].toUpperCase() + w.slice(1) : w).join(' ')

// Top played songs WITH their artists, from the registry.
let songs = []
try {
  const reg = JSON.parse(fs.readFileSync(path.join(homedir(), '.junior', 'song_registry.json'), 'utf8'))
  songs = reg
    .filter(s => s?.song && s?.artist && !/^E\d+/i.test(s.song))
    .map(s => ({
      song: cap(String(s.song).replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim()),
      artist: cap(String(s.artist).split(/\s*[&,]\s*/)[0].trim()),
      plays: s.preference?.totalPlays || 0,
    }))
    .filter(s => s.song.length > 2 && s.artist.length > 2)
  // dedupe by song, plays-desc
  const seen = new Set()
  songs = songs.sort((a, b) => b.plays - a.plays)
    .filter(s => !seen.has(s.song.toLowerCase()) && seen.add(s.song.toLowerCase()))
    .slice(0, 40)
} catch (e) { console.error('registry read failed:', e.message) }

const pairs = []
const P = (g, r) => pairs.push({ g, r })

// ── 1. Wake word ──
P('ਜੂਨੀਅਰ', 'Junior')
P('ਜੂਨੀਅਰ', 'Junior')
P('ਜੂਨੀਅਰ', 'Junior')
P('ਹੇ ਜੂਨੀਅਰ', 'hey Junior')
P('ਓ ਜੂਨੀਅਰ, ਸੁਣ ਜ਼ਰਾ', 'o Junior, sun zara')
P('ਜੂਨੀਅਰ, ਅਗਲਾ ਗਾਣਾ', 'Junior, agla gaana')
P('ਜੂਨੀਅਰ, ਗਾਣਾ ਬੰਦ ਕਰ', 'Junior, gaana band kar')

// ── 2. His actual songs — code-switched templates, names stay Latin in BOTH scripts ──
const tpl = [
  (S, A) => [`ਜੂਨੀਅਰ, ${S} ਲਗਾ ਦੇ ${A} ਦਾ`, `Junior, ${S} laga de ${A} da`],
  (S, A) => [`${S} ਚਲਾ ਦੇ ਯਾਰ`, `${S} chala de yaar`],
  (S, A) => [`ਜੂਨੀਅਰ, play ਕਰ ${S}, ${A} ਦਾ`, `Junior, play kar ${S}, ${A} da`],
  (S, A) => [`ਜੂਨੀਅਰ, ${A} ਦਾ ${S} ਸੁਣਾ`, `Junior, ${A} da ${S} suna`],
  (S, A) => [`ਲੈ ${S} ਲਗਾ ${A} ਦਾ`, `lai ${S} laga ${A} da`],
]
songs.forEach((s, i) => P(...tpl[i % tpl.length](s.song, s.artist)))

// ── 3. Artist-only lines ──
const artists = [...new Set(songs.map(s => s.artist))].slice(0, 10)
artists.forEach((a, i) => {
  const t = [
    [`ਜੂਨੀਅਰ, ${a} ਦੇ ਗਾਣੇ ਲਗਾ`, `Junior, ${a} de gaane laga`],
    [`${a} ਦਾ ਕੋਈ ਨਵਾਂ ਗਾਣਾ ਸੁਣਾ`, `${a} da koi navan gaana suna`],
  ][i % 2]
  P(...t)
})

// ── 4. Music control ──
P('ਇਹ ਗਾਣਾ ਬੰਦ ਕਰ, ਅਗਲਾ ਲਗਾ', 'eh gaana band kar, agla laga')
P('ਪਿਛਲਾ ਗਾਣਾ ਦੁਬਾਰਾ ਲਗਾ ਦੇ ਯਾਰ', 'pichla gaana dubara laga de yaar')
P('ਆਵਾਜ਼ ਥੋੜ੍ਹੀ ਵਧਾ ਦੇ ਜੂਨੀਅਰ', 'awaaz thodi vadha de Junior')
P('ਆਵਾਜ਼ ਘਟਾ ਦੇ, ਬਹੁਤ ਉੱਚੀ ਆ', 'awaaz ghata de, bahut uchi aa')
P('ਗਾਣਾ ਰੋਕ ਦੇ, ਫੋਨ ਆ ਰਿਹਾ', 'gaana rok de, phone aa reha')
P('ਕੋਈ ਵਧੀਆ ਜਿਹਾ ਗਾਣਾ ਲਗਾ ਅੱਜ ਦੇ ਮੂਡ ਦਾ', 'koi vadiya jeha gaana laga ajj de mood da')
P('ਥੋੜ੍ਹੇ ਰੋਮਾਂਟਿਕ ਗਾਣੇ ਲਗਾ ਜੂਨੀਅਰ', 'thode romantic gaane laga Junior')
P('shuffle ਕਰ ਦੇ ਸਾਰੇ ਗਾਣੇ', 'shuffle kar de saare gaane')
P('ਜੂਨੀਅਰ, Spotify ਤੇ ਕੋਈ podcast ਚਲਾ', 'Junior, Spotify te koi podcast chala')
P('YouTube ਤੇ lo-fi study music ਲਗਾ', 'YouTube te lo-fi study music laga')

// ── 5. Reminders & time (numbers heavy) ──
P('ਕੱਲ੍ਹ ਸਵੇਰੇ ਸੱਤ ਵਜੇ ਮੈਨੂੰ ਜਗਾ ਦੇਈਂ', 'kal savere satt vaje mainu jaga deen')
P('ਸਾਢੇ ਨੌਂ ਵਜੇ ਕਲਾਸ ਹੈ, ਯਾਦ ਕਰਵਾ ਦੇਈਂ', 'saade nau vaje class hai, yaad karva deen')
P('ਪੰਜ ਵਜੇ ਮੰਮੀ ਨੂੰ ਫੋਨ ਕਰਨਾ, ਭੁੱਲ ਨਾ ਜਾਵਾਂ', 'panj vaje mammi nu phone karna, bhull na javan')
P('ਦਸ ਮਿੰਟ ਦਾ timer ਲਗਾ ਦੇ', 'das mint da timer laga de')
P('ਪੌਣੇ ਚਾਰ ਵਜੇ meeting ਹੈ ਮੇਰੀ', 'paune chaar vaje meeting hai meri')
P('ਸਵਾ ਛੇ ਵਜੇ gym ਜਾਣਾ ਯਾਦ ਕਰਵਾਈਂ', 'sava chhe vaje gym jaana yaad karvayin')
P('ਕਿੰਨੇ ਵੱਜੇ ਨੇ ਹੁਣ', 'kinne vajje ne hun')
P('ਅੱਜ ਕਿਹੜਾ ਦਿਨ ਹੈ', 'ajj kehda din hai')
P('ਐਤਵਾਰ ਨੂੰ ਪਿੰਡ ਜਾਣਾ, ਸ਼ਨੀਵਾਰ ਯਾਦ ਕਰਵਾ ਦੇਈਂ', 'aitvaar nu pind jaana, shanivaar yaad karva deen')
P('ਅਗਲੇ Monday ਨੂੰ interview ਹੈ, ਦੋ ਦਿਨ ਪਹਿਲਾਂ ਦੱਸੀਂ', 'agle Monday nu interview hai, do din pehlan dassin')
P('ਕੱਲ੍ਹ ਨੌਂ ਵਜੇ ਮੇਰੀ ਕਲਾਸ ਹੈ, ਯਾਦ ਦਿਲਾਣਾ', 'kal nau vaje meri class hai, yaad dilana')
P('ਅੱਧੇ ਘੰਟੇ ਬਾਅਦ ਪਾਣੀ ਪੀਣ ਦੀ ਯਾਦ ਕਰਵਾ', 'adhe ghante baad paani peen di yaad karva')

// ── 6. Weather / battery / system ──
P('ਅੱਜ ਮੌਸਮ ਕਿਹੋ ਜਿਹਾ ਰਹੇਗਾ', 'ajj mausam keho jeha rahega')
P('ਕੱਲ੍ਹ ਮੀਂਹ ਪਵੇਗਾ ਕਿ ਨਹੀਂ', 'kal meenh pavega ki nahin')
P('battery ਕਿੰਨੀ ਬਚੀ ਹੈ ਫੋਨ ਦੀ', 'battery kinni bachi hai phone di')
P('laptop ਦੀ battery ਵੀ ਦੱਸ ਦੇ', 'laptop di battery vi dass de')
P('brightness ਘਟਾ ਦੇ ਥੋੜ੍ਹੀ, ਅੱਖਾਂ ਦੁਖਦੀਆਂ', 'brightness ghata de thodi, akhaan dukhdiyan')
P('wifi ਬੰਦ ਕਰ ਦੇ ਜੂਨੀਅਰ', 'wifi band kar de Junior')
P('do not disturb ਲਗਾ ਦੇ ਰਾਤ ਨੌਂ ਵਜੇ ਤੱਕ', 'do not disturb laga de raat nau vaje tak')
P('screenshot ਲੈ ਕੇ ਭੇਜ ਮੈਨੂੰ', 'screenshot lai ke bhej mainu')
P('Chandigarh ਦਾ ਮੌਸਮ ਦੱਸ', 'Chandigarh da mausam dass')

// ── 7. Messages & people ──
P('ਹਰਮੰਦਰ ਭਾਜੀ ਨੂੰ message ਕਰ ਕਿ ਮੈਂ ਲੇਟ ਆਵਾਂਗਾ', 'Harmander bhaji nu message kar ki main late aavanga')
P('ਮਨਜੋਤ ਨੂੰ ਪੁੱਛ ਕੱਲ੍ਹ ਫ੍ਰੀ ਹੈ ਕਿ ਨਹੀਂ', 'Manjot nu puchh kal free hai ki nahin')
P('ਕਰਮ ਨੂੰ WhatsApp ਕਰ ਦੇ ਕਿ ਕੰਮ ਹੋ ਗਿਆ', 'Karam nu WhatsApp kar de ki kamm ho gaya')
P('ਮੰਮੀ ਦਾ ਕੋਈ message ਆਇਆ ਅੱਜ', 'mammi da koi message aaya ajj')
P('ਮੇਰੀ location ਭੇਜ ਦੇ ਕਰਮ ਨੂੰ', 'meri location bhej de Karam nu')
P('HR ਨੂੰ ਇੱਕ email draft ਕਰ internship ਬਾਰੇ', 'HR nu ikk email draft kar internship bare')

// ── 8. Health / day / questions ──
P('ਅੱਜ ਮੈਂ ਕਿੰਨੇ ਕਦਮ ਤੁਰਿਆ', 'ajj main kinne kadam turya')
P('ਰਾਤ ਨੀਂਦ ਕਿਹੋ ਜਿਹੀ ਆਈ ਮੇਰੀ', 'raat neend keho jehi aayi meri')
P('ਮੇਰਾ heart rate ਕੀ ਚੱਲ ਰਿਹਾ ਹੁਣ', 'mera heart rate ki chall reha hun')
P('ਮੇਰਾ sleep score ਕੀ ਸੀ last night', 'mera sleep score ki si last night')
P('ਅੱਜ ਦਾ ਦਿਨ ਕਿਵੇਂ ਰਿਹਾ ਮੇਰਾ, ਦੱਸ ਜ਼ਰਾ', 'ajj da din kiven reha mera, dass zara')
P('ਇਸ ਹਫ਼ਤੇ ਮੈਂ ਕਿੰਨਾ ਕੰਮ ਕੀਤਾ', 'es hafte main kinna kamm keeta')
P('ਮੇਰਾ ਅਗਲਾ event ਕਿਹੜਾ ਹੈ', 'mera agla event kehda hai')
P('ਅੱਜ ਦੀਆਂ ਖ਼ਬਰਾਂ ਦੱਸ, tech ਵਾਲੀਆਂ ਖ਼ਾਸ ਕਰਕੇ', 'ajj diyan khabran dass, tech waliyan khaas karke')
P('ਅੱਜ ਦਾ ਪੂਰਾ brief ਦੇ ਮੈਨੂੰ', 'ajj da poora brief de mainu')

// ── 9. Tasks / research / shopping ──
P('Bangalore ਵਿੱਚ AI engineer ਦੀਆਂ ਨੌਕਰੀਆਂ ਲੱਭ', 'Bangalore vich AI engineer diyan naukriyan labh')
P('ਮੈਨੂੰ fresher jobs ਲੱਭ ਦੇ remote ਵਾਲੀਆਂ', 'mainu fresher jobs labh de remote waliyan')
P('Amazon ਤੋਂ ਇੱਕ charger order ਕਰਨਾ ਮੈਂ', 'Amazon ton ikk charger order karna main')
P('ਇਸ company ਬਾਰੇ research ਕਰਕੇ ਦੱਸ ਮੈਨੂੰ', 'es company bare research karke dass mainu')
P('ਕੋਈ ਵਧੀਆ veg restaurant ਲੱਭ ਨੇੜੇ ਜਿਹੇ', 'koi vadiya veg restaurant labh nede jehe')
P('bitcoin ਦਾ rate ਕੀ ਚੱਲ ਰਿਹਾ ਅੱਜਕੱਲ੍ਹ', 'bitcoin da rate ki chall reha ajjkal')
P('dollar ਦਾ rate ਦੱਸ ਰੁਪਏ ਵਿੱਚ', 'dollar da rate dass rupaye vich')

// ── 10. Natural conversation ──
P('ਯਾਰ ਅੱਜ ਥੱਕ ਗਿਆ ਮੈਂ ਬਹੁਤ', 'yaar ajj thakk gaya main bahut')
P('ਚੱਲ ਕੋਈ ਗੱਲ ਨਹੀਂ, ਕੱਲ੍ਹ ਦੇਖਾਂਗੇ', 'chal koi gall nahin, kal dekhange')
P('ਤੂੰ ਦੱਸ ਜੂਨੀਅਰ, ਕੀ ਕਰੀਏ ਹੁਣ', 'tu dass Junior, ki kariye hun')
P('ਇਹ ਕੰਮ ਨਹੀਂ ਹੋਇਆ ਹਾਲੇ, ਦੁਬਾਰਾ ਕਰ', 'eh kamm nahin hoya hale, dubara kar')
P('ਬਹੁਤ ਵਧੀਆ, ਇਹੀ ਚਾਹੀਦਾ ਸੀ ਮੈਨੂੰ', 'bahut vadiya, ehi chahida si mainu')
P('ਨਹੀਂ ਯਾਰ, ਇਹ ਗਲਤ ਹੈ, ਠੀਕ ਕਰ ਇਹਨੂੰ', 'nahin yaar, eh galat hai, theek kar ehnu')
P('ਮੇਰਾ ਨਾਮ ਕੀ ਹੈ ਦੱਸ ਜ਼ਰਾ', 'mera naam ki hai dass zara')
P('ਮੈਂ ਕੌਣ ਹਾਂ ਤੇ ਕਿੱਥੇ ਰਹਿੰਦਾ ਹਾਂ', 'main kaun haan te kithe rehnda haan')
P('ਚੰਗਾ ਫਿਰ, ਗੁੱਡ ਨਾਈਟ ਜੂਨੀਅਰ', 'changa fir, good night Junior')
P('ਓਏ ਕਮਾਲ ਕਰਤਾ ਤੂੰ ਤਾਂ', 'oye kamaal karta tu tan')
P('ਰਹਿਣ ਦੇ ਫਿਰ, cancel ਕਰ ਦੇ', 'rehn de fir, cancel kar de')
P('ਹਾਂਜੀ, ਭੇਜ ਦੇ ਇਹਨੂੰ', 'haanji, bhej de ehnu')

// ── 11. Command phrasings he'd say with English verbs — still code-switched, never all-Latin ──
P('ਛੇ ਵਜੇ ਕਰਮ ਨੂੰ call ਕਰਨ ਦਾ reminder ਲਗਾ ਦੇ', 'chhe vaje Karam nu call karan da reminder laga de')
P('ਪੰਝੀ ਮਿੰਟ ਦਾ timer ਲਗਾ ਦੇ ਜੂਨੀਅਰ', 'panjhi mint da timer laga de Junior')
P('heart rate check ਕਰ ਮੇਰਾ ਜ਼ਰਾ', 'heart rate check kar mera zara')
P('ਜੂਨੀਅਰ, ਪੂਰੀ briefing ਦੇ ਦੇ ਅੱਜ ਦੀ', 'Junior, poori briefing de de ajj di')
P('AI engineer ਦੀਆਂ jobs search ਕਰ Bangalore ਵਿੱਚ', 'AI engineer diyan jobs search kar Bangalore vich')
P('ਗਾਣਾ pause ਕਰ ਜੂਨੀਅਰ', 'gaana pause kar Junior')

fs.writeFileSync(OUT, JSON.stringify(pairs, null, 2))
console.log(`wrote ${pairs.length} pairs → ${OUT}`)
console.log(`songs used: ${songs.length} | artists: ${artists.length}`)
