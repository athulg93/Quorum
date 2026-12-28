#!/usr/bin/env bash
set -euo pipefail

WITH_CLIS=0
NO_START=0
for arg in "$@"; do
  case "$arg" in
    --with-clis) WITH_CLIS=1 ;;
    --skip-cli-install) WITH_CLIS=0 ;;
    --no-start) NO_START=1 ;;
    *)
      echo "[ERROR] Unknown option: $arg"
      echo "Usage: bash ./scripts/setup.sh [--no-start] [--with-clis]"
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

export PATH="$HOME/.local/bin:$HOME/.antigravity/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

echo ""
echo "Quorum Lean Setup"
echo "================="

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 22+ is required but was not found."
  case "$(uname -s)" in
    Darwin)
      echo "Install with Homebrew: brew install node"
      echo "Or use nvm: nvm install 22"
      ;;
    Linux)
      echo "Install with your distribution package manager or nvm: nvm install 22"
      ;;
  esac
  echo "Official downloads: https://nodejs.org/"
  exit 1
fi

NODE_VER="$(node -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VER%%.*}"
if [ "${NODE_MAJOR:-0}" -lt 22 ]; then
  echo "[ERROR] Node.js 22+ is required; found v$NODE_VER."
  echo "Upgrade with nvm: nvm install 22 && nvm use 22"
  echo "Official downloads: https://nodejs.org/"
  exit 1
fi

echo "[OK] Node.js v$NODE_VER detected."

if ! command -v npm >/dev/null 2>&1; then
  echo "[ERROR] npm was not found. Install npm with Node.js 22+ and re-run setup."
  exit 1
fi

node "$REPO_ROOT/scripts/preflight.mjs" --install

if [ "$WITH_CLIS" -eq 1 ]; then
  echo ""
  echo "Optional provider CLI installation requested. Existing CLIs are preserved."

  if command -v claude >/dev/null 2>&1; then
    echo "[OK] Claude Code CLI: $(command -v claude)"
  else
    echo "[INSTALL] Claude Code CLI"
    if curl -fsSL https://claude.ai/install.sh | bash; then
      echo "[OK] Installed Claude Code CLI."
    else
      echo "[WARN] Claude Code CLI installation failed. Manual Relay remains available."
    fi
  fi

  if command -v codex >/dev/null 2>&1; then
    echo "[OK] OpenAI Codex CLI: $(command -v codex)"
  else
    echo "[INSTALL] OpenAI Codex CLI"
    if npm install -g @openai/codex; then
      echo "[OK] Installed OpenAI Codex CLI."
    else
      echo "[WARN] OpenAI Codex installation failed. Manual Relay remains available."
    fi
  fi

  if command -v agy >/dev/null 2>&1; then
    echo "[OK] Antigravity CLI (agy): $(command -v agy)"
  else
    echo "[INSTALL] Antigravity CLI (agy)"
    if curl -fsSL https://antigravity.google/cli/install.sh | bash; then
      echo "[OK] Installed Antigravity CLI."
    else
      echo "[WARN] Antigravity CLI installation failed. Manual Relay remains available."
    fi
  fi

  if command -v ollama >/dev/null 2>&1; then
    echo "[OK] Ollama: $(command -v ollama)"
  else
    echo "[INFO] Ollama is not installed; install it explicitly from https://ollama.com/download."
  fi
else
  echo ""
  echo "Optional provider CLIs were not installed."
  echo "Manual Relay is ready with zero vendor credentials."
  echo "Install CLIs later with: bash ./scripts/setup.sh --no-start --with-clis"
fi

if [ "$NO_START" -eq 1 ]; then
  echo ""
  echo "Setup complete. Start Quorum with: npm run dev"
  echo "Open: http://127.0.0.1:3000"
  exit 0
fi

echo ""
echo "Starting Quorum at http://127.0.0.1:3000 ..."
export QUORUM_HOST="127.0.0.1"
export PORT="${PORT:-3000}"
exec npm run dev
