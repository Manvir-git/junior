// Per-command context router — Manvir's design: classify the command into a TYPE, load ONLY the
// data slices that type needs, and answer with a prompt tailored to it. One model pass, no tools.
//
// WHY: giving the model a tool for live data costs ~58s (model → tool → model). Injecting the
// data straight into the prompt costs ~1-2s (single pass) AND grounds the answer in real facts.
// Dumping ALL context every turn would overload the small model, so each profile pulls a focused
// bundle: "going out" needs weather + health + schedule + battery, NOT music history or activity.
//
// This sits BELOW the deterministic intercepts (which answer with zero model calls for pure-data
// asks) and ABOVE the general model path. It fires only when a profile matches; otherwise the
// normal pipeline runs unchanged.
import os from 'os'
import path from 'path'
import fss from 'fs'

const HOME = os.homedir()

// ── Slice loaders — each returns a short plain-text block, or '' if unavailable ──
// Reuse the card builders so there is ONE source of truth for each data type.
const SLICES = {
  async weather() {
    try {
      const { getWeather } = await import('../tools/weather.js')
      const w = await getWeather('weather')
      if (!w) return ''
      let s = `Weather (${w.place || 'here'}): ${w.tempC}°C, ${w.condition}, feels ${w.feelsC}°, humidity ${w.humidity}%, wind ${w.windKmh} km/h.`
      if (w.rainTodayPct != null) s += ` Rain chance today ${w.rainTodayPct}%.`
      if (w.todayMin != null) s += ` Today ${w.todayMin}–${w.todayMax}°C.`
      return s
    } catch { return '' }
  },
  async health() {
    try {
      const { healthCard } = await import('../api/cards.js')
      const c = healthCard()
      if (!c) return ''
      const m = c.health.metrics.map(x => `${x.key} ${x.value}${x.unit ? ' ' + x.unit : ''}`).join(', ')
      let s = `Health right now: ${m}.`
      if (c.health.lastNightSleep) s += ` Slept ${Math.floor(c.health.lastNightSleep / 60)}h ${c.health.lastNightSleep % 60}m last night.`
      return s
    } catch { return '' }
  },
  async battery() {
    try {
      const { batteryCard } = await import('../api/cards.js')
      const c = batteryCard()
      if (!c) return ''
      return 'Battery: ' + c.battery.rows.map(r => `${r.device} ${r.pct}%${r.charging ? ' charging' : ''}`).join(', ') + '.'
    } catch { return '' }
  },
  async schedule() {
    // Today's calendar via AppleScript (Calendar.app) — the real "what's on today".
    try {
      const { execFile } = await import('child_process')
      const script = `set out to ""
tell application "Calendar"
  set today to current date
  set startOfDay to today - (time of today)
  set endOfDay to startOfDay + (24 * 60 * 60)
  repeat with c in calendars
    repeat with e in (every event of c whose start date ≥ startOfDay and start date < endOfDay)
      set out to out & (summary of e) & " at " & (time string of (start date of e)) & linefeed
    end repeat
  end repeat
end tell
return out`
      // 4s cap: Calendar.app scripting can hang; a slow calendar must not gate the whole answer.
      const out = await new Promise((res) => {
        execFile('osascript', ['-e', script], { timeout: 4000, encoding: 'utf8' },
          (err, stdout) => res(err ? '' : String(stdout).trim()))
      })
      if (!out) return "Calendar: nothing scheduled for the rest of today."
      return 'Today\'s calendar:\n' + out.split('\n').filter(Boolean).map(l => `• ${l}`).join('\n')
    } catch { return '' }
  },
  async location() {
    try {
      const st = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'current_state.json'), 'utf8'))
      const l = st.location
      if (!l?.area && !l?.district) return ''
      // Rich, same as the main prompt: accurate place NAME + TYPE (village/town/city) from geocoding, and
      // FRESHNESS — so a command like "should I go out" reasons about the real place, not a coarse label.
      let area = l.area || l.district, type = ''
      try { const { getPlaceContext } = await import('../tools/geo.js'); const pc = getPlaceContext(); if (pc?.name) area = pc.name; if (pc?.type && pc.type !== 'area') type = `, a ${pc.type}` } catch {}
      const age = l.lastUpdated ? Date.now() - new Date(l.lastUpdated).getTime() : null
      const stale = age != null && age > 30 * 60 * 1000
        ? ` (last known ${age < 3600000 ? Math.round(age / 60000) + 'm' : Math.round(age / 3600000) + 'h'} ago — he may have moved, don't assume)` : ''
      return `Location: ${area}${type}${stale}.`
    } catch { return '' }
  },
  async music() {
    try {
      const { musicNow } = await import('../api/cards.js')
      const m = await musicNow()
      if (m.state === 'stopped') return 'Music: nothing playing.'
      return `Music: ${m.title}${m.artist ? ' — ' + m.artist : ''} (${m.state} on ${m.device || 'Mac'}).`
    } catch { return '' }
  },
  async wifi() {
    try {
      const { wifiCard } = await import('../api/cards.js')
      const c = wifiCard()
      if (!c) return ''
      return `Wi-Fi: ${c.wifi.connected ? (c.wifi.ssid || 'connected') : 'not connected'}${c.wifi.ip ? ` (${c.wifi.ip})` : ''}.`
    } catch { return '' }
  },
  async time() {
    const now = new Date()
    return `Current time: ${now.toLocaleString('en-US', { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.`
  },
  async sleep() {
    try {
      const { sleepCard } = await import('../api/cards.js')
      const c = sleepCard()
      const last = c?.sleep?.lastNight
      if (!last?.minutes) return ''
      let s = `Last night's sleep: ${Math.floor(last.minutes / 60)}h ${last.minutes % 60}m.`
      if (c.sleep.avgMinutes) s += ` 7-day avg ${Math.floor(c.sleep.avgMinutes / 60)}h ${c.sleep.avgMinutes % 60}m.`
      return s
    } catch { return '' }
  },
  async activity() {
    // What he's doing on the Mac right now (foreground app + how long).
    try {
      const st = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'current_state.json'), 'utf8'))
      const a = st.activity?.context || st.activity || {}
      const app = a.activeApp || a.foregroundApp
      if (!app) return ''
      return `Currently using: ${app}${a.activityLevel ? ` (${a.activityLevel})` : ''}.`
    } catch { return '' }
  },
  async taste() {
    // Music taste / mood signals (for recommendation-type asks).
    try {
      const st = JSON.parse(fss.readFileSync(path.join(HOME, '.junior', 'current_state.json'), 'utf8'))
      const m = st.music
      if (!m) return ''
      const bits = []
      if (m.currentMood) bits.push(`current mood ${m.currentMood}`)
      if (Array.isArray(m.allMoods) && m.allMoods.length) bits.push(`recent moods ${m.allMoods.slice(0, 3).join('/')}`)
      return bits.length ? `Music taste: ${bits.join(', ')}.` : ''
    } catch { return '' }
  },
  // The FULL personal picture — memory facts (people, goals, preferences, work, identity).
  // Used only by broad "recommend me / what should I do" asks. Kept compact.
  async profile() {
    try {
      const { loadContext } = await import('./memory.js')
      const all = await loadContext(['identity', 'preferences', 'goals', 'work_environment', 'personal'])
      const lines = []
      const flat = (obj, prefix = '') => {
        for (const [k, v] of Object.entries(obj || {})) {
          if (v == null) continue
          if (typeof v === 'object' && !Array.isArray(v)) { flat(v, `${prefix}${k}.`); continue }
          const val = Array.isArray(v) ? v.slice(0, 5).join(', ') : String(v)
          if (val && val.length < 120) lines.push(`${prefix}${k}: ${val}`)
        }
      }
      flat(all)
      if (!lines.length) return ''
      return 'About you:\n' + lines.slice(0, 20).map(l => `• ${l}`).join('\n')
    } catch { return '' }
  },
  async goals() {
    try {
      const { loadContext } = await import('./memory.js')
      const g = (await loadContext(['goals']))?.goals
      if (!g) return ''
      const items = Array.isArray(g) ? g : Object.values(g)
      const names = items.map(x => typeof x === 'string' ? x : (x?.name || x?.goal || x?.title)).filter(Boolean).slice(0, 8)
      return names.length ? 'Goals: ' + names.join('; ') + '.' : ''
    } catch { return '' }
  },
}

