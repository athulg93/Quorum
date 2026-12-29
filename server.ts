import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import type {
  AgentInstance,
  ApprovalRequest,
  Artifact,
  CollaborationMode,
  PlayerProfile,
  QueuedTurn,
  ReasoningLevel,
  Room,
  UsageReport,
  WorkflowDefinition,
} from './src/shared/types.ts';
import {
  checkNativeCliAuthStatus,
  launchNativeCliLogin,
} from './server/adapters/manualAndOfficialAdapters.ts';
import { discoverModelsForAdapter } from './server/adapters/modelCatalog.ts';
import { buildUsageReport } from './server/adapters/quotaService.ts';
import { resolveAdapter } from './server/adapters/registry.ts';
import { detectOfficialRuntimeBinary } from './server/adapters/runtimeDetect.ts';
import { QuorumDaemonSecurity } from './server/daemon.ts';
import {
  assertQueueExecutionAllowed,
  dispatchHumanPrompt,
  interruptRoomRun,
  promptSingleAgentNow,
  resolveApprovalRequest,
  runRoomQueue,
  submitApprovalRevision,
  submitManualRelay,
  subscribeRoomEvents,
} from './server/engine/orchestrator.ts';
import {
  appendAuditEvent,
  createId,
  loadStore,
  resetStoreToSeed,
  saveStore,
  updateStore,
} from './server/persistence.ts';
import {
  getSecretsStatus,
  isAllowedSecretKey,
  setLocalEnvSecret,
  syncAdapterConfigWithEnv,
} from './server/secrets.ts';
import {
  deleteWorkspaceFile,
  getWorkspaceRootDisplay,
  listWorkspaceFiles,
  readWorkspaceFile,
  readWorkspaceFileIfExists,
  tryReadWorkspaceFile,
  writeWorkspaceFile,
} from './server/workspace.ts';
import { QUORUM_VERSION } from './server/version.ts';
import {
  asNonEmptyString,
  isCollaborationMode,
  isReasoningLevel,
  isWithinMaxLength,
  MAX_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
} from './server/validation.ts';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

