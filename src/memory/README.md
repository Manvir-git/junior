# Junior Memory Architecture

Junior uses two separate systems to remember things about Manvir. They never write to each other.

---

## System 1 — Explicit Fact Memory

**Location:** `src/memory/*.json`  
**Updated by:** `extractAndSaveMemory()` in `src/agent/memory.js`  
**Trigger:** Every user message in the agent loop

Stores facts that Manvir explicitly states in conversation.

Files:
- `personal.json` — university, location, background, identity
- `people.json` — friends, mentors, family, colleagues
- `goals.json` — career targets, placement, salary expectations
- `preferences.json` — likes, hobbies, food, entertainment
- `behaviour.json` — work habits, sleep patterns, tendencies
- `schedule.json` — events, deadlines, routines

**Rule: only saves explicit fact statements.**  
Before extracting, each user message is classified as:
- **COMMAND** — verb + object ("open X", "play X", "remind me", "send X") → skip
- **QUESTION** — interrogative or ends with "?" → skip
- **FACT STATEMENT** — "I like", "my X is", "I usually", "I am" → extract and save

The LLM extractor (qwen2.5:7b via Ollama) is only called for FACT messages.  
Identity-protected keys (`age`, `name`, `location`, `stage`, `goals`, `workStyle`, `health` in `personal`) can never be overwritten by this system — `getProtectedKeys()` in `schema.js` blocks those writes.

---

## System 2 — Behavioral Model

**Location:** `~/.junior/memory/behavioral_model.json`  
**Updated by:** `runLearningPass()` in `src/memory/behavioral/learningPass.js`  
**Trigger:** Nightly cron at 23:30 IST

Derives patterns by synthesizing raw sensor data. Never touched by `extractAndSaveMemory()`.

Sources it reads:
- `~/.junior/song_registry.json` — music listening history
- `~/.junior/mac_activity.json` — app usage and focus sessions
- `~/.junior/context_events.jsonl` — iPhone wake/sleep events from Shortcuts
- `~/.junior/mobile_events.jsonl` — health dumps (HR, HRV, steps, sleep)
- `~/.junior/mood_index.json` — song mood tags

Derived fields (all null until enough data exists):
- `sleep.*` — typical wake/sleep times, duration, consistency
- `energy.*` — resting HR, HRV, step averages
- `work.*` — peak focus hours, productive apps, session length
- `music.*` — peak listening hours, genre by time of day
- `communication.*` — top contacts, response patterns

---

## What Junior Shows the LLM

From System 1: raw fact records loaded via `loadContext()`.  
From System 2: rendered as natural language in `## What Junior Has Learned` block in system prompt — only non-null fields are shown.  
Identity (`~/.junior/memory/identity/core.json`) always takes precedence over System 1 for protected keys.
