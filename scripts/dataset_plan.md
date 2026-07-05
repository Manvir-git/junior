# Junior Dataset Plan
> Structure: for each tool, every distinct output pattern needs its own examples with phrasing variations.
> Format per example: command phrasing → tool call → real output → think_before + think_after + response
> Returns are verbatim strings from source code.

---

## 1. playMusic (action: play)

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Shuffling N tracks by ArtistName"` | Artist in library, shuffled queue | 5 |
| `"Playing playlist: PlaylistName"` | Playlist matched | 4 |
| `"Playing album: AlbumName (N tracks)"` | Album matched | 3 |
| `"Playing: SongName by ArtistName"` | Single song matched | 4 |
| `"Playing N contextLabel tracks on Apple Music"` | Generic query → personalized queue | 3 |
| `"Playing N contextLabel tracks on Spotify"` | AM failed, Spotify fallback | 2 |
| `"Playing on YT Music — contextLabel"` | Both AM + Spotify failed | 2 |
| `"Playing your library shuffled"` | Last resort | 1 |
| `"Couldn't find a playlist named X in your library."` | Playlist not found | 3 |
| `"No music found for: query"` | Nothing anywhere | 2 |
| `"⏳ X isn't in your library yet — adding N tracks..."` | Catalog add in progress, lib empty | 2 |
| `"▶ Playing N X tracks from library. Adding N more... in background."` | Mixed lib+catalog | 2 |

**Subtotal (play): 33**

## 1b. playMusic (action: download)

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"⬇ Downloading \"SongName\" to your device."` | Success | 4 |
| `"\"SongName\" is already downloaded or not available for download."` | Already done / unavailable | 2 |
| `"\"SongName\" not found in Apple Music catalog."` | Catalog miss | 2 |
| `"Could not find \"query\" in Apple Music catalog."` | iTunes API miss | 2 |
| `"iTunes lookup failed: message"` | Network error | 1 |

**Subtotal (download): 11**

## 1c. playMusic (action: suggest_downloads)

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Your most-played songs (worth downloading):\n1. ..."` | Has listening history | 4 |
| `"No listening history found yet."` | Registry empty | 2 |

**Subtotal (suggest_downloads): 6**

**Total playMusic: 50**

---

## 2. controlMusic

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Music: pause"` | Paused | 4 |
| `"Music: play"` | Resumed | 3 |
| `"Music: next"` | Skipped | 4 |
| `"Music: previous"` | Went back | 3 |
| `"Music: stop"` | Stopped | 2 |

**Total: 16**

---

## 3. getCurrentTrack

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Playing: SongName — ArtistName \| AlbumName"` | Currently playing | 4 |
| `"Paused: SongName — ArtistName"` | Paused on a song | 3 |
| `"Nothing playing"` | Stopped / not open | 3 |

**Total: 10**

---

## 4. setVolume

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Volume set to N%"` (high, e.g. 80%) | Turned up | 3 |
| `"Volume set to N%"` (low, e.g. 20%) | Turned down | 3 |
| `"Volume set to 0%"` | Muted | 2 |
| `"Volume set to 50%"` | Set to specific number | 3 |

**Total: 11**

---

## 5. setRepeatMode

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Repeating this song"` | Loop one | 4 |
| `"Repeating the playlist"` | Loop all | 3 |
| `"Repeat off"` | Disabled | 3 |

**Total: 10**

---

## 6. setShuffleMode

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Shuffle on"` | Enabled | 4 |
| `"Shuffle off"` | Disabled | 3 |

**Total: 7**

---

## 7. likeTrack

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"❤️ Saved \"SongName\" by Artist as a favourite..."` (current track) | Liked playing track | 4 |
| `"❤️ Saved \"SongName\" by Artist as a favourite..."` (named song) | Liked named song | 3 |
| `"❌ No track is playing right now."` | Nothing playing | 2 |

**Total: 9**

---

## 8. loveCurrentTrack

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"❤️ Loved the current track"` | Hearted in Apple Music | 4 |
| `"💔 Removed from favourites"` | Unhearted | 3 |

**Total: 7**

---

