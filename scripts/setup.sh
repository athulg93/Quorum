#!/usr/bin/env bash
set -euo pipefail

SKIP_CLI_INSTALL=0
NO_START=0
for arg in "$@"; do
  case "$arg" in
    --skip-cli-install) SKIP_CLI_INSTALL=1 ;;
    --no-start) NO_START=1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

export PATH="$HOME/.local/bin:$HOME/.antigravity/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

echo ""
echo "Quorum One-Command Setup & Launcher"
echo "==================================="

# 1. Ensure Node.js 22+ is installed
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v | sed 's/^v//')"
  NODE_MAJOR="${NODE_VER%%.*}"
  if [ "${NODE_MAJOR:-0}" -ge 22 ]; then
    echo "[OK] Node.js v$NODE_VER detected."
    NEED_NODE=0
  else
    echo "[WARN] Node.js v$NODE_VER is older than v22."
  fi
else
  echo "[MISSING] Node.js 22+ not found."
fi

if [ "$NEED_NODE" -eq 1 ]; then
  if command -v brew >/dev/null 2>&1; then
    echo "Installing Node.js via Homebrew..."
    brew install node
  else
    echo "[ERROR] Please install Node.js 22+ (https://nodejs.org or nvm) and re-run ./scripts/setup.sh"
    exit 1
  fi
fi

# 2. Check & install AI CLIs (Claude Code, OpenAI Codex, Antigravity agy)
if [ "$SKIP_CLI_INSTALL" -eq 0 ]; then
  echo ""
  echo "Checking AI CLIs (Claude Code, OpenAI Codex, Antigravity)..."

  if command -v claude >/dev/null 2>&1; then
    echo "[OK] Claude Code CLI: $(command -v claude)"
  else
    echo "[MISSING] Claude Code CLI — downloading & installing..."
    if curl -fsSL https://claude.ai/install.sh | bash; then
      echo "[OK] Installed Claude Code CLI."
    else
      echo "[WARN] Could not auto-install Claude Code CLI (you can still use Manual Relay or install later)."
    fi
  fi

  if command -v codex >/dev/null 2>&1; then
    echo "[OK] OpenAI Codex CLI: $(command -v codex)"
  else
    echo "[MISSING] OpenAI Codex CLI — downloading & installing..."
    if npm install -g @openai/codex; then
      echo "[OK] Installed OpenAI Codex CLI."
    else
      echo "[WARN] Could not auto-install OpenAI Codex CLI (you can still use Manual Relay or install later)."
    fi
  fi

  if command -v agy >/dev/null 2>&1; then
    echo "[OK] Antigravity CLI (agy): $(command -v agy)"
  else
    echo "[MISSING] Antigravity CLI (agy) — downloading & installing..."
    if curl -fsSL https://antigravity.google/cli/install.sh | bash; then
      echo "[OK] Installed Antigravity CLI."
    else
      echo "[WARN] Could not auto-install Antigravity CLI (you can still use Manual Relay or install later)."
    fi
  fi
fi

# 3. Install Quorum dependencies
echo ""
if [ ! -d "$REPO_ROOT/node_modules" ]; then
  echo "Installing Quorum product dependencies..."
  if [ -f "$REPO_ROOT/package-lock.json" ]; then
    npm ci
  else
    npm install
  fi
else
  echo "[OK] Quorum dependencies (node_modules) already installed."
fi

# 4. Initialize .env from .env.example if missing
if [ ! -f "$REPO_ROOT/.env" ] && [ -f "$REPO_ROOT/.env.example" ]; then
  cp "$REPO_ROOT/.env.example" "$REPO_ROOT/.env"
  echo "[OK] Created .env from .env.example."
fi

# 5. Summary preflight check
echo ""
node "$REPO_ROOT/scripts/preflight.mjs"

echo ""
echo "Tip: To sign into installed CLIs anytime, run:"
echo "  claude auth login   |   codex login   |   agy login"
echo "(Or click 'Launch Terminal Sign-In' inside Quorum -> Vendors & Models.)"

if [ "$NO_START" -eq 1 ]; then
  echo ""
  echo "Setup complete! Start Quorum anytime with: npm run dev"
  exit 0
fi

echo ""
echo "Starting Quorum at http://127.0.0.1:3000 ..."
export QUORUM_HOST="127.0.0.1"
export PORT="${PORT:-3000}"
exec npm run dev
