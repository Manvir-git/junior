# Junior Now Playing — Shortcut Setup

Writes the currently playing song to iCloud so Junior Logger can read it.

## Shortcut Name

`Junior Now Playing`

## Trigger

Shortcuts → Automation → **New Automation**:
- Trigger: **App** → select **Music** → "Is Opened"
- Also create a second automation: **App** → Music → "Playback starts"
- Run: **Immediately** | Ask Before Running: **OFF**

## Actions (in order)

**1. Get Current Song** *(Music category)*
- Action: `Get Current Song`
- Output variable: `CurrentSong`

**2. Text** *(build JSON)*
```
{
  "title": [CurrentSong - Title],
  "artist": [CurrentSong - Artist],
  "album": [CurrentSong - Album],
  "app": "Apple Music",
  "writtenAt": [Current Date - ISO 8601]
}
```
- For each `[variable]`: tap the field → Insert Variable → pick from list
- For `[Current Date - ISO 8601]`: Insert Variable → Current Date → tap the date chip → format → ISO 8601
- Output variable: `NowPlayingJSON`

**3. Save File** *(Files category)*
- File: `[NowPlayingJSON]`
- Destination: `iCloud Drive` → `Scriptable` → `Junior` → filename: `now_playing.json`
- Overwrite existing file: **ON**

## What It Does

Every time a song starts in Apple Music, this Shortcut runs silently in the background, writes one small JSON file to iCloud. Scriptable reads it within seconds on the next widget refresh or script run. Battery cost is negligible — one 200-byte file write per song change.

## Result in iCloud

```json
{
  "title": "Softly",
  "artist": "Karan Aujla",
  "album": "Harvard",
  "app": "Apple Music",
  "writtenAt": "2026-05-11T19:32:04Z"
}
```

File path on Mac:
```
~/Library/Mobile Documents/iCloud~dk~simonbs~Scriptable/Documents/Junior/now_playing.json
```

## How Junior Reads It

- `getLatestIphoneSnapshot()` reads `now_playing.json` and adds `currentlyPlaying` to the state if the file is < 10 minutes old.
- `ingestIphoneLog()` logs `music/song_played` events from entries where `music.fresh === true`.
- Entries older than 10 minutes are ignored — the file is treated as stale.

## Spotify / YouTube Music

Spotify does not trigger Music app automations. For Spotify:
- Create a separate automation: App → **Spotify** → Is Opened
- Same actions — "Get Current Song" still works while Spotify is the active media session
- Change `"app": "Apple Music"` to `"app": "Spotify"` in the Text action

## Troubleshooting

**Shortcut doesn't fire automatically:**
→ Settings → Shortcuts → Allow Untrusted Shortcuts must be ON  
→ The automation must have "Ask Before Running" set to OFF

**`writtenAt` is not ISO 8601:**
→ Tap the date variable chip → Format → ISO 8601 (not "Short", "Medium", etc.)

**File saves to wrong location:**
→ Tap the Save File action → navigate to: iCloud Drive → Scriptable → Junior  
→ Type filename manually: `now_playing.json`  
→ Toggle "Overwrite" ON — without this it creates `now_playing 2.json`, etc.