## 9. rateCurrentTrack

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Rated 5 stars"` (verify at runtime) | High rating | 3 |
| `"Rated 3 stars"` | Mid rating | 2 |
| `"Rated 0 stars"` | Cleared rating | 2 |

**Total: 7**

---

## 10. addToPlaylist

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Added \"SongName\" to playlist \"PlaylistName\""` (existing) | Added to existing | 4 |
| `"Added \"SongName\" to playlist \"PlaylistName\""` (new playlist created) | Created new + added | 3 |
| `"❌ Nothing is playing right now"` | Nothing playing | 2 |

**Total: 9**

---

## 11. addToQueue

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Added \"SongName\" to Up Next"` (verify at runtime) | Added to queue | 4 |
| Nothing playing error | Not playing | 2 |

**Total: 6**

---

## 12. createSmartPlaylist

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success with N tracks | Playlist created | 4 |
| Error (iTunes API failed) | No results | 2 |

**Total: 6**

---

## 13. sharePlaylist

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success (verify at runtime) | Copied to Spotify | 3 |
| Playlist not found | Wrong name | 2 |

**Total: 5**

---

## 14. setAudioOutput

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"🔊 Audio output switched to: DeviceName"` | Switched successfully | 4 |
| `"Device \"X\" not found. Available outputs:\n..."` | Device not found, shows list | 3 |
| `"SwitchAudioSource not installed."` | Tool missing | 1 |

**Total: 8**

---

## 15. listAudioOutputs

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Available audio outputs:\n..."` | Shows device list | 3 |
| `"SwitchAudioSource not installed."` | Tool missing | 1 |

**Total: 4**

---

## 16. playSpotify

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"▶ Playing \"SongName\" by Artist on Spotify"` | Found and playing | 4 |
| `"▶ Playing on Spotify"` | Generic resume | 3 |
| `"Opened Spotify — couldn't find \"X\" automatically."` | Search failed | 2 |

**Total: 9**

---

## 17. searchAndPlayYT / controlYTMusic / getCurrentYTTrack

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Searching YouTube Music for \"query\"..."` | Play on YT Music | 4 |
| `"YouTube Music: pause"` / `"YouTube Music: next"` etc. | Control YT Music | 4 |
| `{title, artist}` — track found | What's playing on YT | 3 |
| `{title:"Nothing playing"}` | Nothing on YT | 2 |

**Total: 13**

---

## 18. playMoreLikeThis

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Shuffling N tracks by ArtistName"` (artist from current track) | Found similar | 3 |
| `"⏳ not in library..."` | Needs catalog add | 2 |
| `"Nothing is playing right now."` | Not playing | 2 |

**Total: 7**

---

## 19. sendWhatsAppMessage

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"✅ WhatsApp message sent to ContactName."` | Sent confirmed | 5 |
| `"Opened WhatsApp for ContactName — message pre-filled..."` | Opened, uncertain | 3 |
| `"Contact \"X\" not found in Contacts."` | NOT_FOUND | 3 |
| `"No phone number found for \"X\" in Contacts."` | NO_PHONE → suggest saving number | 2 |
| `"❌ Contacts access blocked.\n\nFix: ..."` | Permission denied | 2 |

**Total: 15**

---

## 20. getIMessageChats

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Name \| last message\nName2 \| ..."` | Has conversations | 4 |
| `"No conversations found."` | Empty | 2 |
| `"❌ Could not read iMessage chats: ...\nMake sure Full Disk Access..."` | Permission denied | 2 |

**Total: 8**

---

## 21. readIMessages

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"handle: message\nme: reply\n..."` | Messages found | 5 |
| `"No messages found for: ContactName"` | Contact not in chats | 3 |
| `"❌ Could not read messages: ..."` | Permission error | 2 |

**Total: 10**

---

## 22. sendIMessage

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"✅ iMessage sent to ContactName."` | Sent | 5 |
| `"❌ Could not send iMessage: ...\nMake sure Messages is signed in..."` | Failed | 2 |

**Total: 7**

---

## 23. deleteIMessageChat

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"✅ Deleted iMessage conversation with ContactName."` | Deleted | 3 |
| `"⚠️ Delete may not have worked..."` | Uncertain | 2 |
| `"❌ Could not delete... Make sure Accessibility permission..."` | Failed | 2 |

**Total: 7**

---

## 24. summarizeEmails

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"N unread emails:\n1. [id:xxx] sender — \"subject\"...\nReply with a number..."` | Has emails | 5 |
| `"0 unread emails."` | Inbox empty | 3 |

