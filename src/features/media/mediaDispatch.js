const MEDIA_TOOLS = ['playMusic', 'controlMusic', 'setVolume', 'setAudioOutput', 'getCurrentTrack']

// Phrases that route playMusic / controlMusic to phone command queue instead of Mac AppleScript
// Returns { phoneTarget, alias, stripped } — alias is forwarded to enqueuePhoneCommand args.
// resolveDeviceId() in deviceCommands.js maps alias → canonical registered deviceId.
function extractDeviceAlias(msg) {
  // specific model aliases first so they don't fall through to the generic "phone" branch
  const xRe    = /\s+on\s+(?:(?:the|my|iphone)\s+)?x[.!?]*$/i
  const sixsRe = /\s+on\s+(?:(?:the|my|iphone)\s+)?6s[.!?]*$/i
  const phoneRe = /\s+on\s+(?:(?:my|the)\s+)?(?:phone|mobile|device)[.!?]*$/i
  const macRe   = /\s+on\s+(?:the\s+)?(?:mac|laptop|computer|macbook)[.!?]*$/i

  if (xRe.test(msg))     return { phoneTarget: true,  alias: 'iphone_x',  stripped: msg.replace(xRe,    '').trim() }
  if (sixsRe.test(msg))  return { phoneTarget: true,  alias: 'iphone_6s', stripped: msg.replace(sixsRe, '').trim() }
  if (phoneRe.test(msg)) return { phoneTarget: true,  alias: 'phone',     stripped: msg.replace(phoneRe,'').trim() }
  if (macRe.test(msg))   return { phoneTarget: false,  alias: 'mac',       stripped: msg.replace(macRe,  '').trim() }
  return { phoneTarget: false, alias: 'mac', stripped: msg }
}

const PHONE_ROUTABLE = new Set(['playMusic', 'controlMusic'])

