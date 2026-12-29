# Quorum

**Quorum** is an open-source, local-first, provider-independent multi-agent collaboration platform. It brings independently authenticated AI runtimes (OpenAI Codex, Claude Code, Google Antigravity, local Ollama, direct cloud APIs, and copy/paste Manual Relay) into a single human-directed workspace with deterministic orchestration, programmatic rolling context summaries, extracted artifacts, and strict human approval gates.

---

## Why Quorum?

Instead of letting autonomous agents silently overwrite your files or burn tokens re-sending long chat histories, Quorum keeps the human conductor in control:

- **Provider-Independent Seats:** Mix OpenAI Codex, Claude Code, Google Antigravity, Ollama, cloud APIs, and neutral Manual Relay players in the same room.
- **Deterministic Turn Orchestration:** Turn order follows explicit collaboration rules or direct `@mentions`—no hidden router LLM deciding who speaks next.
- **Human Approval Gates:** Native CLIs execute in read-only / tool-disabled mode (`--tools ""`, `--sandbox read-only`, `--mode plan --sandbox`), and proposed edits stay isolated in `.quorum-data/workspace` until you explicitly **Approve**, **Reject**, or **Request Revision** (with conflict detection and transactional rollback).
- **Programmatic Rolling Context Summary:** The last 4 messages stay verbatim while older turns are deterministically summarized without spending LLM tokens on summarization.
- **Local-First Durability:** Conversation state persists locally to `.quorum-data/store.json` with atomic writes, rolling `store.bak.json` backups, write-ahead approval recovery (`approval-tx.json`), and startup crash recovery.

---

## Prerequisites

### Required
- **Node.js 22+** (check with `node -v`; includes `npm`)
- **Git** (for cloning and updating the repository)

### Optional AI Runtimes & Keys
You do **not** need API keys or external CLIs to try Quorum—every seat works out of the box using **Manual Relay** (copy/paste prompt packets into any chat tool). To run live turns directly inside Quorum, install or configure any combination of:

- **Local Official CLIs** (authenticated via your own subscriptions):
  - **OpenAI Codex CLI (`codex`)** — ChatGPT Plus/Pro account (`codex login`)
  - **Claude Code CLI (`claude`)** — Claude account (`claude auth login`)
  - **Google Antigravity CLI (`agy`)** — Google account (`agy login`)
- **Local Models:** **Ollama** (`ollama serve`, with `OLLAMA_BASE_URL=http://127.0.0.1:11434`)
- **Direct API Keys:** `GEMINI_API_KEY`, `OPENAI_API_KEY`, and/or `ANTHROPIC_API_KEY` (set via `.env` or **Vendors & Runtimes** in the UI)

---

## Quick Start

Quorum starts with **Manual Relay**, so no API key or provider CLI is required for the first run.

### Option A: Lean Setup & Launch (Recommended)

The setup scripts require Node.js 22+, install the locked project dependencies with `npm ci`, create a private `.env` on supported POSIX systems, run preflight, and start Quorum on **http://127.0.0.1:3000**.

They do not silently install OpenAI Codex, Claude Code, Antigravity, or Ollama.

**Windows:**
```powershell
.\setup.cmd
# Install/verify only:
.\setup.cmd -NoStart
# Explicitly install missing provider CLIs too:
.\setup.cmd -NoStart -WithClis
```

**macOS / Linux:**
```bash
bash ./scripts/setup.sh
# Install/verify only:
bash ./scripts/setup.sh --no-start
# Explicitly install missing provider CLIs too:
bash ./scripts/setup.sh --no-start --with-clis
```

Provider CLIs remain optional. Use **Vendors & Runtimes** in the UI for OS-specific installation, sign-in, detection, and the Manual Relay fallback.

### Option B: Manual Setup

```bash
# 1. Install the exact locked dependency set
npm ci

# 2. Optional: create local configuration
cp .env.example .env
chmod 600 .env 2>/dev/null || true

# 3. Verify environment and detected CLIs
npm run preflight

# 4. Start development server + UI
npm run dev
```

Open **http://127.0.0.1:3000** (or `http://localhost:3000`) in your browser.

### Production Build & Start

```bash
npm run build
NODE_ENV=production npm start
```

> On Windows PowerShell where `npm.ps1` execution policy is restricted, run `npm.cmd` (e.g., `npm.cmd run dev`, `npm.cmd test`).

---

## How to Use Quorum

### 1. Connect Vendors & Configure Models
Open **Vendors & Runtimes** in the app sidebar:
- Manual Relay works immediately without credentials or local runtime installation.
- For **OpenAI Codex**, **Claude Code**, **Google Antigravity**, and **Ollama**, follow the OS-specific installation checklist, then click **Detect & Connect** (or **Launch Terminal Sign-In** when available).
- For **Gemini / OpenAI / Anthropic API**, enter an API key under **Connect API** (saved to local `.env`), or configure `OLLAMA_BASE_URL` for local Ollama models.
- Any unauthenticated vendor can remain usable through **Manual Relay**.