**Total: 8**

---

## 25. fetchEmail

| Output pattern | Meaning | Phrasings |
|---|---|---|
| JSON with body (plain email) | Read email content | 4 |
| JSON with body + attachments | Email has PDF/DOCX | 3 |

**Total: 7**

---

## 26. searchEmails

| Output pattern | Meaning | Phrasings |
|---|---|---|
| JSON array with results | Found matching emails | 4 |
| Empty array `[]` | No matches | 2 |

**Total: 6**

---

## 27. getLatestEmails

| Output pattern | Meaning | Phrasings |
|---|---|---|
| JSON array with 1 email (full content) | Got latest | 4 |
| JSON array filtered by sender | Latest from person | 3 |
| Empty array `[]` | None found | 2 |

**Total: 9**

---

## 28. sendEmail

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"📧 Ready to send:\n To: ...\n Subject: ...\n---\nbody\n---\nReply 'yes' to send."` (new email) | Draft ready | 5 |
| `"📧 Ready to send:..."` with `Thread:` line (reply) | Reply draft ready | 4 |
| `"📧 Ready to send:..."` with `Attachments:` line | Email with attachment | 3 |
| `"❌ Cannot compose email: no valid recipient address."` | Missing/invalid to | 2 |

**Total: 14**

---

## 29. loadContext

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Key-value text (person found via slash syntax) | Person info retrieved | 5 |
| Key-value text (category loaded) | Full category data | 4 |
| `"people/karam: null"` | Key doesn't exist | 3 |
| Empty / minimal result | Category empty | 2 |

**Total: 14**

---

## 30. addMemory

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Added category/key.field = \"value\""` | Saved new fact | 5 |
| `"Field \"field\" already exists for key. Use updateMemory to change it."` | Duplicate — wrong tool | 3 |

**Total: 8**

---

## 31. updateMemory

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Updated category/key.field = \"value\""` | Field updated | 5 |
| `"Added category/key.field = \"value\""` (upsert) | Field was new, added | 3 |
| `"Category \"X\" does not exist."` | Wrong category | 2 |

**Total: 10**

---

## 32. deleteMemory

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Deleted field \"field\" from category/key"` | Field deleted | 4 |
| `"Deleted category/key entirely"` | Whole entry gone | 3 |
| `"Key \"X\" not found in category."` | Key missing | 2 |
| `"Field \"X\" not found for key."` | Field missing | 2 |

**Total: 11**

---

## 33. getCalendarEvents

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"EventTitle at HH:MM:SS AM/PM\nEvent2..."` | Events found | 5 |
| `"No events found."` | Free day | 3 |

**Total: 8**

---

## 34. createCalendarEvent

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Event created: EventTitle"` | Created | 5 |

**Total: 5** *(all same output, vary by: different titles, times, durations, notes)*

---

## 35. createReminder

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Reminder created: \"title\" at date/time"` | With time | 5 |
| `"Reminder created: \"title\""` | No time set | 3 |

**Total: 8**

---

## 36. findFile

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Found N file(s) for \"X\":\n1. *name* — date, size\n   /path\n...\nNewest: *name*. Reply with a number..."` | Files found | 5 |
| `"No files found for \"X\"."` | Nothing found | 3 |

**Total: 8**

---

## 37. searchFiles

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Numbered list of files | Results found | 5 |
| `"No files found matching those criteria."` | No match | 2 |
| `"Search failed — check the directory path."` | Bad path | 1 |

**Total: 8**

---

## 38. readFile

| Output pattern | Meaning | Phrasings |
|---|---|---|
| File text content (plain text) | Read successfully | 3 |
| Extracted text (PDF/DOCX) | Document read | 3 |
| Throws `"File not found: /path"` | Missing file | 2 |

**Total: 8**

---

