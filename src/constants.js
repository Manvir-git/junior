/**
 * constants.js — single source of truth for every file path, field name,
 * timing value, and enum in Junior.
 *
 * Rules:
 *  - Never hardcode a ~/.junior path anywhere else — use FILES.*
 *  - Never hardcode a field name string anywhere else — use FIELDS.*
 *  - Never hardcode a cooldown/interval number anywhere else — use COOLDOWNS.* / TIMING.*
 *  - When adding a new data file, add it here first, then use it
 */

import { homedir } from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { readFileSync } from 'fs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── Product identity ──────────────────────────────────────────────────────────
// PRODUCT facts (like a copyright line) — distinct from the per-install OWNER, who is fully
// configurable via ~/.junior/profile.json. The creator never changes with the install; the
// owner always does. Junior only ever calls the OWNER "you"; it never tells anyone they are
// the creator unless the owner IS the creator.
export const PRODUCT = { name: 'Junior', creator: 'Manvir Singh' }

// ── Root directories ──────────────────────────────────────────────────────────

export const HOME             = homedir()
export const JUNIOR_DIR       = join(HOME, '.junior')         // ~/.junior

// ── LLM models (single source of truth — change the model HERE, nowhere else) ──
// Junior runs ONE local brain. Do not hardcode a model string anywhere else; import MODELS.* so we
// never silently load a second large model again. The brain is SWAPPABLE — set it in
// ~/.junior/models.json ({"brain":"...","embed":"..."}) or the JUNIOR_MODEL env, so a user can pick
// their own model without touching code (nothing hardcoded). Falls back to the shipped default.
const DEFAULT_BRAIN = 'hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M'
function _modelCfg() {
  try { return JSON.parse(readFileSync(join(JUNIOR_DIR, 'models.json'), 'utf8')) } catch { return {} }
}
const _mc = _modelCfg()
export const MODELS = {
  GEMMA: _mc.brain || process.env.JUNIOR_MODEL || DEFAULT_BRAIN,   // chat, voice, tools, reasoning, synthesis
  EMBED: _mc.embed || process.env.JUNIOR_EMBED_MODEL || 'nomic-embed-text',  // embeddings
}
// Ollama base URL — config-driven so it isn't hardcoded in ~40 fetch() calls. models.json
// {"ollamaUrl":"..."} or the OLLAMA_URL env override the local default.
export const OLLAMA_URL = _mc.ollamaUrl || process.env.OLLAMA_URL || 'http://localhost:11434'
export const SRC_DIR          = __dirname                      // repo/src
export const MEMORY_SRC       = join(SRC_DIR, 'memory')       // repo/src/memory (legacy — do not write here)
export const MEMORY_DIR       = join(JUNIOR_DIR, 'memory')    // ~/.junior/memory (computed + behavioral)
export const MEMORY_FACTS_DIR = join(JUNIOR_DIR, 'memory', 'facts')  // ~/.junior/memory/facts (user-stated facts)

// ── Data files ────────────────────────────────────────────────────────────────
// All runtime data lives under JUNIOR_DIR. Add new files here, nowhere else.

