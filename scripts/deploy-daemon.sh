#!/bin/bash
# Deploy Junior LaunchDaemon to jailbroken iPhone X
# Usage: ./deploy-daemon.sh <phone-ip>
# Example: ./deploy-daemon.sh 192.168.1.50
#
# Prerequisites on phone (install via Cydia/Sileo):
#   - OpenSSH (ssh server)
#   - ldid (code signing for jailbreak)
#   - uiopen (usually comes with jailbreak, or install via Sileo)

set -e
PHONE_IP="${1:-192.168.1.50}"
PHONE_USER="root"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SSH_KEY="$HOME/.ssh/junior_phone"
SSH_OPTS="-i $SSH_KEY -o StrictHostKeyChecking=no -o ConnectTimeout=10"

echo "=== Junior Daemon Deploy → $PHONE_IP ==="

# ── Step 1: Build ────────────────────────────────────────────────────────────
echo "Building junior-daemon (arm64 iOS)..."
xcrun -sdk iphoneos clang \
    -arch arm64 \
    -framework Foundation \
    -framework CoreFoundation \
    -framework IOKit \
    -framework AudioToolbox \
    -framework AVFAudio \
    -mios-version-min=14.0 \
    -Os \
    -o "$SCRIPT_DIR/junior-daemon" \
    "$SCRIPT_DIR/junior-daemon.m"

# Ad-hoc sign on Mac side (ldid on device will re-sign anyway)
codesign -s - "$SCRIPT_DIR/junior-daemon" 2>/dev/null || true
echo "Build OK"

# ── Step 2: Upload ───────────────────────────────────────────────────────────
echo "Uploading to $PHONE_IP..."
scp $SSH_OPTS "$SCRIPT_DIR/junior-daemon"            ${PHONE_USER}@${PHONE_IP}:/tmp/junior-daemon
scp $SSH_OPTS "$SCRIPT_DIR/com.junior.daemon.plist"  ${PHONE_USER}@${PHONE_IP}:/tmp/com.junior.daemon.plist
scp $SSH_OPTS "$SCRIPT_DIR/junior-daemon.json"       ${PHONE_USER}@${PHONE_IP}:/tmp/junior-daemon.json
scp $SSH_OPTS "$SCRIPT_DIR/daemon-entitlements.xml"  ${PHONE_USER}@${PHONE_IP}:/tmp/daemon-entitlements.xml

# ── Step 3: Install ──────────────────────────────────────────────────────────
echo "Installing daemon on device..."
ssh $SSH_OPTS ${PHONE_USER}@${PHONE_IP} << 'REMOTE'
set -e

# Detect rootless (Dopamine) vs rootful (palera1n -f / checkra1n)
if [ -d /var/jb ]; then
    JB_PREFIX="/var/jb"
    DAEMON_DIR="/var/jb/Library/LaunchDaemons"
    BIN_DIR="/var/jb/usr/local/bin"
    LOG_FILE="/var/jb/var/log/junior-daemon.log"
    echo "Detected: ROOTLESS jailbreak (Dopamine) — using /var/jb prefix"
else
    JB_PREFIX=""
    DAEMON_DIR="/Library/LaunchDaemons"
    BIN_DIR="/usr/local/bin"
    LOG_FILE="/var/log/junior-daemon.log"
    echo "Detected: ROOTFUL jailbreak — using system paths"
fi

# Install binary
mkdir -p "$BIN_DIR"
cp /tmp/junior-daemon "$BIN_DIR/junior-daemon"
chmod +x "$BIN_DIR/junior-daemon"

# Sign with ldid (required on jailbroken devices)
LDID=$(command -v ldid || command -v "$JB_PREFIX/usr/bin/ldid" || echo "")
if [ -n "$LDID" ]; then
    # Sign WITH entitlements (HID event-monitor + mic TCC) — bare -S strips them.
    if [ -f /tmp/daemon-entitlements.xml ]; then
        "$LDID" -S/tmp/daemon-entitlements.xml "$BIN_DIR/junior-daemon"
        echo "ldid signed WITH entitlements OK"
    else
        "$LDID" -S "$BIN_DIR/junior-daemon"
        echo "ldid signed (no entitlements file!) "
    fi
else
    echo "WARNING: ldid not found — install via Sileo: apt install ldid"
fi

# Install config (lives in real /var/mobile which is always writable)
mkdir -p /var/mobile/Documents
cp /tmp/junior-daemon.json /var/mobile/Documents/junior-daemon.json
chmod 600 /var/mobile/Documents/junior-daemon.json
echo "Config installed"

# Install LaunchDaemon plist — update paths inside plist for rootless
mkdir -p "$DAEMON_DIR"
sed "s|/usr/local/bin/junior-daemon|$BIN_DIR/junior-daemon|g; s|/var/log/junior-daemon.log|$LOG_FILE|g" \
    /tmp/com.junior.daemon.plist > "$DAEMON_DIR/com.junior.daemon.plist"
chown root:wheel "$DAEMON_DIR/com.junior.daemon.plist"
chmod 644 "$DAEMON_DIR/com.junior.daemon.plist"
echo "Plist installed → $DAEMON_DIR/com.junior.daemon.plist"

# Stop any existing instance
launchctl unload "$DAEMON_DIR/com.junior.daemon.plist" 2>/dev/null || \
    launchctl bootout system "$DAEMON_DIR/com.junior.daemon.plist" 2>/dev/null || true

# Load daemon
if launchctl load "$DAEMON_DIR/com.junior.daemon.plist" 2>/dev/null; then
    echo "Loaded via launchctl load"
else
    # Newer launchd (rootless) uses bootstrap
    launchctl bootstrap system "$DAEMON_DIR/com.junior.daemon.plist" 2>/dev/null && \
        echo "Loaded via launchctl bootstrap" || \
        echo "WARNING: Could not load — try rebooting, daemon will auto-start"
fi

sleep 2
echo ""
echo "=== Daemon status ==="
launchctl list 2>/dev/null | grep junior || echo "(not yet in list — may need respring)"
echo ""
echo "=== Last log lines ==="
tail -5 "$LOG_FILE" 2>/dev/null || echo "(log not yet created — daemon starting...)"
REMOTE

echo ""
echo "=== Deploy complete ==="
echo "Monitor logs:   ssh $SSH_OPTS root@${PHONE_IP} tail -f /var/log/junior-daemon.log"
echo "Stop daemon:    ssh $SSH_OPTS root@${PHONE_IP} launchctl unload /Library/LaunchDaemons/com.junior.daemon.plist"
echo "Restart daemon: ssh $SSH_OPTS root@${PHONE_IP} launchctl kickstart system/com.junior.daemon"