## 39. writeFile

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"File written to /path"` | Saved | 4 |

**Total: 4**

---

## 40. getFileMetadata

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Key-value metadata lines (PDF with pages/author) | Metadata found | 3 |
| Key-value metadata lines (image with GPS) | Photo metadata | 3 |
| `"No metadata found for filename"` | No useful metadata | 2 |
| `"File not found: /path"` | Missing | 2 |

**Total: 10**

---

## 41. sendFileTelegram

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success string (verify at runtime) | File sent | 4 |
| `"❌ Chat ID not available — send a message first..."` | No chatId | 2 |

**Total: 6**

---

## 42. openApp

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"✅ Opened Google Chrome"` | Chrome opened | 3 |
| `"✅ Opened VS Code"` | VS Code opened | 3 |
| `"✅ Opened Spotify"` | Spotify opened | 2 |
| `"✅ Opened Terminal"` | Terminal opened | 2 |
| `"✅ Opened AppName"` (other apps) | Other apps | 2 |

**Total: 12**

---

## 43. openURL

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Opened URL in AppName"` (specific browser) | Opened in browser | 4 |
| `"Opened URL"` (default browser) | Default browser | 4 |

**Total: 8**

---

## 44. getBatteryStatus

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"87% — Charging"` | Plugged in, high % | 3 |
| `"43% — Battery Power"` | On battery, mid % | 3 |
| `"12% — Battery Power"` | Low battery | 3 |
| `"100% — AC Power"` | Fully charged | 2 |

**Total: 11**

---

## 45. getWifiNetwork

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"NetworkName"` | Connected | 4 |
| `"Not connected"` | No wifi | 2 |

**Total: 6**

---

## 46. getDiskSpace

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Disk: 500GB total, 120GB free (76% used)"` | Normal space | 3 |
| `"Disk: 500GB total, 8GB free (98% used)"` | Almost full | 3 |

**Total: 6**

---

## 47. getSystemStats

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Disk: ...\nRAM: XGB used / XGB total...\nCPU: X% user..."` (normal) | Healthy system | 4 |
| Same but high RAM/CPU | System under load | 3 |

**Total: 7**

---

## 48. lockScreen

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"🔒 Screen locked."` | Locked | 5 |

**Total: 5**

---

## 49. takeScreenshot

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Screenshot saved: /tmp/junior_chrome_ts.png"` | Local save | 4 |
| Telegram send result (sendToTelegram=true) | Sent to phone | 3 |

**Total: 7**

---

## 50. getClipboard

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Clipboard text content (URL) | Has URL | 3 |
| Clipboard text content (code/text) | Has text | 3 |
| `"(clipboard is empty)"` | Nothing copied | 2 |

**Total: 8**

---

## 51. setClipboard

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"✅ Copied to clipboard: \"preview...\""` | Copied | 4 |

**Total: 4**

---

## 52. getProcessInfo

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"\"node\" is running:\nnode — PID: 1234 \| CPU: 2.1% \| RAM: 180MB..."` | Process found | 4 |
| `"No process found matching \"X\". It is not running."` | Not running | 3 |
| `"Top processes by memory:\nChrome — PID:... \| RAM: 800MB\n..."` | Top memory users | 4 |

**Total: 11**

---

## 53. getRunningApps

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Running apps:\nChrome, VS Code, Spotify, ..."` | Apps listed | 4 |

**Total: 4**

---

## 54. runShellCommand

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Command output (lsof port check) | Port open/closed | 3 |
| Command output (ping result) | Network reachable | 3 |
| Command output (git status) | Git output | 3 |
| `"(command ran, no output)"` | Silent success | 2 |
| `"❌ Command failed: errorMsg"` | Command errored | 3 |
| `"❌ Command blocked for safety..."` | Blocked by blocklist | 2 |

**Total: 16**

---

## 55. setDarkMode

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success (verify at runtime) | Dark mode on | 4 |
| Success | Light mode on | 3 |

**Total: 7**

---

## 56. setBrightness

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success (verify at runtime) | Brightness set | 4 |

**Total: 4**

---

## 57. setDoNotDisturb

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success — enabled | DND on | 4 |
| Success — disabled | DND off | 3 |

**Total: 7**

---

## 58. toggleWifi

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success — off | Wifi turned off | 3 |
| Success — on | Wifi turned on | 3 |

**Total: 6**

---