export function createQuorumApp(): {
  app: express.Express;
  daemon: QuorumDaemonSecurity;
} {
  const app = express();
  app.set('trust proxy', process.env.QUORUM_TRUST_PROXY === 'true' ? 1 : false);
  app.use(express.json({ limit: '4mb' }));

  const daemon = new QuorumDaemonSecurity();

  // Ensure local store & workspace are initialized on startup
  loadStore();

  // --- Local Daemon Security (Origin/Host DNS-rebinding guard + Constant-time Bearer Auth) ---
  app.use('/api/v1', daemon.originGuardMiddleware);
  app.use('/api/v1', daemon.requireAuthMiddleware);

  // Public liveness check (no sensitive metadata)
  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, name: 'quorum', version: QUORUM_VERSION });
  });

  // Strict same-origin in-memory web session bootstrap (never persisted to localStorage)
  app.get('/api/v1/session', daemon.handleWebSessionBootstrap);

  // Authenticated daemon transport & security info (never returns raw token)
  app.get('/api/v1/daemon/info', (_req, res) => {
    res.json({ daemon: daemon.getPublicInfo() });
  });

  // --- Public REST & SSE API (/api/v1/*) ---

  app.get('/api/v1/state', (_req, res) => {
    const store = loadStore();
    res.json({
      ...store,
      workspaceRoot: getWorkspaceRootDisplay(),
      workspaceFiles: listWorkspaceFiles(),
    });
  });

  app.post('/api/v1/reset', (_req, res) => {
    const fresh = resetStoreToSeed();
    res.json({
      ...fresh,
      workspaceRoot: getWorkspaceRootDisplay(),
      workspaceFiles: listWorkspaceFiles(),
    });
  });

  // Issue single-use 30s SSE ticket for browser EventSource authentication
  app.post('/api/v1/rooms/:roomId/events/ticket', (req, res) => {
    const { roomId } = req.params;
    const store = loadStore();
    if (!store.rooms.some((r) => r.id === roomId)) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    const issued = daemon.issueSseTicket(roomId);
    res.setHeader('Cache-Control', 'no-store');
    res.json(issued);
  });

  // SSE event stream for a specific room
  app.get('/api/v1/rooms/:roomId/events', (req, res) => {
    const { roomId } = req.params;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    const send = (payload: unknown) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const unsubscribe = subscribeRoomEvents(roomId, (event) => send(event));
    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(': keep-alive\n\n');
      } catch {
        cleanup();
      }
    }, 20000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore close errors
        }
      }
    };

    req.on('close', cleanup);
    res.on('error', cleanup);
    send({ type: 'connected', roomId });
  });

  const normalizeTags = (raw: unknown): string[] => {
    const list = Array.isArray(raw)
      ? raw
      : typeof raw === 'string'
        ? raw.split(',')
        : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const cleaned = item.trim().replace(/^#+/, '').trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
    return out;
  };

  // --- Players (Reusable AI Team Personas) ---
  app.get('/api/v1/players', (_req, res) => {
    const store = loadStore();
    res.json({ players: store.players });
  });

  app.post('/api/v1/players', (req, res) => {
    const store = loadStore();
    const {
      name,
      role = 'Specialist',
      seniority = '',
      tags = [],
      description = '',
      adapterId = 'adapter_manual_relay',
      model,
      reasoningLevel = 'auto',
      permissions,
      isSupervisor = false,
    } = req.body as Partial<PlayerProfile>;

    const nameCheck = asNonEmptyString(name, 'Player name', MAX_TITLE_LENGTH);
    if (!nameCheck.ok) {
      res.status(400).json({ error: nameCheck.error });
      return;
    }

    if (reasoningLevel !== undefined && !isReasoningLevel(reasoningLevel)) {
      res.status(400).json({ error: 'Invalid reasoningLevel value.' });
      return;
    }

    const adapter = store.adapters.find((a) => a.id === adapterId);
    const now = new Date().toISOString();
    const cleanTags = normalizeTags(tags);
    const player: PlayerProfile = {
      id: createId('player'),
      name: nameCheck.value,
      role: String(role).trim() || 'Specialist',
      seniority: String(seniority).trim() || undefined,
      tags: cleanTags,
      description: String(description).trim(),
      adapterId: adapter?.id ?? 'adapter_manual_relay',
      model: (typeof model === 'string' && model.trim()) || adapter?.defaultModel || 'human-relay',
      reasoningLevel: reasoningLevel ?? 'auto',
      permissions: {
        canReadWorkspace: permissions?.canReadWorkspace ?? true,
        canProposeEdits: permissions?.canProposeEdits ?? false,
        canRequestCommands: permissions?.canRequestCommands ?? false,
        requiresApproval: permissions?.requiresApproval ?? true,
      },
      isSupervisor: Boolean(isSupervisor),
      createdAt: now,
      updatedAt: now,
    };

    store.players.unshift(player);
    appendAuditEvent(store, {
      protocol: 'A2A',
      method: 'player.created',
      actor: 'Human Conductor',
      summary: `Created player "${player.name}" (${player.seniority ? `${player.seniority} ` : ''}${player.role}) bound to ${adapter?.name ?? player.adapterId} · ${player.model}`,
      payload: { playerId: player.id, role: player.role, adapterId: player.adapterId, model: player.model },
    });
    saveStore(store);
    res.status(201).json({ player });
  });

  app.patch('/api/v1/players/:playerId', (req, res) => {
    const store = loadStore();
    const player = store.players.find((p) => p.id === req.params.playerId);
    if (!player) {
      res.status(404).json({ error: 'Player not found.' });
      return;
    }

    const patch = req.body as Partial<PlayerProfile> & { syncToRooms?: boolean };
    if (typeof patch.name === 'string' && patch.name.trim()) player.name = patch.name.trim();
    if (typeof patch.role === 'string' && patch.role.trim()) player.role = patch.role.trim();
    if (patch.seniority !== undefined) player.seniority = String(patch.seniority).trim() || undefined;
    if (patch.tags !== undefined) player.tags = normalizeTags(patch.tags);
    if (typeof patch.description === 'string') player.description = patch.description.trim();
    if (typeof patch.adapterId === 'string' && patch.adapterId.trim()) {
      player.adapterId = patch.adapterId.trim();
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      player.model = patch.model.trim();
    }
    if (typeof patch.reasoningLevel === 'string') {
      player.reasoningLevel = patch.reasoningLevel as ReasoningLevel;
    }
    if (patch.permissions) {
      player.permissions = {
        ...player.permissions,
        ...patch.permissions,
      };
    }
    if (typeof patch.isSupervisor === 'boolean') {
      player.isSupervisor = patch.isSupervisor;
    }
    player.updatedAt = new Date().toISOString();

    // Optionally propagate updates to linked chat seats
    if (patch.syncToRooms !== false) {
      for (const room of store.rooms) {
        let changed = false;
        room.agents = room.agents.map((ag) => {
          if (ag.playerId === player.id) {
            changed = true;
            return {
              ...ag,
              name: player.name,
              role: player.role,
              seniority: player.seniority,
              tags: player.tags ?? [],
              customInstructions: player.description,
              adapterId: player.adapterId,
              model: player.model,
              reasoningLevel: player.reasoningLevel,
              permissions: { ...player.permissions },
              isSupervisor: player.isSupervisor,
            };
          }
          return ag;
        });
        if (changed) room.updatedAt = player.updatedAt;
      }
    }

    saveStore(store);
    res.json({ player });
  });

  app.delete('/api/v1/players/:playerId', (req, res) => {
    const store = loadStore();
    const idx = store.players.findIndex((p) => p.id === req.params.playerId);
    if (idx === -1) {
      res.status(404).json({ error: 'Player not found.' });
      return;
    }
    store.players.splice(idx, 1);
    saveStore(store);
    res.json({ ok: true });
  });

  // Create a new collaboration room
  app.post('/api/v1/rooms', (req, res) => {
    const store = loadStore();
    const {
      title,
      description = '',
      mode = 'manual_conductor',
      sharedContext = '',
      attachedWorkspaceFiles = [],
      customWorkflowId,
      agents = [],
    } = req.body as Partial<Room>;

    if (!title || typeof title !== 'string' || !title.trim()) {
      res.status(400).json({ error: 'Room title is required.' });
      return;
    }

    if (!isCollaborationMode(mode)) {
      res.status(400).json({ error: 'Valid collaboration mode is required.' });
      return;
    }
    if (!Array.isArray(agents) || agents.some((agent) => !agent || typeof agent !== 'object' || Array.isArray(agent))) {
      res.status(400).json({ error: 'Agents must be an array of objects.' });
      return;
    }

    const now = new Date().toISOString();
    const normalizedAgents: AgentInstance[] = (agents as Partial<AgentInstance>[]).map(
      (ag, idx) => ({
        id: ag.id || createId('ag'),
        playerId: ag.playerId,
        name: (ag.name || `Player ${idx + 1}`).trim(),
        role: (ag.role || 'Specialist').trim(),
        seniority: ag.seniority ? String(ag.seniority).trim() : undefined,
        tags: normalizeTags(ag.tags),
        customInstructions: ag.customInstructions || '',
        adapterId: ag.adapterId || 'adapter_manual_relay',
        model: ag.model || 'human-relay',
        reasoningLevel: ag.reasoningLevel || 'auto',
        permissions: {
          canReadWorkspace: ag.permissions?.canReadWorkspace ?? true,
          canProposeEdits: ag.permissions?.canProposeEdits ?? false,
          canRequestCommands: ag.permissions?.canRequestCommands ?? false,
          requiresApproval: ag.permissions?.requiresApproval ?? true,
        },
        sessionId: ag.sessionId || createId('sess'),
        individualContext: ag.individualContext || '',
        isSupervisor: Boolean(ag.isSupervisor),
      })
    );

    const room: Room = {
      id: createId('room'),
      title: title.trim(),
      description: String(description).trim(),
      mode: mode as CollaborationMode,
      customWorkflowId: customWorkflowId || undefined,
      sharedContext: String(sharedContext).trim(),
      attachedWorkspaceFiles: Array.isArray(attachedWorkspaceFiles)
        ? attachedWorkspaceFiles.filter((f): f is string => typeof f === 'string')
        : [],
      agents: normalizedAgents,
      messages: [],
      turnQueue: [],
      pendingRelay: null,
      runState: 'idle',
      createdAt: now,
      updatedAt: now,
    };

    store.rooms.unshift(room);
    appendAuditEvent(store, {
      roomId: room.id,
      protocol: 'A2A',
      method: 'room.created',
      actor: 'Human Conductor',
      summary: `Created room "${room.title}" (${room.mode}) with ${room.agents.length} agent(s)`,
      payload: {
        roomId: room.id,
        mode: room.mode,
        agents: room.agents.map((a) => ({ name: a.name, role: a.role, adapterId: a.adapterId })),
      },
    });
    saveStore(store);
    res.status(201).json({ room });
  });

  // Update room settings, mode, shared context, attached files, or agents
  app.patch('/api/v1/rooms/:roomId', (req, res) => {
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === req.params.roomId);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }

    const patch = req.body as Partial<Room>;
    if (patch.mode !== undefined) {
      if (!isCollaborationMode(patch.mode)) {
        res.status(400).json({ error: 'Invalid collaboration mode.' });
        return;
      }
      room.mode = patch.mode;
    }
    if (typeof patch.title === 'string' && patch.title.trim()) {
      if (!isWithinMaxLength(patch.title.trim(), MAX_TITLE_LENGTH)) {
        res.status(400).json({ error: `Room title exceeds maximum length (${MAX_TITLE_LENGTH} characters).` });
        return;
      }
      room.title = patch.title.trim();
    }
    if (typeof patch.description === 'string') room.description = patch.description;
    if (patch.customWorkflowId !== undefined) room.customWorkflowId = patch.customWorkflowId || undefined;
    if (typeof patch.sharedContext === 'string') {
      if (!isWithinMaxLength(patch.sharedContext, MAX_TEXT_LENGTH)) {
        res.status(400).json({ error: `sharedContext exceeds maximum length (${MAX_TEXT_LENGTH} characters).` });
        return;
      }
      room.sharedContext = patch.sharedContext;
    }
    if (Array.isArray(patch.attachedWorkspaceFiles)) {
      room.attachedWorkspaceFiles = patch.attachedWorkspaceFiles.filter(
        (f): f is string => typeof f === 'string'
      );
    }
    if (Array.isArray(patch.agents)) {
      room.agents = patch.agents;
    }
    if (Array.isArray(patch.turnQueue)) {
      room.turnQueue = patch.turnQueue as QueuedTurn[];
    }
    room.updatedAt = new Date().toISOString();
    saveStore(store);
    res.json({ room });
  });

  app.delete('/api/v1/rooms/:roomId', (req, res) => {
    const store = loadStore();
    const idx = store.rooms.findIndex((r) => r.id === req.params.roomId);
    if (idx === -1) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    interruptRoomRun(req.params.roomId);
    store.rooms.splice(idx, 1);
    saveStore(store);
    res.json({ ok: true });
  });

  // Human prompt submission
  app.post('/api/v1/rooms/:roomId/messages', async (req, res) => {
    try {
      const { content, mentionedAgentIds, autoRun, stepOnly } = req.body as {
        content?: unknown;
        mentionedAgentIds?: string[];
        autoRun?: boolean;
        stepOnly?: boolean;
      };
      const contentCheck = asNonEmptyString(content, 'Message content', MAX_TEXT_LENGTH);
      if (!contentCheck.ok) {
        res.status(400).json({ error: contentCheck.error });
        return;
      }
      const result = await dispatchHumanPrompt(req.params.roomId, contentCheck.value, {
        mentionedAgentIds: Array.isArray(mentionedAgentIds)
          ? mentionedAgentIds.filter((id): id is string => typeof id === 'string')
          : undefined,
        autoRun,
        stepOnly,
      });
      res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to post message.';
      res.status(400).json({ error: msg });
    }
  });

  // Neutral Conductor: prompt one specific agent right now (with optional handoff reference)
  app.post('/api/v1/rooms/:roomId/conduct/prompt-agent', async (req, res) => {
    try {
      const { agentId, directive, handoffFromMessageId } = req.body as {
        agentId?: string;
        directive?: string;
        handoffFromMessageId?: string;
      };
      if (!agentId) {
        res.status(400).json({ error: 'agentId is required.' });
        return;
      }
      const room = await promptSingleAgentNow(
        req.params.roomId,
        agentId,
        directive,
        handoffFromMessageId
      );
      res.json({ room });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to dispatch turn.';
      res.status(400).json({ error: msg });
    }
  });

  // Neutral Conductor: run or step turn queue
  app.post('/api/v1/rooms/:roomId/conduct/queue', async (req, res) => {
    try {
      const { action } = req.body as { action?: 'step' | 'run' | 'clear' };
      const normalizedAction = action ?? 'run';
      const room = updateStore((store) => {
        const targetRoom = store.rooms.find((r) => r.id === req.params.roomId);
        if (!targetRoom) return null;
        assertQueueExecutionAllowed(store, targetRoom, normalizedAction);
        if (normalizedAction === 'clear') {
          targetRoom.turnQueue = [];
          targetRoom.pendingRelay = null;
          if (targetRoom.runState === 'awaiting_manual_relay') {
            targetRoom.runState = 'idle';
          }
          targetRoom.updatedAt = new Date().toISOString();
        }
        return structuredClone(targetRoom);
      });
      if (!room) {
        res.status(404).json({ error: 'Room not found.' });
        return;
      }
      if (normalizedAction !== 'clear') {
        void runRoomQueue(room.id, { singleStep: normalizedAction === 'step' }).catch(
          (err: unknown) => {
            console.error(`[Quorum] runRoomQueue failed for room ${room.id}:`, err);
          }
        );
      }
      res.json({ room });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Queue action failed.';
      res.status(400).json({ error: msg });
    }
  });

  // Submit response for a paused Manual Relay turn
  app.post('/api/v1/rooms/:roomId/conduct/relay', async (req, res) => {
    try {
      const { content, continueQueue } = req.body as {
        content?: unknown;
        continueQueue?: boolean;
      };
      const contentCheck = asNonEmptyString(content, 'Relayed response content', MAX_TEXT_LENGTH);
      if (!contentCheck.ok) {
        res.status(400).json({ error: contentCheck.error });
        return;
      }
      const result = await submitManualRelay(req.params.roomId, contentCheck.value, {
        continueQueue: Boolean(continueQueue),
      });
      res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Relay submission failed.';
      res.status(400).json({ error: msg });
    }
  });

  // Interrupt active run
  app.post('/api/v1/rooms/:roomId/interrupt', (req, res) => {
    const room = interruptRoomRun(req.params.roomId);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    res.json({ room });
  });

  // --- Approvals ---
  app.post('/api/v1/approvals/:approvalId/resolve', (req, res) => {
    try {
      const { decision, decisionNote, resumeQueue } = req.body as {
        decision?: 'approved' | 'rejected' | 'revision_requested';
        decisionNote?: string;
        resumeQueue?: boolean;
      };
      if (!decision || !['approved', 'rejected', 'revision_requested'].includes(decision)) {
        res.status(400).json({ error: 'Valid decision is required.' });
        return;
      }
      const result = resolveApprovalRequest(req.params.approvalId, decision, decisionNote, {
        resumeQueue: Boolean(resumeQueue),
      });
      res.json({
        ...result,
        workspaceFiles: listWorkspaceFiles(),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Approval resolution failed.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/v1/approvals/:approvalId/revise', (req, res) => {
    try {
      const { proposedContent, targetPath, title, summary } = req.body as {
        proposedContent?: string;
        targetPath?: string;
        title?: string;
        summary?: string;
      };
      const result = submitApprovalRevision(req.params.approvalId, {
        proposedContent,
        targetPath,
        title,
        summary,
      });
      res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to submit approval revision.';
      res.status(400).json({ error: msg });
    }
  });

  // Propose applying an artifact to the sandboxed workspace (always gated by approval!)
  app.post('/api/v1/artifacts/:artifactId/propose-workspace', (req, res) => {
    try {
      const store = loadStore();
      const artifact = store.artifacts.find((a) => a.id === req.params.artifactId);
      if (!artifact) {
        res.status(404).json({ error: 'Artifact not found.' });
        return;
      }
      const targetPath = String(
        req.body.targetPath || artifact.targetWorkspacePath || `generated/${artifact.id}.md`
      ).trim();

      const previousContent = readWorkspaceFileIfExists(targetPath);
      const approval: ApprovalRequest = {
        id: createId('apr'),
        roomId: artifact.roomId,
        requestingAgentId: 'artifact_export',
        requestingAgentName: `${artifact.authorName} (${artifact.authorRole})`,
        actionType: 'apply_workspace_edit',
        title: `Write artifact "${artifact.title}" to ${targetPath}`,
        summary: `Review proposed workspace write for ${targetPath} before committing to the local sandbox.`,
        targetPath,
        proposedContent: artifact.content,
        previousContent,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };

      store.approvals.unshift(approval);
      artifact.targetWorkspacePath = targetPath;
      appendAuditEvent(store, {
        roomId: artifact.roomId,
        protocol: 'ACP',
        method: 'session/request_permission',
        actor: 'Artifact Manager',
        summary: `Queued workspace write approval for ${targetPath}`,
        payload: { approvalId: approval.id, artifactId: artifact.id, targetPath },
      });
      saveStore(store);
      res.status(201).json({ approval });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create workspace proposal.';
      res.status(400).json({ error: msg });
    }
  });

  // Create custom artifact manually
  app.post('/api/v1/artifacts', (req, res) => {
    const store = loadStore();
    const { roomId, title, type = 'decision_brief', language = 'markdown', content, authorName = 'You (Conductor)', authorRole = 'Conductor', targetWorkspacePath } = req.body as Partial<Artifact>;
    if (typeof roomId !== 'string' || !roomId.trim()) {
      res.status(400).json({ error: 'roomId is required.' });
      return;
    }
    if (!store.rooms.some((r) => r.id === roomId)) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }
    const titleCheck = asNonEmptyString(title, 'Artifact title', MAX_TITLE_LENGTH);
    if (!titleCheck.ok) {
      res.status(400).json({ error: titleCheck.error });
      return;
    }
    const contentCheck = asNonEmptyString(content, 'Artifact content', MAX_TEXT_LENGTH);
    if (!contentCheck.ok) {
      res.status(400).json({ error: contentCheck.error });
      return;
    }
    const artifact: Artifact = {
      id: createId('art'),
      roomId,
      title: titleCheck.value,
      type,
      language,
      content: contentCheck.value,
      authorName,
      authorRole,
      version: 1,
      targetWorkspacePath,
      createdAt: new Date().toISOString(),
    };
    store.artifacts.unshift(artifact);
    saveStore(store);
    res.status(201).json({ artifact });
  });

  // --- Workflows ---
  app.post('/api/v1/workflows', (req, res) => {
    const store = loadStore();
    const { name, description = '', steps = [] } = req.body as Partial<WorkflowDefinition>;
    const nameCheck = asNonEmptyString(name, 'Workflow name', MAX_TITLE_LENGTH);
    if (!nameCheck.ok) {
      res.status(400).json({ error: nameCheck.error });
      return;
    }
    const workflow: WorkflowDefinition = {
      id: createId('wf'),
      name: nameCheck.value,
      description: String(description).trim(),
      steps: Array.isArray(steps) ? steps : [],
      createdAt: new Date().toISOString(),
      isBuiltIn: false,
    };
    store.workflows.unshift(workflow);
    appendAuditEvent(store, {
      protocol: 'QUORUM',
      method: 'workflow.created',
      actor: 'Human Conductor',
      summary: `Created custom workflow "${workflow.name}" (${workflow.steps.length} steps)`,
      payload: { workflowId: workflow.id, stepCount: workflow.steps.length },
    });
    saveStore(store);
    res.status(201).json({ workflow });
  });

  app.patch('/api/v1/workflows/:workflowId', (req, res) => {
    const store = loadStore();
    const wf = store.workflows.find((w) => w.id === req.params.workflowId);
    if (!wf) {
      res.status(404).json({ error: 'Workflow not found.' });
      return;
    }
    const patch = req.body as Partial<WorkflowDefinition>;
    if (typeof patch.name === 'string' && patch.name.trim()) wf.name = patch.name.trim();
    if (typeof patch.description === 'string') wf.description = patch.description;
    if (Array.isArray(patch.steps)) wf.steps = patch.steps;
    saveStore(store);
    res.json({ workflow: wf });
  });

  app.delete('/api/v1/workflows/:workflowId', (req, res) => {
    const store = loadStore();
    const idx = store.workflows.findIndex((w) => w.id === req.params.workflowId);
    if (idx === -1) {
      res.status(404).json({ error: 'Workflow not found.' });
      return;
    }
    store.workflows.splice(idx, 1);
    saveStore(store);
    res.json({ ok: true });
  });

  // --- Provider Adapters ---
  app.patch('/api/v1/adapters/:adapterId', (req, res) => {
    const patch = req.body as {
      defaultModel?: string;
      cliCommand?: string;
      isEnabled?: boolean;
      availableModels?: string[];
    };
    const adapter = updateStore((store) => {
      const target = store.adapters.find((a) => a.id === req.params.adapterId);
      if (!target) return null;
      if (typeof patch.defaultModel === 'string' && patch.defaultModel.trim()) {
        target.defaultModel = patch.defaultModel.trim();
      }
      if (typeof patch.cliCommand === 'string') {
        target.cliCommand = patch.cliCommand.trim();
      }
      if (typeof patch.isEnabled === 'boolean') {
        target.isEnabled = patch.isEnabled;
      }
      if (Array.isArray(patch.availableModels)) {
        target.availableModels = patch.availableModels.filter(
          (m): m is string => typeof m === 'string' && m.trim().length > 0
        );
      }
      return structuredClone(target);
    });
    if (!adapter) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }
    res.json({ adapter });
  });

  app.post('/api/v1/adapters/:adapterId/health', async (req, res) => {
    const adapterId = req.params.adapterId;
    const snapshot = (() => {
      const found = loadStore().adapters.find((a) => a.id === adapterId);
      return found ? structuredClone(found) : null;
    })();
    if (!snapshot) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }

    const runtime = resolveAdapter(snapshot);
    const result = await runtime.healthCheck(snapshot);
    const discovered =
      result.status === 'ready'
        ? await discoverModelsForAdapter({ ...snapshot, status: result.status })
        : null;

    const adapter = updateStore((store) => {
      const cfg = store.adapters.find((a) => a.id === adapterId);
      if (!cfg) return null;
      cfg.status = result.status;
      cfg.statusDetail = result.detail;
      if (result.models && result.models.length > 0) {
        cfg.availableModels = result.models;
      }
      if (discovered) {
        if (discovered.models.length > 0) {
          cfg.availableModels = discovered.models;
        }
        if (discovered.supportedLevels) {
          cfg.supportedLevels = discovered.supportedLevels;
        }
      }

      appendAuditEvent(store, {
        protocol: 'ACP',
        method: 'initialize',
        actor: cfg.name,
        summary: `Capability & health check: ${result.status} — ${result.detail}`,
        payload: {
          jsonrpc: '2.0',
          method: 'initialize',
          result: { status: result.status, capabilities: cfg.capabilities },
        },
      });
      return structuredClone(cfg);
    });

    if (!adapter) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }
    res.json({ adapter, health: result });
  });

  app.post('/api/v1/adapters/:adapterId/connect', async (req, res) => {
    const adapterId = req.params.adapterId;
    const snapshot = (() => {
      const found = loadStore().adapters.find((a) => a.id === adapterId);
      return found ? structuredClone(found) : null;
    })();
    if (!snapshot) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }

    const { mode, accountLabel } = req.body as {
      mode?: 'native_runtime' | 'relay_session' | 'server_env';
      accountLabel?: string;
    };

    const label = (accountLabel || '').trim();
    const binaryCheck = detectOfficialRuntimeBinary(snapshot.localBinaryName);
    snapshot.binaryDetected = binaryCheck.detected;

    let authStatus: { checked: boolean; authenticated: boolean; detail?: string } | undefined;

    if (
      snapshot.runtimeType === 'gemini_sdk' ||
      snapshot.runtimeType === 'openai_api' ||
      snapshot.runtimeType === 'anthropic_api'
    ) {
      syncAdapterConfigWithEnv(snapshot, label || undefined);
    } else if (snapshot.runtimeType === 'manual_relay') {
      snapshot.authMode = 'none';
      snapshot.status = 'ready';
      snapshot.connectedAccountLabel = label || 'Neutral Human Conductor';
      snapshot.connectedAt = new Date().toISOString();
      snapshot.statusDetail = 'Always ready offline with zero external sign-in.';
    } else if (mode === 'native_runtime') {
      if (binaryCheck.detected && binaryCheck.resolvedPath) {
        authStatus = await checkNativeCliAuthStatus(snapshot.runtimeType, binaryCheck.resolvedPath);
        if (authStatus.checked && !authStatus.authenticated) {
          snapshot.authMode = 'none';
          snapshot.status = 'unconfigured';
          snapshot.connectedAccountLabel = undefined;
          snapshot.connectedAt = undefined;
          snapshot.statusDetail = `Binary detected at ${binaryCheck.resolvedPath}, but not signed in yet. Run \`${snapshot.loginCommand ?? 'login'}\` (or click Launch Terminal Sign-In), then click Detect & Connect again.`;
        } else {
          snapshot.authMode = 'native_runtime';
          snapshot.status = 'ready';
          snapshot.connectedAccountLabel =
            label ||
            (authStatus.detail ? `${snapshot.officialRuntime} · ${authStatus.detail}` : `${snapshot.officialRuntime} (Local Session)`);
          snapshot.connectedAt = new Date().toISOString();
          snapshot.statusDetail = `Official binary detected at ${binaryCheck.resolvedPath}${
            authStatus.detail ? ` (${authStatus.detail})` : ''
          }. Ready to delegate turns via ${snapshot.protocol}.`;
        }
      } else {
        snapshot.authMode = 'relay_session';
        snapshot.status = 'relay_ready';
        snapshot.connectedAccountLabel = label || `${snapshot.name} (Relay Session)`;
        snapshot.connectedAt = new Date().toISOString();
        snapshot.statusDetail = `Local "${snapshot.localBinaryName}" CLI not found on this host PATH. Connected in compliant Manual Relay mode so you can run turns in your own ${snapshot.name} session.`;
      }
    } else {
      snapshot.authMode = 'relay_session';
      snapshot.status = 'relay_ready';
      snapshot.connectedAccountLabel = label || `${snapshot.name} (My Account Relay)`;
      snapshot.connectedAt = new Date().toISOString();
      snapshot.statusDetail = `Connected via compliant Manual Relay session (${snapshot.connectedAccountLabel}). Context packets format automatically for ${snapshot.name}.`;
    }

    const discovered =
      snapshot.status === 'ready' ? await discoverModelsForAdapter(snapshot) : null;

    const adapter = updateStore((store) => {
      const cfg = store.adapters.find((a) => a.id === adapterId);
      if (!cfg) return null;

      cfg.binaryDetected = snapshot.binaryDetected;
      if (
        cfg.runtimeType === 'gemini_sdk' ||
        cfg.runtimeType === 'openai_api' ||
        cfg.runtimeType === 'anthropic_api'
      ) {
        syncAdapterConfigWithEnv(cfg, label || undefined);
      } else {
        cfg.authMode = snapshot.authMode;
        cfg.status = snapshot.status;
        cfg.connectedAccountLabel = snapshot.connectedAccountLabel;
        cfg.connectedAt = snapshot.connectedAt;
        cfg.statusDetail = snapshot.statusDetail;
      }

      if (discovered) {
        if (discovered.models.length > 0) {
          cfg.availableModels = discovered.models;
        }
        if (discovered.supportedLevels) {
          cfg.supportedLevels = discovered.supportedLevels;
        }
      }

      appendAuditEvent(store, {
        protocol: 'ACP',
        method: 'initialize',
        actor: cfg.name,
        summary: `Connected vendor session (${cfg.authMode}) — ${cfg.connectedAccountLabel ?? cfg.name}`,
        payload: {
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            adapterId: cfg.id,
            authMode: cfg.authMode,
            localBinaryDetected: binaryCheck.detected,
          },
        },
      });
      return structuredClone(cfg);
    });

    if (!adapter) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }
    res.json({ adapter, binaryCheck, authStatus });
  });

  app.post('/api/v1/adapters/:adapterId/login', (req, res) => {
    const store = loadStore();
    const cfg = store.adapters.find((a) => a.id === req.params.adapterId);
    if (!cfg) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }

    const binaryCheck = detectOfficialRuntimeBinary(cfg.localBinaryName);
    if (!binaryCheck.detected || !binaryCheck.resolvedPath) {
      res.status(400).json({
        error: `Local "${cfg.localBinaryName}" CLI not found. Install it first or use Manual Relay.`,
      });
      return;
    }

    const launched = launchNativeCliLogin(cfg.runtimeType, binaryCheck.resolvedPath);
    if (!launched) {
      res.status(400).json({ error: `Terminal login launch is not supported for ${cfg.name}.` });
      return;
    }

    res.json({
      launched: true,
      resolvedPath: binaryCheck.resolvedPath,
      command: cfg.loginCommand ?? `${cfg.localBinaryName} login`,
    });
  });

  app.post('/api/v1/adapters/:adapterId/models/refresh', async (req, res) => {
    const adapterId = req.params.adapterId;
    const snapshot = (() => {
      const found = loadStore().adapters.find((a) => a.id === adapterId);
      return found ? structuredClone(found) : null;
    })();
    if (!snapshot) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }

    const discovered = await discoverModelsForAdapter(snapshot);
    const adapter = updateStore((store) => {
      const cfg = store.adapters.find((a) => a.id === adapterId);
      if (!cfg) return null;
      if (discovered.models.length > 0) {
        cfg.availableModels = discovered.models;
        if (!cfg.availableModels.includes(cfg.defaultModel)) {
          cfg.defaultModel = discovered.defaultModel || discovered.models[0];
        }
      }
      if (discovered.supportedLevels) {
        cfg.supportedLevels = discovered.supportedLevels;
      }
      return structuredClone(cfg);
    });

    if (!adapter) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }
    res.json({ adapter, discovered });
  });

  // --- Token Counter & Provider Quota Usage ---
  app.get('/api/v1/usage', async (req, res) => {
    try {
      const store = loadStore();
      const roomId = typeof req.query.roomId === 'string' ? req.query.roomId : undefined;
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const report: UsageReport = await buildUsageReport(store, roomId, forceRefresh);
      res.json(report);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to inspect usage.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/v1/adapters/:adapterId/disconnect', (req, res) => {
    const store = loadStore();
    const cfg = store.adapters.find((a) => a.id === req.params.adapterId);
    if (!cfg) {
      res.status(404).json({ error: 'Adapter not found.' });
      return;
    }

    if (cfg.runtimeType !== 'manual_relay') {
      cfg.authMode = 'none';
      cfg.connectedAccountLabel = undefined;
      cfg.connectedAt = undefined;
      cfg.status = 'unconfigured';
      cfg.statusDetail = cfg.loginCommand
        ? `Disconnected. Sign in with \`${cfg.loginCommand}\` or activate a compliant relay session.`
        : 'Disconnected.';
    }

    appendAuditEvent(store, {
      protocol: 'ACP',
      method: 'session/terminate',
      actor: cfg.name,
      summary: `Disconnected vendor session for ${cfg.name}`,
      payload: { jsonrpc: '2.0', method: 'session/terminate', params: { adapterId: cfg.id } },
    });
    saveStore(store);
    res.json({ adapter: cfg });
  });

  // --- Local Server Environment Secrets (.env) ---
  app.get('/api/v1/secrets', (_req, res) => {
    res.json({ secrets: getSecretsStatus() });
  });

  app.put('/api/v1/secrets', (req, res) => {
    try {
      const { key, value } = req.body as { key?: string; value?: string };
      if (!key || !isAllowedSecretKey(key)) {
        res.status(400).json({ error: 'Invalid or unsupported environment key.' });
        return;
      }
      if (typeof value !== 'string') {
        res.status(400).json({ error: 'Value must be a string.' });
        return;
      }

      const configured = setLocalEnvSecret(key, value);
      const store = loadStore();
      for (const adapter of store.adapters) {
        syncAdapterConfigWithEnv(adapter);
      }

      appendAuditEvent(store, {
        protocol: 'QUORUM',
        method: 'secrets.updated',
        actor: 'Human Conductor',
        summary: configured
          ? `Configured ${key} in local .env and live server environment`
          : `Cleared ${key} from local .env and live server environment`,
        payload: { key, configured },
      });
      saveStore(store);
      res.json({ secrets: getSecretsStatus(), adapters: store.adapters });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to save secret.';
      res.status(400).json({ error: msg });
    }
  });

  // --- Custom Roles ---
  app.post('/api/v1/roles', (req, res) => {
    const store = loadStore();
    const role = String(req.body.role || '').trim();
    if (!role) {
      res.status(400).json({ error: 'Role name is required.' });
      return;
    }
    if (!store.customRoles.includes(role)) {
      store.customRoles.push(role);
      saveStore(store);
    }
    res.json({ customRoles: store.customRoles });
  });

  // --- Sandboxed Workspace Files ---
  app.get('/api/v1/workspace/files', (_req, res) => {
    res.json({
      workspaceRoot: getWorkspaceRootDisplay(),
      files: listWorkspaceFiles(),
    });
  });

  app.get('/api/v1/workspace/file', (req, res) => {
    try {
      const filePath = String(req.query.path || '');
      const file = readWorkspaceFile(filePath);
      res.json({ file });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to read workspace file.';
      res.status(400).json({ error: msg });
    }
  });

  app.put('/api/v1/workspace/file', (req, res) => {
    try {
      const { path: filePath, content } = req.body as { path?: string; content?: string };
      if (!filePath || typeof content !== 'string') {
        res.status(400).json({ error: 'Both path and content are required.' });
        return;
      }
      const file = writeWorkspaceFile(filePath, content);
      const store = loadStore();
      appendAuditEvent(store, {
        protocol: 'MCP',
        method: 'workspace.writeFile',
        actor: 'Human Conductor',
        summary: `Saved workspace file ${file.path}`,
        payload: { path: file.path, size: file.size },
      });
      saveStore(store);
      res.json({ file, files: listWorkspaceFiles() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to write workspace file.';
      res.status(400).json({ error: msg });
    }
  });

  app.delete('/api/v1/workspace/file', (req, res) => {
    try {
      const filePath = String(req.query.path || '');
      deleteWorkspaceFile(filePath);
      res.json({ ok: true, files: listWorkspaceFiles() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to delete workspace file.';
      res.status(400).json({ error: msg });
    }
  });

  // --- A2A Agent Cards & Open Standards Dynamic Discovery ---
  app.get('/api/v1/rooms/:roomId/a2a-cards', (req, res) => {
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === req.params.roomId);
    if (!room) {
      res.status(404).json({ error: 'Room not found.' });
      return;
    }

    const cards = room.agents.map((agent) => {
      const adapter = store.adapters.find((a) => a.id === agent.adapterId);
      return {
        name: agent.name,
        description: `${agent.role} participating in "${room.title}". ${agent.customInstructions}`.trim(),
        protocolVersion: '0.2',
        url: `/api/v1/rooms/${room.id}/conduct/prompt-agent`,
        provider: {
          organization: adapter?.provider ?? 'Local',
          runtime: adapter?.officialRuntime ?? 'Neutral Manual Relay',
        },
        capabilities: {
          streaming: adapter?.capabilities.streaming ?? false,
          pushNotifications: true,
          stateTransitionHistory: true,
        },
        skills: [
          {
            id: agent.role.toLowerCase().replace(/\s+/g, '_'),
            name: agent.role,
            description: agent.individualContext || agent.customInstructions || `Act as ${agent.role}`,
          },
        ],
        permissions: agent.permissions,
      };
    });

    res.json({ roomId: room.id, roomTitle: room.title, agentCards: cards });
  });

  // Global JSON error handler for /api/v1/* (e.g., malformed JSON or oversized bodies)
  app.use(
    '/api/v1',
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const status =
        typeof (err as { status?: number })?.status === 'number'
          ? (err as { status: number }).status
          : 500;
      const errType = (err as { type?: string })?.type;
      if (errType === 'entity.parse.failed') {
        res.status(400).json({ error: 'Malformed JSON request body.' });
        return;
      }
      if (errType === 'entity.too.large') {
        res.status(413).json({ error: 'Request body exceeds maximum allowed size.' });
        return;
      }
      if (status >= 400 && status < 500) {
        res.status(status).json({ error: 'Invalid request.' });
        return;
      }
      console.error('[Quorum] Unhandled API error:', err);
      res.status(500).json({ error: 'Internal server error.' });
    }
  );

  return { app, daemon };
}

async function startServer(): Promise<void> {
  const { app, daemon } = createQuorumApp();
  const HOST = daemon.getBindHost();

  // --- Vite Dev Middleware / Production Static Serving ---
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const server = app.listen(PORT, HOST, () => {
    void daemon
      .publishDaemon(app, HOST, PORT)
      .then(() => {
        const info = daemon.getPublicInfo();
        console.log(
          `Quorum local-first daemon listening on http://${info.host}:${info.port}${
            info.socketPath ? ` (IPC: ${info.socketPath})` : ''
          }`
        );
      })
      .catch((err: unknown) => {
        console.error('[Quorum] Failed to publish daemon manifest/socket:', err);
        server.close();
        process.exit(1);
      });
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`[Quorum] Server listen error on ${HOST}:${PORT}:`, err.message);
    daemon.close();
    process.exit(1);
  });
}

if (!process.env.QUORUM_SKIP_AUTOSTART) {
  void startServer();
}
