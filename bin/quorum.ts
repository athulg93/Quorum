#!/usr/bin/env node
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Quorum Local-First CLI Foundation (Phase 1)
 * Connects securely to the running local Quorum daemon over a 0600 POSIX Unix Domain Socket
 * or authenticated 127.0.0.1 loopback HTTP using the ephemeral token from daemon.json.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  getCandidateManifestPaths,
  type DaemonManifest,
  type PublicDaemonInfo,
} from '../server/daemon.ts';
import { runAcpStdioBridge, runMcpStdioBridge } from '../server/stdioBridges.ts';
import type { PlayerProfile, QuorumStoreState } from '../src/shared/types.ts';

interface DaemonRequestResult<T> {
  status: number;
  transport: 'unix_socket' | 'loopback_http';
  data: T;
}

function loadActiveManifest(): { manifest: DaemonManifest; path: string } | null {
  for (const candidate of getCandidateManifestPaths()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const raw = fs.readFileSync(candidate, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<DaemonManifest>;
      if (
        typeof parsed.token === 'string' &&
        typeof parsed.baseUrl === 'string' &&
        typeof parsed.port === 'number'
      ) {
        return { manifest: parsed as DaemonManifest, path: candidate };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function rawHttpRequest<T>(
  options: http.RequestOptions,
  body?: unknown
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        ...options,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let parsed: unknown = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, data: parsed as T });
        });
      }
    );

    req.setTimeout(5000, () => {
      req.destroy(new Error('Request to Quorum daemon timed out.'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function daemonRequest<T>(
  manifest: DaemonManifest,
  method: string,
  apiPath: string,
  body?: unknown
): Promise<DaemonRequestResult<T>> {
  const authHeaders = { Authorization: `Bearer ${manifest.token}` };

  // Prefer 0600 POSIX Unix Domain Socket when available (zero TCP)
  if (manifest.socketPath && fs.existsSync(manifest.socketPath)) {
    try {
      const res = await rawHttpRequest<T>(
        {
          socketPath: manifest.socketPath,
          path: apiPath,
          method,
          headers: authHeaders,
        },
        body
      );
      return { ...res, transport: 'unix_socket' };
    } catch {
      // Fall back cleanly to loopback HTTP
    }
  }

  const parsedUrl = new URL(apiPath, manifest.baseUrl);
  const res = await rawHttpRequest<T>(
    {
      hostname: parsedUrl.hostname,
      port: Number(parsedUrl.port) || manifest.port,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: authHeaders,
    },
    body
  );
  return { ...res, transport: 'loopback_http' };
}

function printUsage(): void {
  console.log(`Quorum CLI (Apache 2.0 · Local-First Multi-Agent Platform)

Usage:
  quorum start [--port 3000] [--host 127.0.0.1]   Start local daemon (loopback-only by default)
  quorum status                                   Check running daemon, IPC transport & counts
  quorum players [--search <name-or-#tag>]        List or search registered Players
  quorum rooms                                    List collaboration chats & pending gates
  quorum mcp --stdio                              Start MCP stdio server bridge (JSON-RPC 2.0)
  quorum acp --stdio                              Start ACP stdio agent bridge (JSON-RPC 2.0)
  quorum help                                     Show this help
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function cmdStart(args: string[]): Promise<void> {
  const host = getFlagValue(args, '--host') || '127.0.0.1';
  const portRaw = getFlagValue(args, '--port') || '3000';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid port: ${portRaw}`);
    process.exit(1);
  }

  const __filename = fileURLToPath(import.meta.url);
  const repoRoot = path.resolve(path.dirname(__filename), '..');
  const serverEntry = path.join(repoRoot, 'server.ts');

  console.log(`Starting Quorum local daemon on http://${host}:${port} ...`);
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: false,
    env: {
      ...process.env,
      QUORUM_HOST: host,
      PORT: String(port),
    },
  });

  child.on('exit', (code) => {
    process.exit(code ?? 0);
  });
}

async function cmdStatus(): Promise<void> {
  const found = loadActiveManifest();
  if (!found) {
    console.error('No running Quorum daemon manifest found (.quorum-data/daemon.json or ~/.quorum/daemon.json).');
    console.error('Start Quorum locally with: npm run quorum -- start');
    process.exit(1);
  }

  try {
    const [infoRes, stateRes] = await Promise.all([
      daemonRequest<{ daemon: PublicDaemonInfo }>(found.manifest, 'GET', '/api/v1/daemon/info'),
      daemonRequest<QuorumStoreState>(found.manifest, 'GET', '/api/v1/state'),
    ]);

    if (infoRes.status !== 200 || stateRes.status !== 200) {
      console.error(`Daemon authentication or health check failed (HTTP ${infoRes.status}).`);
      process.exit(1);
    }

    const d = infoRes.data.daemon;
    const s = stateRes.data;
    const pendingApprovals = s.approvals.filter((a) => a.status === 'pending').length;

    console.log(`Quorum Daemon v${d.version} — Connected`);
    console.log(`  Transport:     ${infoRes.transport === 'unix_socket' ? `Unix Socket (${d.socketPath})` : `Loopback HTTP (${found.manifest.baseUrl})`}`);
    console.log(`  Bind Address:  ${d.host}:${d.port}${d.localOnly ? ' (loopback-only)' : ''}`);
    console.log(`  PID:           ${d.pid}`);
    console.log(`  Security:      Bearer Auth=${d.authRequired ? 'enforced' : 'off'}, Origin Guard=${d.originGuardEnabled ? 'enforced' : 'off'}`);
    console.log(`  Manifest:      ${found.path}`);
    console.log(`  Workspace:     ${s.players.length} players · ${s.rooms.length} chats · ${pendingApprovals} pending approval gate(s)`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Unable to reach Quorum daemon: ${msg}`);
    process.exit(1);
  }
}

async function cmdPlayers(args: string[]): Promise<void> {
  const found = loadActiveManifest();
  if (!found) {
    console.error('Quorum daemon is not running. Start it with: npm run quorum -- start');
    process.exit(1);
  }

  const search = (getFlagValue(args, '--search') || '').trim().toLowerCase().replace(/^#+/, '');
  const res = await daemonRequest<{ players: PlayerProfile[] }>(found.manifest, 'GET', '/api/v1/players');
  if (res.status !== 200) {
    console.error(`Failed to query players (HTTP ${res.status}).`);
    process.exit(1);
  }

  const players = search
    ? res.data.players.filter(
        (p) =>
          p.name.toLowerCase().includes(search) ||
          (p.tags ?? []).some((t) => t.toLowerCase().includes(search)) ||
          p.role.toLowerCase().includes(search)
      )
    : res.data.players;

  if (players.length === 0) {
    console.log(search ? `No players matched "${search}".` : 'No players registered yet.');
    return;
  }

  for (const p of players) {
    const tags = p.tags && p.tags.length > 0 ? ` [${p.tags.map((t) => `#${t}`).join(' ')}]` : '';
    console.log(`- ${p.name} — ${p.role}${tags} (${p.model})`);
  }
}

async function cmdRooms(): Promise<void> {
  const found = loadActiveManifest();
  if (!found) {
    console.error('Quorum daemon is not running. Start it with: npm run quorum -- start');
    process.exit(1);
  }

  const res = await daemonRequest<QuorumStoreState>(found.manifest, 'GET', '/api/v1/state');
  if (res.status !== 200) {
    console.error(`Failed to query rooms (HTTP ${res.status}).`);
    process.exit(1);
  }

  if (res.data.rooms.length === 0) {
    console.log('No chats created yet.');
    return;
  }

  for (const r of res.data.rooms) {
    const pending = res.data.approvals.filter((a) => a.roomId === r.id && a.status === 'pending').length;
    const names = r.agents.map((a) => a.name).join(', ') || 'none';
    console.log(`- ${r.title} (${r.id})`);
    console.log(`  Mode: ${r.mode} · Players: ${names}${pending > 0 ? ` · ${pending} pending gate(s)` : ''}`);
  }
}

async function main(): Promise<void> {
  const [, , command = 'help', ...rest] = process.argv;

  switch (command) {
    case 'start':
      await cmdStart(rest);
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'players':
      await cmdPlayers(rest);
      break;
    case 'rooms':
      await cmdRooms();
      break;
    case 'mcp': {
      const found = loadActiveManifest();
      if (!found) {
        console.error('Quorum daemon is not running. Start it with: npm run quorum -- start');
        process.exit(1);
      }
      runMcpStdioBridge(found.manifest, daemonRequest);
      break;
    }
    case 'acp': {
      const found = loadActiveManifest();
      if (!found) {
        console.error('Quorum daemon is not running. Start it with: npm run quorum -- start');
        process.exit(1);
      }
      runAcpStdioBridge(found.manifest, daemonRequest);
      break;
    }
    case 'help':
    case '--help':
    case '-h':
      printUsage();
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      printUsage();
      process.exit(1);
  }
}

void main();
