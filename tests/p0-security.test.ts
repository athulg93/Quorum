import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  assertSafeWindowsCmdArgs,
  buildChildCliEnv,
  CliExecutionError,
  validateCliEffortArg,
  validateCliModelArg,
} from '../server/adapters/cliSecurity.ts';
import {
  buildClaudeCodeArgs,
  buildCodexExecArgs,
  resolveAntigravityPrintArgs,
  runNdjsonCli,
} from '../server/adapters/manualAndOfficialAdapters.ts';
import { QuorumDaemonSecurity } from '../server/daemon.ts';
import {
  getBackupStoreFilePath,
  getDaemonManifestPath,
  getDaemonSocketPath,
  getQuorumDataDir,
  getStoreFilePath,
  getWorkspaceDirPath,
} from '../server/dataPaths.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function httpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method || 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: data });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('P0 daemon security boundary (bind, Host/Origin, IPv6, SSE URL, QUORUM_DATA_DIR)', () => {
  it('defaults getBindHost() to loopback 127.0.0.1 when QUORUM_HOST is unset', () => {
    const prev = process.env.QUORUM_HOST;
    delete process.env.QUORUM_HOST;
    try {
      const daemon = new QuorumDaemonSecurity();
      assert.equal(daemon.getBindHost(), '127.0.0.1');
    } finally {
      if (prev === undefined) delete process.env.QUORUM_HOST;
      else process.env.QUORUM_HOST = prev;
    }
  });

  it('blocks DNS rebinding on /api/v1/session and /api/v1/health, allows IPv4 & IPv6 loopback, handles malformed SSE URLs', async () => {
    const prevTrust = process.env.QUORUM_TRUST_PROXY;
    delete process.env.QUORUM_TRUST_PROXY;

    const app = express();
    const daemon = new QuorumDaemonSecurity();
    app.use('/api/v1', daemon.originGuardMiddleware);
    app.use('/api/v1', daemon.requireAuthMiddleware);
    app.get('/api/v1/health', (_req, res) => res.json({ ok: true }));
    app.get('/api/v1/session', daemon.handleWebSessionBootstrap);
    app.get('/api/v1/rooms/:roomId/events', (_req, res) => res.json({ ok: true }));

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;

    try {
      // DNS rebinding attempt with matching attacker Host/Origin and spoofed X-Forwarded-Host
      const rebindSession = await httpRequest({
        port,
        path: '/api/v1/session',
        headers: {
          Host: `attacker.tld:${port}`,
          Origin: `http://attacker.tld:${port}`,
          'X-Forwarded-Host': `attacker.tld:${port}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(rebindSession.status, 403);

      const rebindHealth = await httpRequest({
        port,
        path: '/api/v1/health',
        headers: {
          Host: `attacker.tld:${port}`,
          Origin: `http://attacker.tld:${port}`,
        },
      });
      assert.equal(rebindHealth.status, 403);

      // Spoofed X-Forwarded-Host ignored when QUORUM_TRUST_PROXY is not true
      const spoofedForwarded = await httpRequest({
        port,
        path: '/api/v1/session',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://attacker.tld:${port}`,
          'X-Forwarded-Host': `attacker.tld:${port}`,
        },
      });
      assert.equal(spoofedForwarded.status, 403);

      // Valid IPv4 loopback same-origin bootstrap succeeds
      const validIpv4 = await httpRequest({
        port,
        path: '/api/v1/session',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(validIpv4.status, 200);
      assert.ok(JSON.parse(validIpv4.body).token);

      // Valid IPv6 loopback host/origin succeeds
      const validIpv6 = await httpRequest({
        port,
        path: '/api/v1/session',
        headers: {
          Host: `[::1]:${port}`,
          Origin: `http://[::1]:${port}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(validIpv6.status, 200);

      // Malformed percent-encoded SSE URL returns 400 instead of throwing URIError
      const malformedSse = await httpRequest({
        port,
        path: '/api/v1/rooms/%E0%A4%A/events',
        headers: {
          Host: `127.0.0.1:${port}`,
        },
      });
      assert.equal(malformedSse.status, 400);
    } finally {
      server.close();
      if (prevTrust === undefined) delete process.env.QUORUM_TRUST_PROXY;
      else process.env.QUORUM_TRUST_PROXY = prevTrust;
    }
  });

  it('resolves store, workspace, socket, and daemon manifest consistently from QUORUM_DATA_DIR', async () => {
    const dataDir = makeTempDir('quorum-p0-data-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    const prevDisableHome = process.env.QUORUM_DISABLE_HOME_MANIFEST;
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_DISABLE_HOME_MANIFEST = 'true';

    try {
      assert.equal(getQuorumDataDir(), dataDir);
      assert.equal(getStoreFilePath(), path.join(dataDir, 'store.json'));
      assert.equal(getBackupStoreFilePath(), path.join(dataDir, 'store.bak.json'));
      assert.equal(getWorkspaceDirPath(), path.join(dataDir, 'workspace'));
      assert.equal(getDaemonManifestPath(), path.join(dataDir, 'daemon.json'));
      assert.equal(getDaemonSocketPath(), path.join(dataDir, 'quorum.sock'));

      if (process.platform !== 'win32') {
        const daemon = new QuorumDaemonSecurity();
        const app = express();
        try {
          await daemon.publishDaemon(app, '127.0.0.1', 0);

          const socketPath = path.join(dataDir, 'quorum.sock');
          const manifestPath = path.join(dataDir, 'daemon.json');
          assert.ok(fs.existsSync(socketPath));
          assert.ok(fs.existsSync(manifestPath));
          const dirMode = fs.statSync(dataDir).mode & 0o777;
          const sockMode = fs.statSync(socketPath).mode & 0o777;
          assert.equal(dirMode, 0o700);
          assert.equal(sockMode, 0o600);
        } finally {
          daemon.close();
        }
      }
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
      if (prevDisableHome === undefined) delete process.env.QUORUM_DISABLE_HOME_MANIFEST;
      else process.env.QUORUM_DISABLE_HOME_MANIFEST = prevDisableHome;
    }
  });

  it('refuses to clobber a live daemon manifest and produces valid bracketed IPv6 baseUrl', async () => {
    const dataDir = makeTempDir('quorum-p0-owner-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    const prevDisableHome = process.env.QUORUM_DISABLE_HOME_MANIFEST;
    const prevIpc = process.env.QUORUM_IPC_SOCKET;
    process.env.QUORUM_DATA_DIR = dataDir;
    process.env.QUORUM_DISABLE_HOME_MANIFEST = 'true';
    process.env.QUORUM_IPC_SOCKET = 'false';

    try {
      const manifestPath = path.join(dataDir, 'daemon.json');

      // 1. Simulate a live daemon owner (use parent PID, which is guaranteed alive & !== process.pid)
      const ownerPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
      const originalManifest = {
        version: '0.1.0',
        pid: ownerPid,
        host: '127.0.0.1',
        port: 3001,
        baseUrl: 'http://127.0.0.1:3001',
        socketPath: path.join(dataDir, 'quorum.sock'),
        token: 'owner-token',
        startedAt: new Date().toISOString(),
      };
      fs.writeFileSync(manifestPath, JSON.stringify(originalManifest, null, 2), { mode: 0o600 });

      const intruder = new QuorumDaemonSecurity();
      const app = express();
      await assert.rejects(
        () => intruder.publishDaemon(app, '127.0.0.1', 3002),
        /already owns/i
      );
      intruder.close();

      // Original owner manifest must remain intact and untouched
      assert.ok(fs.existsSync(manifestPath));
      const afterManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      assert.equal(afterManifest.pid, ownerPid);
      assert.equal(afterManifest.port, 3001);

      // 2. Replace with a stale manifest and bind to ::1 — baseUrl must be bracketed & URL-parseable
      fs.unlinkSync(manifestPath);
      const ipv6Daemon = new QuorumDaemonSecurity();
      try {
        await ipv6Daemon.publishDaemon(app, '::1', 3456);
        const written = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        assert.equal(written.baseUrl, 'http://[::1]:3456');
        const parsed = new URL(written.baseUrl);
        assert.equal(parsed.hostname, '[::1]');
        assert.equal(parsed.port, '3456');
      } finally {
        ipv6Daemon.close();
      }
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
      if (prevDisableHome === undefined) delete process.env.QUORUM_DISABLE_HOME_MANIFEST;
      else process.env.QUORUM_DISABLE_HOME_MANIFEST = prevDisableHome;
      if (prevIpc === undefined) delete process.env.QUORUM_IPC_SOCKET;
      else process.env.QUORUM_IPC_SOCKET = prevIpc;
    }
  });
});

describe('P0 child-process security (env allowlist, arg validation, Windows cmd guard, CLI limits)', () => {
  it('excludes API keys and QUORUM_DAEMON_TOKEN from allowlisted child environment', () => {
    const childEnv = buildChildCliEnv({
      PATH: '/usr/bin',
      HOME: '/home/tester',
      LANG: 'en_US.UTF-8',
      GEMINI_API_KEY: 'secret-gemini',
      OPENAI_API_KEY: 'secret-openai',
      ANTHROPIC_API_KEY: 'secret-anthropic',
      QUORUM_DAEMON_TOKEN: 'secret-daemon',
      CUSTOM_SECRET: 'should-not-leak',
    });

    assert.equal(childEnv.PATH, '/usr/bin');
    assert.equal(childEnv.HOME, '/home/tester');
    assert.equal(childEnv.LANG, 'en_US.UTF-8');
    assert.equal(childEnv.GEMINI_API_KEY, undefined);
    assert.equal(childEnv.OPENAI_API_KEY, undefined);
    assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(childEnv.QUORUM_DAEMON_TOKEN, undefined);
    assert.equal(childEnv.CUSTOM_SECRET, undefined);
  });

  it('validates model and reasoning effort args and blocks Windows cmd.exe metacharacters', () => {
    assert.equal(validateCliModelArg('gpt-5.1-codex'), 'gpt-5.1-codex');
    assert.equal(validateCliEffortArg('high'), 'high');
    assert.equal(validateCliEffortArg('auto'), undefined);

    assert.throws(() => validateCliModelArg('--malicious-flag'), CliExecutionError);
    assert.throws(() => validateCliModelArg('sonnet && calc'), CliExecutionError);
    assert.throws(() => validateCliEffortArg('high;whoami'), CliExecutionError);
    assert.throws(() => buildClaudeCodeArgs('sonnet|evil', 'high'), CliExecutionError);
    assert.throws(() => buildCodexExecArgs('gpt-5 & echo pwned', 'medium'), CliExecutionError);
    assert.throws(() => resolveAntigravityPrintArgs('-bad', 'low', 'hello'), CliExecutionError);

    assert.doesNotThrow(() => assertSafeWindowsCmdArgs(['codex.cmd', '--model', 'gpt-5']));
    assert.throws(() => assertSafeWindowsCmdArgs(['foo & bar']), CliExecutionError);
    assert.throws(() => assertSafeWindowsCmdArgs(['%OPENAI_API_KEY%']), CliExecutionError);
  });

  it('enforces CLI timeout, stdout cap, and catches errors thrown by onResult()', async () => {
    const dataDir = makeTempDir('quorum-p0-cli-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir;

    try {
      const controller = new AbortController();

      // 1. Timeout returns CliExecutionError('CLI_TIMEOUT')
      await assert.rejects(
        () =>
          runNdjsonCli(
            process.execPath,
            ['-e', 'setTimeout(() => {}, 5000)'],
            '',
            controller.signal,
            () => {},
            () => ({ text: '' }),
            { timeoutMs: 200 }
          ),
        (err: unknown) =>
          err instanceof CliExecutionError && err.code === 'CLI_TIMEOUT'
      );

      // 2. Oversized stdout returns CliExecutionError('CLI_OUTPUT_LIMIT')
      await assert.rejects(
        () =>
          runNdjsonCli(
            process.execPath,
            ['-e', 'process.stdout.write("x".repeat(4096))'],
            '',
            controller.signal,
            () => {},
            () => ({ text: '' }),
            { timeoutMs: 2000, maxStdoutBytes: 512 }
          ),
        (err: unknown) =>
          err instanceof CliExecutionError && err.code === 'CLI_OUTPUT_LIMIT'
      );

      // 3. Throw inside onResult() rejects cleanly instead of crashing EventEmitter callback
      await assert.rejects(
        () =>
          runNdjsonCli(
            process.execPath,
            ['-e', 'process.stdout.write("{\\"event\\":\\"result\\"}\\n")'],
            '',
            controller.signal,
            () => {},
            () => {
              throw new Error('simulated provider result error');
            },
            { timeoutMs: 2000 }
          ),
        /simulated provider result error/
      );
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });
});
