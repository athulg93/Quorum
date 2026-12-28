import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { readLineStream } from '../server/adapters/httpStream.ts';
import { interruptRoomRun } from '../server/engine/orchestrator.ts';
import {
  getPersistenceDiagnostics,
  loadStore,
  resetStoreToSeed,
  saveStore,
} from '../server/persistence.ts';
import { setLocalEnvSecret, validateOllamaBaseUrl } from '../server/secrets.ts';

process.env.QUORUM_SKIP_AUTOSTART = 'true';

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

async function httpJson(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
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
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('Phase 2 secrets, SSRF guard, and HTTP line streaming', () => {
  it('enforces loopback-first SSRF policy on OLLAMA_BASE_URL and preserves subpaths', () => {
    const prevAllow = process.env.QUORUM_ALLOW_REMOTE_OLLAMA;
    delete process.env.QUORUM_ALLOW_REMOTE_OLLAMA;

    try {
      assert.equal(validateOllamaBaseUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
      assert.equal(validateOllamaBaseUrl('http://localhost:11434/ollama/'), 'http://localhost:11434/ollama');
      assert.equal(validateOllamaBaseUrl('http://[::1]:11434'), 'http://[::1]:11434');
      assert.equal(validateOllamaBaseUrl(''), '');

      assert.throws(() => validateOllamaBaseUrl('http://169.254.169.254/latest/meta-data/'), /loopback/i);
      assert.throws(() => validateOllamaBaseUrl('https://evil.example:11434'), /loopback/i);
      assert.throws(() => validateOllamaBaseUrl('file:///etc/passwd'), /http/i);
      assert.throws(() => validateOllamaBaseUrl('http://user:pass@127.0.0.1:11434'), /credentials/i);

      process.env.QUORUM_ALLOW_REMOTE_OLLAMA = 'true';
      assert.equal(validateOllamaBaseUrl('https://ollama.internal:11434'), 'https://ollama.internal:11434');
    } finally {
      if (prevAllow === undefined) delete process.env.QUORUM_ALLOW_REMOTE_OLLAMA;
      else process.env.QUORUM_ALLOW_REMOTE_OLLAMA = prevAllow;
    }
  });

  it('writes .env atomically, tightens existing 0644 perms to 0600, and replaces export KEY= lines', () => {
    const cwd = makeTempDir('quorum-p2-env-');
    const prevCwd = process.cwd();
    const prevKey = process.env.OPENAI_API_KEY;
    const envPath = path.join(cwd, '.env');

    try {
      process.chdir(cwd);
      fs.writeFileSync(envPath, 'export OPENAI_API_KEY="old"\nOTHER=1\n', { mode: 0o644 });
      if (process.platform !== 'win32') {
        fs.chmodSync(envPath, 0o644);
      }

      setLocalEnvSecret('OPENAI_API_KEY', 'sk-test-123');
      const updated = fs.readFileSync(envPath, 'utf-8');
      assert.ok(updated.includes('OPENAI_API_KEY="sk-test-123"'));
      assert.ok(!updated.includes('old'));
      assert.ok(updated.includes('OTHER=1'));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
      }
    } finally {
      process.chdir(prevCwd);
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  it('flushes trailing partial lines on EOF and cancels open streams on abort', async () => {
    const encoder = new TextEncoder();
    const eofStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: line1\ndata: line'));
        controller.enqueue(encoder.encode('2'));
        controller.close();
      },
    });

    const lines: string[] = [];
    await readLineStream(eofStream, new AbortController().signal, (line) => lines.push(line));
    assert.deepEqual(lines, ['data: line1', 'data: line2']);

    let canceled = false;
    const openStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: partial\n'));
      },
      cancel() {
        canceled = true;
      },
    });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => readLineStream(openStream, controller.signal, () => {}));
    assert.equal(canceled, true);
  });
});

