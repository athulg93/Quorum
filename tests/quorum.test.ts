import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import {
  buildClaudeCodeArgs,
  buildCodexExecArgs,
  resolveAntigravityPrintArgs,
  resolveNativeWorkspaceCwd,
} from '../server/adapters/manualAndOfficialAdapters.ts';
import {
  buildRollingContextSummary,
  buildTurnPrompt,
  VERBATIM_MESSAGE_WINDOW,
} from '../server/adapters/promptBuilder.ts';
import { QuorumDaemonSecurity } from '../server/daemon.ts';
import {
  dispatchHumanPrompt,
  interruptRoomRun,
  promptSingleAgentNow,
  resolveApprovalRequest,
  runRoomQueue,
  submitApprovalRevision,
  submitManualRelay,
  subscribeRoomEvents,
} from '../server/engine/orchestrator.ts';
import { planTurnsForPrompt } from '../server/engine/strategies.ts';
import { createId, loadStore, resetCachedStore, saveStore, updateStore, writeApprovalTransaction } from '../server/persistence.ts';
import { MCP_TOOLS } from '../server/stdioBridges.ts';
import {
  ensureWorkspaceReady,
  getWorkspaceRoot,
  listWorkspaceFiles,
  resolveSafeWorkspacePath,
  writeWorkspaceFile,
} from '../server/workspace.ts';
import type { ApprovalRequest, Message, Room } from '../src/shared/types.ts';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-test-'));
let caseCounter = 0;

