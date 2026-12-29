import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { loadStore } from '../server/persistence.ts';
import { QUORUM_VERSION } from '../server/version.ts';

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

describe('Phase 4 version sync and prior store upgrade smoke test', () => {
  it('keeps QUORUM_VERSION synchronized with package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8'));
    assert.equal(QUORUM_VERSION, pkg.version);
    assert.ok(QUORUM_VERSION.startsWith('0.1.0'));
  });

  it('hydrates a representative legacy local store.json without losing user rooms or messages', () => {
    const dataDir = makeTempDir('quorum-p4-upgrade-');
    const prevDir = process.env.QUORUM_DATA_DIR;
    process.env.QUORUM_DATA_DIR = dataDir;

    try {
      const legacyStore = {
        version: 1,
        adapters: [
          {
            id: 'adapter_manual_relay',
            name: 'Manual Relay',
            runtimeType: 'manual_relay',
            protocol: 'QUORUM',
            authMode: 'none',
            status: 'ready',
            defaultModel: 'human-relay',
            models: ['human-relay'],
            capabilities: {
              streaming: false,
              toolCalls: false,
              workspaceRead: true,
              workspaceWriteProposals: true,
              maxContextTokens: 32000,
            },
          },
        ],
        rooms: [
          {
            id: 'room_legacy_1',
            title: 'Legacy Architecture Review',
            description: 'Created before 0.1.0-rc.1',
            mode: 'manual_conductor',
            sharedContext: 'Keep backwards compatibility.',
            attachedWorkspaceFiles: ['README.md'],
            agents: [
              {
                id: 'ag_legacy_1',
                name: 'Legacy Architect',
                role: 'Architect',
                tags: [],
                customInstructions: 'Review carefully.',
                adapterId: 'adapter_manual_relay',
                model: 'human-relay',
                reasoningLevel: 'auto',
                permissions: {
                  canReadWorkspace: true,
                  canProposeEdits: false,
                  canRequestCommands: false,
                  requiresApproval: true,
                },
                sessionId: 'sess_legacy_1',
                individualContext: '',
              },
            ],
            messages: [
              {
                id: 'msg_legacy_1',
                roomId: 'room_legacy_1',
                senderType: 'human',
                senderId: 'human',
                senderName: 'Human Conductor',
                senderRole: 'Conductor',
                content: 'Preserved legacy message content.',
                status: 'complete',
                createdAt: '2026-12-01T00:00:00.000Z',
              },
            ],
            turnQueue: [],
            pendingRelay: null,
            runState: 'idle',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        approvals: [],
        auditEvents: [],
        artifacts: [],
        workflows: [],
        players: [],
        preferences: {
          requireWorkspaceApproval: true,
          autoExtractArtifacts: true,
        },
      };

      fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify(legacyStore, null, 2), 'utf-8');

      const hydrated = loadStore();
      const room = hydrated.rooms.find((r) => r.id === 'room_legacy_1');
      assert.ok(room, 'legacy room should be preserved on upgrade');
      assert.equal(room.title, 'Legacy Architecture Review');
      assert.equal(room.messages.length, 1);
      assert.equal(room.messages[0].content, 'Preserved legacy message content.');
      assert.ok(hydrated.adapters.length >= 1);
    } finally {
      if (prevDir === undefined) delete process.env.QUORUM_DATA_DIR;
      else process.env.QUORUM_DATA_DIR = prevDir;
    }
  });
});
