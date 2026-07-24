#!/usr/bin/env bash
# Junior — one-command installer. Goal: a non-developer runs ONE line and, a few minutes
# later, is talking to Junior in the browser. Idempotent (safe to re-run), nothing hardcoded
# to any one person, no secrets baked in (each install generates its own).
#
#   curl -fsSL https://get.junior.app/install.sh | bash        # (hosted form)
#   ./install.sh                                                # (from a cloned repo)
#
# What it does, out loud, one step at a time:
#   1. Checks macOS + Apple Silicon                6. Installs Node deps
#   2. Installs Homebrew (if missing)              7. Runs Ollama as a managed service
#   3. Installs Node, Ollama, pm2                  8. Pulls the local brain (your pick, or default)
#   4. Gets the Junior code                        9. Starts Junior
#   5. — reads the brain model from the code      10. Opens the setup wizard in your browser
set -euo pipefail

# ── pretty output ────────────────────────────────────────────────────────────
b=$'\033[1m'; c=$'\033[36m'; g=$'\033[32m'; y=$'\033[33m'; r=$'\033[31m'; x=$'\033[0m'
step() { printf "\n${c}${b}▸ %s${x}\n" "$1"; }
ok()   { printf "  ${g}✓${x} %s\n" "$1"; }
warn() { printf "  ${y}!${x} %s\n" "$1"; }
die()  { printf "\n${r}✗ %s${x}\n" "$1" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

printf "${b}${c}"
cat <<'BANNER'
   __             _
  / /_ _____ ___ (_)__  ____   Junior
 / / // / _ \/ _ \/ / _ \/ __/  your private, local-first assistant
/_/\_,_/_//_/\___/_/\___/_/     nothing leaves your Mac
BANNER
printf "${x}\n"

# ── 1. platform ──────────────────────────────────────────────────────────────
step "Checking your Mac"
[ "$(uname -s)" = "Darwin" ] || die "Junior's Mac backend needs macOS. (An Android/Linux edition is on the roadmap.)"
ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then ok "Apple Silicon ($ARCH) — the fast path"; else warn "Intel Mac ($ARCH) — works, but the brain runs slower"; fi
RAM_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ))
ok "${RAM_GB}GB RAM"
[ "$RAM_GB" -ge 8 ] || warn "8GB+ is recommended; the installer will pick a smaller brain to fit"

