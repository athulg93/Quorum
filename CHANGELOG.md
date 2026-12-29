# Changelog

All notable changes to **Quorum** are documented in this file.

## [0.1.0-rc.1] — 2026-12-29

First Release Candidate following the 4-phase stabilization sprint.

### Security & Local Daemon Hardening (Phase 1)
- Default daemon bind host changed to loopback `127.0.0.1` (non-loopback binding requires explicit `QUORUM_HOST`).
- Strict `Host` / `Origin` / `Referer` validation blocking DNS rebinding on `/api/v1/*` and `/api/v1/session`, with IPv6 `[::1]:<port>` support.
- `X-Forwarded-Host` and Express `trust proxy` disabled unless `QUORUM_TRUST_PROXY=true`.
- Unified dynamic `QUORUM_DATA_DIR` path resolver (`server/dataPaths.ts`) for store, backup, approval WAL, workspace, Unix socket, and daemon manifest.
- Enforced `0700` data dir / `0600` socket & manifest permissions and fail-closed live daemon ownership checks.
- Bracketed literal IPv6 hosts in `manifest.baseUrl` (e.g. `http://[::1]:3000`).
- Child-process environment allowlist (`server/adapters/cliSecurity.ts`) preventing API keys and `QUORUM_DAEMON_TOKEN` from leaking to third-party CLIs.
- Strict `model` / `reasoningLevel` arg validation, Windows `cmd.exe` metacharacter guard, hard turn timeouts, stdout/stderr byte caps, process-tree cleanup with `SIGKILL` escalation, `stdin` `EPIPE` handling, and `onResult()` error rejection.
- Malformed percent-encoded SSE URLs return `400` instead of throwing `URIError`.

### Reliability, Validation & Frontend Polish (Phase 2)
- Zero-dependency runtime API validators (`server/validation.ts`) enforcing enums, types, and length limits across players, rooms, messages, relay, artifacts, and workflows.
- Global JSON error handler (`400` on malformed JSON, `413` on oversized bodies) and `server.on('error')` handling.
- Loopback-first SSRF protection on `OLLAMA_BASE_URL` (remote hosts require `QUORUM_ALLOW_REMOTE_OLLAMA=true`).
- Atomic `.env` writes with verified `0600` permissions, `export KEY=` support, and shell-safe quoting.
- Shared `httpStream.ts` helper with timeout abort combination, EOF decoder/partial-line flush, and `reader.cancel()` across HTTP adapters.
- `fsync` + timing/failure diagnostics (`getPersistenceDiagnostics()`) in `saveStore`.
- Orchestrator proposal tx safety (skip invalid LLM-extracted paths; do not hijack unrelated pending revision approvals).
- Frontend async-state stabilization: recoverable initial load error with Retry, room-switch/stale-response race guards, `NewRoomModal` selection stability, composer/relay draft preservation, `WorkspaceView` unsaved-edit warning, streaming code fences, consistent URL encoding, concurrent `401` token-refresh coalescing, and Vite 8 `import.meta.dirname` cleanup.

### Installer, Testing & Packaging (Phase 3)
- Lean cross-platform setup (`setup.sh`, `setup.ps1`, `setup.cmd`, `preflight.mjs`) requiring only Node.js 22+, with `Manual Relay` zero-credential fallback and opt-in `--with-clis` / `-WithClis`.
- OS-aware in-app onboarding checklist inside **Vendors & Runtimes**.
- Removed duplicate `bun.lock` and unused `motion` dependency; declared `"engines": { "node": ">=22" }`; moved `tsx` to `dependencies`.
- Route-level API & SSE integration tests (`tests/phase3-api-integration.test.ts`).
- Permanent `@playwright/test` dependency, `npm run test:e2e`, and 5/5 Playwright Chromium smoke tests (`e2e/`).
- Cross-platform GitHub Actions CI matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`) plus Chromium E2E job.

### Release Candidate Engineering (Phase 4)
- Single-source version (`server/version.ts`) synchronized with `package.json`.
- Clean `esbuild` server bundle (`npm run build:server` → `dist-server/server.mjs`).
- Versioned RC packaging script (`npm run release:rc`) producing tarball + `sha256sums.txt`.
- JSON-store performance benchmark (`npm run bench:store`).
- Upgrade smoke test (`tests/phase4-upgrade.test.ts`) verifying legacy `store.json` hydration.
- CI packaging smoke test on Linux, macOS, and Windows.
