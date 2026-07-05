#!/bin/bash
# Model benchmark — runs a fixed prompt set through /command, records latency + reply + RAM.
# Usage: bash scripts/bench.sh "config-label"
LABEL="${1:-config}"
BASE="http://localhost:4521"
TOK="5cf785aa7e6a32c2728b2c95b709b30ed5591630169612d2a425777bdd8bc274"
JWT=$(curl -s -m 8 -X POST $BASE/auth/login -H "Content-Type: application/json" -d "{\"token\":\"$TOK\"}" | sed -E 's/.*"token":"([^"]+)".*/\1/')

# Representative prompts: chat, research (web), agentic tool-call, reasoning
PROMPTS=(
  "in one line, why is the sky blue?"
  "research the price of iphone 16 in india"
  "how much free disk space do i have and should i clean up?"
  "give me one productivity tip for today in one line"
)

ask() { # $1 = prompt ; echoes "elapsed|reply"
  local s=$(date +%s.%N)
  local r=$(curl -s -m 180 -X POST $BASE/command -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" -d "{\"message\":$(printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')}")
  local e=$(echo "$(date +%s.%N) - $s" | bc)
  local reply=$(printf '%s' "$r" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin); print((d.get("reply") or str(d))[:120].replace(chr(10)," "))
except: print("(parse err)")')
  printf "%.1f|%s" "$e" "$reply"
}

echo "================ BENCH: $LABEL ================"
for p in "${PROMPTS[@]}"; do
  # warm (1st, may cold-load) then measured (2nd)
  ask "$p" >/dev/null
  out=$(ask "$p")
  printf "  [%ss] %s\n      → %s\n" "${out%%|*}" "$p" "${out#*|}"
done
echo "--- RAM (loaded models) ---"
ollama ps 2>/dev/null | grep -ivE "^NAME" | awk '{print "   "$1" "$3}'
echo "==============================================="