## 59. toggleBluetooth

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Success — off | BT off | 3 |
| Success — on | BT on | 3 |

**Total: 6**

---

## 60. setVSCodeSetting

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"✅ VS Code: workbench.colorTheme = \"One Dark Pro\""` | Theme changed | 3 |
| `"✅ VS Code: editor.fontSize = 16"` | Font size changed | 3 |
| `"✅ VS Code: editor.wordWrap = \"on\""` | Word wrap toggled | 2 |

**Total: 8**

---

## 61. getCurrentDateTime

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Date+time string (verify format at runtime) | Current time | 5 |

**Total: 5**

---

## 62. getMacActivity

| Output pattern | Meaning | Phrasings |
|---|---|---|
| Activity summary with apps + time (verify at runtime) | Has activity | 4 |
| Minimal / no activity | Idle | 2 |

**Total: 6**

---

## 63. getHabitTrends

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"📊 Habit Trends...\nFocus: Xmin/day...\nHRV: ...\n..."` (good trends) | Improving | 3 |
| Same format (declining trends) | Getting worse | 3 |
| `"No habit data yet — need a few days of activity."` | No data | 2 |

**Total: 8**

---

## 64. updateJobProfile

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"✅ Job profile updated: skills = ..."` | Skills updated | 3 |
| `"✅ Job profile updated: linkedin = ..."` | LinkedIn updated | 2 |
| `"✅ Job profile updated: summary = ..."` | Bio updated | 2 |

**Total: 7**

---

## 65. processOutreach

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"📧 Outreach drafted\nCompany: X\nRole: X\nTo: email...\nPreview:\n..."` | Draft ready | 4 |
| `"❌ error"` | JD parsing failed | 2 |

**Total: 6**

---

## 66. setJuniorMode

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Mode set to active: full awareness..."` | Active mode | 3 |
| `"Mode set to silent: quiet..."` | Silent mode | 4 |
| `"Mode set to private: screen reading off"` | Private mode | 3 |

**Total: 10**

---

## 67. sendPushNotification

| Output pattern | Meaning | Phrasings |
|---|---|---|
| `"Push sent to iPhone"` | Success | 4 |
| `"Push failed: error"` | Failed | 2 |

**Total: 6**

---

## Grand Total

| Category | Tools | Examples |
|---|---|---|
| Apple Music | playMusic, controlMusic, getCurrentTrack, setVolume, setRepeat, setShuffle, likeTrack, loveTrack, rateTrack, addToPlaylist, addToQueue, createSmartPlaylist, sharePlaylist, setAudioOutput, listAudioOutputs, playMoreLikeThis | **163** |
| Spotify / YT Music | playSpotify, searchAndPlayYT, controlYTMusic, getCurrentYTTrack | **22** |
| Messaging | sendWhatsApp, getIMessageChats, readIMessages, sendIMessage, deleteIMessageChat | **47** |
| Email | summarizeEmails, fetchEmail, searchEmails, getLatestEmails, sendEmail | **44** |
| Memory | loadContext, addMemory, updateMemory, deleteMemory | **43** |
| Files | findFile, searchFiles, readFile, writeFile, getFileMetadata, sendFileTelegram | **44** |
| System — info | getBattery, getWifi, getDiskSpace, getSystemStats, getProcessInfo, getRunningApps, getMacActivity, getCurrentDateTime | **53** |
| System — control | openApp, openURL, lockScreen, takeScreenshot, getClipboard, setClipboard, setDarkMode, setBrightness, setDND, toggleWifi, toggleBT, setVSCodeSetting, runShellCommand | **93** |
| Calendar / Reminders | getCalendarEvents, createCalendarEvent, createReminder | **21** |
| Habits / Jobs | getHabitTrends, updateJobProfile, processOutreach | **21** |
| Junior itself | setJuniorMode, sendPushNotification | **16** |
| **TOTAL** | **67 tools** | **~567** |

---

## How to read the counts
Each row in a tool's table = one distinct **output scenario**.
The number in "Phrasings" = how many different user commands produce that scenario.
Each row becomes N training examples, all with the same tool output but different user phrasings.

567 base examples. You decide how many Hindi/Punjabi variation rewrites to add on top.