function useFreshDataDir(): string {
  caseCounter += 1;
  const dir = path.join(tempRoot, `case-${caseCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.QUORUM_DATA_DIR = dir;
  resetCachedStore();
  return dir;
}

after(() => {
  delete process.env.QUORUM_DATA_DIR;
  resetCachedStore();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  useFreshDataDir();
});

function makeTestMessage(index: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `msg_${index}`,
    roomId: 'room_test',
    senderType: index % 2 === 1 ? 'human' : 'agent',
    senderId: index % 2 === 1 ? 'human_conductor' : 'agent_1',
    senderName: index % 2 === 1 ? 'You (Conductor)' : 'Architect',
    role: index % 2 === 1 ? undefined : 'Systems Architect',
    content: `Turn ${index}: structured discussion message content number ${index}.`,
    createdAt: new Date(1700000000000 + index * 1000).toISOString(),
    status: 'complete',
    ...overrides,
  };
}

function configureManualRelayRoom(): { roomId: string; agentId: string } {
  const store = loadStore();
  for (const adapter of store.adapters) {
    if (adapter.runtimeType !== 'manual_relay') {
      adapter.authMode = 'none';
    }
  }
  const room = store.rooms[0];
  room.mode = 'sequential';
  for (const agent of room.agents) {
    agent.adapterId = 'adapter_manual_relay';
  }
  room.turnQueue = [];
  room.pendingRelay = null;
  room.runState = 'idle';
  saveStore(store);
  return { roomId: room.id, agentId: room.agents[0].id };
}

describe('Workspace confinement and native runtime cwd (Q-04, Q-07)', () => {
  it('blocks traversal, absolute paths, drive letters, UNC paths, and null bytes', () => {
    assert.throws(() => resolveSafeWorkspacePath('../secret.txt'), /escapes/i);
    assert.throws(() => resolveSafeWorkspacePath('nested/../../secret.txt'), /escapes/i);
    assert.throws(() => resolveSafeWorkspacePath('..'), /invalid/i);
    assert.throws(() => resolveSafeWorkspacePath('/etc/passwd'), /absolute/i);
    assert.throws(() => resolveSafeWorkspacePath('C:\\Windows\\system.ini'), /absolute/i);
    assert.throws(() => resolveSafeWorkspacePath('\\\\server\\share\\file.txt'), /absolute/i);
    assert.throws(() => resolveSafeWorkspacePath('src/file\0.ts'), /invalid characters/i);

    const safe = resolveSafeWorkspacePath('src/payment.ts');
    assert.ok(safe.endsWith(path.join('workspace', 'src', 'payment.ts')));
  });

  it('blocks directory junctions and symbolic links escaping workspace boundary', () => {
    ensureWorkspaceReady();
    const workspaceRoot = getWorkspaceRoot();
    const outsideDir = fs.mkdtempSync(path.join(tempRoot, 'outside-'));
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'top-secret', 'utf-8');

    const junctionPath = path.join(workspaceRoot, 'escaped-link');
    let realLinkCreated = false;
    try {
      fs.symlinkSync(outsideDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
      realLinkCreated = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EPERM') {
        throw err;
      }
    }

    if (realLinkCreated) {
      assert.throws(() => resolveSafeWorkspacePath('escaped-link/secret.txt'), /link escapes/i);
      assert.throws(() => writeWorkspaceFile('escaped-link/pwn.txt', 'overwrite'), /link escapes/i);
      assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false);

      const listed = listWorkspaceFiles();
      assert.equal(
        listed.some((f) => f.path.startsWith('escaped-link/')),
        false
      );
      return;
    }

    // Fallback when sandbox denies EPERM for OS reparse points: exercise the real production
    // link/dangling-symlink inspection in resolveSafeWorkspacePath via WorkspaceFsOps.
    const symlinkTarget = path.join(workspaceRoot, 'escaped-file.txt');
    const danglingTarget = path.join(workspaceRoot, 'dangling-link.txt');
    const fakeFs = {
      mkdirSync: fs.mkdirSync,
      lstatSync: ((p: fs.PathLike) => {
        const str = path.resolve(String(p));
        if (str === path.resolve(junctionPath) || str === path.resolve(symlinkTarget) || str === path.resolve(danglingTarget)) {
          return { isSymbolicLink: () => true } as fs.Stats;
        }
        return fs.lstatSync(p);
      }) as typeof fs.lstatSync,
      realpathSync: ((p: fs.PathLike) => {
        const str = path.resolve(String(p));
        if (str === path.resolve(junctionPath)) return outsideDir;
        if (str === path.resolve(symlinkTarget)) return outsideFile;
        if (str === path.resolve(danglingTarget)) {
          const enoent = new Error('ENOENT') as NodeJS.ErrnoException;
          enoent.code = 'ENOENT';
          throw enoent;
        }
        return fs.realpathSync(p);
      }) as typeof fs.realpathSync,
    };

    assert.throws(
      () => resolveSafeWorkspacePath('escaped-link/newdir/secret.txt', fakeFs),
      /link escapes/i
    );
    assert.throws(() => resolveSafeWorkspacePath('escaped-file.txt', fakeFs), /link escapes/i);
    assert.throws(
      () => resolveSafeWorkspacePath('dangling-link.txt', fakeFs),
      /dangling symbolic link/i
    );
  });

  it('resolves native runtime workspace cwd dynamically from QUORUM_DATA_DIR (Q-07)', () => {
    const customDir = useFreshDataDir();
    const nativeCwd = resolveNativeWorkspaceCwd();
    assert.equal(path.resolve(nativeCwd), path.resolve(customDir, 'workspace'));
    assert.equal(fs.existsSync(nativeCwd), true);
  });
});

describe('Persistence integrity, backup recovery, and crash recovery (Q-02, Q-05)', () => {
  it('preserves corrupted store.json and recovers user rooms from store.bak.json', () => {
    const dataDir = useFreshDataDir();
    const initial = loadStore();
    initial.rooms[0].title = 'Preserved Production Decision Room';
    saveStore(initial);
    // Second save snapshots valid store.json into store.bak.json
    initial.rooms[0].sharedContext = 'Keep this context across corruption.';
    saveStore(initial);

    const storePath = path.join(dataDir, 'store.json');
    const corruptPayload = '{ "rooms": [BROKEN_JSON';
    fs.writeFileSync(storePath, corruptPayload, 'utf-8');

    resetCachedStore();
    const recovered = loadStore();

    assert.equal(recovered.rooms[0].title, 'Preserved Production Decision Room');
    const dirEntries = fs.readdirSync(dataDir);
    const corruptBackupName = dirEntries.find((f) => f.startsWith('store.corrupt.'));
    assert.ok(corruptBackupName, 'Expected store.corrupt.<timestamp>.json to be created');
    assert.equal(fs.readFileSync(path.join(dataDir, corruptBackupName), 'utf-8'), corruptPayload);
    assert.ok(recovered.auditEvents.some((e) => e.method === 'storage.recovered_from_backup'));
  });

  it('recovers from store.bak.json when primary store.json is missing (Q-05)', () => {
    const dataDir = useFreshDataDir();
    const initial = loadStore();
    initial.rooms[0].title = 'Backup Must Survive Missing Primary';
    saveStore(initial);
    // Second save ensures store.bak.json contains our custom title
    saveStore(initial);

    const storePath = path.join(dataDir, 'store.json');
    fs.unlinkSync(storePath);
    assert.equal(fs.existsSync(storePath), false);

    resetCachedStore();
    const recovered = loadStore();

    assert.equal(recovered.rooms[0].title, 'Backup Must Survive Missing Primary');
    assert.equal(fs.existsSync(storePath), true);
    assert.ok(recovered.auditEvents.some((e) => e.method === 'storage.recovered_from_backup'));
  });

  it('retains store.bak.json and avoids seed data on temporary write failure during backup restore (Q-05.1)', () => {
    const dataDir = useFreshDataDir();
    const initial = loadStore();
    initial.rooms[0].title = 'Do Not Clobber With Seed On Write Failure';
    saveStore(initial);
    // Snapshot valid backup
    saveStore(initial);

    const storePath = path.join(dataDir, 'store.json');
    const backupPath = path.join(dataDir, 'store.bak.json');
    fs.unlinkSync(storePath);

    // Block store.json.tmp with a directory so restoring store.json throws
    const restoreBlocker = path.join(dataDir, 'store.json.tmp');
    fs.mkdirSync(restoreBlocker);
    resetCachedStore();
    assert.throws(() => loadStore());
    assert.equal(fs.existsSync(backupPath), true, 'Healthy store.bak.json must remain untouched');
    assert.equal(fs.existsSync(storePath), false, 'Seed data must NOT be written on write failure');

    // Clear blocker -> retrying loadStore recovers custom room cleanly!
    fs.rmdirSync(restoreBlocker);
    resetCachedStore();
    const retried = loadStore();
    assert.equal(retried.rooms[0].title, 'Do Not Clobber With Seed On Write Failure');
    assert.equal(fs.existsSync(storePath), true);
  });

  it('recovers stale running rooms, running turns, and streaming messages on restart', () => {
    const { roomId, agentId } = configureManualRelayRoom();
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === roomId)!;
    room.runState = 'running';
    room.turnQueue.push({
      id: 'qt_crash_1',
      type: 'agent',
      agentId,
      label: 'Interrupted Turn 1',
      directive: 'Resume after restart',
      status: 'running',
      attempts: 1,
    });
    room.messages.push(
      makeTestMessage(99, {
        roomId: room.id,
        status: 'streaming',
        content: '',
      })
    );
    saveStore(store);

    resetCachedStore();
    const loaded = loadStore();
    const reloadedRoom = loaded.rooms.find((r) => r.id === room.id)!;
    assert.equal(reloadedRoom.runState, 'interrupted');
    assert.equal(reloadedRoom.turnQueue.length, 1);
    assert.equal(reloadedRoom.turnQueue[0].id, 'qt_crash_1');
    assert.equal(reloadedRoom.turnQueue[0].status, 'interrupted');

    const recoveredMsg = reloadedRoom.messages.find((m) => m.id === 'msg_99')!;
    assert.equal(recoveredMsg.status, 'interrupted');
    assert.match(recoveredMsg.content, /interrupted/i);
    assert.ok(loaded.auditEvents.some((e) => e.method === 'orchestrator.crash_recovery'));
  });
});

describe('Approval gate enforcement, replay protection, and failure consistency (Q-01, Q-03)', () => {
  it('blocks queue advancement across all entry points while an approval gate is pending (Q-01)', async () => {
    const { roomId, agentId } = configureManualRelayRoom();
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === roomId)!;
    room.turnQueue = [
      {
        id: 'qt_gate',
        type: 'approval_gate',
        label: 'Security Architecture Gate',
        directive: 'Human sign-off required before coding turn',
      },
      {
        id: 'qt_after_gate',
        type: 'agent',
        agentId,
        label: 'Implementation Turn',
        directive: 'Write implementation',
      },
    ];
    saveStore(store);

    // First run executes approval_gate and pauses at awaiting_approval
    const pausedRoom = await runRoomQueue(roomId);
    assert.equal(pausedRoom.runState, 'awaiting_approval');
    const pendingGate = loadStore().approvals.find(
      (a) => a.roomId === roomId && a.status === 'pending'
    );
    assert.ok(pendingGate, 'Expected pending approval to be created');

    // Every orchestration entry point must refuse to advance while gate is pending
    await assert.rejects(() => runRoomQueue(roomId), /pending human approval gate/i);
    await assert.rejects(
      () => promptSingleAgentNow(roomId, agentId, 'Bypass gate?'),
      /pending human approval gate/i
    );
    await assert.rejects(
      () => dispatchHumanPrompt(roomId, 'Skip gate?', { autoRun: true }),
      /pending human approval gate/i
    );

    // Second queued turn must remain untouched
    assert.equal(
      loadStore().rooms.find((r) => r.id === roomId)!.turnQueue.some((t) => t.id === 'qt_after_gate'),
      true
    );

    // Resolving approval unblocks queue execution for the subsequent turn
    const { room: approvedRoom } = resolveApprovalRequest(pendingGate.id, 'approved', 'Ship it');
    assert.equal(approvedRoom?.runState, 'idle');

    const resumedRoom = await runRoomQueue(roomId);
    assert.equal(resumedRoom.runState, 'awaiting_manual_relay');
    assert.equal(resumedRoom.pendingRelay?.queuedTurnId, 'qt_after_gate');
  });

  it('keeps approval gate locked after revision_requested and enforces requireApprovalAfter on Manual Relay (Q-01)', async () => {
    const { roomId, agentId } = configureManualRelayRoom();
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === roomId)!;
    room.turnQueue = [
      {
        id: 'qt_gate_rev',
        type: 'approval_gate',
        label: 'Gate Before Build',
        directive: 'Approve design before build',
      },
      {
        id: 'qt_blocked_build',
        type: 'agent',
        agentId,
        label: 'Build Step',
        directive: 'Implement module',
      },
    ];
    saveStore(store);

    await runRoomQueue(roomId);
    const gateApproval = loadStore().approvals.find(
      (a) => a.roomId === roomId && a.status === 'pending'
    )!;
    assert.ok(gateApproval);

    // Request Revision -> must create an actionable pending revision approval, bind gateTurn to it,
    // keep downstream queue blocked, AND allow revision prompting/resubmission until approved!
    const afterRevision = resolveApprovalRequest(
      gateApproval.id,
      'revision_requested',
      'Need idempotency details',
      { resumeQueue: true }
    );
    assert.equal(afterRevision.approval.status, 'revision_requested');
    assert.equal(afterRevision.room?.runState, 'awaiting_approval');
    assert.equal(afterRevision.room?.turnQueue[0]?.type, 'approval_gate');

    const pendingRevision = loadStore().approvals.find(
      (a) => a.roomId === roomId && a.status === 'pending' && a.revisedFromApprovalId === gateApproval.id
    )!;
    assert.ok(pendingRevision, 'Expected follow-up pending revision approval');
    assert.equal(afterRevision.room?.turnQueue[0]?.approvalId, pendingRevision.id);

    // Downstream queue advancement remains blocked
    await assert.rejects(() => runRoomQueue(roomId), /pending human approval gate/i);
    assert.equal(
      loadStore().rooms.find((r) => r.id === roomId)!.turnQueue.some((t) => t.id === 'qt_blocked_build'),
      true
    );

    // Q-01.1: Approving an unrelated workspace file edit must NEVER remove qt_gate_rev!
    writeWorkspaceFile('src/unrelated.ts', 'export const unrelated = 1;\n');
    const unrelatedStore = loadStore();
    const unrelatedApr: ApprovalRequest = {
      id: createId('apr'),
      roomId,
      requestingAgentId: agentId,
      requestingAgentName: 'Architect',
      actionType: 'apply_workspace_edit',
      title: 'Unrelated edit',
      summary: 'Touch unrelated file',
      targetPath: 'src/unrelated.ts',
      proposedContent: 'export const unrelated = 2;\n',
      previousContent: 'export const unrelated = 1;\n',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    unrelatedStore.approvals.unshift(unrelatedApr);
    saveStore(unrelatedStore);

    resolveApprovalRequest(unrelatedApr.id, 'approved');
    const afterUnrelated = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(afterUnrelated.turnQueue[0]?.id, 'qt_gate_rev');
    assert.equal(afterUnrelated.turnQueue[0]?.approvalId, pendingRevision.id);
    assert.equal(afterUnrelated.runState, 'awaiting_approval');

    // Q-01.3: Immediate approval without submitting a revised proposal or revision turn must fail
    assert.throws(
      () => resolveApprovalRequest(pendingRevision.id, 'approved', 'Rubber stamp'),
      /no revised proposal or revision turn/i
    );

    // Q-01.2: Conductor prompts revision turn, submits manual relay, then approves to unblock qt_blocked_build
    await promptSingleAgentNow(roomId, agentId, 'Revise design now');
    await new Promise((r) => setTimeout(r, 40));
    const roomMidRev = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(roomMidRev.turnQueue.some((t) => t.id === 'qt_blocked_build'), true);
    if (roomMidRev.pendingRelay) {
      await submitManualRelay(roomId, 'Revised architecture with idempotency keys', { continueQueue: false });
    }

    const revised = submitApprovalRevision(pendingRevision.id, {
      title: 'Revised Security Gate',
      summary: 'Includes idempotency details',
    });
    assert.equal(revised.approval.id, pendingRevision.id);
    resolveApprovalRequest(revised.approval.id, 'approved', 'Looks good');
    assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.runState, 'idle');

    // Now qt_blocked_build executes cleanly!
    const postRevRun = await runRoomQueue(roomId);
    assert.equal(postRevRun.pendingRelay?.queuedTurnId, 'qt_blocked_build');

    // Reset room cleanly for Manual Relay + requireApprovalAfter test
    const s2 = loadStore();
    const r2 = s2.rooms.find((r) => r.id === roomId)!;
    r2.runState = 'idle';
    r2.pendingRelay = null;
    r2.turnQueue = [
      {
        id: 'qt_relay_gated',
        type: 'agent',
        agentId,
        label: 'Draft Proposal',
        directive: 'Write proposal',
        requireApprovalAfter: true,
      },
      {
        id: 'qt_after_relay',
        type: 'agent',
        agentId,
        label: 'Deploy Step',
        directive: 'Should wait for approval',
      },
    ];
    saveStore(s2);

    await runRoomQueue(roomId);
    assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.runState, 'awaiting_manual_relay');

    // Submitting manual relay with continueQueue: true must create approval gate and NOT skip to qt_after_relay
    const relayRes = await submitManualRelay(roomId, 'Relayed architecture draft', {
      continueQueue: true,
    });
    assert.equal(relayRes.room.runState, 'awaiting_approval');
    assert.equal(relayRes.room.turnQueue[0]?.type, 'approval_gate');
    assert.equal(relayRes.room.turnQueue[1]?.id, 'qt_after_relay');
    assert.ok(
      loadStore().approvals.some((a) => a.roomId === roomId && a.status === 'pending'),
      'Expected pending approval gate to be created after manual relay'
    );
    await assert.rejects(() => runRoomQueue(roomId), /pending human approval gate/i);
  });

  it('prevents duplicate approval replay and rejects stale workspace file overwrites (Q-03)', () => {
    const { roomId } = configureManualRelayRoom();
    writeWorkspaceFile('src/config.ts', 'export const v = 1;\n');

    const store = loadStore();
    const approval: ApprovalRequest = {
      id: createId('apr'),
      roomId,
      requestingAgentId: 'agent_1',
      requestingAgentName: 'Architect',
      actionType: 'apply_workspace_edit',
      title: 'Update config',
      summary: 'Bump version to 2',
      targetPath: 'src/config.ts',
      proposedContent: 'export const v = 2;\n',
      previousContent: 'export const v = 1;\n',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store.approvals.unshift(approval);
    store.rooms.find((r) => r.id === roomId)!.runState = 'awaiting_approval';
    saveStore(store);

    // First approval succeeds
    const first = resolveApprovalRequest(approval.id, 'approved');
    assert.equal(first.approval.status, 'approved');
    assert.equal(
      fs.readFileSync(resolveSafeWorkspacePath('src/config.ts'), 'utf-8'),
      'export const v = 2;\n'
    );

    // Externally edit file, then attempt to replay the already-resolved approval -> must reject
    writeWorkspaceFile('src/config.ts', 'export const v = 999;\n');
    assert.throws(() => resolveApprovalRequest(approval.id, 'approved'), /cannot be replayed/i);
    assert.throws(() => resolveApprovalRequest(approval.id, 'rejected'), /cannot be replayed/i);
    assert.equal(
      fs.readFileSync(resolveSafeWorkspacePath('src/config.ts'), 'utf-8'),
      'export const v = 999;\n'
    );

    // Also verify pending stale-content conflict check on a fresh pending approval
    const store2 = loadStore();
    const staleApproval: ApprovalRequest = {
      id: createId('apr'),
      roomId,
      requestingAgentId: 'agent_1',
      requestingAgentName: 'Architect',
      actionType: 'apply_workspace_edit',
      title: 'Stale write',
      summary: 'Based on outdated version 1',
      targetPath: 'src/config.ts',
      proposedContent: 'export const v = 3;\n',
      previousContent: 'export const v = 1;\n',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store2.approvals.unshift(staleApproval);
    saveStore(store2);

    assert.throws(() => resolveApprovalRequest(staleApproval.id, 'approved'), /conflict/i);
    assert.equal(loadStore().approvals.find((a) => a.id === staleApproval.id)!.status, 'pending');
    assert.equal(
      fs.readFileSync(resolveSafeWorkspacePath('src/config.ts'), 'utf-8'),
      'export const v = 999;\n'
    );
  });

  it('keeps approval pending when workspace file write fails (Q-03)', () => {
    const { roomId } = configureManualRelayRoom();
    // Occupy 'blocked' as a regular file so writing 'blocked/child.ts' fails with ENOTDIR/EEXIST
    writeWorkspaceFile('blocked', 'regular file blocking child path');

    const store = loadStore();
    const approval: ApprovalRequest = {
      id: createId('apr'),
      roomId,
      requestingAgentId: 'agent_1',
      requestingAgentName: 'Architect',
      actionType: 'apply_workspace_edit',
      title: 'Unwritable nested path',
      summary: 'Attempt write beneath existing file',
      targetPath: 'blocked/child.ts',
      proposedContent: 'export const ok = false;\n',
      previousContent: undefined,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store.approvals.unshift(approval);
    store.rooms.find((r) => r.id === roomId)!.runState = 'awaiting_approval';
    saveStore(store);

    assert.throws(() => resolveApprovalRequest(approval.id, 'approved'));

    const postStore = loadStore();
    assert.equal(postStore.approvals.find((a) => a.id === approval.id)!.status, 'pending');
    assert.equal(postStore.rooms.find((r) => r.id === roomId)!.runState, 'awaiting_approval');
  });

  it('rolls back workspace file and resets memory when approval store persistence fails, and supports WAL crash recovery (Q-03)', () => {
    const dataDir = useFreshDataDir();
    const { roomId } = configureManualRelayRoom();
    writeWorkspaceFile('src/tx.ts', 'export const version = 1;\n');

    const store = loadStore();
    const approval: ApprovalRequest = {
      id: createId('apr'),
      roomId,
      requestingAgentId: 'agent_1',
      requestingAgentName: 'Architect',
      actionType: 'apply_workspace_edit',
      title: 'Transactional update',
      summary: 'Bump version to 2 safely',
      targetPath: 'src/tx.ts',
      proposedContent: 'export const version = 2;\n',
      previousContent: 'export const version = 1;\n',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store.approvals.unshift(approval);
    store.rooms.find((r) => r.id === roomId)!.runState = 'awaiting_approval';
    saveStore(store);

    // Block store.json.tmp with a directory so saveStore fails immediately after writeWorkspaceFile succeeds
    const tmpBlocker = path.join(dataDir, 'store.json.tmp');
    fs.mkdirSync(tmpBlocker);
    assert.throws(() => resolveApprovalRequest(approval.id, 'approved'));

    // Disk file rolled back to v1, memory and disk both remain 'pending'
    assert.equal(
      fs.readFileSync(resolveSafeWorkspacePath('src/tx.ts'), 'utf-8'),
      'export const version = 1;\n'
    );
    assert.equal(loadStore().approvals.find((a) => a.id === approval.id)!.status, 'pending');
    resetCachedStore();
    assert.equal(loadStore().approvals.find((a) => a.id === approval.id)!.status, 'pending');

    // Unblock store.json.tmp -> retrying approval succeeds cleanly without false conflict
    fs.rmdirSync(tmpBlocker);
    const retried = resolveApprovalRequest(approval.id, 'approved');
    assert.equal(retried.approval.status, 'approved');
    assert.equal(
      fs.readFileSync(resolveSafeWorkspacePath('src/tx.ts'), 'utf-8'),
      'export const version = 2;\n'
    );

    // Verify forward crash recovery when WAL approval-tx.json exists alongside already-written file
    const dataDir2 = useFreshDataDir();
    const { roomId: room2Id } = configureManualRelayRoom();
    writeWorkspaceFile('src/wal.ts', 'export const wal = 2;\n');
    const store2 = loadStore();
    const walApproval: ApprovalRequest = {
      id: createId('apr'),
      roomId: room2Id,
      requestingAgentId: 'agent_1',
      requestingAgentName: 'Architect',
      actionType: 'apply_workspace_edit',
      title: 'WAL recovery update',
      summary: 'Recover interrupted tx',
      targetPath: 'src/wal.ts',
      proposedContent: 'export const wal = 2;\n',
      previousContent: 'export const wal = 1;\n',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store2.approvals.unshift(walApproval);
    store2.rooms.find((r) => r.id === room2Id)!.runState = 'awaiting_approval';
    saveStore(store2);

    writeApprovalTransaction({
      approvalId: walApproval.id,
      roomId: room2Id,
      targetPath: 'src/wal.ts',
      proposedContent: 'export const wal = 2;\n',
      previousContent: 'export const wal = 1;\n',
      decision: 'approved',
      resolvedAt: new Date().toISOString(),
    });

    resetCachedStore();
    const recoveredStore = loadStore();
    assert.equal(recoveredStore.approvals.find((a) => a.id === walApproval.id)!.status, 'approved');
    assert.equal(recoveredStore.rooms.find((r) => r.id === room2Id)!.runState, 'idle');
    assert.equal(fs.existsSync(path.join(dataDir2, 'approval-tx.json')), false);
    assert.ok(recoveredStore.auditEvents.some((e) => e.method === 'approval.tx_recovered'));

    // Q-03.1: Temporary persistence failure during approval recovery must RETAIN approval-tx.json
    const dataDir3 = useFreshDataDir();
    const { roomId: room3Id } = configureManualRelayRoom();
    writeWorkspaceFile('src/wal2.ts', 'export const wal = 2;\n');
    const store3 = loadStore();
    const walApr2: ApprovalRequest = {
      id: createId('apr'),
      roomId: room3Id,
      requestingAgentId: 'agent_1',
      requestingAgentName: 'Architect',
      actionType: 'apply_workspace_edit',
      title: 'Retained WAL recovery',
      summary: 'Test temporary save failure on recovery',
      targetPath: 'src/wal2.ts',
      proposedContent: 'export const wal = 2;\n',
      previousContent: 'export const wal = 1;\n',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store3.approvals.unshift(walApr2);
    store3.rooms.find((r) => r.id === room3Id)!.runState = 'awaiting_approval';
    saveStore(store3);
    writeApprovalTransaction({
      approvalId: walApr2.id,
      roomId: room3Id,
      targetPath: 'src/wal2.ts',
      proposedContent: 'export const wal = 2;\n',
      previousContent: 'export const wal = 1;\n',
      decision: 'approved',
      resolvedAt: new Date().toISOString(),
    });

    const walBlocker = path.join(dataDir3, 'store.json.tmp');
    fs.mkdirSync(walBlocker);
    resetCachedStore();
    assert.throws(() => loadStore());
    assert.equal(
      fs.existsSync(path.join(dataDir3, 'approval-tx.json')),
      true,
      'approval-tx.json must NOT be deleted when recovery saveStore fails'
    );

    // Clear temporary blocker -> retry loadStore succeeds and clears WAL only after durable commit
    fs.rmdirSync(walBlocker);
    resetCachedStore();
    const afterWalRetry = loadStore();
    assert.equal(afterWalRetry.approvals.find((a) => a.id === walApr2.id)!.status, 'approved');
    assert.equal(fs.existsSync(path.join(dataDir3, 'approval-tx.json')), false);

    // Q-03.2: Atomic writeWorkspaceFile must never partially corrupt target file when writeFileSync fails
    writeWorkspaceFile('src/atomic.ts', 'export const stable = true;\n');
    assert.throws(() =>
      writeWorkspaceFile('src/atomic.ts', 'partial corrupted write', {
        mkdirSync: fs.mkdirSync,
        writeFileSync: ((tmpPath: fs.PathLike) => {
          fs.writeFileSync(tmpPath, 'HALF_', 'utf-8');
          throw new Error('Simulated mid-write EIO failure');
        }) as typeof fs.writeFileSync,
        renameSync: fs.renameSync,
        rmSync: fs.rmSync,
      })
    );
    assert.equal(
      fs.readFileSync(resolveSafeWorkspacePath('src/atomic.ts'), 'utf-8'),
      'export const stable = true;\n'
    );
  });
});

describe('Programmatic rolling context summary and deterministic turn planning', () => {
  it('keeps exactly VERBATIM_MESSAGE_WINDOW turns verbatim and summarizes older turns', () => {
    const store = loadStore();
    const room: Room = {
      ...store.rooms[0],
      messages: Array.from({ length: 10 }, (_, idx) => makeTestMessage(idx + 1)),
    };
    const agent = room.agents[0];
    const adapterConfig = store.adapters.find((a) => a.id === agent.adapterId) ?? store.adapters[0];

    const summaryOnly = buildRollingContextSummary(room.messages.slice(0, -VERBATIM_MESSAGE_WINDOW));
    assert.ok(summaryOnly.includes('Turn 1'));
    assert.ok(summaryOnly.includes('Turn 6'));
    assert.ok(!summaryOnly.includes('Turn 10'));

    const prompt = buildTurnPrompt({
      room,
      agent,
      config: adapterConfig,
      directive: 'Review error handling',
      workspaceSnippets: [],
    });

    assert.ok(prompt.includes(`Earlier Conversation Summary (6 older turns, programmatic)`));
    assert.ok(prompt.includes(`Recent Conversation (Last ${VERBATIM_MESSAGE_WINDOW} Turns Verbatim)`));
    assert.ok(prompt.includes('Turn 7:'));
    assert.ok(prompt.includes('Turn 10:'));
  });

  it('plans turns deterministically for sequential, parallel, manual_conductor, and @mentions', () => {
    const store = loadStore();
    const baseRoom = store.rooms[0];
    assert.ok(baseRoom.agents.length >= 2);

    const seqTurns = planTurnsForPrompt({ ...baseRoom, mode: 'sequential' }, 'Analyze latency');
    assert.equal(seqTurns.length, baseRoom.agents.length);
    assert.equal(seqTurns[0].agentId, baseRoom.agents[0].id);

    const parallelTurns = planTurnsForPrompt({ ...baseRoom, mode: 'parallel' }, 'Analyze latency');
    assert.equal(parallelTurns.length, 1);
    assert.deepEqual(
      parallelTurns[0].agentIds,
      baseRoom.agents.map((a) => a.id)
    );

    const manualTurns = planTurnsForPrompt({ ...baseRoom, mode: 'manual_conductor' }, 'Hold turns');
    assert.equal(manualTurns.length, 0);

    const targetAgent = baseRoom.agents[1];
    const mentionTurns = planTurnsForPrompt(
      { ...baseRoom, mode: 'sequential' },
      'Targeted ask',
      { mentionedAgentIds: [targetAgent.id] }
    );
    assert.equal(mentionTurns.length, 1);
    assert.equal(mentionTurns[0].agentId, targetAgent.id);
  });
});

describe('Security: SSE tickets, native CLI sandboxing, and MCP approval isolation', () => {
  it('enforces single-use and room-scoped SSE tickets', () => {
    const security = new QuorumDaemonSecurity();
    const { ticket } = security.issueSseTicket('room_alpha');

    assert.equal(security.consumeSseTicket(ticket, 'room_beta'), false);
    assert.equal(security.consumeSseTicket(ticket, 'room_alpha'), false);

    const fresh = security.issueSseTicket('room_alpha');
    assert.equal(security.consumeSseTicket(fresh.ticket, 'room_alpha'), true);
    assert.equal(security.consumeSseTicket(fresh.ticket, 'room_alpha'), false);
  });

  it('configures native CLI adapters in strict read-only / tool-disabled mode', () => {
    const claudeArgs = buildClaudeCodeArgs('sonnet', 'high');
    const toolsIdx = claudeArgs.indexOf('--tools');
    assert.notEqual(toolsIdx, -1);
    assert.equal(claudeArgs[toolsIdx + 1], '');

    const codexArgs = buildCodexExecArgs('gpt-5.4', 'medium');
    const sandboxIdx = codexArgs.indexOf('--sandbox');
    assert.notEqual(sandboxIdx, -1);
    assert.equal(codexArgs[sandboxIdx + 1], 'read-only');

    const agyArgs = resolveAntigravityPrintArgs('antigravity-agent', 'high', 'Review RFC');
    const modeIdx = agyArgs.indexOf('--mode');
    assert.notEqual(modeIdx, -1);
    assert.equal(agyArgs[modeIdx + 1], 'plan');
    assert.ok(agyArgs.includes('--sandbox'));
  });

  it('excludes quorum_resolve_approval from MCP tool catalog and rejects calls via bridge', async () => {
    assert.equal(
      MCP_TOOLS.some((t) => t.name === 'quorum_resolve_approval'),
      false
    );

    const script = `
      import { runMcpStdioBridge } from './server/stdioBridges.ts';
      const dummyManifest = { baseUrl: 'http://127.0.0.1:1', port: 1, token: 'tok', host: '127.0.0.1', pid: 1, version: '0.1.0', startedAt: '' };
      runMcpStdioBridge(dummyManifest, async () => ({ status: 500, data: {} }));
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    child.stdout.setEncoding('utf-8');
    let buf = '';
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'quorum_resolve_approval', arguments: { approvalId: 'apr_1', decision: 'approved' } },
      }) + '\n'
    );
    child.stdin.end();

    await new Promise<void>((resolve, reject) => {
      child.on('exit', () => resolve());
      child.on('error', reject);
    });

    const listRes = responses.find((r) => r.id === 1) as { result?: { tools?: Array<{ name: string }> } };
    assert.ok(Array.isArray(listRes?.result?.tools));
    assert.equal(
      listRes.result!.tools!.some((t) => t.name === 'quorum_resolve_approval'),
      false
    );

    const callRes = responses.find((r) => r.id === 2) as { error?: { code?: number; message?: string } };
    assert.equal(callRes?.error?.code, -32601);
  });
});

