#!/bin/bash
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
BUNDLE="$DIR/HealthReader.app/Contents/MacOS"

echo "Compiling health_reader.swift..."
swiftc "$DIR/health_reader.swift" \
  -framework HealthKit \
  -framework Foundation \
  -o "$BUNDLE/health_reader"

chmod +x "$BUNDLE/health_reader"

echo "Signing app bundle with HealthKit entitlements..."
codesign --force --sign - \
  --entitlements "$DIR/entitlements.plist" \
  --deep "$DIR/HealthReader.app"

echo "Build complete → $BUNDLE/health_reader"
