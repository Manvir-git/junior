#!/bin/bash
# Start WhatsApp server independently
# Run this once — it manages its own Chrome session

cd ~/Documents/junior

# Kill any existing Chrome for Testing
pkill -f "Google Chrome for Testing" 2>/dev/null
sleep 3

# Remove stale lock files
rm -f .wwebjs_auth/session/Singleton* 2>/dev/null

# Start the server
echo "[wa-server] starting..."
node src/whatsapp/server.js
