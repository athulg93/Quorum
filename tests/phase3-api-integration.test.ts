import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { loadStore, resetStoreToSeed } from '../server/persistence.ts';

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

function httpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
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
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function readFirstSseEvent(options: {
  port: number;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; firstChunk: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let buffer = '';
        res.setEncoding('utf-8');
        if (res.statusCode !== 200) {
          res.on('data', (chunk) => (buffer += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, firstChunk: buffer }));
          return;
        }
        const timer = setTimeout(() => {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, firstChunk: buffer });
        }, 1500);
        res.on('data', (chunk) => {
          buffer += chunk;
          if (buffer.includes('\n\n')) {
            clearTimeout(timer);
            req.destroy();
            resolve({ status: res.statusCode ?? 0, firstChunk: buffer });
          }
        });
      }
    );
    req.on('error', (err) => {
      // Ignore ECONNRESET triggered by our own req.destroy()
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return;
      reject(err);
    });
    req.end();
  });
}

describe('Phase 3 route-level API and SSE integration tests', () => {
  it('enforces auth matrix, rejects oversized JSON with 413, exercises CRUD, and verifies SSE ticket lifecycle', async () => {
    const dataDir = makeTempDir('quorum-p3-api-');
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
        // 1. Public liveness check leaks no tokens
        const health = await httpRequest({ port, path: '/api/v1/health' });
        assert.equal(health.status, 200);
        const healthJson = JSON.parse(health.body);
        assert.equal(healthJson.ok, true);
        assert.equal(healthJson.token, undefined);

        // 2. Protected routes reject missing and invalid tokens with 401
        const protectedPaths = [
          '/api/v1/state',
          '/api/v1/players',
          '/api/v1/daemon/info',
          '/api/v1/workspace/files',
        ];
        for (const p of protectedPaths) {
          const noAuth = await httpRequest({ port, path: p });
          assert.equal(noAuth.status, 401, `expected 401 on ${p} without auth`);

          const badAuth = await httpRequest({
            port,
            path: p,
            headers: { Authorization: 'Bearer totally-wrong-token' },
          });
          assert.equal(badAuth.status, 401, `expected 401 on ${p} with bad auth`);
        }

        // 3. Cross-site bootstrap rejected with 403
        const crossSite = await httpRequest({
          port,
          path: '/api/v1/session',
          headers: {
            Host: `127.0.0.1:${port}`,
            'Sec-Fetch-Site': 'cross-site',
          },
        });
        assert.equal(crossSite.status, 403);

        // 4. Obtain valid session token
        const sess = await httpRequest({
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

        // 5. Oversized JSON body returns 413 JSON (Express limit is 4mb)
        const hugePayload = JSON.stringify({ name: 'Big', description: 'x'.repeat(4 * 1024 * 1024 + 2048) });
        const tooLarge = await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/players',
          headers: auth,
          body: hugePayload,
        });
        assert.equal(tooLarge.status, 413);
        assert.ok(JSON.parse(tooLarge.body).error);

        // 6. Full CRUD: player, room, workflow, artifact, workspace
        const playerRes = await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/players',
          headers: auth,
          body: JSON.stringify({ name: 'Phase3 Tester', role: 'QA', adapterId: 'adapter_manual_relay', model: 'human-relay' }),
        });
        assert.equal(playerRes.status, 201);
        const createdPlayer = JSON.parse(playerRes.body).player;
        const playerId = createdPlayer.id as string;

        const patchPlayerRes = await httpRequest({
          port,
          method: 'PATCH',
          path: `/api/v1/players/${encodeURIComponent(playerId)}`,
          headers: auth,
          body: JSON.stringify({ name: 'Phase3 Tester Updated', role: 'Principal QA' }),
        });
        assert.equal(patchPlayerRes.status, 200);
        assert.equal(JSON.parse(patchPlayerRes.body).player.name, 'Phase3 Tester Updated');

        const playersReadback = await httpRequest({ port, path: '/api/v1/players', headers: auth });
        assert.equal(playersReadback.status, 200);
        const persistedPlayer = JSON.parse(playersReadback.body).players.find(
          (p: { id: string }) => p.id === playerId
        );
        assert.equal(persistedPlayer?.name, 'Phase3 Tester Updated');
        assert.equal(persistedPlayer?.role, 'Principal QA');

        const assignedAgent = {
          playerId,
          name: persistedPlayer.name,
          role: persistedPlayer.role,
          adapterId: 'adapter_manual_relay',
          model: 'human-relay',
        };

        const roomARes = await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/rooms',
          headers: auth,
          body: JSON.stringify({ title: 'P3 Room A', mode: 'manual_conductor', agents: [assignedAgent] }),
        });
        assert.equal(roomARes.status, 201);
        const roomA = JSON.parse(roomARes.body).room;
        const roomAId = roomA.id as string;
        assert.equal(roomA.agents.length, 1);
        assert.equal(roomA.agents[0].playerId, playerId);
        assert.equal(roomA.agents[0].name, 'Phase3 Tester Updated');

        const patchRoomRes = await httpRequest({
          port,
          method: 'PATCH',
          path: `/api/v1/rooms/${encodeURIComponent(roomAId)}`,
          headers: auth,
          body: JSON.stringify({
            title: 'P3 Room A Updated',
            mode: 'sequential',
            sharedContext: 'Updated integration context',
          }),
        });
        assert.equal(patchRoomRes.status, 200);
        const patchedRoom = JSON.parse(patchRoomRes.body).room;
        assert.equal(patchedRoom.title, 'P3 Room A Updated');
        assert.equal(patchedRoom.mode, 'sequential');
        assert.equal(patchedRoom.sharedContext, 'Updated integration context');

        const stateReadback = await httpRequest({ port, path: '/api/v1/state', headers: auth });
        assert.equal(stateReadback.status, 200);
        const persistedRoomA = JSON.parse(stateReadback.body).rooms.find(
          (r: { id: string }) => r.id === roomAId
        );
        assert.equal(persistedRoomA?.title, 'P3 Room A Updated');
        assert.equal(persistedRoomA?.mode, 'sequential');
        assert.equal(persistedRoomA?.sharedContext, 'Updated integration context');
        assert.equal(persistedRoomA?.agents?.length, 1);
        assert.equal(persistedRoomA?.agents?.[0]?.playerId, playerId);

        const roomBRes = await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/rooms',
          headers: auth,
          body: JSON.stringify({ title: 'P3 Room B', mode: 'manual_conductor', agents: [assignedAgent] }),
        });
        assert.equal(roomBRes.status, 201);
        const roomBId = JSON.parse(roomBRes.body).room.id as string;

        const wfRes = await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/workflows',
          headers: auth,
          body: JSON.stringify({ name: 'P3 Pipeline', description: 'Integration test workflow', steps: [] }),
        });
        assert.equal(wfRes.status, 201);
        const wfId = JSON.parse(wfRes.body).workflow.id as string;

        const artRes = await httpRequest({
          port,
          method: 'POST',
          path: '/api/v1/artifacts',
          headers: auth,
          body: JSON.stringify({ roomId: roomAId, title: 'P3 Artifact', content: 'Verified content.' }),
        });
        assert.equal(artRes.status, 201);
        const artId = JSON.parse(artRes.body).artifact.id as string;
        assert.ok(loadStore().artifacts.some((a) => a.id === artId));

        // Workspace write, list, read, traversal block, delete
        const wsWrite = await httpRequest({
          port,
          method: 'PUT',
          path: '/api/v1/workspace/file',
          headers: auth,
          body: JSON.stringify({ path: 'p3-check.md', content: '# P3 OK' }),
        });
        assert.equal(wsWrite.status, 200);

        const wsList = await httpRequest({ port, path: '/api/v1/workspace/files', headers: auth });
        assert.equal(wsList.status, 200);
        assert.ok(JSON.parse(wsList.body).files.some((f: { path: string }) => f.path === 'p3-check.md'));

        const wsRead = await httpRequest({ port, path: '/api/v1/workspace/file?path=p3-check.md', headers: auth });
        assert.equal(wsRead.status, 200);
        assert.equal(JSON.parse(wsRead.body).file.content, '# P3 OK');

        const wsTraversal = await httpRequest({ port, path: '/api/v1/workspace/file?path=../secret.txt', headers: auth });
        assert.ok(wsTraversal.status >= 400 && wsTraversal.status < 500);

        const wsDel = await httpRequest({ port, method: 'DELETE', path: '/api/v1/workspace/file?path=p3-check.md', headers: auth });
        assert.equal(wsDel.status, 200);

        // 7. SSE ticket: connect succeeds, replay fails (single-use), wrong room fails (room-scoped), reconnect with new ticket succeeds
        const ticket1Res = await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/rooms/${encodeURIComponent(roomAId)}/events/ticket`,
          headers: auth,
        });
        assert.equal(ticket1Res.status, 200);
        const ticket1 = JSON.parse(ticket1Res.body).ticket as string;

        const firstStream = await readFirstSseEvent({
          port,
          path: `/api/v1/rooms/${encodeURIComponent(roomAId)}/events?ticket=${encodeURIComponent(ticket1)}`,
          headers: { Host: `127.0.0.1:${port}` },
        });
        assert.equal(firstStream.status, 200);
        assert.ok(firstStream.firstChunk.includes('"type":"connected"'));

        // Reusing ticket1 must fail with 401
        const replayStream = await readFirstSseEvent({
          port,
          path: `/api/v1/rooms/${encodeURIComponent(roomAId)}/events?ticket=${encodeURIComponent(ticket1)}`,
          headers: { Host: `127.0.0.1:${port}` },
        });
        assert.equal(replayStream.status, 401);

        // Using Room A ticket on Room B must fail with 401
        const ticketARes = await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/rooms/${encodeURIComponent(roomAId)}/events/ticket`,
          headers: auth,
        });
        const ticketA = JSON.parse(ticketARes.body).ticket as string;
        const wrongRoom = await readFirstSseEvent({
          port,
          path: `/api/v1/rooms/${encodeURIComponent(roomBId)}/events?ticket=${encodeURIComponent(ticketA)}`,
          headers: { Host: `127.0.0.1:${port}` },
        });
        assert.equal(wrongRoom.status, 401);

        // Reconnect with fresh ticket succeeds
        const ticket2Res = await httpRequest({
          port,
          method: 'POST',
          path: `/api/v1/rooms/${encodeURIComponent(roomAId)}/events/ticket`,
          headers: auth,
        });
        const ticket2 = JSON.parse(ticket2Res.body).ticket as string;
        const reconnectStream = await readFirstSseEvent({
          port,
          path: `/api/v1/rooms/${encodeURIComponent(roomAId)}/events?ticket=${encodeURIComponent(ticket2)}`,
          headers: { Host: `127.0.0.1:${port}` },
        });
        assert.equal(reconnectStream.status, 200);
        assert.ok(reconnectStream.firstChunk.includes('"type":"connected"'));

        // Cleanup created entities
        assert.equal((await httpRequest({ port, method: 'DELETE', path: `/api/v1/workflows/${encodeURIComponent(wfId)}`, headers: auth })).status, 200);
        assert.equal((await httpRequest({ port, method: 'DELETE', path: `/api/v1/rooms/${encodeURIComponent(roomAId)}`, headers: auth })).status, 200);
        assert.equal((await httpRequest({ port, method: 'DELETE', path: `/api/v1/rooms/${encodeURIComponent(roomBId)}`, headers: auth })).status, 200);
        assert.equal((await httpRequest({ port, method: 'DELETE', path: `/api/v1/players/${encodeURIComponent(playerId)}`, headers: auth })).status, 200);
      } finally {
        server.close();
      }
    } finally {
      if (prevDataDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDataDir;
    }
  });
});
