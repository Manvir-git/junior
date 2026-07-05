// Junior Relay Worker — always-on Cloudflare edge
// Buffers messages when Junior (Mac) is offline, drains them on wake.
//
// Routes:
//   POST /heartbeat          — Junior calls every 2 min (also drains queue)
//   GET  /status             — iOS checks if Junior is online
//   POST /message            — iOS queues a message when Junior is offline
//   GET  /drain              — Junior drains buffered messages on startup
//   POST /relay/command      — iOS sends a command, relay forwards or queues

const ONLINE_THRESHOLD_MS = 3 * 60 * 1000  // 3 min — missed 1 heartbeat = offline

export default {
  async fetch(request, env) {
    const url    = new URL(request.url)
    const path   = url.pathname
    const method = request.method

    // Auth — simple shared secret header
    const secret = request.headers.get('x-relay-secret')
    if (secret !== env.RELAY_SECRET) {
      // Allow status checks without auth
      if (path !== '/status') {
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      }
    }

    // ── POST /heartbeat — Junior is alive ─────────────────────────────────────
    if (path === '/heartbeat' && method === 'POST') {
      await env.RELAY.put('heartbeat', new Date().toISOString())

      // Return buffered messages so Junior can process them
      const raw      = await env.RELAY.get('messages')
      const buffered = raw ? JSON.parse(raw) : []
      if (buffered.length > 0) {
        await env.RELAY.put('messages', '[]')
      }

      return Response.json({ ok: true, buffered })
    }

    // ── GET /status — iOS polls this to show online/offline banner ────────────
    if (path === '/status' && method === 'GET') {
      const lastSeen    = await env.RELAY.get('heartbeat')
      const raw         = await env.RELAY.get('messages')
      const buffered    = raw ? JSON.parse(raw) : []
      const isOnline    = lastSeen
        ? (Date.now() - new Date(lastSeen).getTime()) < ONLINE_THRESHOLD_MS
        : false

      return Response.json({
        online:        isOnline,
        lastSeen:      lastSeen ?? null,
        bufferedCount: buffered.length,
      })
    }

    // ── POST /message — iOS sends message while Junior is offline ─────────────
    if (path === '/message' && method === 'POST') {
      let body
      try { body = await request.json() } catch { return Response.json({ error: 'bad json' }, { status: 400 }) }

      const raw      = await env.RELAY.get('messages')
      const messages = raw ? JSON.parse(raw) : []
      messages.push({ text: body.text, ts: new Date().toISOString() })

      // Keep last 30 messages max
      await env.RELAY.put('messages', JSON.stringify(messages.slice(-30)))

      return Response.json({ ok: true, queued: true, position: messages.length })
    }

    // ── GET /drain — Junior drains on startup ─────────────────────────────────
    if (path === '/drain' && method === 'GET') {
      const raw      = await env.RELAY.get('messages')
      const messages = raw ? JSON.parse(raw) : []
      if (messages.length > 0) {
        await env.RELAY.put('messages', '[]')
      }
      return Response.json({ messages })
    }

    return Response.json({ ok: true, service: 'junior-relay' })
  }
}