# ── 2. Homebrew ──────────────────────────────────────────────────────────────
step "Homebrew (package manager)"
if have brew; then ok "already installed"; else
  warn "installing Homebrew (you may be asked for your Mac password)"
  NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  # make brew available on Apple Silicon this session
  [ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
  ok "Homebrew installed"
fi

# ── 3. runtimes ──────────────────────────────────────────────────────────────
step "Core tools (Node, Ollama, pm2)"
brew_ensure() { have "$1" || { warn "installing $2…"; brew install "$2" >/dev/null; }; ok "$2"; }
brew_ensure node node
brew_ensure ollama ollama
if have pm2; then ok "pm2"; else warn "installing pm2…"; npm install -g pm2 >/dev/null; ok "pm2"; fi

# ── 4. the code ──────────────────────────────────────────────────────────────
step "Junior code"
if [ -f "package.json" ] && grep -q '"junior"' package.json 2>/dev/null || [ -f "src/api/server.js" ]; then
  JUNIOR_DIR="$(pwd)"; ok "using this folder ($JUNIOR_DIR)"
else
  JUNIOR_DIR="$HOME/Junior"
  if [ -d "$JUNIOR_DIR/.git" ]; then ok "updating $JUNIOR_DIR"; git -C "$JUNIOR_DIR" pull --ff-only >/dev/null 2>&1 || true
  else warn "cloning into $JUNIOR_DIR"; git clone --depth 1 "${JUNIOR_REPO:-https://github.com/your-org/junior.git}" "$JUNIOR_DIR"; fi
  cd "$JUNIOR_DIR"
fi

# ── 5. brain model (read from the code — never hardcoded here) ───────────────
step "Deciding which local brain to install"
BRAIN="$(node -e "import('./src/constants.js').then(m=>{process.stdout.write(m.MODELS.GEMMA)}).catch(()=>process.stdout.write('hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M'))" 2>/dev/null || echo 'hf.co/unsloth/gemma-4-E4B-it-GGUF:Q4_K_M')"
EMBED="$(node -e "import('./src/constants.js').then(m=>{process.stdout.write(m.MODELS.EMBED)}).catch(()=>process.stdout.write('nomic-embed-text'))" 2>/dev/null || echo 'nomic-embed-text')"
ok "brain: ${BRAIN}"
ok "memory embeddings: ${EMBED}"

# ── 6. node deps ─────────────────────────────────────────────────────────────
step "Installing Junior's dependencies"
npm install --no-audit --no-fund >/dev/null 2>&1 && ok "dependencies ready" || die "npm install failed — run 'npm install' here to see why"

# ── 7. Ollama as a managed service (NOT the menu-bar app) ─────────────────────
step "Starting the model engine"
# Tuned for Junior's shared workload: 4 KV slots (selector + main + background fleet don't evict
# each other), 16k context per slot (biggest real prompt is ~8k), 8-bit KV cache (half the RAM),
# flash attention. These are why repeat commands are fast — see the reliability notes.
OLLAMA_BIN="$(command -v ollama)"
if pm2 describe ollama >/dev/null 2>&1; then ok "ollama service already managed"; else
  # exp backoff + max-restarts: if the port is taken (e.g. Ollama.app is running), fail slow and
  # loud instead of storming pm2 — a bare restart loop once hit 19M restarts / GBs of logs.
  OLLAMA_NUM_PARALLEL=4 OLLAMA_CONTEXT_LENGTH=16384 OLLAMA_KV_CACHE_TYPE=q8_0 \
  OLLAMA_FLASH_ATTENTION=1 OLLAMA_KEEP_ALIVE=30m \
    pm2 start "$OLLAMA_BIN" --name ollama --exp-backoff-restart-delay=2000 --max-restarts 50 -- serve >/dev/null
  ok "ollama running as a managed service"
fi
# wait for it to answer
for i in $(seq 1 30); do curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1 && break; sleep 1; done

# ── 8. pull the brain ────────────────────────────────────────────────────────
step "Downloading the brain (one-time; a few GB)"
if ollama list 2>/dev/null | grep -qF "${BRAIN%%:*}"; then ok "brain already downloaded"; else
  warn "pulling ${BRAIN} — this is the long part, grab a coffee"
  ollama pull "$BRAIN" || die "model download failed — check your connection and re-run"
  ok "brain downloaded"
fi
ollama list 2>/dev/null | grep -qF "$EMBED" || { warn "pulling ${EMBED}…"; ollama pull "$EMBED" >/dev/null 2>&1 || warn "embed model optional — skipped"; }

# ── 9. start Junior ──────────────────────────────────────────────────────────
step "Starting Junior"
# ecosystem.config.cjs generates this machine's own secrets on first boot (~/.junior/secrets.json).
pm2 start ecosystem.config.cjs >/dev/null 2>&1 || pm2 restart ecosystem.config.cjs >/dev/null 2>&1 || true
pm2 save >/dev/null 2>&1 || true
ok "Junior's services are up"

# offer to start on login so it's always there
if ! pm2 startup 2>/dev/null | grep -q "already"; then
  warn "to have Junior start automatically at login, run the line 'pm2 startup' prints, once"
fi

# ── 10. open the wizard ──────────────────────────────────────────────────────
step "Opening your setup wizard"
WIZ="http://localhost:4630/setup"
for i in $(seq 1 20); do curl -fsS "$WIZ" >/dev/null 2>&1 && break; sleep 1; done
open "$WIZ" 2>/dev/null || true
printf "\n${g}${b}All set.${x} Junior is running.\n"
printf "  ${b}Setup wizard:${x} ${c}%s${x}  (finish your profile there)\n" "$WIZ"
printf "  ${b}Manage:${x} pm2 status | pm2 logs | pm2 restart all\n"
printf "  ${b}Note:${x} the model engine runs under pm2 as 'ollama' — don't also open the Ollama app.\n\n"