export const FILES = {

  // ── Current reference (real-time world state) ─────────────────────────────
  // world_state.json = the ONE file proactive + LLM reads for right-now context.
  // Built every 5 min by stateSynthesizer from the files below.
  WORLD_STATE:        join(JUNIOR_DIR, 'world_state.json'),
  CURRENT_STATE:      join(JUNIOR_DIR, 'current_state.json'),   // music/system/weather/location
  CURRENT_ACTIVITY:   join(JUNIOR_DIR, 'current_activity.json'),// activity/session/focus/health
  SCREEN_CONTEXT:     join(JUNIOR_DIR, 'screen_context.json'),  // app/window/errors
  STATE:              join(JUNIOR_DIR, 'state.json'),            // legacy — prefer CURRENT_STATE

  // ── Future reference (who Manvir is — synthesized memory) ────────────────
  // junior_memory.json = the ONE file LLM reads for identity/patterns/preferences.
  // Built nightly by memorySynthesizer from MEMORY_SRC files + behavioral model.
  JUNIOR_MEMORY:      join(JUNIOR_DIR, 'junior_memory.json'),
  MANVIR_PROFILE:     join(JUNIOR_DIR, 'manvir_profile.json'),  // legacy — prefer JUNIOR_MEMORY
  BEHAVIORAL_MODEL:   join(JUNIOR_DIR, 'memory', 'behavioral_model.json'),
  IDENTITY_CORE:      join(JUNIOR_DIR, 'memory', 'core.json'),
  IDENTITY_PEOPLE:    join(JUNIOR_DIR, 'memory', 'identity', 'people.json'),

  // ── Health ────────────────────────────────────────────────────────────────
  HEALTH_SUMMARY:     join(JUNIOR_DIR, 'health_summary.json'),
  HEALTH_HISTORY:     join(JUNIOR_DIR, 'health_history.json'),

  // ── Music ─────────────────────────────────────────────────────────────────
  SONG_REGISTRY:      join(JUNIOR_DIR, 'song_registry.json'),
  MOOD_INDEX:         join(JUNIOR_DIR, 'mood_index.json'),
  MUSIC_PROFILE:      join(JUNIOR_DIR, 'music_profile.json'),
  NOWPLAYING_EVENTS:  join(JUNIOR_DIR, 'nowplaying_events.jsonl'),
  MUSIC_EVENT_IDS:    join(JUNIOR_DIR, 'music_event_ids.jsonl'),  // dedup store for offline batch ingest
  WATCH_HISTORY:      join(JUNIOR_DIR, 'watch_history.jsonl'),    // Netflix/YouTube/Prime sessions from the watch watcher
  DAILY_ROUTINE:      join(JUNIOR_DIR, 'daily_routine.json'),     // Junior-designed recurring day plan
  PENDING_FOLLOWUP:   join(JUNIOR_DIR, 'pending_followup.json'),  // proactively-staged reply draft awaiting "send it"
  RESEARCH_NOTES:     join(JUNIOR_DIR, 'research_notes.txt'),     // findings saved by research→action tasks

  // ── Activity / focus logs ─────────────────────────────────────────────────
  FOCUS_EVENTS:       join(JUNIOR_DIR, 'focus_events.jsonl'),
  LIFE_LOG:           join(JUNIOR_DIR, 'life_log.jsonl'),
  MAC_ACTIVITY:       join(JUNIOR_DIR, 'mac_activity.json'),
  WEEKLY_FOCUS:       join(JUNIOR_DIR, 'weekly_focus_summary.json'), // decay output

  // ── Communication ─────────────────────────────────────────────────────────
  MOBILE_CHAT:        join(JUNIOR_DIR, 'mobile_chat.jsonl'),
  CONTEXT_EVENTS:     join(JUNIOR_DIR, 'context_events.jsonl'),

  // ── Notifications / feed ──────────────────────────────────────────────────
  NOTIFICATION_QUEUE: join(JUNIOR_DIR, 'notification_queue.json'),
  FEED_READ:          join(JUNIOR_DIR, 'feed_read.json'),
  FEED_DISMISSED:     join(JUNIOR_DIR, 'feed_dismissed.json'),

  // ── Proactive / recommendations ───────────────────────────────────────────
  RECS_FIRED:         join(JUNIOR_DIR, 'recommendations_fired.json'),
  PROACTIVE_FIRED:    join(JUNIOR_DIR, 'proactive_fired.json'),

  // ── World monitoring (continuous, validated) ──────────────────────────────
  // Junior keeps the world on his fingertips: a watchlist of what matters to Manvir,
  // scanned on rotation against CREDIBLE sources (validation mandatory), with fresh
  // developments surfaced to the proactive reasoner so Junior stays sharp & tells him.
  WORLD_WATCHLIST:    join(JUNIOR_DIR, 'world_watchlist.json'),
  WORLD_FEED:         join(JUNIOR_DIR, 'world_feed.json'),

  // ── Action layer (Junior's hands — prepares cart, stops at payment) ────────
  ACTION_CONFIG:      join(JUNIOR_DIR, 'action_config.json'),

  // ── Jobs / outreach ───────────────────────────────────────────────────────
  JOB_CONFIG:         join(JUNIOR_DIR, 'job_search_config.json'),
  OUTREACH_TRACKER:   join(JUNIOR_DIR, 'outreach_tracker.json'),
  DRAFT_QUEUE:        join(JUNIOR_DIR, 'draft_queue.json'),
  SEEN_JOBS:          join(JUNIOR_DIR, 'seen_jobs.json'),

  // ── Config / preferences ──────────────────────────────────────────────────
  PREFS:              join(JUNIOR_DIR, 'preferences.json'),
  OBSERVER_CONFIG:    join(JUNIOR_DIR, 'observer_config.json'),
  MODE:               join(JUNIOR_DIR, 'mode.json'),
  READING_PERMS:      join(JUNIOR_DIR, 'reading_permissions.json'),
  PERMISSIONS:        join(JUNIOR_DIR, 'permissions.json'),

  // ── Auth tokens ───────────────────────────────────────────────────────────
  SPOTIFY_TOKENS:     join(JUNIOR_DIR, 'spotify_tokens.json'),
  YOUTUBE_TOKENS:     join(JUNIOR_DIR, 'youtube_tokens.json'),

  // ── TTS / voice ───────────────────────────────────────────────────────────
  KOKORO_MODEL:       join(JUNIOR_DIR, 'kokoro', 'kokoro-v1.0.onnx'),
  KOKORO_VOICES:      join(JUNIOR_DIR, 'kokoro', 'voices-v1.0.bin'),
  VOICE_COMMAND:      join(JUNIOR_DIR, 'voice_command.json'),
  VOICE_PROFILE:      join(JUNIOR_DIR, 'voice_profile.wav'),

  // ── Misc ──────────────────────────────────────────────────────────────────
  WEATHER_CACHE:      join(JUNIOR_DIR, 'weather_cache.json'),
  COMMAND_QUEUE:      join(JUNIOR_DIR, 'command_queue.json'),
  IPHONE_ACTIONS:     join(JUNIOR_DIR, 'pending_iphone_actions.json'),
  CHAT_DRAFT:         join(JUNIOR_DIR, 'chat_draft.json'),
  BRIEFING_SENT:      join(JUNIOR_DIR, 'briefing_sent.json'),
  DEVICE_COMMANDS:    join(JUNIOR_DIR, 'device_commands.json'),
  DEVICE_ROLES:       join(JUNIOR_DIR, 'device_roles.json'),
  DEVICES:            join(JUNIOR_DIR, 'devices.json'),
}