describe('Phase 2 API runtime validation, persistence diagnostics & interrupt safety', () => {
  it('validates route inputs, rejects malformed JSON cleanly, and preserves awaiting_approval on interrupt', async () => {
    const dataDir = makeTempDir('quorum-p2-api-');
    const prevDataDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir;

    try {
      const { createQuorumApp } = await import('../server.ts');
      resetStoreToSeed();
      const { app } = createQuorumApp();
      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = (server.address() as { port: number }).port;

      try {
        const sess = await httpJson({
          port,
          path: '/api/v1/session',
          headers: {
            Host: `127.0.0.1:${port}`,
            Origin: `http://127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'same-origin',
          },
        });
        assert.equal(sess.status, 200);
        const { token } = JSON.parse(sess.body);
        const auth = {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Host: `127.0.0.1:${port}`,
        };

        // Malformed JSON returns 400 JSON (not HTML)
        const badJson = await httpJson({
          port,
          method: 'POST',
          path: '/api/v1/players',
          headers: auth,
          body: '{not-valid-json',
        });
        assert.equal(badJson.status, 400);
        assert.ok(JSON.parse(badJson.body).error.toLowerCase().includes('json'));

        // Invalid reasoningLevel rejected
        const badLevel = await httpJson({
          port,
          method: 'POST',
          path: '/api/v1/players',
          headers: auth,
          body: JSON.stringify({ name: 'Bad Level', reasoningLevel: 'extreme_turbo' }),
        });
        assert.equal(badLevel.status, 400);

        // Oversized player name rejected
        const longName = await httpJson({
          port,
          method: 'POST',
          path: '/api/v1/players',
          headers: auth,
          body: JSON.stringify({ name: 'A'.repeat(250) }),
        });
        assert.equal(longName.status, 400);

        // Invalid room mode rejected
        const store = loadStore();
        const existingRoomId = store.rooms[0].id;
        const badMode = await httpJson({
          port,
          method: 'PATCH',
          path: `/api/v1/rooms/${encodeURIComponent(existingRoomId)}`,
          headers: auth,
          body: JSON.stringify({ mode: 'totally_invalid_mode' }),
        });
        assert.equal(badMode.status, 400);

        // Non-string message content returns 400 (does not throw TypeError on .trim())
        const nonStringMsg = await httpJson({
          port,
          method: 'POST',
          path: `/api/v1/rooms/${encodeURIComponent(existingRoomId)}/messages`,
          headers: auth,
          body: JSON.stringify({ content: 12345 }),
        });
        assert.equal(nonStringMsg.status, 400);

        // Unknown room on SSE ticket & artifact creation returns 404
        const missingTicket = await httpJson({
          port,
          method: 'POST',
          path: '/api/v1/rooms/room_does_not_exist/events/ticket',
          headers: auth,
        });
        assert.equal(missingTicket.status, 404);

        const missingArtifactRoom = await httpJson({
          port,
          method: 'POST',
          path: '/api/v1/artifacts',
          headers: auth,
          body: JSON.stringify({ roomId: 'room_does_not_exist', title: 'T', content: 'C' }),
        });
        assert.equal(missingArtifactRoom.status, 404);

        // Persistence diagnostics record store write timing
        saveStore(store);
        const diag = getPersistenceDiagnostics();
        assert.ok(diag.lastWriteDurationMs >= 0);
        assert.equal(diag.writeFailureCount, 0);

        // interruptRoomRun preserves awaiting_approval when a pending gate exists
        store.approvals.unshift({
          id: 'apr_p2_interrupt',
          roomId: existingRoomId,
          requestingAgentId: store.rooms[0].agents[0]?.id ?? 'agent_1',
          requestingAgentName: 'Tester',
          actionType: 'apply_workspace_edit',
          title: 'Pending test approval',
          summary: 'Keep awaiting_approval on interrupt',
          targetPath: 'README.md',
          proposedContent: '# test',
          status: 'pending',
          createdAt: new Date().toISOString(),
        });
        saveStore(store);
        const afterInterrupt = interruptRoomRun(existingRoomId);
        assert.equal(afterInterrupt?.runState, 'interrupted');
        const reloaded = loadStore();
        assert.equal(
          reloaded.approvals.find((a) => a.id === 'apr_p2_interrupt')?.status,
          'pending'
        );
      } finally {
        server.close();
      }
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });
});