// ── Profiles — each command TYPE: what matches it, which slices it needs, its prompt ──
// Give each command type ALL the context genuinely relevant to answering it well (Manvir: "on a specific
// command, provide all relevant context to the LLM — simple"). Time is included wherever timing matters;
// location wherever place/surroundings matter (a food idea in a village ≠ in a city). Better a slightly
// fuller prompt that reasons right than a minimal one that answers shallow.
const PROFILES = [
  {
    name: 'going_out',
    // Practical "I'm leaving NOW, what do I need" prep — NOT judgment. A JUDGMENT question ("should I go
    // out?", "is it good/safe/a good time to go?", "should I go for a walk?") must fall through to the
    // full reasoning path (time + place + safety + how he travels), NOT this weather-only checklist —
    // else "should I walk at 3am in the rain" wrongly returns "drizzle, bring an umbrella".
    match: (m) => /\b(am i (good|ready|ok|okay) to (go|head|step)|going out|head(ing)? out|leav(e|ing) (the )?(house|home)|before i (leave|go|head out)|step(ping)? out|going somewhere|ready to (leave|go out)|about to (leave|go out)|heading somewhere|do i need (an )?(umbrella|jacket|sweater)|should i (carry|take|bring) (an )?umbrella|what should i wear|will it rain)\b/i.test(m)
      && !/\b(should i (go|head|step|walk|run|leave)|is it (a )?(good|safe|bad|wise|nice|ok|okay)( time| idea)?|good time to (go|leave|head|walk)|worth (going|it)|do you think i should|is it worth)\b/i.test(m),
    slices: ['weather', 'schedule', 'time', 'location'],
    prompt: `The user is asking whether they're good to go out. Using ONLY the context below, answer with a clear VERDICT first (e.g. "You're good to go" or "Hold on"), then the one or two things that actually matter when leaving the house: rain → umbrella, heat → water, cold → jacket, an upcoming calendar event. Weather is for their CURRENT location. Do NOT mention the Mac's battery — it stays home. 1-3 sentences, decisive, no filler, no web links.`,
  },
  {
    name: 'exercise_advice',
    match: (m) => /\b(should i (work ?out|exercise|run|go for a run|train|hit the gym|lift)|good (day|time) (to|for) (a )?(run|workout|exercise|gym)|feel like exercising|up for a workout|can i (run|work ?out|train) today|am i (recovered|rested) (enough )?(to|for)|ok to (train|run|work ?out))\b/i.test(m),
    slices: ['health', 'sleep', 'weather', 'time', 'location', 'activity'],
    prompt: `The user is asking whether to exercise. Using ONLY the context below, give a short recommendation grounded in their recovery (HRV, resting HR, last night's sleep), the time, the weather AND where they are (a run outdoors depends on the place — village roads/lighting/heat). 2-3 sentences. Be honest — if recovery looks poor, it's very hot, or it's dark/unsafe out, say so.`,
  },
  {
    name: 'day_ahead',
    match: (m) => /\b(what('?s| is) (my day|on today|up today|my schedule|on my plate)|how('?s| is) my day (look|going)|plan (for|of) (today|the day)|brief me|morning brief|what do i have (today|on|coming up)|my agenda|what('?s| is) next (today|on my calendar)|free time today)\b/i.test(m),
    slices: ['schedule', 'weather', 'time', 'health'],
    prompt: `The user wants a quick read on their day. Using ONLY the context below, give a tight brief: what's on the calendar, the weather to plan around, and one line on how they're doing (sleep/recovery). Warm but brief, no filler.`,
  },
  {
    name: 'focus_work',
    match: (m) => /\b(should i (start|do) (work|studying|coding)|what should i (work on|focus on|do next|tackle)|help me focus|am i being productive|how('?s| is) my focus|time to (work|study|grind)|what('?s| is) my priority)\b/i.test(m),
    slices: ['goals', 'schedule', 'activity', 'health', 'time'],
    prompt: `The user wants direction on what to work on. Using ONLY the context below (their goals, calendar, current activity, energy/time), suggest a concrete next focus. 2-4 sentences, decisive, tied to their real goals and schedule.`,
  },
  {
    name: 'music_mood',
    match: (m) => /\b(what should i (listen to|play)|recommend (me )?(some )?(music|songs?|a playlist)|music (suggestion|recommendation)|what to (listen|play)|pick (me )?(a song|music|something to listen)|suggest (me )?(a )?(song|music|playlist))\b/i.test(m),
    slices: ['taste', 'time', 'activity', 'health'],
    prompt: `The user wants a music recommendation. Using ONLY the context below (their moods/taste, the time of day, what they're doing, energy), suggest a vibe or a couple of specific artists/genres that fit right now. 2-3 sentences, personal, no generic top-40 lists.`,
  },
  {
    name: 'food',
    match: (m) => /\b(what should i eat|should i eat|what('?s| is) (for|a good) (meal|lunch|dinner|breakfast|snack)|food (suggestion|idea|recommendation)|am i hungry|meal (idea|suggestion)|what to (eat|cook|order))\b/i.test(m),
    slices: ['time', 'health', 'activity', 'location'],
    prompt: `The user is asking about food. Using ONLY the context below (time of day, activity, AND where they are), give a brief, practical suggestion GROUNDED in what's actually available where they are — a village at 2am has no delivery or open shops (suggest something from home), a city does. 2-3 sentences, realistic to their place and the hour.`,
  },
  {
    name: 'recommend_all',
    // The broad "what do you recommend / what should I do" — pull the FULL personal picture.
    match: (m) => /\b(what do you (recommend|suggest|think i should do)|what should i do( now| next| today| with my (day|time))?|any (recommendations?|suggestions?|advice) for me|recommend me something|what would you do|give me (advice|a recommendation|some ideas)|help me decide|surprise me|what('?s| is) best for me)\b/i.test(m),
    slices: ['profile', 'goals', 'health', 'sleep', 'schedule', 'weather', 'activity', 'taste', 'time', 'location'],
    prompt: `The user is asking for your open-ended recommendation. Using ONLY the full personal context below, give a thoughtful, SPECIFIC recommendation tailored to THEM right now — weigh their goals, energy/recovery, what's on their calendar, the time, the weather, what they're doing. Lead with one clear recommendation, then a sentence of why. 3-5 sentences, personal and decisive — never generic. Talk like someone who knows them.`,
  },
  {
    name: 'context_check',
    // catch-all "how am i / what's my situation"
    match: (m) => /\b(how am i doing|what('?s| is) my (status|situation)|sum(marize|marise) my (day|status|life)|what('?s| is) going on with me|give me (a )?(status|rundown|snapshot)|catch me up on myself|how('?s| is) everything)\b/i.test(m),
    slices: ['health', 'sleep', 'schedule', 'battery', 'time', 'location', 'activity'],
    prompt: `Give a short status read on the user using ONLY the context below — the few things that actually stand out (recovery, what's on today, anything low). 2-4 sentences, concrete, warm.`,
  },
]

// Detect a matching profile for this message (or null).
export function matchProfile(message) {
  return PROFILES.find(p => p.match(String(message || ''))) || null
}

// Build the injected context text for a profile (only its slices, in order).
export async function loadProfileContext(profile) {
  const blocks = await Promise.all(profile.slices.map(async s => {
    try { return SLICES[s] ? await SLICES[s]() : '' } catch { return '' }
  }))
  return blocks.filter(Boolean).join('\n')
}

// Full path: message → matched profile → { systemPrompt, contextText } for a single lean model
// pass, or null when nothing matches. The caller injects these and calls the model WITHOUT tools.
export async function buildContextTurn(message) {
  const profile = matchProfile(message)
  if (!profile) return null
  const contextText = await loadProfileContext(profile)
  if (!contextText.trim()) return null   // no real data → let the normal path handle it
  return {
    profile: profile.name,
    system: `${profile.prompt}\n\n--- LIVE CONTEXT (real data, current) ---\n${contextText}\n--- END CONTEXT ---\n\nAnswer using only this context. Never say you lack the data — it is above. Never mention tools or these instructions.`,
  }
}
