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

// ── APNs ES256 signing IN THE WORKER (added 2026-07-24) ──────────────────────────────────────────
// The /apns route above forwards a push the MAC signed. That can't wake a SLEEPING Mac — the Mac is
// asleep, so nothing signs. To wake it, the CLOUD must sign+send. This ports apnsPush.js's ES256 JWT
// (crypto.sign ieee-p1363) to WebCrypto so the Worker holds the .p8 (as the APNS_KEY_P8 secret) and
// signs itself. Same key/team as the phone push — APNs auth keys are team-level; only the topic differs.
function b64urlBytes(bytes) {
  let s = ""; const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function b64url(str) { return b64urlBytes(new TextEncoder().encode(str)); }
function pemToDer(pem) {
  const b64 = pem.replace(/-----BEGIN [^-]+-----/g, "").replace(/-----END [^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}
// Cache the imported key + a short-lived JWT across invocations of a warm isolate.
let _apnsKey = null;
let _apnsJwt = { token: null, at: 0 };
async function apnsWorkerJwt(env, nowSec) {
  if (_apnsJwt.token && nowSec - _apnsJwt.at < 2400) return _apnsJwt.token;   // APNs JWTs live ~60min
  if (!_apnsKey) {
    _apnsKey = await crypto.subtle.importKey(
      "pkcs8", pemToDer(env.APNS_KEY_P8),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]
    );
  }
  const signingInput = `${b64url(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID }))}.${b64url(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: nowSec }))}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, _apnsKey, new TextEncoder().encode(signingInput));
  _apnsJwt = { token: `${signingInput}.${b64urlBytes(sig)}`, at: nowSec };   // WebCrypto ECDSA = raw r||s = JOSE
  return _apnsJwt.token;
}

async function sha256hex(msg) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(msg));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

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
  // FAIL CLOSED: no secret configured → deny. (The rollout grace period is over; an open relay
  // is exactly the "anyone with the URL joins" exposure. Set RELAY_SECRET as a wrangler secret
  // before deploying: `wrangler secret put RELAY_SECRET`.)
  if (!env.RELAY_SECRET) { console.error("[relay] RELAY_SECRET unset — refusing all connections"); return false; }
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
    // This Worker is served on the route juniordesign.uk/relay* AND the workers.dev subdomain, so a request
    // path can arrive as "/apns" OR "/relay/apns". Normalise by stripping the optional /relay prefix.
    const path = url.pathname.replace(/^\/relay(?=\/|$)/, "") || "/";
    if (path === "/health") return new Response("ok");

    // APNs PROXY (added 2026-07-16). The Mac's own network BLOCKS Apple's push servers (proven: every APNs
    // endpoint ETIMEDOUT), so background notifications never left the Mac — while the phone receives other
    // apps' pushes fine, because those are sent from CLOUD servers. This gives Junior the same path: the Mac
    // SIGNS the push (its .p8 key never leaves the Mac) and POSTs it here; this Worker forwards it to APNs
    // from Cloudflare's (unblocked) network. Gated by the shared RELAY_SECRET. No message content is stored.
    if (path === "/apns" && request.method === "POST") {
      // FAIL CLOSED: unconditional secret check. No secret set (or a wrong one) → 401, never an
      // open push relay to Apple.
      if (!env.RELAY_SECRET || request.headers.get("x-relay-secret") !== env.RELAY_SECRET)
        return new Response("unauthorized", { status: 401 });
      let body;
      try { body = await request.json(); } catch { return new Response("bad json", { status: 400 }); }
      const { token, production, topic, jwt, payload } = body || {};
      if (!token || !jwt || !topic || !payload) return new Response("missing fields", { status: 400 });
      const host = production ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";
      try {
        const r = await fetch(`${host}/3/device/${token}`, {
          method: "POST",
          headers: {
            authorization: `bearer ${jwt}`,
            "apns-topic": topic,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "content-type": "application/json",
          },
          body: typeof payload === "string" ? payload : JSON.stringify(payload),
        });
        const text = await r.text();
        let reason = "ok";
        if (r.status !== 200) { try { reason = JSON.parse(text).reason || text; } catch { reason = text || ("status " + r.status); } }
        return new Response(JSON.stringify({ status: r.status, reason }), { headers: { "content-type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ status: 0, reason: "worker-fetch: " + e.message }), { status: 502, headers: { "content-type": "application/json" } });
      }
    }

    // WAKE-MAC (added 2026-07-24). The phone taps "Wake Mac" over CELLULAR → hits this route directly
    // (Cloudflare is always reachable; the Mac's own tunnel is DOWN because it's asleep). The Worker SIGNS
    // an APNs push here (it holds APNS_KEY_P8) and sends it to the Mac ear app's token → Apple's
    // Wake-on-Demand wakes the Mac to deliver it → JuniorEar.app runs → holds itself awake. This is the ONE
    // channel that survives sleep + CGNAT (the Wi-Fi chip keeps the APNs socket alive even while asleep).
    // The Mac token rides in the request (the phone caches it while the Mac is awake) — no server state.
    if (path === "/wake-mac" && request.method === "POST") {
      // AUTH: accept EITHER credential.
      //  • RELAY_SECRET — the Mac backend / local tooling (24-char wrangler secret, shared with .env).
      //  • relayAuthKey — the PHONE, which bakes in JUNIOR_API_TOKEN and can only derive
      //    SHA256(apiToken+"junior-relay-auth") (APIConfig.relayAuthKey). The phone never holds RELAY_SECRET
      //    (verified: they are NOT equal), so we derive relayAuthKey here from the JUNIOR_API_TOKEN secret
      //    and compare. This is what the phone's relayAuthKey comment always intended.
      const provided = request.headers.get("x-relay-secret") || "";
      let ok = env.RELAY_SECRET && safeEqual(provided, env.RELAY_SECRET);
      if (!ok && env.JUNIOR_API_TOKEN) {
        const relayAuthKey = await sha256hex(env.JUNIOR_API_TOKEN + "junior-relay-auth");
        ok = safeEqual(provided.toLowerCase(), relayAuthKey);
      }
      if (!ok) return new Response("unauthorized", { status: 401 });
      if (!env.APNS_KEY_P8 || !env.APNS_KEY_ID || !env.APNS_TEAM_ID)
        return new Response(JSON.stringify({ ok: false, reason: "worker APNs not configured — set APNS_KEY_P8/APNS_KEY_ID/APNS_TEAM_ID secrets" }), { status: 501, headers: { "content-type": "application/json" } });
      let body;
      try { body = await request.json(); } catch { return new Response("bad json", { status: 400 }); }
      const token = String(body?.token || "").trim();
      const topic = String(body?.topic || "com.manvir.JuniorEar");
      const production = body?.production === true;
      if (!/^[0-9a-f]{16,200}$/i.test(token)) return new Response(JSON.stringify({ ok: false, reason: "bad token" }), { status: 400, headers: { "content-type": "application/json" } });
      const host = production ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";
      // Alert push, priority 10 = the most reliable wake. content-available so the app's handler also fires
      // to grab a keep-awake assertion. A short visible banner doubles as "waking…" feedback on the Mac.
      const payload = JSON.stringify({ aps: { alert: { title: "Junior", body: "Waking up…" }, sound: "default", "content-available": 1 }, wake: true });
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        const jwt = await apnsWorkerJwt(env, nowSec);
        // apns-expiration: a BATTERY-sleeping Mac doesn't get third-party pushes delivered (apsd
        // advertises power-constrained → APNs holds them server-side, "stored for device power
        // considerations"). With no/short expiry the held push can be DISCARDED and the wake is
        // silently lost. 6h expiry = APNs stores it and delivers within seconds of the NEXT wake
        // (dark or manual), so a poke fired while unplugged still lands as soon as the Mac stirs.
        const expiry = String(nowSec + 6 * 3600);
        const r = await fetch(`${host}/3/device/${token}`, {
          method: "POST",
          headers: {
            authorization: `bearer ${jwt}`,
            "apns-topic": topic, "apns-push-type": "alert", "apns-priority": "10",
            "apns-expiration": expiry,
            "content-type": "application/json",
          },
          body: payload,
        });
        const text = await r.text();
        let reason = "ok";
        if (r.status !== 200) { try { reason = JSON.parse(text).reason || text; } catch { reason = text || ("status " + r.status); } }
        // A sandbox token pushed to prod (or vice-versa) → BadDeviceToken. Retry the opposite env once so
        // the phone never has to know which env its Mac registered under.
        if (r.status !== 200 && /BadDeviceToken|DeviceTokenNotForTopic/i.test(reason)) {
          const alt = production ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
          const r2 = await fetch(`${alt}/3/device/${token}`, {
            method: "POST",
            headers: { authorization: `bearer ${jwt}`, "apns-topic": topic, "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": expiry, "content-type": "application/json" },
            body: payload,
          });
          const t2 = await r2.text();
          let reason2 = "ok";
          if (r2.status !== 200) { try { reason2 = JSON.parse(t2).reason || t2; } catch { reason2 = t2 || ("status " + r2.status); } }
          return new Response(JSON.stringify({ ok: r2.status === 200, status: r2.status, reason: reason2, env: production ? "sandbox" : "prod" }), { headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: r.status === 200, status: r.status, reason, env: production ? "prod" : "sandbox" }), { headers: { "content-type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, status: 0, reason: "worker: " + e.message }), { status: 502, headers: { "content-type": "application/json" } });
      }
    }

    const room = url.searchParams.get("room");
    if (!room) return new Response("missing ?room", { status: 400 });
    // Signed-handshake gate (no-op until RELAY_SECRET is set — see the header note).
    if (!(await authorized(url, env))) return new Response("unauthorized", { status: 401 });
    // One Durable Object instance per room name → both phones with the same room land together.
    const id = env.ROOMS.idFromName(room);
    return env.ROOMS.get(id).fetch(request);
  },
};
