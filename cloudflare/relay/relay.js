// Junior device relay — a tiny Cloudflare Worker that lets two phones (iphone_x ↔ iphone_13)
// exchange command messages over the internet WITHOUT the Mac. Both phones open a WebSocket to
// this Worker with the SAME ?room=<secret>; anything one sends is forwarded to the other(s) in
// that room. Payload is just music-control JSON ("play"/"pause"/…) — no personal data.
//
// A Durable Object keeps the room's sockets together (Workers are stateless otherwise). Uses
// hibernatable WebSockets so it costs ~nothing while idle.
//
// AUTH (added 2026-07-08): the room name alone was the only gate, and it rides in the URL (logged
// by proxies) — a leaked room = anyone joins, injects commands, and eavesdrops. The connection now
// carries a signed, timestamped handshake: ?t=<unix>&auth=<hex HMAC-SHA256(RELAY_SECRET, room.t)>.
// Only a device holding the shared RELAY_SECRET can produce it, and the timestamp bounds replay.
// STAGED / BACKWARD-COMPATIBLE: enforcement is OFF until you set the secret —
//   npx wrangler secret put RELAY_SECRET     (a random 32-byte value, SAME on the phones)
// so you can deploy this first, update the phones, THEN switch enforcement on with zero downtime.
//
// Deploy: cd cloudflare/relay && npx wrangler deploy   (needs a Cloudflare account, free plan is fine)
// Then in BOTH phones set: Relay URL = wss://junior-relay.<your-subdomain>.workers.dev
//                          Relay Room = <a shared secret string, same on both>

const MAX_SKEW_SEC = 300;   // reject a handshake older/newer than 5 min → bounds replay

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time hex-string compare (don't leak the signature via timing).
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function authorized(url, env) {
  // Enforcement is off until the secret is set — keeps the relay working through the rollout.
  if (!env.RELAY_SECRET) return true;
  const room = url.searchParams.get("room") || "";
  const t = url.searchParams.get("t") || "";
  const auth = (url.searchParams.get("auth") || "").toLowerCase();
  if (!room || !t || !auth) return false;
  const ts = parseInt(t, 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > MAX_SKEW_SEC) return false;
  const expected = await hmacHex(env.RELAY_SECRET, `${room}.${t}`);
  return safeEqual(auth, expected);
}

export class Room {
  constructor(state, env) {
    this.state = state;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Hibernatable accept — the DO can sleep between messages and still keep the socket.
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // Forward each message to every OTHER socket in this room.
  webSocketMessage(ws, message) {
    for (const peer of this.state.getWebSockets()) {
      if (peer !== ws) {
        try { peer.send(message); } catch (_) {}
      }
    }
  }

  webSocketClose(ws, code, reason, wasClean) {
    try { ws.close(code, reason); } catch (_) {}
  }
  webSocketError(ws, error) {
    try { ws.close(1011, "error"); } catch (_) {}
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    const room = url.searchParams.get("room");
    if (!room) return new Response("missing ?room", { status: 400 });
    // Signed-handshake gate (no-op until RELAY_SECRET is set — see the header note).
    if (!(await authorized(url, env))) return new Response("unauthorized", { status: 401 });
    // One Durable Object instance per room name → both phones with the same room land together.
    const id = env.ROOMS.idFromName(room);
    return env.ROOMS.get(id).fetch(request);
  },
};