// ── User-stated fact files (written by agent during conversation) ─────────────
// All live under ~/.junior/memory/facts/ so they never pollute the repo tree.

export const MEMORY_FILES = {
  INDEX:         join(MEMORY_FACTS_DIR, 'index.json'),
  PERSONAL:      join(MEMORY_FACTS_DIR, 'personal.json'),
  PEOPLE:        join(MEMORY_FACTS_DIR, 'people.json'),
  BEHAVIOUR:     join(MEMORY_FACTS_DIR, 'behaviour.json'),
  PREFERENCES:   join(MEMORY_FACTS_DIR, 'preferences.json'),
  SCHEDULE:      join(MEMORY_FACTS_DIR, 'schedule.json'),
  GOALS:         join(MEMORY_FACTS_DIR, 'goals.json'),
  RELATIONSHIPS: join(MEMORY_FACTS_DIR, 'relationships.json'),
  COMMUNICATION: join(MEMORY_FACTS_DIR, 'communication.json'),
  TECHNOLOGY:    join(MEMORY_FACTS_DIR, 'technology.json'),
  WORK_ENV:      join(MEMORY_FACTS_DIR, 'work_environment.json'),
  WORKING:       join(MEMORY_FACTS_DIR, 'working.json'),
}

// ── Standard field names ──────────────────────────────────────────────────────
// JSON keys used across files. camelCase throughout — no snake_case in new code.
// Exception: MEMORY_FILES fields use snake_case for legacy compat (don't change those).