### 2. Manage Reusable Players & Create a Room
- Open **Players** to customize reusable AI personas (role, seniority, instructions, `#tags`, default model, and reasoning effort level: `Auto`, `Light`, `Low`, `Medium`, `High`, `XHigh`, `Max`).
- Create a **New Collaboration Chat**, pick participating Players, attach any reference files from `.quorum-data/workspace`, and choose a **Collaboration Mode**:
  - **Manual Conductor** — Prompts are shared to the room without auto-running agents; use **Ask Player to Reply** or queue turns explicitly.
  - **Sequential** — Agents respond in roster order, each seeing the prior turns.
  - **Parallel** — Multiple agents respond concurrently.
  - **Roundtable** — Structured multi-peer reaction pass.
  - **Debate** — Proposer, challenger, rebuttal, and evaluation verdict.
  - **Supervisor** — Designated supervisor delegates sub-tasks to specialists and synthesizes.
  - **Consensus** — Participants state constraints and positions before a moderator summary.
  - **Human-in-the-Loop** — Pauses at an explicit human approval gate after the initial proposal before subsequent steps run.
  - **Custom Workflow** — Multi-step pipelines with role routing and per-step approval gates.

### 3. Direct Conversation & Turn Queue
- Use the bottom composer to post a **Shared Note / Prompt** or target specific players with **`@mentions`**.
- Use the queue controls (**Run**, **Step**, **Stop / Interrupt**, **Clear**) and **Ask Next Player to Reply** / **Handoff** controls directly in the chat footer.
- When a seat uses **Manual Relay**, Quorum prepares a neutral portable prompt packet you can copy into any external AI chat and paste the response back into Quorum.

### 4. Review Artifacts & Resolve Approval Gates
- Substantial code blocks or structured specs from agent responses are promoted to **Artifacts**.
- When an agent proposes a file change inside the sandboxed workspace (`.quorum-data/workspace`), Quorum creates a pending **Approval Gate** rather than editing disk immediately:
  - **Approve** — Atomically writes the proposed content (after checking the file hasn't changed externally) and optionally resumes queued turns.
  - **Reject** — Rejects the change and stops remaining downstream turns.
  - **Request Revision** — Keeps downstream workflow turns blocked, lets you direct revision turns to one or more agents or submit revised content, and requires explicit re-approval before continuing.

### 5. Monitor Usage & Logs
- The **Usage** view shows token counts and vendor/session status scoped to the active room and onboarded vendors.
- Protocol audit envelopes (`QUORUM`, `ACP`, `MCP`, `A2A`) and diagnostics are under **Settings & Dev**.

---

## Local Daemon CLI & Protocol Bridges (MCP / ACP)

Quorum also ships a local CLI that connects to the running daemon over `127.0.0.1` loopback HTTP or a `0600` POSIX Unix Domain Socket (`.quorum-data/quorum.sock`):

```bash
# Start loopback-only local daemon (127.0.0.1:3000)
npm run quorum -- start

# Inspect daemon status, registered Players, and active Rooms
npm run quorum -- status
npm run quorum -- players
npm run quorum -- rooms

# Start stdio bridges for external MCP clients or ACP hosts
npm run quorum -- mcp --stdio
npm run quorum -- acp --stdio
```

- **MCP Security Boundary:** The MCP bridge exposes read/prompt/relay/workspace-inspection tools (`quorum_list_players`, `quorum_list_rooms`, `quorum_get_room`, `quorum_send_prompt`, `quorum_submit_relay`, `quorum_list_workspace_files`, `quorum_read_workspace_file`). Human approval resolution (`resolve`) is intentionally **not** exposed via MCP so automated clients cannot approve their own gates.

---

## Configuration & Data Storage

All runtime state is stored locally inside `.quorum-data/` (excluded from Git via `.gitignore`):

| File / Env Variable | Purpose |
| --- | --- |
| `.quorum-data/store.json` | Primary persisted rooms, messages, players, workflows, approvals, and audit logs |
| `.quorum-data/store.bak.json` | Rolling backup automatically restored if `store.json` is missing or corrupted |
| `.quorum-data/store.corrupt.*.json` | Forensics backup created automatically if a corrupted `store.json` is encountered |
| `.quorum-data/approval-tx.json` | Temporary write-ahead transaction log during approved workspace file writes |
| `.quorum-data/workspace/` | Sandboxed local project workspace (symlink/junction/traversal escapes blocked) |
| `QUORUM_DATA_DIR` | Override directory for `.quorum-data` |
| `QUORUM_HOST` / `PORT` | Server bind address and port (default `3000`; `quorum start` binds `127.0.0.1`) |
| `QUORUM_IPC_SOCKET` | Set to `false` to disable POSIX Unix Domain Socket IPC |

---

## Development & Verification Scripts

```bash
# TypeScript type-check
npm run lint

# Run automated verification suite
npm test

# Production Vite frontend build
npm run build

# Environment & CLI preflight check
npm run preflight

# Lean setup without starting the server
bash ./scripts/setup.sh --no-start

# Browser smoke suite
npx playwright install chromium
npm run test:e2e

# Production/RC browser smoke suite (build first)
npm run build
QUORUM_E2E_PRODUCTION=true npm run test:e2e
```

The Playwright suite uses an isolated directory under the OS temp folder and a loopback-only test server. It does not modify the normal `.quorum-data` workspace. In production mode, it exercises the built frontend instead of Vite middleware.

### Release artifact verification

Release candidates use versioned archives plus `sha256sums.txt`. Verify a downloaded archive on macOS/Linux before extracting it:

```bash
shasum -a 256 -c sha256sums.txt
```

On Windows PowerShell:

```powershell
Get-FileHash .\quorum-<version>.tar.gz -Algorithm SHA256
```

Compare the resulting digest with the matching entry in `sha256sums.txt`. Quorum RCs are local-first artifacts and are not presented as OS code-signed packages unless signing is explicitly added in a future release.

---

## License

Apache-2.0