function resolveMediaLocal(userMessage, lastTool, ctx) {
  const msg = userMessage.trim().toLowerCase().replace(/[.!?,;/\\]+$/, '')

  // Context-aware fast-path: last action was a media tool
  if (lastTool && MEDIA_TOOLS.includes(lastTool)) {
    if (/^(pause|resume|stop|next|skip|previous|prev|back)$/.test(msg))
      return { tool: 'controlMusic', args: { action: msg === 'back' || msg === 'previous' || msg === 'prev' ? 'previous' : msg } }
  }

  // music controls (en + hindi/punjabi). next=agla, previous=pichla, pause/stop=rok, play=chalao/laga
  if (/^(next|next song|skip|skip song|next (gaana|track)|agla( gaana| song| track)?( laa| la do| chalao| bajao)?|aglaa( gaana)?|gaana (badlo|change karo|skip karo))$/.test(msg))
    return { tool: 'controlMusic', args: { action: 'next' } }
  if (/^(previous|previous song|prev|back|last song|pichla( gaana| song| track)?( laa| la do| chalao| bajao)?|pichhla( gaana)?|wapas( gaana)?|pehla wala gaana)$/.test(msg))
    return { tool: 'controlMusic', args: { action: 'previous' } }
  if (/^(pause|pause music|pause the music|stop music|stop the music|gaana rok ?(do|de|deo)?|music rok ?(do|de|deo)?|rok ?(do|de|deo)|ruk ?(o|ja|jao)?|thoda ruk(o| ja)?)$/.test(msg))
    return { tool: 'controlMusic', args: { action: 'pause' } }
  if (/^(close music|quit music|kill music|music band|music khatam|music quit|music close)$/.test(msg) ||
      /^(kill|close|quit|force quit|band kar)\s+(music|apple music|itunes)$/.test(msg))
    return { tool: 'runShellCommand', args: { command: "osascript -e 'quit app \"Music\"'" } }

  // YT Music direct dispatch — check before generic play patterns
  if (/\b(yt music|youtube music)\b/i.test(msg)) {
    if (/\b(pause|stop)\b/i.test(msg))    return { tool: 'controlYTMusic', args: { action: 'pause' } }
    if (/\b(next|skip)\b/i.test(msg))     return { tool: 'controlYTMusic', args: { action: 'next' } }
    if (/\b(previous|back|prev)\b/i.test(msg)) return { tool: 'controlYTMusic', args: { action: 'previous' } }
    if (/\b(like|love)\b/i.test(msg))     return { tool: 'controlYTMusic', args: { action: 'like' } }
    if (/\bwhat.*(playing|song|track)\b/i.test(msg)) return { tool: 'getCurrentYTTrack', args: {} }
    if (/\b(play|resume)\b/i.test(msg) && !/\bplay\s+\w/i.test(msg)) return { tool: 'controlYTMusic', args: { action: 'play' } }
  }
  const ytPlayMatch = msg.match(/^play\s+(.+?)\s+(?:on\s+)?(?:yt music|youtube music)[.!?]*$/i)
  if (ytPlayMatch) return { tool: 'searchAndPlayYT', args: { query: ytPlayMatch[1].trim() } }

  // Bare resume ONLY (music is paused → continue). "gaana laga do / gaana chalao" do NOT belong
  // here — those mean "play me a song" (start something), handled by the playMusic branch below.
  if (/^(play|resume|resume music|continue|continue music)$/.test(msg))
    return { tool: 'controlMusic', args: { action: 'play' } }
  // "play a song" — English + Hindi/Punjabi phrasings that mean "start some music" (not resume).
  if (/^(play music|start music|start the music|just play music|gaana chalao|gaana chala ?(do|de)?|gaana laga ?(do|de)?|music chalao|music laga ?(do|de)?|chalu karo|koi gaana( to)?( chalao| laga ?do| suna ?do| bajao)?|kuch (bajao|sunao|chalao|laga ?do))$/.test(msg))
    return { tool: 'playMusic', args: { query: 'music' } }

  // Spotify playback — must come before barePlayMatch so "play X on spotify" doesn't hit Apple Music
  if (/\bspotify\b/i.test(msg) && /\b(play|resume|start)\b/i.test(msg)) {
    const spotifyQueryMatch = msg.match(/^(?:play|start)\s+(.+?)\s+(?:on\s+)?spotify[.!?]*$/i)
      || msg.match(/^(?:play|start)\s+spotify\s+(.+)[.!?]*$/i)
    const spotifyQuery = spotifyQueryMatch ? spotifyQueryMatch[1].trim() : ''
    return { tool: 'playSpotify', args: { query: spotifyQuery } }
  }

  // "play X playlist" / "play my X playlist" → always playMusic, never createSmartPlaylist
  const playlistMatch = msg.match(/^play\s+(?:my\s+)?(.+?)\s+playlist[.!?]*$/i)
  if (playlistMatch) return { tool: 'playMusic', args: { query: playlistMatch[1].trim(), isPlaylist: true } }

  // "download X" / "save X offline" → playMusic with action:download — bypasses LLM
  const downloadMatch = msg.match(/^(?:download|save offline|save for offline|download song)\s+(.{2,}?)[.!?]*$/i)
    || msg.match(/^(.{2,}?)\s+(?:download|save offline|ko download|download karo)[.!?]*$/i)
  if (downloadMatch) return { tool: 'playMusic', args: { query: downloadMatch[1].trim(), action: 'download' } }

  // "what should I download" / "suggest downloads"
  if (/\b(suggest|what should|recommend).*(download|offline)\b/i.test(msg) ||
      /\b(download suggestions|suggest downloads)\b/i.test(msg))
    return { tool: 'playMusic', args: { query: '', action: 'suggest_downloads' } }

  // Autoplay on/off — must be before barePlayMatch so "autoplay on" never hits mood detection.
  // Guard: strip "autoplay" from the message and check there's no separate "play X" left — handles
  // edge cases like "play X then autoplay" which should NOT be caught as an autoplay toggle.
  if (/\b(autoplay|auto.?play)\b/i.test(msg) && !/\bplay\s+\w/i.test(msg.replace(/auto.?play/gi, ''))) {
    const off = /\b(off|disable|stop|turn\s+off)\b/i.test(msg)
    return { tool: 'controlMusic', args: { action: off ? 'autoplay_off' : 'autoplay_on' } }
  }

  // "play X" (bare) → playMusic directly — bypasses LLM so it can't route to file/general
  const barePlayMatch = msg.match(/^play\s+(?:my\s+)?(.{2,}?)[.!?]*$/i)
  if (barePlayMatch) {
    const pq = barePlayMatch[1].trim().toLowerCase()
    const NOT_MUSIC = ['it', 'that', 'this', 'again', 'louder', 'softer', 'on', 'off', 'more', 'along']
    if (NOT_MUSIC.includes(pq)) { /* ignore */ }
    else {
      // Mood/feeling-based → createSmartPlaylist, not playMusic
      const MOOD_WORDS = /\b(chill|chilled|sad|happy|upbeat|party|parties|focus|focused|gym|workout|relax|relaxing|relaxed|energetic|mellow|study|studying|sleep|sleepy|romantic|soothing|hype|hyped|lo.?fi|lofi|late.?night|calm|peaceful|feel.?good|vibes?|ambient|slow|fast|motivat|moody|dreamy|soft|cozy|night|dark|groovy|pump|banger|bangers)\b/i
      const isSomethingMood = /^something\s+/i.test(pq) && MOOD_WORDS.test(pq)
      const isMoodMusic = MOOD_WORDS.test(pq) && /\b(music|songs?|tracks?|vibes?|stuff|playlist)\b/i.test(pq)
      const hasArtistRef = /\b(by|from|ft\.?|feat\.?)\b/i.test(pq)
      if ((isSomethingMood || isMoodMusic) && !hasArtistRef)
        return { tool: 'createSmartPlaylist', args: { query: barePlayMatch[1].trim() } }
      return { tool: 'playMusic', args: { query: barePlayMatch[1].trim() } }
    }
  }

  // Hindi/Punjabi "<song/artist> chalao / la do / laga do / bajao" — verb comes LAST. Mirrors the
  // bare-play mood split. Excludes control words so "gaana rok do" etc. (handled above) don't leak.
  const hiPlayMatch = msg.match(/^(.{2,}?)\s+(chalao|chala ?do|chala ?de|laga ?do|laga ?de|lga ?do|la ?do|la ?de|bajao|baja ?do|baja ?de|suna ?do|suna ?de|sunao)$/i)
  if (hiPlayMatch) {
    const pq = hiPlayMatch[1].trim().toLowerCase()
    // "laga do / la do" is ambiguous: "gaana laga do" = play, but "reminder laga do" = set a reminder.
    // Disambiguate by the OBJECT: if the phrase is about a reminder/alarm/task/call/message, it is NOT
    // music — bail so resolveReminders (which runs after resolveMedia) can handle it.
    const CTRL = ['rok', 'ruk', 'band', 'agla', 'pichla', 'next', 'volume', 'awaaz', 'sound',
      'reminder', 'remind', 'yaad', 'yad', 'alarm', 'timer', 'note', 'task', 'call', 'msg', 'message', 'email', 'text']
    // A real song/artist name is short; a whole sentence ending in a Hindi verb (e.g. "mujhe 7 baje
    // mummy ko call karne ka reminder laga do") is not music — cap the query length.
    const tooLong = pq.split(/\s+/).length > 6
    if (!tooLong && !CTRL.some(w => pq.includes(w)) && pq !== 'gaana' && pq !== 'music' && pq !== 'song') {
      const MOOD_WORDS = /\b(chill|sad|happy|upbeat|party|focus|gym|workout|relax|relaxing|energetic|mellow|study|sleep|romantic|soothing|hype|lo.?fi|lofi|calm|peaceful|vibes?|slow|soft|sohna|sukoon|pyar|dard|gham)\b/i
      const hasArtistRef = /\b(by|from|da|de|ka|ki)\b/i.test(pq)
      if (MOOD_WORDS.test(pq) && !hasArtistRef)
        return { tool: 'createSmartPlaylist', args: { query: hiPlayMatch[1].trim() } }
      return { tool: 'playMusic', args: { query: hiPlayMatch[1].trim() } }
    }
  }

  if (/^(shuffle on|enable shuffle)$/.test(msg))
    return { tool: 'setShuffleMode', args: { enabled: true } }
  if (/^(shuffle off|disable shuffle)$/.test(msg))
    return { tool: 'setShuffleMode', args: { enabled: false } }
  if (/^(repeat on|enable repeat)$/.test(msg))
    return { tool: 'setRepeatMode', args: { mode: 'all' } }
  if (/^(repeat off|disable repeat)$/.test(msg))
    return { tool: 'setRepeatMode', args: { mode: 'off' } }
  if (/^(more like this|play more like this|similar songs|play similar songs|play more like that|more songs like this|play more by this artist)$/.test(msg))
    return { tool: 'playMoreLikeThis', args: {} }

  // Favourite / love current track. MUST be a short music command — NOT any sentence that happens to
  // contain "like … it" (e.g. "restaurants that have foods like pizza and it should be veg" hijacked
  // this and dispatched loveCurrentTrack). "like" is dropped from the loose branch (too common); the
  // proximity is tightened and a word-count guard blocks long non-music sentences.
  const _wc = msg.split(/\s+/).filter(Boolean).length
  if ((_wc <= 6 && /\b(favourite|favorite|love|heart)\s+(this|it|current|the)\b.{0,15}(song|track|one)?$/i.test(msg)) ||
      /^(i (like|love) this( song| track)?( (too|also|yaar|as well))?[.!]*|like this( song)?[.!]*|love this( song)?[.!]*|save this( song)?[.!]*|favourite this[.!]*|add to favou?rites[.!]*|this (is good|is great|is fire|slaps)[.!]*)$/.test(msg))
    return { tool: 'loveCurrentTrack', args: { love: true } }
  if (/\b(unfavourite|unfavorite|unlove|unheart|unlike|remove from fav)\b/i.test(msg))
    return { tool: 'loveCurrentTrack', args: { love: false } }

  // Add to queue (Up Next)
  if (/\b(add to (queue|up next|next)|(queue|add) this|play this next)\b/i.test(msg))
    return { tool: 'addToQueue', args: {} }

  // Add to custom playlist — "add to [playlist name]" / "put in [playlist name]"
  const addToPlMatch = msg.match(/(?:add (?:this )?(?:song |track )?to|put (?:this )?(?:in|into)|save to)\s+(?:my\s+)?(?:playlist\s+)?["']?(.+?)["']?[.!?]*$/i)
  if (addToPlMatch) {
    const plName = addToPlMatch[1].trim()
    if (plName && !['queue','up next','next','favorites','favourites','library'].includes(plName.toLowerCase()))
      return { tool: 'addToPlaylist', args: { playlistName: plName } }
  }

  // Apple Music catalog search
  const catalogMatch = msg.match(/(?:search (?:apple music|catalog|store) for|find .+ on apple music|play .+ from (?:apple music|catalog|store))\s+(.+)/i)
    || msg.match(/(?:search for|find|play)\s+(.+?)\s+(?:on|from|in)\s+apple music/i)
  if (catalogMatch) return { tool: 'searchAndPlayCatalog', args: { query: catalogMatch[1].trim() } }

  if (/^(louder|volume up|turn (it |the volume )?up|turn up the volume|(volume|awaaz|awaz|sound|sur) (vadha|badha|tej kar| tez kar|wadha|zyada kar)( do| de| dyo)?|(vadha|badha|tej kar) (do |de )?(volume|awaaz|sound))$/.test(msg))
    return { tool: 'setVolume', args: { level: '__UP__' } }
  if (/^(quieter|volume down|lower|turn (it |the volume )?down|turn down the volume|(volume|awaaz|awaz|sound|sur) (kam|ghata|ghatt|halki|low) ?(kar)?( do| de| dyo)?|(kam|ghata) (karo |kar do )?(volume|awaaz|sound))$/.test(msg))
    return { tool: 'setVolume', args: { level: '__DOWN__' } }
  if (/^(mute|mute music|awaaz band|sound band|chup|silent kar( do| de)?|volume band)$/.test(msg))
    return { tool: 'setVolume', args: { level: 0 } }
  const volMatch = msg.match(/^(?:volume|vol|awaaz|awaz|sound|set\s+vol(?:ume)?(?:\s+to)?)\s+(\d+)%?\s*(?:kar ?(?:do|de)?|set)?$/)
  if (volMatch)
    return { tool: 'setVolume', args: { level: parseInt(volMatch[1], 10) } }

  if (/^(undo|go back|revert)$/.test(msg))
    return { tool: '__UNDO__', args: {} }

  // current track query
  if (
    /^(what'?s playing|current song|current track|now playing|what song|what track)$/.test(msg) ||
    /what\s+(song|music|track|gaana)\s+(is\s+)?(playing|on|running|chal)/i.test(msg) ||
    /what\s*('s|\s+is)\s+(playing|on now)/i.test(msg) ||
    /which\s+(song|track)\s+is/i.test(msg) ||
    /kya\s+(chal|play)\s+raha/i.test(msg) ||
    /konsa\s+(gaana|song)\s+(chal|play)/i.test(msg)
  )
    return { tool: 'getCurrentTrack', args: {} }

  return null
}

export function resolveMedia(userMessage, lastTool = null, ctx = {}) {
  const { phoneTarget, alias, stripped } = extractDeviceAlias(userMessage)

  const result = resolveMediaLocal(stripped, lastTool, ctx)
  if (!result || !phoneTarget || !PHONE_ROUTABLE.has(result.tool)) return result

  // route to phone command queue — alias resolved to canonical deviceId by executeTool
  const action = result.args.action || 'play'
  const query  = result.args.query  || ''
  return { tool: 'enqueuePhoneCommand', args: { deviceId: alias, action, query } }
}