export const FIELDS = {
  // Timestamps
  UPDATED_AT:       'updatedAt',
  LAST_CONTACT_AT:  'lastContactAt',   // when Manvir last talked to a person
  FIRST_SEEN:       'firstSeen',
  EXPIRES_AT:       'expiresAt',
  CREATED_AT:       'createdAt',

  // Memory fact schema
  VALUE:            'value',
  SOURCE:           'source',
  CONFIDENCE:       'confidence',
  TTL_DAYS:         'ttlDays',

  // Source values — who wrote this fact
  SRC_USER:         'user',       // Manvir said it directly
  SRC_OBSERVED:     'observed',   // Junior inferred from behaviour
  SRC_AGENT:        'agent',      // LLM wrote it
  SRC_SYSTEM:       'system',     // automated observer
  SRC_IPHONE:       'iphone',     // came from iPhone app

  // Activity
  APP_NAME:         'appName',
  WINDOW_TITLE:     'windowTitle',
  SESSION_MINUTES:  'sessionMinutes',
  FOCUS_QUALITY:    'focusQuality',    // 'deep' | 'good' | 'low'
  DEEP_WORK_MINS:   'deepWorkMinutes',
  PRODUCTIVITY:     'productivityScore',

  // Music source values
  MUSIC_APPLE:      'apple_music',
  MUSIC_SPOTIFY:    'spotify',
  MUSIC_YT:         'youtube_music',
  MUSIC_OTHER:      'other',

  // Relationship strength values
  REL_CLOSE:        'close_friend',
  REL_FAMILY:       'family',
  REL_COLLEAGUE:    'colleague',
  REL_ACQUAINTANCE: 'acquaintance',

  // Priority values
  HIGH:             'high',
  NORMAL:           'normal',
  LOW:              'low',

  // Room state signal values
  SIGNAL_GREEN:     'green',
  SIGNAL_YELLOW:    'yellow',
  SIGNAL_RED:       'red',
}

// ── Timing constants (milliseconds unless noted) ──────────────────────────────

export const TIMING = {
  WORLD_STATE_REFRESH_MS:  5 * 60 * 1000,    // how often stateSynthesizer rebuilds world_state.json
  MEMORY_REBUILD_HOUR:     2,                 // hour (0-23 IST) when memorySynthesizer runs
  AMBIENT_INTERVAL_MS:     35 * 60 * 1000,   // how often ambient proactive check fires
  RECS_INTERVAL_MS:        15 * 60 * 1000,   // how often delivery.js runs recommendation checks
  CALENDAR_CACHE_MS:       5 * 60 * 1000,    // how long to cache AppleScript calendar result
  HEARTBEAT_MS:            25 * 1000,         // SSE keepalive ping interval
  FOCUS_LOG_KEEP_DAYS:     7,                 // raw focus_events.jsonl retention (days)
  LIFE_LOG_KEEP_DAYS:      30,                // life_log.jsonl retention (days)
  PRE_MEETING_MIN:         25,                // fire proactive this many minutes before event
  PRE_MEETING_MIN_FLOOR:   5,                 // don't fire closer than this
  PROACTIVE_MAX_PER_HOUR:  3,                 // rate limit for proactive messages
  STREAM_TIMEOUT_S:        60,                // SSE connection timeout before reconnect
}

// ── Cooldown constants (minutes) ──────────────────────────────────────────────

export const COOLDOWNS = {
  HYDRATION:   480,
  FOCUS:       180,
  WORKOUT:     480,
  SLEEP:       240,
  MUSIC:       240,
  MUSIC_QUEUE: 240,
  ENERGY:      240,
  HEALTH:      480,
  LIFE:        120,
  SOCIAL:      180,
  RECOVERY:    180,
  AWARENESS:   240,
  PROGRESS:   1440,
  LEARNING:   1440,
}

// ── Proactive trigger names ───────────────────────────────────────────────────

export const TRIGGERS = {
  AMBIENT:          'ambient',
  APP_TRANSITION:   'app_transition',
  CODING_ERROR:     'coding_error',
  NEW_MESSAGE:      'new_message',
  GIT_COMMIT:       'git_commit',
  LONG_IDLE:        'long_idle',
  PRE_MEETING:      'pre_meeting',
  MORNING_BRIEFING: 'morning_briefing',
  HEALTH_NUDGE:     'health_nudge',
  LOW_HRV:          'low_hrv',
  LOW_ENERGY:       'low_energy',
  MANUAL:           'manual',
  STARTUP:          'startup',
  NEW_EMAIL:        'new_email',
  NEW_JOB:          'new_job',
}

// ── App categories ────────────────────────────────────────────────────────────

export const APP_CATEGORIES = {
  CODING:       'coding',
  TERMINAL:     'terminal',
  BROWSER:      'browser',
  DESIGN:       'design',
  WRITING:      'writing',
  COMMUNICATION:'communication',
  ENTERTAINMENT:'entertainment',
  PRODUCTIVITY: 'productivity',
  UNKNOWN:      'unknown',
}
