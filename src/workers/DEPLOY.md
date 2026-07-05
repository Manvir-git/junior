# Deploy Junior Relay Worker

## One-time setup

```bash
# 1. Install wrangler
npm install -g wrangler

# 2. Login to Cloudflare
wrangler login

# 3. Create the KV namespace
wrangler kv namespace create RELAY
# → copy the id it prints, paste into wrangler.toml replacing REPLACE_WITH_KV_NAMESPACE_ID

# 4. Set the shared secret (use any random string)
wrangler secret put RELAY_SECRET
# → type your secret and press enter

# 5. Deploy
cd src/workers
wrangler deploy
# → prints your worker URL: https://junior-relay.YOUR-SUBDOMAIN.workers.dev
```

## Junior .env

Add these two lines to `~/.junior/.env` or your pm2 env:

```
RELAY_URL=https://junior-relay.YOUR-SUBDOMAIN.workers.dev
RELAY_SECRET=your-secret-here
```

Then `pm2 restart junior-api`.

## iOS app

In Settings screen, add two new fields:
- Relay URL: `https://junior-relay.YOUR-SUBDOMAIN.workers.dev`
- Relay Secret: `your-secret-here`

## What happens

- Junior sends a heartbeat POST every 2 min → Worker stores timestamp in KV
- iOS checks GET /status → shows green/orange dot in chat header
- When Junior is offline + you send a message → POST /message queues it in KV
- Junior wakes at 8am → drains queue → processes all messages → replies via SSE
