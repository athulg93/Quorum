# Quorum

Open-source, local-first, provider-independent multi-agent collaboration platform with neutral human-directed orchestration, pluggable runtime adapters, extracted artifacts, and human approval gates.

## Prerequisites

- **Node.js 22+** (or **Bun**)

## Quick Start

### Option A: One-Command Setup & Launch (Recommended)

Run the setup script from the repository root. It automatically:
1. Checks for **Node.js 22+** (installing via `winget` on Windows or Homebrew on macOS if missing).
2. Checks for **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, and **Google Antigravity (`agy`)** CLIs and downloads/installs any missing ones.
3. Installs Quorum's npm dependencies (`npm ci` / `npm install`) and initializes `.env`.
4. Runs the environment pre-check and starts Quorum at **http://127.0.0.1:3000**.

**Windows (PowerShell / CMD / double-click):**
```powershell
.\setup.cmd
# Optional flags: -NoStart (setup only), -SkipCliInstall (skip downloading AI CLIs)
```

**macOS / Linux:**
```bash
bash ./scripts/setup.sh
# Optional flags: --no-start (setup only), --skip-cli-install (skip downloading AI CLIs)
```

### Option B: Manual Setup

```bash
# 1. Install dependencies (or run `npm run setup` to auto-check + install)
npm install

# 2. (Optional) Configure API keys / local Ollama URL
cp .env.example .env
# Or configure them in the UI via Vendors & Runtimes -> Connect API / Manage API

# 3. Start Quorum (runs preflight check automatically, then starts server + UI)
npm run dev
```

You can also run the pre-check by itself at any time:

```bash
npm run preflight
```

Then open **http://127.0.0.1:3000** (or `http://localhost:3000`).

### Production Build & Start

```bash
npm run build
NODE_ENV=production npm start
```

### Local Daemon CLI

```bash
# Start loopback-only local daemon (127.0.0.1:3000)
npm run quorum -- start

# Inspect running daemon, registered players, and chats
npm run quorum -- status
npm run quorum -- players
npm run quorum -- rooms

# Start stdio protocol bridges (connects to running daemon)
npm run quorum -- mcp --stdio
npm run quorum -- acp --stdio
```

## Collaboration Modes

- **Manual Conductor** — Explicitly choose who speaks next, queue turns, and hand off context.
- **Parallel** — Dispatch a prompt concurrently across all room agents.
- **Sequential** — Run agents in strict roster order, each building on the prior turn.
- **Roundtable** — Structured shared discussion across peers.
- **Debate** — Proposal, counter-argument, rebuttal, and evaluation.
- **Supervisor** — Designated supervisor delegates to specialists and synthesizes.
- **Consensus** — Agents state positions and constraints; moderator synthesizes consensus.
- **Human-in-the-Loop** — Pauses at explicit human approval gates before continuing.
- **Custom Workflow** — User-defined multi-step pipelines with role routing and approval gates.

## Runtime Adapters

- **Manual Relay (Neutral)** — Zero-dependency copy/paste packet workflow for any external tool.
- **Direct Cloud APIs** — OpenAI (`OPENAI_API_KEY`), Anthropic (`ANTHROPIC_API_KEY`), Google Gemini (`GEMINI_API_KEY`).
- **Ollama Local** — Local streaming via `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`).
- **Local Official Runtimes** — OpenAI Codex (`codex`), Anthropic Claude Code (`claude`), and Google Antigravity (`agy`), supporting native CLI execution when detected on `PATH` or compliant Manual Relay fallback.

## License

Apache-2.0
