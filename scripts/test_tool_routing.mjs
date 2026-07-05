/**
 * Test tool routing with Claude API vs Ollama
 * Run: ANTHROPIC_API_KEY=sk-... node scripts/test_tool_routing.mjs
 */

import Anthropic from '@anthropic-ai/sdk'

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

const SYSTEM_PROMPT = `## Mode: SYSTEM — Media
Tools: playMusic, createSmartPlaylist, sharePlaylist, getCurrentTrack, controlMusic, setRepeatMode, setShuffleMode, likeTrack, loveCurrentTrack, rateCurrentTrack, setVolume, setAudioOutput, listAudioOutputs, controlYTMusic, getCurrentYTTrack, searchAndPlayYT.
- "play X" → playMusic({query}) immediately — ALWAYS. Never call createSmartPlaylist for a "play" request.
- If playMusic returns "No music found" — relay that exact message, do NOT rephrase or ask follow-ups
- "make a playlist / create a playlist" → createSmartPlaylist({query, name}) — only when user explicitly asks to CREATE or MAKE a playlist
- "play X on youtube music / yt music" → searchAndPlayYT({query:"X"})
- "pause/next/previous youtube music / yt music" → controlYTMusic({action:"pause/next/previous"})
- "what's playing on youtube music" → getCurrentYTTrack()
- "what's playing" → getCurrentTrack()
- NEVER call createSmartPlaylist when user says "play" — use playMusic instead.`

const TOOLS = [
  {
    name: 'playMusic',
    description: 'Play a song, artist, album, or playlist on Apple Music.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Song, artist, album or playlist name' },
      },
      required: ['query'],
    },
  },
  {
    name: 'searchAndPlayYT',
    description: 'Search for and play a song, artist, or playlist on YouTube Music.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Song name, artist, or playlist to search for' },
      },
      required: ['query'],
    },
  },
  {
    name: 'playSpotify',
    description: 'Play a song or artist on Spotify. Use when user says "play X on Spotify".',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Song name, artist, or playlist to search for' },
      },
      required: [],
    },
  },
  {
    name: 'createSmartPlaylist',
    description: 'Create a playlist by searching the full Apple Music catalog. Use ONLY when user says "make a playlist" or "create a playlist" — NOT for play requests.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Mood, genre, or description of playlist' },
        name: { type: 'string', description: 'Playlist name' },
        limit: { type: 'number', description: 'Number of songs' },
      },
      required: ['query', 'name'],
    },
  },
]

const TEST_MESSAGES = [
  "play arjan dhillon's latest playlist",
  "play arjan dhillon",
  "play blinding lights",
  "play arjan dhillon on spotify",
  "play arjan dhillon on youtube music",
  "make a playlist of arjan dhillon songs",
  "play some punjabi music",
]

async function testWithClaude(message) {
  const res = await client.messages.create({
    model: 'claude-opus-4-7',
    max_tokens: 256,
    system: SYSTEM_PROMPT,
    tools: TOOLS,
    messages: [{ role: 'user', content: message }],
  })

  const toolUse = res.content.find(b => b.type === 'tool_use')
  const text = res.content.find(b => b.type === 'text')

  if (toolUse) {
    return `TOOL: ${toolUse.name}(${JSON.stringify(toolUse.input)})`
  }
  return `TEXT: ${text?.text?.slice(0, 80)}`
}

async function testWithOllama(message) {
  const tools = TOOLS.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: { ...t.input_schema } },
  }))

  const res = await fetch('http://localhost:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen2.5:14b',
      stream: false,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: message },
      ],
      tools,
      options: { temperature: 0 },
    }),
  })
  const data = await res.json()
  const msg = data.message || {}

  if (msg.tool_calls?.length) {
    const t = msg.tool_calls[0]
    return `TOOL: ${t.function.name}(${JSON.stringify(t.function.arguments)})`
  }
  return `TEXT: ${msg.content?.slice(0, 80)}`
}

console.log('Testing tool routing: Claude API vs Ollama qwen2.5:14b\n')
console.log('='.repeat(70))

for (const msg of TEST_MESSAGES) {
  console.log(`\nMessage: "${msg}"`)
  try {
    const [claude, ollama] = await Promise.all([
      testWithClaude(msg),
      testWithOllama(msg),
    ])
    console.log(`  Claude:  ${claude}`)
    console.log(`  Ollama:  ${ollama}`)
    const match = claude === ollama ? '✅ match' : '❌ differ'
    console.log(`  Result:  ${match}`)
  } catch (err) {
    console.log(`  Error: ${err.message}`)
  }
}