async function runAcpSessionPromptScenario(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  options: { sseConnectTimeoutMs?: number } = {}
): Promise<Array<Record<string, unknown>>> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  try {
    const script = `
      import http from 'node:http';
      import { runAcpStdioBridge } from './server/stdioBridges.ts';
      const port = ${address.port};
      const manifest = { baseUrl: 'http://127.0.0.1:' + port, port, token: 'tok', host: '127.0.0.1', pid: 1, version: '0.1.0', startedAt: '' };
      const daemonRequest = async (m, method, apiPath, body) => {
        return new Promise((resolve, reject) => {
          const req = http.request({ hostname: '127.0.0.1', port: m.port, path: apiPath, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
            let raw = '';
            res.on('data', (c) => { raw += c; });
            res.on('end', () => resolve({ status: res.statusCode ?? 200, data: raw ? JSON.parse(raw) : {} }));
          });
          req.on('error', reject);
          if (body) req.write(JSON.stringify(body));
          req.end();
        });
      };
      runAcpStdioBridge(manifest, daemonRequest, ${JSON.stringify(options)});
    `;

    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    let buf = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: { sessionId: 'room_acp', prompt: [{ type: 'text', text: 'Hello Quorum' }] },
      }) + '\n'
    );
    child.stdin.end();

    await new Promise<void>((resolve, reject) => {
      child.on('exit', () => resolve());
      child.on('error', reject);
    });

    return responses;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Orchestration turn durability and ACP error handling (Q-02, Q-06)', () => {
  it('preserves both turns across overlapping runRoomQueue calls and completes them in order', async () => {
    const { roomId, agentId } = configureManualRelayRoom();
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === roomId)!;
    room.turnQueue = [
      { id: 'qt_1', type: 'agent', agentId, label: 'Turn 1', directive: 'Draft plan' },
      { id: 'qt_2', type: 'agent', agentId, label: 'Turn 2', directive: 'Verify plan' },
    ];
    saveStore(store);

    const [r1, r2] = await Promise.all([runRoomQueue(roomId), runRoomQueue(roomId)]);
    assert.equal(r1.id, roomId);
    assert.equal(r2.runState, 'awaiting_manual_relay');

    const afterOverlap = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(afterOverlap.pendingRelay?.queuedTurnId, 'qt_1');
    assert.deepEqual(
      afterOverlap.turnQueue.map((t) => t.id),
      ['qt_1', 'qt_2']
    );
    assert.equal(afterOverlap.turnQueue[0].status, 'awaiting_manual_relay');

    // Submitting manual relay removes qt_1 and preserves qt_2
    await submitManualRelay(roomId, 'Turn 1 output', { continueQueue: false });
    const afterRelay1 = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.deepEqual(
      afterRelay1.turnQueue.map((t) => t.id),
      ['qt_2']
    );

    await runRoomQueue(roomId);
    assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.pendingRelay?.queuedTurnId, 'qt_2');

    const interrupted = interruptRoomRun(roomId);
    assert.equal(interrupted?.runState, 'interrupted');
  });

  it('subscribes to SSE before posting prompt in ACP session/prompt', async () => {
    const eventLog: string[] = [];
    const responses = await runAcpSessionPromptScenario((req, res) => {
      if (req.url?.includes('/events') && req.method === 'GET') {
        eventLog.push('sse.headers_sent');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'connected', roomId: 'room_acp' })}\n\n`);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ type: 'run.done', roomId: 'room_acp', runState: 'idle' })}\n\n`);
          res.end();
        }, 40);
        return;
      }
      if (req.url?.includes('/messages') && req.method === 'POST') {
        eventLog.push('prompt.posted');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ plannedTurns: [{ id: 'qt_1' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    assert.deepEqual(eventLog, ['sse.headers_sent', 'prompt.posted']);
    const promptRes = responses.find((r) => r.id === 1) as { result?: { stopReason?: string } };
    assert.equal(promptRes?.result?.stopReason, 'end_turn');
  });

  it('returns JSON-RPC error instead of end_turn on ACP SSE HTTP 401 and premature disconnect (Q-06)', async () => {
    let postCount401 = 0;
    const res401 = await runAcpSessionPromptScenario((req, res) => {
      if (req.url?.includes('/events')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      if (req.url?.includes('/messages')) {
        postCount401 += 1;
      }
      res.writeHead(404);
      res.end();
    });

    assert.equal(postCount401, 0, 'Prompt must never be submitted when SSE subscription fails');
    const rpcErr401 = res401.find((r) => r.id === 1) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(rpcErr401.result, undefined);
    assert.equal(rpcErr401.error?.code, -32000);
    assert.match(rpcErr401.error?.message ?? '', /HTTP 401/);

    // Unexpected stream termination mid-run without run.done
    const resPremature = await runAcpSessionPromptScenario((req, res) => {
      if (req.url?.includes('/events')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'connected', roomId: 'room_acp' })}\n\n`);
        setTimeout(() => {
          res.end();
        }, 40);
        return;
      }
      if (req.url?.includes('/messages')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ plannedTurns: [{ id: 'qt_1' }] }));
      }
    });

    const rpcErrDrop = resPremature.find((r) => r.id === 1) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(rpcErrDrop.result, undefined);
    assert.equal(rpcErrDrop.error?.code, -32000);
    assert.match(rpcErrDrop.error?.message ?? '', /terminated unexpectedly/i);

    // Bounded SSE connection timeout
    let postCountTimeout = 0;
    const heldResponses: http.ServerResponse[] = [];
    const resTimeout = await runAcpSessionPromptScenario(
      (req, res) => {
        if (req.url?.includes('/events')) {
          heldResponses.push(res);
          return;
        }
        if (req.url?.includes('/messages')) {
          postCountTimeout += 1;
        }
        res.writeHead(200);
        res.end();
      },
      { sseConnectTimeoutMs: 60 }
    );
    for (const r of heldResponses) {
      r.destroy();
    }

    assert.equal(postCountTimeout, 0);
    const rpcErrTimeout = resTimeout.find((r) => r.id === 1) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(rpcErrTimeout.result, undefined);
    assert.equal(rpcErrTimeout.error?.code, -32000);
    assert.match(rpcErrTimeout.error?.message ?? '', /timed out/i);
  });

  it('propagates provider execution errors emitted before run.done as JSON-RPC errors (Q-06.1)', async () => {
    const resProviderErr = await runAcpSessionPromptScenario((req, res) => {
      if (req.url?.includes('/events')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'connected', roomId: 'room_acp' })}\n\n`);
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({ type: 'run.error', roomId: 'room_acp', error: 'Provider quota exhausted' })}\n\n`
          );
          res.write(`data: ${JSON.stringify({ type: 'run.done', roomId: 'room_acp', runState: 'idle' })}\n\n`);
          res.end();
        }, 30);
        return;
      }
      if (req.url?.includes('/messages')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ plannedTurns: [{ id: 'qt_1' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const rpcErr = resProviderErr.find((r) => r.id === 1) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    assert.equal(rpcErr.result, undefined);
    assert.equal(rpcErr.error?.code, -32000);
    assert.match(rpcErr.error?.message ?? '', /Provider quota exhausted/);
  });

  it('preserves failed & manual-relay turns in parallel batches and prevents retrying interrupted completed turns (Q-02, Q-02.1)', async () => {
    let failSecondModel = true;
    const mockOllama = http.createServer(async (req, res) => {
      if (req.url === '/api/chat' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { model?: string };
        if (body.model === 'fail-model' && failSecondModel) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Simulated provider error');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end(JSON.stringify({ message: { content: `Live output from ${body.model}` }, done: true }) + '\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockOllama.address();
    assert.ok(addr && typeof addr === 'object');
    const prevOllamaUrl = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${addr.port}`;

    try {
      const store = loadStore();
      const room = store.rooms[0];
      room.mode = 'parallel';
      room.agents[0].adapterId = 'adapter_ollama';
      room.agents[0].model = 'ok-model';
      room.agents[1].adapterId = 'adapter_ollama';
      room.agents[1].model = 'fail-model';
      const initialMsgCount = room.messages.length;
      room.turnQueue = [
        {
          id: 'qt_parallel',
          type: 'agent',
          agentIds: [room.agents[0].id, room.agents[1].id],
          label: 'Parallel Review',
          directive: 'Review in parallel',
        },
        {
          id: 'qt_follow_up',
          type: 'agent',
          agentId: room.agents[0].id,
          label: 'Follow Up',
          directive: 'Summarize',
        },
      ];
      room.runState = 'idle';
      saveStore(store);

      // Part 1: Parallel partial failure -> agent 0 completes, agent 1 failed turn stays in turnQueue ahead of follow-up
      await runRoomQueue(room.id);
      const afterPartial = loadStore().rooms.find((r) => r.id === room.id)!;
      const newMsgs = afterPartial.messages.slice(initialMsgCount);
      assert.equal(newMsgs.some((m) => m.senderId === room.agents[0].id && m.status === 'complete'), true);
      assert.equal(newMsgs.some((m) => m.senderId === room.agents[1].id && m.status === 'error'), true);
      assert.equal(afterPartial.turnQueue.length, 2);
      assert.equal(afterPartial.turnQueue[0].agentId, room.agents[1].id);
      assert.equal(afterPartial.turnQueue[0].status, 'failed');
      assert.equal(afterPartial.turnQueue[1].id, 'qt_follow_up');

      // Now recover fail-model and re-run -> retries ONLY agent 1 and then runs follow-up, without duplicating agent 0's completed parallel turn
      failSecondModel = false;
      await runRoomQueue(room.id);
      const afterRetry = loadStore().rooms.find((r) => r.id === room.id)!;
      assert.equal(afterRetry.turnQueue.length, 0);
      const retriedAgent1Complete = afterRetry.messages
        .slice(initialMsgCount)
        .filter((m) => m.senderId === room.agents[1].id && m.status === 'complete');
      assert.equal(retriedAgent1Complete.length, 1);

      // Part 2: Mixed parallel (1 live + 1 manual_relay) keeps manual relay turn in queue & pendingRelay
      const storeMix = loadStore();
      const mixRoom = storeMix.rooms.find((r) => r.id === room.id)!;
      mixRoom.agents[0].adapterId = 'adapter_ollama';
      mixRoom.agents[0].model = 'ok-model';
      mixRoom.agents[1].adapterId = 'adapter_manual_relay';
      mixRoom.pendingRelay = null;
      mixRoom.runState = 'idle';
      mixRoom.turnQueue = [
        {
          id: 'qt_mixed',
          type: 'agent',
          agentIds: [mixRoom.agents[0].id, mixRoom.agents[1].id],
          label: 'Mixed Batch',
          directive: 'Respond together',
        },
      ];
      saveStore(storeMix);

      const mixResult = await runRoomQueue(room.id);
      assert.equal(mixResult.runState, 'awaiting_manual_relay');
      assert.equal(mixResult.pendingRelay?.agentId, mixRoom.agents[1].id);
      assert.equal(mixResult.turnQueue.length, 1);
      assert.equal(mixResult.turnQueue[0].status, 'awaiting_manual_relay');
      await submitManualRelay(room.id, 'Relayed peer answer', { continueQueue: false });

      // Part 3: Interrupt immediately on turn.completed must NEVER leave completed turn retryable (Q-02.1)
      const storeAtomic = loadStore();
      const atomicRoom = storeAtomic.rooms.find((r) => r.id === room.id)!;
      atomicRoom.turnQueue = [
        {
          id: 'qt_atomic_1',
          type: 'agent',
          agentId: atomicRoom.agents[0].id,
          label: 'Atomic Turn 1',
          directive: 'First message',
        },
        {
          id: 'qt_atomic_2',
          type: 'agent',
          agentId: atomicRoom.agents[0].id,
          label: 'Atomic Turn 2',
          directive: 'Second message',
        },
      ];
      saveStore(storeAtomic);

      let interruptedOnce = false;
      const beforeAtomicCount = atomicRoom.messages.length;
      const unsub = subscribeRoomEvents(room.id, (evt) => {
        if (evt.type === 'turn.completed' && !interruptedOnce) {
          interruptedOnce = true;
          interruptRoomRun(room.id);
        }
      });
      try {
        await runRoomQueue(room.id);
      } finally {
        unsub();
      }

      const afterAtomicInterrupt = loadStore().rooms.find((r) => r.id === room.id)!;
      assert.equal(afterAtomicInterrupt.turnQueue.some((t) => t.id === 'qt_atomic_1'), false);
      assert.equal(afterAtomicInterrupt.turnQueue[0]?.id, 'qt_atomic_2');
      assert.equal(
        afterAtomicInterrupt.messages.slice(beforeAtomicCount).filter((m) => m.status === 'complete').length,
        1
      );
    } finally {
      if (prevOllamaUrl === undefined) {
        delete process.env.OLLAMA_BASE_URL;
      } else {
        process.env.OLLAMA_BASE_URL = prevOllamaUrl;
      }
      await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    }
  });

  it('prevents infinite loop on deleted agent, avoids duplicate parallel turn after crash, and prevents double Manual Relay (Q-02.2, Q-02.3, Q-02.4)', async () => {
    // Part 1 (Q-02.3): Deleted agent turn fails cleanly in 1 step rather than infinite-looping
    const { roomId } = configureManualRelayRoom();
    const sMissing = loadStore();
    const rMissing = sMissing.rooms.find((r) => r.id === roomId)!;
    const msgCountBeforeMissing = rMissing.messages.length;
    rMissing.turnQueue = [
      {
        id: 'qt_deleted_agent',
        type: 'agent',
        agentId: 'agent_does_not_exist',
        label: 'Ghost Agent Turn',
        directive: 'Say hi',
      },
    ];
    saveStore(sMissing);

    await runRoomQueue(roomId);
    const afterMissing = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(afterMissing.turnQueue[0]?.id, 'qt_deleted_agent');
    assert.equal(afterMissing.turnQueue[0]?.status, 'failed');
    assert.equal(afterMissing.messages.length, msgCountBeforeMissing + 1);
    assert.equal(afterMissing.messages[msgCountBeforeMissing].status, 'error');

    // Part 2 & Part 3 (Q-02.2 crash mid-parallel + Q-02.4 Manual Relay submitted mid-parallel):
    let releaseSlowAgent!: () => void;
    const slowAgentGate = new Promise<void>((res) => {
      releaseSlowAgent = res;
    });
    const slowMock = http.createServer(async (req, res) => {
      if (req.url === '/api/chat' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { model?: string };
        if (body.model === 'slow-model') {
          await slowAgentGate;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end(JSON.stringify({ message: { content: `Reply from ${body.model}` }, done: true }) + '\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => slowMock.listen(0, '127.0.0.1', () => resolve()));
    const slowAddr = slowMock.address();
    assert.ok(slowAddr && typeof slowAddr === 'object');
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const prevOllama = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${slowAddr.port}`;

    try {
      // Q-02.2: Capture snapshot right when fast-model completes while slow-model is still pending
      const crashDir = useFreshDataDir();
      const sPar = loadStore();
      const rPar = sPar.rooms[0];
      rPar.mode = 'parallel';
      rPar.agents[0].adapterId = 'adapter_ollama';
      rPar.agents[0].model = 'fast-model';
      rPar.agents[1].adapterId = 'adapter_ollama';
      rPar.agents[1].model = 'slow-model';
      const parStartMsgs = rPar.messages.length;
      rPar.turnQueue = [
        {
          id: 'qt_crash_par',
          type: 'agent',
          agentIds: [rPar.agents[0].id, rPar.agents[1].id],
          label: 'Crash Parallel Batch',
          directive: 'Respond concurrently',
        },
      ];
      rPar.runState = 'idle';
      saveStore(sPar);

      let snapshotRaw: string | null = null;
      const slowSafetyTimer = setTimeout(() => releaseSlowAgent(), 3000);
      const unsubSnap = subscribeRoomEvents(rPar.id, (evt) => {
        if (evt.type === 'turn.completed' && evt.message.senderId === rPar.agents[0].id && !snapshotRaw) {
          snapshotRaw = fs.readFileSync(path.join(crashDir, 'store.json'), 'utf-8');
          releaseSlowAgent();
        }
      });
      try {
        await runRoomQueue(rPar.id);
      } finally {
        clearTimeout(slowSafetyTimer);
        unsubSnap();
      }

      assert.ok(snapshotRaw, 'Expected mid-parallel persisted snapshot after first agent finished');
      // Restore snapshot into crashDir, simulating crash recovery on restart
      fs.writeFileSync(path.join(crashDir, 'store.json'), snapshotRaw, 'utf-8');
      resetCachedStore();
      const recoveredPar = loadStore().rooms.find((r) => r.id === rPar.id)!;
      assert.equal(
        recoveredPar.turnQueue.some((t) => t.agentId === rPar.agents[0].id),
        false,
        'Completed parallel agent turn must already be removed in snapshot'
      );
      assert.equal(recoveredPar.turnQueue.length, 1);
      assert.equal(recoveredPar.turnQueue[0].agentId, rPar.agents[1].id);
      assert.equal(recoveredPar.turnQueue[0].status, 'interrupted');

      await runRoomQueue(rPar.id);
      const afterCrashRecover = loadStore().rooms.find((r) => r.id === rPar.id)!;
      const postParMsgs = afterCrashRecover.messages.slice(parStartMsgs);
      assert.equal(
        postParMsgs.filter((m) => m.senderId === rPar.agents[0].id && m.status === 'complete').length,
        1,
        'Already-completed parallel agent must NOT duplicate after crash recovery'
      );
      assert.equal(
        postParMsgs.filter((m) => m.senderId === rPar.agents[1].id && m.status === 'complete').length,
        1
      );

      // Q-02.4: Submit Manual Relay mid-batch while slow live agent is still running
      useFreshDataDir();
      let releaseSlowForRelay!: () => void;
      const slowRelayGate = new Promise<void>((res) => {
        releaseSlowForRelay = res;
      });
      const prevHandler = slowMock.listeners('request')[0] as http.RequestListener;
      slowMock.removeAllListeners('request');
      slowMock.on('request', async (req, res) => {
        if (req.url === '/api/chat' && req.method === 'POST') {
          await slowRelayGate;
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson', Connection: 'close' });
          res.end(JSON.stringify({ message: { content: 'Slow live done' }, done: true }) + '\n');
          return;
        }
        prevHandler(req, res);
      });

      const sMix = loadStore();
      const rMix = sMix.rooms[0];
      rMix.mode = 'parallel';
      rMix.agents[0].adapterId = 'adapter_ollama';
      rMix.agents[0].model = 'slow-model';
      // Configure agent 1 on manual_relay so it runs concurrently with live agent 0 and emits relay.required immediately!
      rMix.agents[1].adapterId = 'adapter_manual_relay';
      rMix.pendingRelay = null;
      rMix.runState = 'idle';
      const mixStartMsgs = rMix.messages.length;
      rMix.turnQueue = [
        {
          id: 'qt_mid_relay',
          type: 'agent',
          agentIds: [rMix.agents[0].id, rMix.agents[1].id],
          label: 'Concurrent Relay Batch',
          directive: 'Respond now',
        },
      ];
      saveStore(sMix);

      let resolvedRelayMidBatch = false;
      const relaySafetyTimer = setTimeout(() => releaseSlowForRelay(), 3000);
      const unsubRelay = subscribeRoomEvents(rMix.id, (evt) => {
        if (evt.type === 'relay.required' && !resolvedRelayMidBatch) {
          resolvedRelayMidBatch = true;
          void submitManualRelay(rMix.id, 'Mid-batch human relay response', {
            continueQueue: false,
          }).then(() => {
            releaseSlowForRelay();
          });
        }
      });

      try {
        await runRoomQueue(rMix.id);
      } finally {
        clearTimeout(relaySafetyTimer);
        unsubRelay();
      }
      assert.equal(resolvedRelayMidBatch, true, 'Expected relay.required to be handled mid-batch');

      const afterMidRelay = loadStore().rooms.find((r) => r.id === rMix.id)!;
      assert.equal(afterMidRelay.pendingRelay, null, 'Completed manual relay must NOT be recreated');
      assert.equal(afterMidRelay.turnQueue.length, 0);
      assert.equal(afterMidRelay.runState, 'idle');
      const mixMsgs = afterMidRelay.messages.slice(mixStartMsgs);
      assert.equal(mixMsgs.filter((m) => m.senderId === rMix.agents[0].id).length, 1);
      assert.equal(mixMsgs.filter((m) => m.senderId === rMix.agents[1].id).length, 1);
    } finally {
      if (prevOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = prevOpenAiKey;
      }
      if (prevOllama === undefined) {
        delete process.env.OLLAMA_BASE_URL;
      } else {
        process.env.OLLAMA_BASE_URL = prevOllama;
      }
      slowMock.closeAllConnections?.();
      await new Promise<void>((resolve) => slowMock.close(() => resolve()));
    }
  });

  it('supports revision cancellation, mid-execution approval state, multi-relay revisions, and transient saveStore recovery (Q-01.4, Q-01.5, Q-02.5, Q-02.6)', async () => {
    // 1. Q-02.6: Transient persistence failure on runRoomQueue startup save must not wedge future runs
    const dataDirErr = useFreshDataDir();
    const { roomId: errRoomId, agentId: errAgentId } = configureManualRelayRoom();
    const sErr = loadStore();
    sErr.rooms.find((r) => r.id === errRoomId)!.turnQueue = [
      {
        id: 'qt_recover_after_err',
        type: 'agent',
        agentId: errAgentId,
        label: 'Recoverable Turn',
        directive: 'Should run after storage recovers',
      },
    ];
    saveStore(sErr);

    const runBlocker = path.join(dataDirErr, 'store.json.tmp');
    fs.mkdirSync(runBlocker);
    await assert.rejects(() => runRoomQueue(errRoomId));
    fs.rmdirSync(runBlocker);

    // Retrying immediately must succeed without hanging on an unresolved prior runPromise
    const recoveredAfterErr = await runRoomQueue(errRoomId);
    assert.equal(recoveredAfterErr.runState, 'awaiting_manual_relay');
    assert.equal(recoveredAfterErr.pendingRelay?.queuedTurnId, 'qt_recover_after_err');

    // 2. Q-02.5: Dispatching revision to 2 Manual Relay agents advances both relays individually without overwrite
    useFreshDataDir();
    const { roomId: relayRevRoomId } = configureManualRelayRoom();
    const sRelRev = loadStore();
    const rRelRev = sRelRev.rooms.find((r) => r.id === relayRevRoomId)!;
    const revAgents = rRelRev.agents.slice(0, 2);
    rRelRev.mode = 'sequential';
    rRelRev.turnQueue = [
      {
        id: 'qt_gate_multi_rev',
        type: 'approval_gate',
        label: 'Multi-Agent Gate',
        directive: 'Approve both agent proposals',
      },
      {
        id: 'qt_downstream_multi',
        type: 'agent',
        agentId: revAgents[0].id,
        label: 'Downstream After Multi-Revision',
        directive: 'Should wait until gate approved',
      },
    ];
    saveStore(sRelRev);

    await runRoomQueue(relayRevRoomId);
    const initialMultiGate = loadStore().approvals.find(
      (a) => a.roomId === relayRevRoomId && a.status === 'pending'
    )!;
    resolveApprovalRequest(initialMultiGate.id, 'revision_requested', 'Both agents revise');
    const pendingMultiRev = loadStore().approvals.find(
      (a) => a.roomId === relayRevRoomId && a.status === 'pending' && a.revisedFromApprovalId === initialMultiGate.id
    )!;

    const rDispatch = await dispatchHumanPrompt(relayRevRoomId, 'Both revise cleanly', {
      mentionedAgentIds: [revAgents[0].id, revAgents[1].id],
      autoRun: true,
    });
    assert.equal(rDispatch.plannedTurns.length, 2);
    // Allow runRoomQueue loop to pause at first manual relay
    await new Promise((r) => setTimeout(r, 40));

    const firstPaused = loadStore().rooms.find((r) => r.id === relayRevRoomId)!;
    assert.equal(firstPaused.runState, 'awaiting_manual_relay');
    assert.equal(firstPaused.pendingRelay?.agentId, revAgents[0].id);

    await submitManualRelay(relayRevRoomId, 'Agent 1 revised response', { continueQueue: true });
    await new Promise((r) => setTimeout(r, 40));

    const secondPaused = loadStore().rooms.find((r) => r.id === relayRevRoomId)!;
    assert.equal(secondPaused.runState, 'awaiting_manual_relay');
    assert.equal(secondPaused.pendingRelay?.agentId, revAgents[1].id);

    await submitManualRelay(relayRevRoomId, 'Agent 2 revised response', { continueQueue: true });
    await new Promise((r) => setTimeout(r, 40));

    const backAtGate = loadStore().rooms.find((r) => r.id === relayRevRoomId)!;
    assert.equal(backAtGate.runState, 'awaiting_approval');
    assert.equal(backAtGate.turnQueue[0]?.id, 'qt_gate_multi_rev');
    assert.equal(backAtGate.turnQueue[1]?.id, 'qt_downstream_multi');
    assert.equal(
      loadStore().approvals.find((a) => a.id === pendingMultiRev.id)?.revisionSubmitted,
      true
    );

    // 3. Q-01.4 & Q-01.5: Revision cancellation via interruptRoomRun & mid-execution approval state derivation
    let releaseRevHttp!: () => void;
    let revHttpGate = new Promise<void>((res) => {
      releaseRevHttp = res;
    });
    let onRevRequestArrived: (() => void) | null = null;
    const revMock = http.createServer(async (req, res) => {
      if (req.url === '/api/chat' && req.method === 'POST') {
        onRevRequestArrived?.();
        onRevRequestArrived = null;
        await revHttpGate;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', Connection: 'close' });
        res.end(JSON.stringify({ message: { content: 'Slow revision result' }, done: true }) + '\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => revMock.listen(0, '127.0.0.1', () => resolve()));
    const revAddr = revMock.address();
    assert.ok(revAddr && typeof revAddr === 'object');
    const prevOllamaEnv = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${revAddr.port}`;

    try {
      // Q-01.4: Interrupt slow revision turn cleanly
      useFreshDataDir();
      const sSlowRev = loadStore();
      const rSlowRev = sSlowRev.rooms[0];
      rSlowRev.mode = 'sequential';
      rSlowRev.agents[0].adapterId = 'adapter_ollama';
      rSlowRev.agents[0].model = 'slow-rev';
      rSlowRev.turnQueue = [
        {
          id: 'qt_gate_slow_rev',
          type: 'approval_gate',
          label: 'Slow Rev Gate',
          directive: 'Gate',
        },
      ];
      rSlowRev.runState = 'idle';
      saveStore(sSlowRev);

      await runRoomQueue(rSlowRev.id);
      const aprSlow1 = loadStore().approvals.find(
        (a) => a.roomId === rSlowRev.id && a.status === 'pending'
      )!;
      resolveApprovalRequest(aprSlow1.id, 'revision_requested', 'Revise slow turn');
      const countBeforeSlowRev = loadStore().rooms.find((r) => r.id === rSlowRev.id)!.messages.length;

      const reqStartedPromise = new Promise<void>((res) => {
        onRevRequestArrived = res;
      });
      await promptSingleAgentNow(rSlowRev.id, rSlowRev.agents[0].id, 'Revise now');
      await reqStartedPromise;

      const afterInterrupt = interruptRoomRun(rSlowRev.id);
      assert.equal(afterInterrupt?.runState, 'interrupted');
      // Even after unblocking mock server response later, completed response must NOT be appended
      releaseRevHttp();
      await new Promise((r) => setTimeout(r, 50));

      const afterDelayedMock = loadStore().rooms.find((r) => r.id === rSlowRev.id)!;
      const postInterruptMsgs = afterDelayedMock.messages.slice(countBeforeSlowRev);
      assert.equal(
        postInterruptMsgs.some((m) => m.status === 'complete' && m.content.includes('Slow revision result')),
        false,
        'Interrupted revision must NOT commit completed response after interruption'
      );

      // Q-01.5: Approve already-submitted revision while another slow revision turn is in flight -> room finishes as 'idle', never stuck in 'awaiting_approval' with 0 pending approvals
      useFreshDataDir();
      let releaseMidApprovalHttp!: () => void;
      revHttpGate = new Promise<void>((res) => {
        releaseMidApprovalHttp = res;
      });
      const sMidApr = loadStore();
      const rMidApr = sMidApr.rooms[0];
      rMidApr.mode = 'sequential';
      rMidApr.agents[0].adapterId = 'adapter_ollama';
      rMidApr.agents[0].model = 'slow-rev';
      rMidApr.turnQueue = [
        {
          id: 'qt_gate_mid_apr',
          type: 'approval_gate',
          label: 'Mid-Run Approval Gate',
          directive: 'Gate',
        },
      ];
      rMidApr.runState = 'idle';
      saveStore(sMidApr);

      await runRoomQueue(rMidApr.id);
      const aprMid1 = loadStore().approvals.find(
        (a) => a.roomId === rMidApr.id && a.status === 'pending'
      )!;
      resolveApprovalRequest(aprMid1.id, 'revision_requested', 'Revise');
      const aprMidRev = loadStore().approvals.find(
        (a) => a.roomId === rMidApr.id && a.status === 'pending' && a.revisedFromApprovalId === aprMid1.id
      )!;
      // Submit substantive proposal revision so aprMidRev becomes eligible for approval
      submitApprovalRevision(aprMidRev.id, {
        title: 'Submitted Revision',
        summary: 'Includes revised rollback checks and retry guardrails.',
      });

      const midReqStarted = new Promise<void>((res) => {
        onRevRequestArrived = res;
      });
      await promptSingleAgentNow(rMidApr.id, rMidApr.agents[0].id, 'Extra revision check');
      await midReqStarted;

      // Approve aprMidRev WHILE revision turn is still executing
      resolveApprovalRequest(aprMidRev.id, 'approved', 'Approved during turn');
      releaseMidApprovalHttp();
      await new Promise((r) => setTimeout(r, 60));

      const afterMidApproval = loadStore().rooms.find((r) => r.id === rMidApr.id)!;
      const remainingPending = loadStore().approvals.filter(
        (a) => a.roomId === rMidApr.id && a.status === 'pending'
      );
      assert.equal(remainingPending.length, 0);
      assert.equal(
        afterMidApproval.runState,
        'idle',
        'Room must finish in idle (never awaiting_approval with 0 pending approvals)'
      );
      await runRoomQueue(rMidApr.id);
    } finally {
      if (prevOllamaEnv === undefined) {
        delete process.env.OLLAMA_BASE_URL;
      } else {
        process.env.OLLAMA_BASE_URL = prevOllamaEnv;
      }
      revMock.closeAllConnections?.();
      await new Promise<void>((resolve) => revMock.close(() => resolve()));
    }
  });
});

describe('Authoritative updateStore, revision validation, HTTP API parity, HITL revision planning & multi-agent demo (Q-08, Q-01.3, Q-09, Q-10)', () => {
  it('preserves committed changes across concurrent rooms during transient storage failures (Q-08)', async () => {
    const dataDir = useFreshDataDir();
    let releaseSlowA!: () => void;
    const slowAGate = new Promise<void>((res) => {
      releaseSlowA = res;
    });

    const mockHttp = http.createServer(async (req, res) => {
      if (req.url === '/api/chat' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { model?: string };
        if (body.model === 'room-a-slow') {
          await slowAGate;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', Connection: 'close' });
        res.end(JSON.stringify({ message: { content: `Completed ${body.model}` }, done: true }) + '\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockHttp.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockHttp.address();
    assert.ok(addr && typeof addr === 'object');
    const prevOllama = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${addr.port}`;

    try {
      // Create Room A and Room B inside the same shared store
      const { roomAId, roomBId } = updateStore((store) => {
        const base = structuredClone(store.rooms[0]);
        const roomA: Room = {
          ...base,
          id: 'room_conc_a',
          title: 'Concurrent Room A',
          mode: 'sequential',
          messages: [],
          turnQueue: [
            {
              id: 'qt_room_a',
              type: 'agent',
              agentId: base.agents[0].id,
              label: 'Room A Turn',
              directive: 'Execute room A work',
            },
          ],
          runState: 'idle',
          pendingRelay: null,
        };
        roomA.agents[0].adapterId = 'adapter_ollama';
        roomA.agents[0].model = 'room-a-slow';

        const roomB: Room = {
          ...structuredClone(store.rooms[0]),
          id: 'room_conc_b',
          title: 'Concurrent Room B',
          mode: 'sequential',
          messages: [],
          turnQueue: [
            {
              id: 'qt_room_b',
              type: 'agent',
              agentId: base.agents[0].id,
              label: 'Room B Turn',
              directive: 'Execute room B work',
            },
          ],
          runState: 'idle',
          pendingRelay: null,
        };
        roomB.agents[0].adapterId = 'adapter_ollama';
        roomB.agents[0].model = 'room-b-fast';

        store.rooms.push(roomA, roomB);
        return { roomAId: roomA.id, roomBId: roomB.id };
      });

      // Start Room A (slow HTTP) and Room B (fast HTTP) concurrently
      const runA = runRoomQueue(roomAId);
      const runB = runRoomQueue(roomBId);
      await runB;

      // Introduce a storage failure while saving an unrelated Room A update via updateStore
      const tmpBlocker = path.join(dataDir, 'store.json.tmp');
      fs.mkdirSync(tmpBlocker);
      assert.throws(() =>
        updateStore((store) => {
          const rA = store.rooms.find((r) => r.id === roomAId)!;
          rA.sharedContext = 'Attempted failing save';
        })
      );
      fs.rmdirSync(tmpBlocker);

      // Save another durable change in Room B, then let Room A finish
      updateStore((store) => {
        const rB = store.rooms.find((r) => r.id === roomBId)!;
        rB.sharedContext = 'Durable Room B context persisted after Room A error';
      });
      releaseSlowA();
      await runA;

      resetCachedStore();
      const persisted = loadStore();
      const finalA = persisted.rooms.find((r) => r.id === roomAId)!;
      const finalB = persisted.rooms.find((r) => r.id === roomBId)!;

      assert.equal(finalA.messages.some((m) => m.content.includes('Completed room-a-slow')), true);
      assert.notEqual(finalA.sharedContext, 'Attempted failing save');
      assert.equal(finalB.messages.some((m) => m.content.includes('Completed room-b-fast')), true);
      assert.equal(finalB.sharedContext, 'Durable Room B context persisted after Room A error');
    } finally {
      if (prevOllama === undefined) {
        delete process.env.OLLAMA_BASE_URL;
      } else {
        process.env.OLLAMA_BASE_URL = prevOllama;
      }
      mockHttp.closeAllConnections?.();
      await new Promise<void>((resolve) => mockHttp.close(() => resolve()));
    }
  });

  it('rejects empty, whitespace-only, and title-only revision submissions while retaining file conflict checks (Q-01.3)', () => {
    const { roomId } = configureManualRelayRoom();
    writeWorkspaceFile('src/validated.ts', 'export const ok = 1;\n');

    const aprFile = updateStore((store) => {
      const apr: ApprovalRequest = {
        id: createId('apr'),
        roomId,
        requestingAgentId: 'agent_1',
        requestingAgentName: 'Architect',
        actionType: 'apply_workspace_edit',
        title: 'Edit validated.ts',
        summary: 'Initial change',
        targetPath: 'src/validated.ts',
        proposedContent: 'export const ok = 2;\n',
        previousContent: 'export const ok = 1;\n',
        status: 'pending',
        createdAt: new Date().toISOString(),
      };
      store.approvals.unshift(apr);
      store.rooms.find((r) => r.id === roomId)!.runState = 'awaiting_approval';
      return apr;
    });

    resolveApprovalRequest(aprFile.id, 'revision_requested', 'Fix typing');
    const revApr = loadStore().approvals.find(
      (a) => a.roomId === roomId && a.status === 'pending' && a.revisedFromApprovalId === aprFile.id
    )!;
    assert.ok(revApr);
    assert.equal(revApr.revisionSubmitted, false);

    // Reject empty, whitespace, and title-only payloads
    assert.throws(() => submitApprovalRevision(revApr.id, {}), /requires non-empty proposedContent/i);
    assert.throws(
      () => submitApprovalRevision(revApr.id, { proposedContent: '   \n\t  ' }),
      /empty or whitespace-only/i
    );
    assert.throws(
      () => submitApprovalRevision(revApr.id, { title: 'Title Only Change' }),
      /requires non-empty proposedContent/i
    );
    assert.throws(
      () => submitApprovalRevision(revApr.id, { summary: '   ' }),
      /empty or whitespace-only/i
    );
    assert.equal(loadStore().approvals.find((a) => a.id === revApr.id)?.revisionSubmitted, false);
    assert.throws(() => resolveApprovalRequest(revApr.id, 'approved'), /no revised proposal/i);

    // Also test workflow step approval rejects title-only & empty submissions
    const wfApr = updateStore((store) => {
      const apr: ApprovalRequest = {
        id: createId('apr'),
        roomId,
        requestingAgentId: 'agent_1',
        requestingAgentName: 'Architect',
        actionType: 'proceed_workflow_step',
        title: 'Workflow Gate',
        summary: 'Approve stage',
        status: 'pending',
        revisionSubmitted: false,
        revisedFromApprovalId: 'apr_orig_wf',
        createdAt: new Date().toISOString(),
      };
      store.approvals.unshift(apr);
      return apr;
    });
    assert.throws(
      () => submitApprovalRevision(wfApr.id, { title: 'Only Title Changed' }),
      /changing only the title is not allowed/i
    );
    assert.equal(loadStore().approvals.find((a) => a.id === wfApr.id)?.revisionSubmitted, false);

    // Submitting valid revised workspace content retains targetPath & current-content conflict protection
    const submitted = submitApprovalRevision(revApr.id, {
      proposedContent: 'export const ok = 3;\n',
    });
    assert.equal(submitted.approval.revisionSubmitted, true);
    assert.equal(submitted.approval.targetPath, 'src/validated.ts');
    assert.equal(submitted.approval.previousContent, 'export const ok = 1;\n');

    // Simulate external file edit before approval -> conflict guard must still protect!
    writeWorkspaceFile('src/validated.ts', 'export const ok = 99;\n');
    assert.throws(() => resolveApprovalRequest(revApr.id, 'approved'), /conflict/i);

    // Resubmit against updated baseline and approve cleanly
    const rebased = submitApprovalRevision(revApr.id, {
      proposedContent: 'export const ok = 100;\n',
    });
    assert.equal(rebased.approval.previousContent, 'export const ok = 99;\n');
    // Approve unrelated workflow gate placeholder before testing room unlock? Clean workflow placeholder too
    updateStore((store) => {
      store.approvals = store.approvals.filter((a) => a.id !== wfApr.id);
    });
    const approved = resolveApprovalRequest(revApr.id, 'approved');
    assert.equal(approved.approval.status, 'approved');
    assert.equal(
      fs.readFileSync(resolveSafeWorkspacePath('src/validated.ts'), 'utf-8'),
      'export const ok = 100;\n'
    );
  });

  it('executes eligible revision turns through HTTP /conduct/queue (step & run) while keeping downstream turns blocked (Q-09)', async () => {
    const prevSkip = process.env.QUORUM_SKIP_AUTOSTART;
    const prevToken = process.env.QUORUM_DAEMON_TOKEN;
    process.env.QUORUM_SKIP_AUTOSTART = '1';
    process.env.QUORUM_DAEMON_TOKEN = 'test-daemon-token-q09-secure';

    const { roomId } = configureManualRelayRoom();
    const { createQuorumApp } = await import('../server.ts');
    const { app } = createQuorumApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const store = loadStore();
      const room = store.rooms.find((r) => r.id === roomId)!;
      const revAgents = room.agents.slice(0, 2);
      updateStore((s) => {
        const r = s.rooms.find((x) => x.id === roomId)!;
        r.mode = 'sequential';
        r.turnQueue = [
          {
            id: 'qt_q09_gate',
            type: 'approval_gate',
            label: 'Q09 Gate',
            directive: 'Approve',
          },
          {
            id: 'qt_q09_downstream',
            type: 'agent',
            agentId: revAgents[0].id,
            label: 'Downstream After Approval',
            directive: 'Blocked until approved',
          },
        ];
      });

      await runRoomQueue(roomId);
      const apr1 = loadStore().approvals.find((a) => a.roomId === roomId && a.status === 'pending')!;
      resolveApprovalRequest(apr1.id, 'revision_requested', 'Needs 2-agent revision');

      await dispatchHumanPrompt(roomId, 'Revise for Q-09 HTTP control', {
        mentionedAgentIds: [revAgents[0].id, revAgents[1].id],
        autoRun: true,
        stepOnly: true,
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.pendingRelay?.agentId, revAgents[0].id);

      // Submit first agent's relay without auto-continuing, so Agent 2 revision waits at front of queue
      await submitManualRelay(roomId, 'Agent 1 revision output', { continueQueue: false });
      assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.turnQueue[0]?.agentId, revAgents[1].id);

      // Invoke Step via real HTTP API -> must be permitted and execute Agent 2 revision turn
      const stepRes = await fetch(`${baseUrl}/api/v1/rooms/${encodeURIComponent(roomId)}/conduct/queue`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-daemon-token-q09-secure',
        },
        body: JSON.stringify({ action: 'step' }),
      });
      assert.equal(stepRes.status, 200);
      await new Promise((r) => setTimeout(r, 50));

      const afterStep = loadStore().rooms.find((r) => r.id === roomId)!;
      assert.equal(afterStep.pendingRelay?.agentId, revAgents[1].id);

      // Complete Agent 2 relay; now queue head is qt_q09_gate (downstream must be blocked via HTTP Run!)
      await submitManualRelay(roomId, 'Agent 2 revision output', { continueQueue: false });
      const runBlockedRes = await fetch(
        `${baseUrl}/api/v1/rooms/${encodeURIComponent(roomId)}/conduct/queue`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-daemon-token-q09-secure',
          },
          body: JSON.stringify({ action: 'run' }),
        }
      );
      assert.equal(runBlockedRes.status, 400);

      // Also verify HTTP action: 'run' works on an eligible revision turn
      await promptSingleAgentNow(roomId, revAgents[0].id, 'Quick follow-up revision');
      await new Promise((r) => setTimeout(r, 40));
      // Put a queued eligible revision turn at front directly and start via HTTP 'run'
      const revPending = loadStore().approvals.find(
        (a) => a.roomId === roomId && a.status === 'pending'
      )!;
      await submitManualRelay(roomId, 'Agent 1 quick extra', { continueQueue: false });
      updateStore((s) => {
        const r = s.rooms.find((x) => x.id === roomId)!;
        r.turnQueue.unshift({
          id: 'qt_http_run_rev',
          type: 'agent',
          agentId: revAgents[1].id,
          label: 'HTTP Run Revision Turn',
          directive: 'Run via HTTP',
          revisionForApprovalId: revPending.id,
          status: 'queued',
        });
      });
      const runRevRes = await fetch(
        `${baseUrl}/api/v1/rooms/${encodeURIComponent(roomId)}/conduct/queue`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-daemon-token-q09-secure',
          },
          body: JSON.stringify({ action: 'run' }),
        }
      );
      assert.equal(runRevRes.status, 200);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.pendingRelay?.queuedTurnId, 'qt_http_run_rev');
    } finally {
      if (prevSkip === undefined) delete process.env.QUORUM_SKIP_AUTOSTART;
      else process.env.QUORUM_SKIP_AUTOSTART = prevSkip;
      if (prevToken === undefined) delete process.env.QUORUM_DAEMON_TOKEN;
      else process.env.QUORUM_DAEMON_TOKEN = prevToken;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('plans multi-agent revisions cleanly in human_in_the_loop mode without intermediate gates (Q-10)', async () => {
    const { roomId } = configureManualRelayRoom();
    const initial = loadStore();
    const hitlAgents = initial.rooms[0].agents.slice(0, 2);

    updateStore((store) => {
      const r = store.rooms.find((x) => x.id === roomId)!;
      r.mode = 'human_in_the_loop';
      r.agents = structuredClone(hitlAgents);
    });

    // Step 1: Run initial HITL prompt (Step 1 -> Gate -> Step 2)
    await dispatchHumanPrompt(roomId, 'Design payment retry flow', { autoRun: true });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.pendingRelay?.agentId, hitlAgents[0].id);

    // Relay Step 1 -> pauses automatically at the HITL approval gate ahead of Step 2!
    await submitManualRelay(roomId, 'Step 1 initial proposal', { continueQueue: true });
    await new Promise((r) => setTimeout(r, 40));

    const atHitlGate = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(atHitlGate.runState, 'awaiting_approval');
    assert.equal(atHitlGate.turnQueue[0]?.type, 'approval_gate');
    assert.equal(atHitlGate.turnQueue[1]?.agentId, hitlAgents[1].id);
    const hitlApr = loadStore().approvals.find((a) => a.roomId === roomId && a.status === 'pending')!;

    // Request revision in HITL mode
    resolveApprovalRequest(hitlApr.id, 'revision_requested', 'Both seats revise before Step 2');
    const revApr = loadStore().approvals.find(
      (a) => a.roomId === roomId && a.status === 'pending' && a.revisedFromApprovalId === hitlApr.id
    )!;

    // Trigger revision across BOTH HITL agents WITHOUT @mentions -> no intermediate gate inserted!
    const revPlan = await dispatchHumanPrompt(roomId, 'Address idempotency edge cases', {
      autoRun: true,
    });
    assert.equal(revPlan.plannedTurns.length, 2);
    assert.equal(revPlan.plannedTurns.every((t) => t.type === 'agent' && t.revisionForApprovalId === revApr.id), true);

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(loadStore().rooms.find((r) => r.id === roomId)!.pendingRelay?.agentId, hitlAgents[0].id);
    await submitManualRelay(roomId, 'Agent 1 revised proposal', { continueQueue: true });
    await new Promise((r) => setTimeout(r, 40));

    // Agent 2 of the revision must run immediately with ZERO intermediate approval gate blocking it!
    const duringAgent2 = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(duringAgent2.pendingRelay?.agentId, hitlAgents[1].id);
    await submitManualRelay(roomId, 'Agent 2 revised review', { continueQueue: true });
    await new Promise((r) => setTimeout(r, 40));

    // After both revision agents finish, room waits at the bound approval gate before original Step 2
    const waitingBeforeStep2 = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(waitingBeforeStep2.runState, 'awaiting_approval');
    assert.equal(waitingBeforeStep2.turnQueue[0]?.type, 'approval_gate');
    assert.equal(waitingBeforeStep2.turnQueue[0]?.approvalId, revApr.id);
    assert.equal(waitingBeforeStep2.turnQueue[1]?.agentId, hitlAgents[1].id);
    assert.equal(loadStore().approvals.find((a) => a.id === revApr.id)?.revisionSubmitted, true);

    // Explicit approval now advances original Step 2!
    resolveApprovalRequest(revApr.id, 'approved', 'Revisions look solid', { resumeQueue: true });
    await new Promise((r) => setTimeout(r, 40));
    const step2Running = loadStore().rooms.find((r) => r.id === roomId)!;
    assert.equal(step2Running.runState, 'awaiting_manual_relay');
    assert.equal(step2Running.pendingRelay?.agentId, hitlAgents[1].id);
  });

  it('demonstrates Codex and Gemini collaborating inside a human-directed Quorum room with workspace approval', async () => {
    const collabHttp = http.createServer(async (req, res) => {
      if (req.url === '/api/chat' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { model?: string };
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', Connection: 'close' });
        if (body.model === 'codex-model') {
          const proposal = [
            'Proposed implementation in `src/ledger.ts`:',
            '```ts',
            'export function recordTransfer(id: string, amountCents: number): string {',
            '  if (!id.trim() || amountCents <= 0) throw new Error("Invalid transfer");',
            '  return `${id}:${amountCents}`;',
            '}',
            '```',
          ].join('\n');
          res.end(JSON.stringify({ message: { content: proposal }, done: true }) + '\n');
        } else {
          res.end(
            JSON.stringify({
              message: { content: 'Gemini Review: Validated input bounds on `src/ledger.ts`; ready for approval.' },
              done: true,
            }) + '\n'
          );
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => collabHttp.listen(0, '127.0.0.1', () => resolve()));
    const addr = collabHttp.address();
    assert.ok(addr && typeof addr === 'object');
    const prevOllama = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${addr.port}`;

    try {
      const room = updateStore((store) => {
        const base = structuredClone(store.rooms[0]);
        base.id = 'room_codex_gemini_demo';
        base.title = 'Codex + Gemini Internal Alpha Room';
        base.mode = 'sequential';
        base.messages = [];
        base.turnQueue = [];
        base.runState = 'idle';
        base.pendingRelay = null;
        base.agents = [
          {
            ...base.agents[0],
            id: 'seat_codex',
            name: 'Codex',
            role: 'Implementation Engineer',
            adapterId: 'adapter_ollama',
            model: 'codex-model',
            permissions: {
              canReadWorkspace: true,
              canProposeEdits: true,
              canRequestCommands: false,
              requiresApproval: true,
            },
          },
          {
            ...base.agents[1],
            id: 'seat_gemini',
            name: 'Gemini',
            role: 'Architecture Reviewer',
            adapterId: 'adapter_ollama',
            model: 'gemini-model',
            permissions: {
              canReadWorkspace: true,
              canProposeEdits: false,
              canRequestCommands: false,
              requiresApproval: true,
            },
          },
        ];
        store.rooms.unshift(base);
        return structuredClone(base);
      });

      // Phase 1: Codex proposes src/ledger.ts -> approval gate pauses queue before writing or advancing
      let phase1Done!: () => void;
      const waitPhase1 = new Promise<void>((res) => {
        phase1Done = res;
      });
      const unsubCollab1 = subscribeRoomEvents(room.id, (evt) => {
        if (evt.type === 'run.done') phase1Done();
      });
      await dispatchHumanPrompt(room.id, 'Implement src/ledger.ts and review bounds', {
        autoRun: true,
      });
      await waitPhase1;
      unsubCollab1();

      const afterProposal = loadStore();
      const roomAtGate = afterProposal.rooms.find((r) => r.id === room.id)!;
      assert.equal(roomAtGate.runState, 'awaiting_approval');
      assert.equal(roomAtGate.messages.filter((m) => m.senderId === 'seat_codex').length, 1);

      const editApproval = afterProposal.approvals.find(
        (a) => a.roomId === room.id && a.actionType === 'apply_workspace_edit' && a.status === 'pending'
      )!;
      assert.ok(editApproval);
      assert.equal(editApproval.targetPath, 'src/ledger.ts');
      assert.equal(fs.existsSync(path.join(getWorkspaceRoot(), 'src', 'ledger.ts')), false);

      // Phase 2: Human approves Codex's file write and resumes queue -> Gemini reviews and room settles idle
      let phase2Done!: () => void;
      const waitPhase2 = new Promise<void>((res) => {
        phase2Done = res;
      });
      const unsubCollab2 = subscribeRoomEvents(room.id, (evt) => {
        if (evt.type === 'run.done') phase2Done();
      });
      resolveApprovalRequest(editApproval.id, 'approved', 'Looks clean', { resumeQueue: true });
      await waitPhase2;
      unsubCollab2();

      const afterCollab = loadStore();
      const finalCollabRoom = afterCollab.rooms.find((r) => r.id === room.id)!;
      assert.equal(finalCollabRoom.runState, 'idle');
      assert.equal(finalCollabRoom.messages.filter((m) => m.senderId === 'seat_codex').length, 1);
      assert.equal(finalCollabRoom.messages.filter((m) => m.senderId === 'seat_gemini').length, 1);
      const written = fs.readFileSync(resolveSafeWorkspacePath('src/ledger.ts'), 'utf-8');
      assert.match(written, /export function recordTransfer/);
    } finally {
      if (prevOllama === undefined) delete process.env.OLLAMA_BASE_URL;
      else process.env.OLLAMA_BASE_URL = prevOllama;
      collabHttp.closeAllConnections?.();
      await new Promise<void>((resolve) => collabHttp.close(() => resolve()));
    }
  });

  it('preserves concurrent room conversations when slow vendor health/connect/refresh HTTP requests finish (Q-08 vendor handlers)', async () => {
    let releaseTags!: () => void;
    let holdTags = true;
    let onTagsArrived: (() => void) | null = null;
    const tagsGate = new Promise<void>((res) => {
      releaseTags = () => {
        holdTags = false;
        res();
      };
    });

    const mockVendor = http.createServer(async (req, res) => {
      if (req.url === '/api/tags') {
        onTagsArrived?.();
        onTagsArrived = null;
        if (holdTags) {
          await tagsGate;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3-coder:latest' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockVendor.listen(0, '127.0.0.1', () => resolve()));
    const vAddr = mockVendor.address();
    assert.ok(vAddr && typeof vAddr === 'object');

    const prevOllama = process.env.OLLAMA_BASE_URL;
    const prevSkip = process.env.QUORUM_SKIP_AUTOSTART;
    const prevToken = process.env.QUORUM_DAEMON_TOKEN;
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${vAddr.port}`;
    process.env.QUORUM_SKIP_AUTOSTART = '1';
    process.env.QUORUM_DAEMON_TOKEN = 'test-daemon-token-q08-vendor';

    const { createQuorumApp } = await import('../server.ts');
    const { app } = createQuorumApp();
    const apiServer = http.createServer(app);
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
    const apiAddr = apiServer.address();
    assert.ok(apiAddr && typeof apiAddr === 'object');
    const baseUrl = `http://127.0.0.1:${apiAddr.port}`;

    try {
      const headers = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-daemon-token-q08-vendor',
      };
      const targetRoomId = loadStore().rooms[0].id;

      // 1. Start delayed vendor health check
      const waitTagsSeen = new Promise<void>((res) => {
        onTagsArrived = res;
      });
      const healthPromise = fetch(`${baseUrl}/api/v1/adapters/adapter_ollama/health`, {
        method: 'POST',
        headers,
      });
      await waitTagsSeen;

      // 2. While health check is awaiting network, persist a conversation message in another room via HTTP API
      const msgRes = await fetch(
        `${baseUrl}/api/v1/rooms/${encodeURIComponent(targetRoomId)}/messages`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            content: 'Critical human prompt persisted during vendor health check',
            autoRun: false,
          }),
        }
      );
      assert.equal(msgRes.status, 200);

      // 3. Complete the delayed health check
      releaseTags();
      const healthRes = await healthPromise;
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { adapter: { availableModels: string[] } };
      assert.ok(healthBody.adapter.availableModels.includes('qwen3-coder:latest'));

      // 4. Verify the conversation persisted concurrently did NOT disappear on disk or in memory
      resetCachedStore();
      const postStore = loadStore();
      const postRoom = postStore.rooms.find((r) => r.id === targetRoomId)!;
      assert.equal(
        postRoom.messages.some((m) =>
          m.content.includes('Critical human prompt persisted during vendor health check')
        ),
        true,
        'Persisted room conversation must NOT be overwritten when vendor health check finishes'
      );
      assert.ok(
        postStore.adapters
          .find((a) => a.id === 'adapter_ollama')!
          .availableModels.includes('qwen3-coder:latest')
      );
    } finally {
      if (prevOllama === undefined) delete process.env.OLLAMA_BASE_URL;
      else process.env.OLLAMA_BASE_URL = prevOllama;
      if (prevSkip === undefined) delete process.env.QUORUM_SKIP_AUTOSTART;
      else process.env.QUORUM_SKIP_AUTOSTART = prevSkip;
      if (prevToken === undefined) delete process.env.QUORUM_DAEMON_TOKEN;
      else process.env.QUORUM_DAEMON_TOKEN = prevToken;
      apiServer.closeAllConnections?.();
      mockVendor.closeAllConnections?.();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockVendor.close(() => resolve()));
    }
  });
});
