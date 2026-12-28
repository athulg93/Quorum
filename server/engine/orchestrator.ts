import type {
  AgentInstance,
  ApprovalRequest,
  Artifact,
  ManualRelayPrompt,
  Message,
  ProviderAdapterConfig,
  QueuedTurn,
  QuorumStoreState,
  Room,
} from '../../src/shared/types.ts';
import {
  extractArtifactCandidate,
  VERBATIM_MESSAGE_WINDOW,
} from '../adapters/promptBuilder.ts';
import { resolveAdapter } from '../adapters/registry.ts';
import { detectOfficialRuntimeBinary } from '../adapters/runtimeDetect.ts';
import type { WorkspaceContextSnippet } from '../adapters/types.ts';
import {
  appendAuditEvent,
  clearApprovalTransaction,
  createId,
  loadStore,
  updateStore,
  writeApprovalTransaction,
} from '../persistence.ts';
import {
  deleteWorkspaceFile,
  readWorkspaceFileIfExists,
  tryReadWorkspaceFile,
  writeWorkspaceFile,
} from '../workspace.ts';
import { planTurnsForPrompt } from './strategies.ts';

export type OrchestratorEvent =
  | { type: 'run.started'; roomId: string; mode: string }
  | { type: 'turn.started'; roomId: string; message: Message }
  | { type: 'turn.delta'; roomId: string; messageId: string; delta: string }
  | { type: 'turn.completed'; roomId: string; message: Message }
  | { type: 'relay.required'; roomId: string; relay: ManualRelayPrompt; reason: string }
  | { type: 'approval.requested'; roomId: string; approval: ApprovalRequest }
  | { type: 'artifact.created'; roomId: string; artifact: Artifact }
  | { type: 'run.error'; roomId: string; error: string }
  | { type: 'run.done'; roomId: string; runState: Room['runState'] };

type EventListener = (event: OrchestratorEvent) => void;

const activeAbortControllers = new Map<string, AbortController>();
const activeRunGenerations = new Map<string, number>();
const activeRunPromises = new Map<string, Promise<void>>();
let runGenerationSeq = 0;
const roomListeners = new Map<string, Set<EventListener>>();

export function subscribeRoomEvents(roomId: string, listener: EventListener): () => void {
  let set = roomListeners.get(roomId);
  if (!set) {
    set = new Set();
    roomListeners.set(roomId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      roomListeners.delete(roomId);
    }
  };
}

function emitEvent(event: OrchestratorEvent): void {
  const listeners = roomListeners.get(event.roomId);
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Ignore individual subscriber failure
    }
  }
}

function emitEvents(events: OrchestratorEvent[]): void {
  for (const evt of events) {
    emitEvent(evt);
  }
}

function collectWorkspaceSnippets(attachedFiles: string[]): WorkspaceContextSnippet[] {
  const snippets: WorkspaceContextSnippet[] = [];
  for (const filePath of attachedFiles) {
    const content = tryReadWorkspaceFile(filePath);
    if (content !== undefined) {
      snippets.push({ path: filePath, content });
    }
  }
  return snippets;
}

function resolveAdapterConfig(store: QuorumStoreState, adapterId: string): ProviderAdapterConfig {
  return (
    store.adapters.find((a) => a.id === adapterId) ??
    store.adapters.find((a) => a.runtimeType === 'manual_relay') ??
    store.adapters[0]
  );
}

function upsertMessage(room: Room, message: Message): void {
  const idx = room.messages.findIndex((m) => m.id === message.id);
  if (idx >= 0) {
    room.messages[idx] = message;
  } else {
    room.messages.push(message);
  }
}

function removeTurnFromQueue(room: Room, turnId: string): void {
  const idx = room.turnQueue.findIndex((t) => t.id === turnId);
  if (idx >= 0) {
    room.turnQueue.splice(idx, 1);
  }
}

function maybeExtractArtifactAndProposalInTx(
  store: QuorumStoreState,
  room: Room,
  agent: AgentInstance,
  message: Message,
  pendingEvents: OrchestratorEvent[],
  targetRevisionApprovalId?: string
): { artifact?: Artifact; approval?: ApprovalRequest } {
  if (!store.preferences.autoExtractArtifacts) return {};

  const candidate = extractArtifactCandidate(
    message.content,
    agent.role,
    room.attachedWorkspaceFiles
  );
  if (!candidate) return {};

  const existingVersions = store.artifacts.filter(
    (a) => a.roomId === room.id && a.title === candidate.title
  ).length;

  const artifact: Artifact = {
    id: createId('art'),
    roomId: room.id,
    title: candidate.title,
    type: candidate.type,
    language: candidate.language,
    content: candidate.content,
    authorName: agent.name,
    authorRole: agent.role,
    version: existingVersions + 1,
    targetWorkspacePath: candidate.targetWorkspacePath,
    createdAt: new Date().toISOString(),
  };

  store.artifacts.unshift(artifact);
  message.artifactId = artifact.id;

  appendAuditEvent(store, {
    roomId: room.id,
    protocol: 'A2A',
    method: 'artifact.created',
    actor: `${agent.name} (${agent.role})`,
    summary: `Generated artifact "${artifact.title}" (v${artifact.version})`,
    payload: {
      artifactId: artifact.id,
      type: artifact.type,
      language: artifact.language,
      targetWorkspacePath: artifact.targetWorkspacePath,
    },
  });

  pendingEvents.push({ type: 'artifact.created', roomId: room.id, artifact });

  let approval: ApprovalRequest | undefined;
  if (
    candidate.targetWorkspacePath &&
    agent.permissions.canProposeEdits &&
    (agent.permissions.requiresApproval || store.preferences.requireWorkspaceApproval)
  ) {
    let previousContent: string | undefined;
    let pathSafe = true;
    try {
      previousContent = readWorkspaceFileIfExists(candidate.targetWorkspacePath);
    } catch (err) {
      console.warn(
        `[Quorum] Skipping workspace edit proposal for invalid path "${candidate.targetWorkspacePath}":`,
        err instanceof Error ? err.message : err
      );
      pathSafe = false;
    }

    if (pathSafe) {
      const existingRevisionTarget = targetRevisionApprovalId
        ? store.approvals.find(
            (a) => a.id === targetRevisionApprovalId && a.roomId === room.id && a.status === 'pending'
          )
        : undefined;

      let resolvedApproval: ApprovalRequest;
      if (existingRevisionTarget) {
        // Update the bound revision approval in place with the concrete workspace edit proposal
        existingRevisionTarget.requestingAgentId = agent.id;
        existingRevisionTarget.requestingAgentName = `${agent.name} (${agent.role})`;
        existingRevisionTarget.actionType = 'apply_workspace_edit';
        existingRevisionTarget.title = `Apply revised update to ${candidate.targetWorkspacePath}`;
        existingRevisionTarget.summary = `${agent.name} submitted a revised edit for ${candidate.targetWorkspacePath}.`;
        existingRevisionTarget.targetPath = candidate.targetWorkspacePath;
        existingRevisionTarget.proposedContent = candidate.content;
        existingRevisionTarget.previousContent = previousContent;
        existingRevisionTarget.revisionSubmitted = true;
        resolvedApproval = existingRevisionTarget;
      } else {
        resolvedApproval = {
          id: createId('apr'),
          roomId: room.id,
          requestingAgentId: agent.id,
          requestingAgentName: `${agent.name} (${agent.role})`,
          actionType: 'apply_workspace_edit',
          title: `Apply proposed update to ${candidate.targetWorkspacePath}`,
          summary: `${agent.name} proposed an update to ${candidate.targetWorkspacePath}. Review the diff before writing to the local sandbox workspace.`,
          targetPath: candidate.targetWorkspacePath,
          proposedContent: candidate.content,
          previousContent,
          status: 'pending',
          createdAt: new Date().toISOString(),
        };
        store.approvals.unshift(resolvedApproval);
      }
      approval = resolvedApproval;

      appendAuditEvent(store, {
        roomId: room.id,
        protocol: 'ACP',
        method: 'session/request_permission',
        actor: `${agent.name} (${agent.role})`,
        summary: `Requested human approval to write ${candidate.targetWorkspacePath}`,
        payload: {
          jsonrpc: '2.0',
          method: 'session/request_permission',
          params: {
            approvalId: resolvedApproval.id,
            action: 'workspace.writeFile',
            targetPath: candidate.targetWorkspacePath,
          },
        },
      });
      pendingEvents.push({ type: 'approval.requested', roomId: room.id, approval: resolvedApproval });
    }
  }

  return { artifact, approval };
}

interface SingleTurnExecOptions {
  preserveTurnOnComplete?: boolean;
  skipPendingRelayIfOccupied?: boolean;
  skipRoomStateResetOnError?: boolean;
}

async function executeSingleAgentTurn(
  roomId: string,
  agentId: string,
  turnSnapshot: QueuedTurn,
  signal: AbortSignal,
  turnOptions: SingleTurnExecOptions = {}
): Promise<'completed' | 'manual_relay_required' | 'interrupted' | 'error'> {
  const placeholderId = createId('msg');

  // Step 1: Atomically log dispatch and capture an immutable execution snapshot by IDs
  const prep = updateStore((store) => {
    const room = store.rooms.find((r) => r.id === roomId);
    if (!room) throw new Error('Room not found.');
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) throw new Error('Agent not found in room.');

    const adapterConfig = resolveAdapterConfig(store, agent.adapterId);
    const handoffMsg = turnSnapshot.handoffFromMessageId
      ? room.messages.find((m) => m.id === turnSnapshot.handoffFromMessageId)
      : undefined;
    const handoffInVerbatimWindow = Boolean(
      handoffMsg && room.messages.slice(-VERBATIM_MESSAGE_WINDOW).some((m) => m.id === handoffMsg.id)
    );
    const handoffContext = handoffMsg
      ? handoffInVerbatimWindow
        ? `Focus your response directly on ${handoffMsg.senderName}${handoffMsg.role ? ` (${handoffMsg.role})` : ''}'s message in the recent conversation above.`
        : `Focused older message from ${handoffMsg.senderName}${handoffMsg.role ? ` (${handoffMsg.role})` : ''}:\n${handoffMsg.content}`
      : undefined;

    appendAuditEvent(store, {
      roomId: room.id,
      protocol: 'ACP',
      method: 'session/prompt',
      actor: 'Core Orchestrator',
      summary: `Dispatched "${turnSnapshot.label}" to ${agent.name} via ${adapterConfig.name}`,
      payload: {
        jsonrpc: '2.0',
        method: 'session/prompt',
        params: {
          sessionId: agent.sessionId,
          agentId: agent.id,
          role: agent.role,
          adapterId: adapterConfig.id,
          protocol: adapterConfig.protocol,
          mode: room.mode,
        },
      },
    });

    return {
      roomSnapshot: structuredClone(room),
      agentSnapshot: structuredClone(agent),
      adapterConfigSnapshot: structuredClone(adapterConfig),
      handoffContext,
      workspaceSnippets: collectWorkspaceSnippets(room.attachedWorkspaceFiles),
    };
  });

  const adapter = resolveAdapter(prep.adapterConfigSnapshot);
  const createdAt = new Date().toISOString();
  let streamedContent = '';
  let pushedPlaceholder = false;

  const buildStreamingMsg = (status: Message['status'], content: string): Message => ({
    id: placeholderId,
    roomId,
    senderType: 'agent',
    senderId: prep.agentSnapshot.id,
    senderName: prep.agentSnapshot.name,
    role: prep.agentSnapshot.role,
    adapterId: prep.adapterConfigSnapshot.id,
    adapterName: prep.adapterConfigSnapshot.name,
    model: prep.agentSnapshot.model || prep.adapterConfigSnapshot.defaultModel,
    roundLabel: turnSnapshot.label,
    handoffFromMessageId: turnSnapshot.handoffFromMessageId,
    content,
    createdAt,
    status,
  });

  try {
    const result = await adapter.submitTask(
      {
        room: prep.roomSnapshot,
        agent: prep.agentSnapshot,
        config: prep.adapterConfigSnapshot,
        directive: turnSnapshot.directive,
        roundLabel: turnSnapshot.label,
        handoffContext: prep.handoffContext,
        workspaceSnippets: prep.workspaceSnippets,
      },
      {
        onDelta: (delta) => {
          if (signal.aborted) return;
          streamedContent += delta;
          if (!pushedPlaceholder) {
            pushedPlaceholder = true;
            const startedMsg = buildStreamingMsg('streaming', '');
            // Reflect live streaming placeholder in memory without touching unrelated rooms on disk
            const liveRoom = loadStore().rooms.find((r) => r.id === roomId);
            if (liveRoom) upsertMessage(liveRoom, { ...startedMsg });
            emitEvent({ type: 'turn.started', roomId, message: { ...startedMsg } });
          }
          const liveRoom = loadStore().rooms.find((r) => r.id === roomId);
          const liveMsg = liveRoom?.messages.find((m) => m.id === placeholderId);
          if (liveMsg) liveMsg.content = streamedContent;
          emitEvent({
            type: 'turn.delta',
            roomId,
            messageId: placeholderId,
            delta,
          });
        },
      },
      signal
    );

    if (signal.aborted) {
      let interruptedMsg: Message | null = null;
      updateStore((store) => {
        const room = store.rooms.find((r) => r.id === roomId);
        if (!room) return;
        if (pushedPlaceholder) {
          interruptedMsg = buildStreamingMsg(
            'interrupted',
            streamedContent || '[Turn interrupted by human conductor]'
          );
          upsertMessage(room, interruptedMsg);
        }
        room.updatedAt = new Date().toISOString();
      });
      if (interruptedMsg) {
        emitEvent({ type: 'turn.completed', roomId, message: interruptedMsg });
      }
      return 'interrupted';
    }

    if (result.kind === 'manual_relay_required') {
      const pendingEvents: OrchestratorEvent[] = [];
      updateStore((store) => {
        const room = store.rooms.find((r) => r.id === roomId);
        if (!room) return;
        if (pushedPlaceholder && !streamedContent) {
          room.messages = room.messages.filter((m) => m.id !== placeholderId);
        }
        const liveTurn = room.turnQueue.find((t) => t.id === turnSnapshot.id);
        if (turnOptions.skipPendingRelayIfOccupied && room.pendingRelay) {
          if (liveTurn) {
            liveTurn.status = 'queued';
            liveTurn.updatedAt = new Date().toISOString();
          }
          return;
        }
        const relay: ManualRelayPrompt = {
          id: createId('relay'),
          roomId: room.id,
          queuedTurnId: turnSnapshot.id,
          revisionForApprovalId: turnSnapshot.revisionForApprovalId,
          requireApprovalAfter: turnSnapshot.requireApprovalAfter,
          agentId: prep.agentSnapshot.id,
          agentName: prep.agentSnapshot.name,
          role: prep.agentSnapshot.role,
          adapterId: prep.adapterConfigSnapshot.id,
          adapterName: prep.adapterConfigSnapshot.name,
          model: prep.agentSnapshot.model || prep.adapterConfigSnapshot.defaultModel,
          directive: turnSnapshot.directive,
          roundLabel: turnSnapshot.label,
          assembledPrompt: result.assembledPrompt ?? turnSnapshot.directive,
          createdAt: new Date().toISOString(),
        };
        if (liveTurn) {
          liveTurn.status = 'awaiting_manual_relay';
          liveTurn.updatedAt = relay.createdAt;
        }
        room.pendingRelay = relay;
        room.runState = 'awaiting_manual_relay';
        room.updatedAt = relay.createdAt;

        appendAuditEvent(store, {
          roomId: room.id,
          protocol: 'QUORUM',
          method: 'conductor.awaiting_manual_relay',
          actor: `${prep.agentSnapshot.name} (${prep.adapterConfigSnapshot.name})`,
          summary: `Paused turn for neutral manual relay (${prep.agentSnapshot.name})`,
          payload: {
            relayId: relay.id,
            adapterId: prep.adapterConfigSnapshot.id,
            reason: result.relayReason,
          },
        });
        pendingEvents.push({
          type: 'relay.required',
          roomId: room.id,
          relay,
          reason: result.relayReason ?? 'Enter or paste the agent response to continue.',
        });
      });
      emitEvents(pendingEvents);
      return 'manual_relay_required';
    }

    const finalContent = result.content ?? streamedContent;
    const completedMsg: Message = {
      ...buildStreamingMsg('complete', finalContent),
      usage: result.usage,
    };
    if (!pushedPlaceholder) {
      pushedPlaceholder = true;
      emitEvent({ type: 'turn.started', roomId, message: { ...completedMsg, content: '', status: 'streaming' } });
    }

    const postSaveEvents: OrchestratorEvent[] = [];
    updateStore((store) => {
      const room = store.rooms.find((r) => r.id === roomId);
      if (!room) return;
      const liveAgent = room.agents.find((a) => a.id === agentId) ?? prep.agentSnapshot;

      upsertMessage(room, completedMsg);
      maybeExtractArtifactAndProposalInTx(
        store,
        room,
        liveAgent,
        completedMsg,
        postSaveEvents,
        turnSnapshot.revisionForApprovalId
      );

      // Mark linked pending revision approval eligible only when a non-empty completed response persisted
      if (turnSnapshot.revisionForApprovalId && completedMsg.content.trim().length > 0) {
        const revTarget = store.approvals.find(
          (a) => a.id === turnSnapshot.revisionForApprovalId && a.status === 'pending'
        );
        if (revTarget) {
          revTarget.revisionSubmitted = true;
        }
      }

      const completedAt = new Date().toISOString();
      if (!turnOptions.preserveTurnOnComplete) {
        const idx = room.turnQueue.findIndex((t) => t.id === turnSnapshot.id);
        if (idx >= 0) {
          if (turnSnapshot.requireApprovalAfter) {
            room.turnQueue.splice(idx, 1, {
              id: createId('qt'),
              type: 'approval_gate',
              label: `Review ${turnSnapshot.label}`,
              directive: 'Approve output before executing the remaining queued turns.',
              status: 'queued',
              updatedAt: completedAt,
            });
          } else {
            room.turnQueue.splice(idx, 1);
          }
        }
      }
      room.updatedAt = completedAt;
    });

    postSaveEvents.push({ type: 'turn.completed', roomId, message: { ...completedMsg } });
    emitEvents(postSaveEvents);
    return 'completed';
  } catch (err: unknown) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    if (isAbort || signal.aborted) {
      let interruptedMsg: Message | null = null;
      updateStore((store) => {
        const room = store.rooms.find((r) => r.id === roomId);
        if (!room) return;
        if (pushedPlaceholder) {
          interruptedMsg = buildStreamingMsg(
            'interrupted',
            streamedContent || '[Turn interrupted by human conductor]'
          );
          upsertMessage(room, interruptedMsg);
        }
        room.runState = 'interrupted';
        room.updatedAt = new Date().toISOString();
      });
      if (interruptedMsg) {
        emitEvent({ type: 'turn.completed', roomId, message: interruptedMsg });
      }
      return 'interrupted';
    }

    const errorMessage = err instanceof Error ? err.message : 'Adapter execution failed.';
    const errorMsg = buildStreamingMsg(
      'error',
      `Adapter error (${prep.adapterConfigSnapshot.name}): ${errorMessage}`
    );
    if (!pushedPlaceholder) {
      pushedPlaceholder = true;
      emitEvent({ type: 'turn.started', roomId, message: { ...errorMsg, content: '', status: 'streaming' } });
    }

    updateStore((store) => {
      const room = store.rooms.find((r) => r.id === roomId);
      if (!room) return;
      upsertMessage(room, errorMsg);
      const liveTurn = room.turnQueue.find((t) => t.id === turnSnapshot.id);
      if (liveTurn) {
        liveTurn.status = 'failed';
        liveTurn.lastError = errorMessage;
        liveTurn.updatedAt = new Date().toISOString();
      }
      if (!turnOptions.skipRoomStateResetOnError) {
        room.runState = deriveRoomRunState(store, room, false);
      }
      room.updatedAt = new Date().toISOString();
      appendAuditEvent(store, {
        roomId: room.id,
        protocol: 'QUORUM',
        method: 'adapter.error',
        actor: prep.adapterConfigSnapshot.name,
        summary: errorMessage,
        payload: { agentId: prep.agentSnapshot.id, adapterId: prep.adapterConfigSnapshot.id },
      });
    });

    emitEvent({ type: 'turn.completed', roomId, message: { ...errorMsg } });
    emitEvent({ type: 'run.error', roomId, error: errorMessage });
    return 'error';
  }
}

async function executeQueuedTurn(
  roomId: string,
  turnSnapshot: QueuedTurn,
  signal: AbortSignal
): Promise<'completed' | 'manual_relay_required' | 'awaiting_approval' | 'interrupted' | 'error'> {
  if (turnSnapshot.type === 'approval_gate') {
    const events: OrchestratorEvent[] = [];
    updateStore((store) => {
      const room = store.rooms.find((r) => r.id === roomId);
      if (!room) return;
      const liveTurn = room.turnQueue.find((t) => t.id === turnSnapshot.id);
      const existingApproval = turnSnapshot.approvalId
        ? store.approvals.find((a) => a.id === turnSnapshot.approvalId && a.status === 'pending')
        : undefined;
      if (existingApproval) {
        if (liveTurn) {
          liveTurn.status = 'awaiting_approval';
          liveTurn.updatedAt = new Date().toISOString();
        }
        room.runState = 'awaiting_approval';
        room.updatedAt = new Date().toISOString();
        return;
      }

      const approval: ApprovalRequest = {
        id: createId('apr'),
        roomId: room.id,
        requestingAgentId: 'core_orchestrator',
        requestingAgentName: 'Core Orchestrator',
        actionType: 'proceed_workflow_step',
        title: turnSnapshot.label,
        summary: turnSnapshot.directive,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };
      if (liveTurn) {
        liveTurn.approvalId = approval.id;
        liveTurn.status = 'awaiting_approval';
        liveTurn.updatedAt = approval.createdAt;
      }
      store.approvals.unshift(approval);
      room.runState = 'awaiting_approval';
      room.updatedAt = approval.createdAt;
      appendAuditEvent(store, {
        roomId: room.id,
        protocol: 'ACP',
        method: 'session/request_permission',
        actor: 'Core Orchestrator',
        summary: `Paused queue at approval gate: ${turnSnapshot.label}`,
        payload: {
          jsonrpc: '2.0',
          method: 'session/request_permission',
          params: { approvalId: approval.id, gate: turnSnapshot.label },
        },
      });
      events.push({ type: 'approval.requested', roomId: room.id, approval });
    });
    emitEvents(events);
    return 'awaiting_approval';
  }

  // Parallel dispatch across multiple agent seats:
  // Expand and persist EVERY individual turn BEFORE dispatching so crashes or concurrent
  // relay submissions never replay completed turns or lose uncompleted ones.
  if (turnSnapshot.agentIds && turnSnapshot.agentIds.length > 0) {
    const prepParallel = updateStore((store) => {
      const room = store.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error('Room not found.');

      const nowIso = new Date().toISOString();
      const expandedTurns: Array<{ agent?: AgentInstance; subTurn: QueuedTurn; isLive: boolean }> = [];

      for (const targetAgentId of turnSnapshot.agentIds ?? []) {
        const ag = room.agents.find((a) => a.id === targetAgentId);
        if (!ag) {
          expandedTurns.push({
            subTurn: {
              id: createId('qt'),
              type: 'agent',
              agentId: targetAgentId,
              label: `${turnSnapshot.label} · Missing Agent`,
              directive: turnSnapshot.directive,
              handoffFromMessageId: turnSnapshot.handoffFromMessageId,
              revisionForApprovalId: turnSnapshot.revisionForApprovalId,
              status: 'failed',
              lastError: `Agent "${targetAgentId}" is no longer present in room.`,
              attempts: 1,
              updatedAt: nowIso,
            },
            isLive: false,
          });
          continue;
        }

        const cfg = resolveAdapterConfig(store, ag.adapterId);
        const isLiveApi =
          cfg.runtimeType === 'gemini_sdk' ||
          cfg.runtimeType === 'openai_api' ||
          cfg.runtimeType === 'anthropic_api';
        const isLiveOllama =
          cfg.runtimeType === 'ollama_http' && Boolean(process.env.OLLAMA_BASE_URL?.trim());
        const isLiveNativeCli =
          (cfg.runtimeType === 'codex_acp' ||
            cfg.runtimeType === 'antigravity_sdk' ||
            cfg.runtimeType === 'claude_code_headless') &&
          cfg.authMode === 'native_runtime' &&
          detectOfficialRuntimeBinary(cfg.localBinaryName).detected;

        const isLive = isLiveApi || isLiveOllama || isLiveNativeCli;
        expandedTurns.push({
          agent: ag,
          isLive,
          subTurn: {
            id: createId('qt'),
            type: 'agent',
            agentId: ag.id,
            label: `${turnSnapshot.label} · ${ag.name}`,
            directive: turnSnapshot.directive,
            handoffFromMessageId: turnSnapshot.handoffFromMessageId,
            revisionForApprovalId: turnSnapshot.revisionForApprovalId,
            status: isLive ? 'running' : 'queued',
            attempts: isLive ? turnSnapshot.attempts ?? 1 : 0,
            startedAt: isLive ? nowIso : undefined,
            updatedAt: nowIso,
          },
        });
      }

      const trailingGateTurn: QueuedTurn[] =
        turnSnapshot.requireApprovalAfter && !turnSnapshot.revisionForApprovalId
          ? [
              {
                id: createId('qt'),
                type: 'approval_gate',
                label: `Review ${turnSnapshot.label}`,
                directive: 'Approve output before executing the remaining queued turns.',
                status: 'queued',
                updatedAt: nowIso,
              },
            ]
          : [];

      const parentIdx = room.turnQueue.findIndex((t) => t.id === turnSnapshot.id);
      const replacementTurns = [...expandedTurns.map((e) => e.subTurn), ...trailingGateTurn];
      if (parentIdx >= 0) {
        room.turnQueue.splice(parentIdx, 1, ...replacementTurns);
      } else {
        room.turnQueue.unshift(...replacementTurns);
      }

      const missingFailure = expandedTurns.find((e) => !e.agent);
      if (missingFailure) {
        room.messages.push({
          id: createId('msg'),
          roomId: room.id,
          senderType: 'system',
          senderId: 'core_orchestrator',
          senderName: 'Core Orchestrator',
          content: `Turn failed: ${missingFailure.subTurn.lastError}`,
          createdAt: nowIso,
          status: 'error',
        });
      }

      const liveEntries = expandedTurns.filter(
        (e): e is { agent: AgentInstance; subTurn: QueuedTurn; isLive: true } =>
          Boolean(e.agent) && e.isLive
      );
      const relayEntries = expandedTurns.filter(
        (e): e is { agent: AgentInstance; subTurn: QueuedTurn; isLive: false } =>
          Boolean(e.agent) && !e.isLive
      );
      const firstRelay = !room.pendingRelay && relayEntries.length > 0 ? relayEntries[0] : undefined;
      if (firstRelay) {
        firstRelay.subTurn.status = 'running';
        firstRelay.subTurn.attempts = 1;
        firstRelay.subTurn.startedAt = nowIso;
        firstRelay.subTurn.updatedAt = nowIso;
      }

      return {
        missingError: missingFailure?.subTurn.lastError ?? null,
        concurrentTargets: [
          ...liveEntries.map((e) => ({ agentId: e.agent.id, subTurn: structuredClone(e.subTurn) })),
          ...(firstRelay
            ? [{ agentId: firstRelay.agent.id, subTurn: structuredClone(firstRelay.subTurn) }]
            : []),
        ],
      };
    });

    if (prepParallel.missingError) {
      emitEvent({ type: 'run.error', roomId, error: prepParallel.missingError });
    }

    if (prepParallel.concurrentTargets.length > 0) {
      await Promise.all(
        prepParallel.concurrentTargets.map(async ({ agentId, subTurn }) => {
          const outcome = await executeSingleAgentTurn(roomId, agentId, subTurn, signal, {
            preserveTurnOnComplete: false,
            skipPendingRelayIfOccupied: true,
            skipRoomStateResetOnError: true,
          });
          if (outcome === 'completed') return;

          updateStore((store) => {
            const room = store.rooms.find((r) => r.id === roomId);
            if (!room) return;
            const liveTurn = room.turnQueue.find((t) => t.id === subTurn.id);
            if (!liveTurn) return; // Already settled atomically (e.g. mid-batch submitManualRelay)
            liveTurn.updatedAt = new Date().toISOString();
            if (outcome === 'interrupted') {
              liveTurn.status = 'interrupted';
            } else if (outcome === 'error') {
              liveTurn.status = 'failed';
            } else if (outcome === 'manual_relay_required') {
              const ownsActiveRelay = room.pendingRelay?.queuedTurnId === subTurn.id;
              liveTurn.status = ownsActiveRelay ? 'awaiting_manual_relay' : 'queued';
            }
          });
        })
      );
    }

    if (signal.aborted) {
      return 'interrupted';
    }

    const postParallelStatus = (() => {
      const store = loadStore();
      const room = store.rooms.find((r) => r.id === roomId);
      if (!room) return 'error' as const;

      const failedTracked =
        Boolean(prepParallel.missingError) ||
        prepParallel.concurrentTargets.some((c) => {
          const t = room.turnQueue.find((q) => q.id === c.subTurn.id);
          return t?.status === 'failed';
        });
      if (failedTracked) return 'error' as const;

      if (room.pendingRelay && room.turnQueue.some((t) => t.id === room.pendingRelay?.queuedTurnId)) {
        return 'manual_relay_required' as const;
      }

      const hasMoreSameRevision =
        Boolean(turnSnapshot.revisionForApprovalId) &&
        room.turnQueue.some((t) => t.revisionForApprovalId === turnSnapshot.revisionForApprovalId);

      const hasNewPending = hasPendingApprovalGate(store, room.id);
      if (hasNewPending && room.mode === 'human_in_the_loop' && !hasMoreSameRevision) {
        return 'awaiting_approval' as const;
      }
      return 'completed' as const;
    })();

    if (postParallelStatus === 'awaiting_approval') {
      updateStore((store) => {
        const room = store.rooms.find((r) => r.id === roomId);
        if (room) room.runState = 'awaiting_approval';
      });
    }
    return postParallelStatus;
  }

  // Single-agent turn
  const missingCheck = (() => {
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === roomId);
    const agent = turnSnapshot.agentId
      ? room?.agents.find((a) => a.id === turnSnapshot.agentId)
      : undefined;
    return { missing: !agent, agentId: turnSnapshot.agentId };
  })();

  if (missingCheck.missing || !missingCheck.agentId) {
    const missingErr = `Target agent "${turnSnapshot.agentId ?? 'unknown'}" is no longer present in this room.`;
    updateStore((store) => {
      const room = store.rooms.find((r) => r.id === roomId);
      if (!room) return;
      const nowIso = new Date().toISOString();
      const liveTurn = room.turnQueue.find((t) => t.id === turnSnapshot.id);
      if (liveTurn) {
        liveTurn.status = 'failed';
        liveTurn.lastError = missingErr;
        liveTurn.updatedAt = nowIso;
      }
      room.messages.push({
        id: createId('msg'),
        roomId: room.id,
        senderType: 'system',
        senderId: 'core_orchestrator',
        senderName: 'Core Orchestrator',
        content: `Turn failed: ${missingErr}`,
        createdAt: nowIso,
        status: 'error',
      });
      appendAuditEvent(store, {
        roomId: room.id,
        protocol: 'QUORUM',
        method: 'orchestrator.missing_agent',
        actor: 'Core Orchestrator',
        summary: missingErr,
        payload: { turnId: turnSnapshot.id, missingAgentId: turnSnapshot.agentId ?? null },
      });
      room.updatedAt = nowIso;
    });
    emitEvent({ type: 'run.error', roomId, error: missingErr });
    return 'error';
  }

  const outcome = await executeSingleAgentTurn(roomId, missingCheck.agentId, turnSnapshot, signal);
  if (outcome !== 'completed') {
    return outcome;
  }

  const shouldPauseHitl = (() => {
    const store = loadStore();
    const room = store.rooms.find((r) => r.id === roomId);
    if (!room) return false;
    const hasPending = hasPendingApprovalGate(store, room.id);
    if (!hasPending || room.mode !== 'human_in_the_loop') return false;
    // Allow sibling revision turns in the same revision plan to complete before returning to the gate
    if (
      turnSnapshot.revisionForApprovalId &&
      room.turnQueue.some((t) => t.revisionForApprovalId === turnSnapshot.revisionForApprovalId)
    ) {
      return false;
    }
    return true;
  })();

  if (shouldPauseHitl) {
    updateStore((store) => {
      const room = store.rooms.find((r) => r.id === roomId);
      if (room) room.runState = 'awaiting_approval';
    });
    return 'awaiting_approval';
  }

  return 'completed';
}

export function hasPendingApprovalGate(store: QuorumStoreState, roomId: string): boolean {
  return store.approvals.some((a) => a.roomId === roomId && a.status === 'pending');
}

export function getActiveRevisionApproval(
  store: QuorumStoreState,
  roomId: string
): ApprovalRequest | undefined {
  const pending = store.approvals.filter((a) => a.roomId === roomId && a.status === 'pending');
  if (pending.length === 0 || !pending.every((a) => Boolean(a.revisedFromApprovalId))) {
    return undefined;
  }
  return pending[0];
}

export function isRoomInRevisionMode(store: QuorumStoreState, roomId: string): boolean {
  return Boolean(getActiveRevisionApproval(store, roomId));
}

export function isEligibleRevisionTurn(
  store: QuorumStoreState,
  roomId: string,
  turn?: QueuedTurn
): boolean {
  if (!turn || turn.type !== 'agent' || !turn.revisionForApprovalId) {
    return false;
  }
  const pending = store.approvals.filter((a) => a.roomId === roomId && a.status === 'pending');
  return (
    pending.length > 0 &&
    pending.every((a) => a.id === turn.revisionForApprovalId || Boolean(a.revisedFromApprovalId))
  );
}

function deriveRoomRunState(
  store: QuorumStoreState,
  room: Room,
  wasAborted: boolean
): Room['runState'] {
  if (room.pendingRelay) {
    return 'awaiting_manual_relay';
  }
  if (hasPendingApprovalGate(store, room.id)) {
    return 'awaiting_approval';
  }
  if (wasAborted) {
    return 'interrupted';
  }
  return 'idle';
}

export function assertNoPendingApprovalGate(
  store: QuorumStoreState,
  room: Room,
  options: { allowRevisionTurns?: boolean; allowQueuedRevisionHead?: boolean } = {}
): void {
  const hasPending = hasPendingApprovalGate(store, room.id);
  if (hasPending || room.runState === 'awaiting_approval') {
    if (options.allowRevisionTurns && isRoomInRevisionMode(store, room.id)) {
      return;
    }
    if (options.allowQueuedRevisionHead && isEligibleRevisionTurn(store, room.id, room.turnQueue[0])) {
      return;
    }
    throw new Error(
      'Room execution is blocked by a pending human approval gate. Resolve all pending approvals before advancing the room.'
    );
  }
}

/**
 * Shared gate/queue eligibility check used identically by HTTP endpoints and the orchestration engine.
 */
export function assertQueueExecutionAllowed(
  store: QuorumStoreState,
  room: Room,
  action: 'run' | 'step' | 'clear' = 'run'
): void {
  assertNoPendingApprovalGate(store, room, {
    allowQueuedRevisionHead: action !== 'clear',
  });
}

export async function runRoomQueue(
  roomId: string,
  options: { singleStep?: boolean } = {}
): Promise<Room> {
  (() => {
    const initialStore = loadStore();
    const initialRoom = initialStore.rooms.find((r) => r.id === roomId);
    if (!initialRoom) throw new Error('Room not found.');
    assertQueueExecutionAllowed(initialStore, initialRoom, options.singleStep ? 'step' : 'run');
  })();

  const myGeneration = ++runGenerationSeq;
  activeRunGenerations.set(roomId, myGeneration);
  const isCurrentRun = () => activeRunGenerations.get(roomId) === myGeneration;

  if (activeAbortControllers.has(roomId)) {
    activeAbortControllers.get(roomId)?.abort();
    activeAbortControllers.delete(roomId);
  }

  const priorRun = activeRunPromises.get(roomId);
  if (priorRun) {
    await priorRun.catch(() => undefined);
  }

  if (!isCurrentRun()) {
    const latestRoom = loadStore().rooms.find((r) => r.id === roomId);
    if (!latestRoom) throw new Error('Room not found.');
    return latestRoom;
  }

  // Re-verify gate eligibility after awaiting prior run
  (() => {
    const postWaitStore = loadStore();
    const postWaitRoom = postWaitStore.rooms.find((r) => r.id === roomId);
    if (!postWaitRoom) throw new Error('Room not found.');
    assertQueueExecutionAllowed(postWaitStore, postWaitRoom, options.singleStep ? 'step' : 'run');
  })();

  const controller = new AbortController();
  let resolveRunPromise!: () => void;
  const runPromise = new Promise<void>((res) => {
    resolveRunPromise = res;
  });

  activeAbortControllers.set(roomId, controller);
  activeRunPromises.set(roomId, runPromise);

  try {
    const startMeta = updateStore((store) => {
      const room = store.rooms.find((r) => r.id === roomId);
      if (!room) throw new Error('Room not found.');
      room.runState = 'running';
      room.pendingRelay = null;
      room.updatedAt = new Date().toISOString();
      return { mode: room.mode };
    });

    emitEvent({ type: 'run.started', roomId, mode: startMeta.mode });

    while (true) {
      if (controller.signal.aborted || !isCurrentRun()) {
        if (isCurrentRun()) {
          updateStore((store) => {
            const room = store.rooms.find((r) => r.id === roomId);
            if (room) {
              room.runState = 'interrupted';
              room.updatedAt = new Date().toISOString();
            }
          });
        }
        break;
      }

      const nextStep = updateStore((store) => {
        const room = store.rooms.find((r) => r.id === roomId);
        if (!room || room.turnQueue.length === 0) {
          return { action: 'done' as const };
        }
        const headTurn = room.turnQueue[0];
        if (hasPendingApprovalGate(store, room.id) && !isEligibleRevisionTurn(store, room.id, headTurn)) {
          room.runState = 'awaiting_approval';
          room.updatedAt = new Date().toISOString();
          return { action: 'done' as const };
        }

        const nowIso = new Date().toISOString();
        headTurn.status = 'running';
        headTurn.attempts = (headTurn.attempts ?? 0) + 1;
        headTurn.lastError = undefined;
        headTurn.startedAt = nowIso;
        headTurn.updatedAt = nowIso;
        room.updatedAt = nowIso;
        return { action: 'execute' as const, snapshot: structuredClone(headTurn) };
      });

      if (nextStep.action === 'done') {
        break;
      }

      const outcome = await executeQueuedTurn(roomId, nextStep.snapshot, controller.signal);

      if (outcome === 'completed') {
        if (controller.signal.aborted || !isCurrentRun()) {
          if (isCurrentRun()) {
            updateStore((store) => {
              const room = store.rooms.find((r) => r.id === roomId);
              if (room) {
                room.runState = 'interrupted';
                room.updatedAt = new Date().toISOString();
              }
            });
          }
          break;
        }
        if (options.singleStep) {
          break;
        }
        continue;
      }

      if (!isCurrentRun() || controller.signal.aborted || outcome === 'interrupted') {
        updateStore((store) => {
          const room = store.rooms.find((r) => r.id === roomId);
          if (!room) return;
          const liveTurn = room.turnQueue.find((t) => t.id === nextStep.snapshot.id);
          if (liveTurn && liveTurn.status === 'running') {
            liveTurn.status = 'interrupted';
            liveTurn.updatedAt = new Date().toISOString();
          }
          if (isCurrentRun()) {
            room.runState = 'interrupted';
          }
          room.updatedAt = new Date().toISOString();
        });
        break;
      }

      if (outcome === 'manual_relay_required') {
        updateStore((store) => {
          const room = store.rooms.find((r) => r.id === roomId);
          if (!room) return;
          const liveTurn = room.turnQueue.find((t) => t.id === nextStep.snapshot.id);
          if (liveTurn && liveTurn.status === 'running') {
            liveTurn.status = 'awaiting_manual_relay';
          }
          room.runState = room.pendingRelay ? 'awaiting_manual_relay' : deriveRoomRunState(store, room, false);
          room.updatedAt = new Date().toISOString();
        });
        break;
      }

      if (outcome === 'awaiting_approval') {
        updateStore((store) => {
          const room = store.rooms.find((r) => r.id === roomId);
          if (!room) return;
          const liveTurn = room.turnQueue.find((t) => t.id === nextStep.snapshot.id);
          if (liveTurn && liveTurn.type === 'approval_gate') {
            liveTurn.status = 'awaiting_approval';
          }
          room.runState = 'awaiting_approval';
          room.updatedAt = new Date().toISOString();
        });
        break;
      }

      if (outcome === 'error') {
        updateStore((store) => {
          const room = store.rooms.find((r) => r.id === roomId);
          if (!room) return;
          const liveTurn = room.turnQueue.find((t) => t.id === nextStep.snapshot.id);
          if (liveTurn && liveTurn.status === 'running') {
            liveTurn.status = 'failed';
            const lastMsg = room.messages[room.messages.length - 1];
            if (lastMsg?.status === 'error') {
              liveTurn.lastError = lastMsg.content;
            }
          }
          room.runState = deriveRoomRunState(store, room, false);
          room.updatedAt = new Date().toISOString();
        });
        break;
      }
    }

    if (isCurrentRun()) {
      const finalRoom = updateStore((store) => {
        const room = store.rooms.find((r) => r.id === roomId);
        if (!room) throw new Error('Room not found.');
        if (room.runState === 'running' || room.runState === 'awaiting_approval') {
          room.runState = deriveRoomRunState(store, room, controller.signal.aborted);
        }
        room.updatedAt = new Date().toISOString();
        return structuredClone(room);
      });
      emitEvent({ type: 'run.done', roomId, runState: finalRoom.runState });
      return finalRoom;
    }

    const latest = loadStore().rooms.find((r) => r.id === roomId);
    if (!latest) throw new Error('Room not found.');
    return latest;
  } finally {
    if (activeAbortControllers.get(roomId) === controller) {
      activeAbortControllers.delete(roomId);
    }
    if (activeRunPromises.get(roomId) === runPromise) {
      activeRunPromises.delete(roomId);
    }
    resolveRunPromise();
  }
}

export async function dispatchHumanPrompt(
  roomId: string,
  content: string,
  options: {
    mentionedAgentIds?: string[];
    autoRun?: boolean;
    stepOnly?: boolean;
  } = {}
): Promise<{ room: Room; humanMessage: Message; plannedTurns: QueuedTurn[] }> {
  const committed = updateStore((store) => {
    const room = store.rooms.find((r) => r.id === roomId);
    if (!room) throw new Error('Room not found.');

    const activeRevisionApproval =
      options.autoRun !== false ? getActiveRevisionApproval(store, room.id) : undefined;
    const runningAsRevisionTurn = Boolean(activeRevisionApproval);
    if (options.autoRun !== false) {
      assertNoPendingApprovalGate(store, room, { allowRevisionTurns: true });
    }

    const humanMessage: Message = {
      id: createId('msg'),
      roomId: room.id,
      senderType: 'human',
      senderId: 'human_conductor',
      senderName: 'You (Conductor)',
      roundLabel: runningAsRevisionTurn
        ? 'Revision Request'
        : room.mode === 'manual_conductor'
          ? 'Shared to Everyone'
          : undefined,
      content: content.trim(),
      createdAt: new Date().toISOString(),
      status: 'complete',
      attachedFiles:
        room.attachedWorkspaceFiles.length > 0 ? [...room.attachedWorkspaceFiles] : undefined,
    };

    room.messages.push(humanMessage);
    room.updatedAt = new Date().toISOString();

    const customWorkflow = room.customWorkflowId
      ? store.workflows.find((w) => w.id === room.customWorkflowId) ?? null
      : null;

    const plannedTurns = planTurnsForPrompt(room, content.trim(), {
      mentionedAgentIds: options.mentionedAgentIds,
      customWorkflow,
      revisionForApprovalId: activeRevisionApproval?.id,
    });

    if (plannedTurns.length > 0) {
      if (runningAsRevisionTurn && activeRevisionApproval) {
        const gateIdx = room.turnQueue.findIndex(
          (t) => t.type === 'approval_gate' && t.approvalId === activeRevisionApproval.id
        );
        if (gateIdx >= 0) {
          room.turnQueue.splice(gateIdx, 0, ...plannedTurns);
        } else {
          room.turnQueue.unshift(...plannedTurns);
        }
      } else {
        room.turnQueue.push(...plannedTurns);
      }
    }

    appendAuditEvent(store, {
      roomId: room.id,
      protocol: 'QUORUM',
      method: 'conductor.message',
      actor: 'Human Conductor',
      summary:
        plannedTurns.length > 0
          ? `Posted message and queued ${plannedTurns.length} deterministic turn(s) (${room.mode})`
          : 'Posted conductor message (manual turn selection active)',
      payload: {
        messageId: humanMessage.id,
        mode: room.mode,
        queuedTurns: plannedTurns.length,
      },
    });

    return {
      room: structuredClone(room),
      humanMessage,
      plannedTurns,
    };
  });

  if (options.autoRun !== false && committed.plannedTurns.length > 0) {
    void runRoomQueue(roomId, { singleStep: options.stepOnly }).catch(() => undefined);
  }

  return committed;
}

export async function promptSingleAgentNow(
  roomId: string,
  agentId: string,
  directive?: string,
  handoffFromMessageId?: string
): Promise<Room> {
  const updatedRoom = updateStore((store) => {
    const room = store.rooms.find((r) => r.id === roomId);
    if (!room) throw new Error('Room not found.');
    assertNoPendingApprovalGate(store, room, { allowRevisionTurns: true });
    const activeRevisionApproval = getActiveRevisionApproval(store, room.id);
    const runningAsRevisionTurn = Boolean(activeRevisionApproval);

    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) throw new Error('Agent not found in room.');

    const fallbackDirective =
      directive?.trim() ||
      (handoffFromMessageId
        ? 'Review and respond directly to the handed-off message from your assigned role.'
        : 'Contribute the next turn in this room based on the shared context and recent conversation.');

    const nowIso = new Date().toISOString();
    const turn: QueuedTurn = {
      id: createId('qt'),
      type: 'agent',
      agentId: agent.id,
      label: runningAsRevisionTurn
        ? `Revision Turn · ${agent.name} (${agent.role})`
        : handoffFromMessageId
          ? `Handoff → ${agent.name} (${agent.role})`
          : `Conductor Turn · ${agent.name} (${agent.role})`,
      directive: fallbackDirective,
      handoffFromMessageId,
      revisionForApprovalId: activeRevisionApproval?.id,
      status: 'queued',
      updatedAt: nowIso,
    };

    room.turnQueue.unshift(turn);
    room.updatedAt = nowIso;
    return structuredClone(room);
  });

  void runRoomQueue(roomId, { singleStep: true }).catch(() => undefined);
  return updatedRoom;
}

export async function submitManualRelay(
  roomId: string,
  content: string,
  options: { continueQueue?: boolean } = {}
): Promise<{ room: Room; message: Message }> {
  const tx = updateStore((store) => {
    const room = store.rooms.find((r) => r.id === roomId);
    if (!room) throw new Error('Room not found.');
    if (!room.pendingRelay) throw new Error('No pending manual relay turn for this room.');

    const relay = room.pendingRelay;
    const agent = room.agents.find((a) => a.id === relay.agentId);
    const relayedTurn = relay.queuedTurnId
      ? room.turnQueue.find((t) => t.id === relay.queuedTurnId)
      : undefined;
    const requiresApprovalAfter = Boolean(
      relayedTurn?.requireApprovalAfter || relay.requireApprovalAfter
    );
    const revisionForApprovalId =
      relayedTurn?.revisionForApprovalId || relay.revisionForApprovalId;

    const message: Message = {
      id: createId('msg'),
      roomId: room.id,
      senderType: 'agent',
      senderId: relay.agentId,
      senderName: relay.agentName,
      role: relay.role,
      adapterId: relay.adapterId,
      adapterName: `${relay.adapterName} · Relayed`,
      model: relay.model,
      roundLabel: relay.roundLabel,
      content: content.trim(),
      createdAt: new Date().toISOString(),
      status: 'complete',
    };

    room.messages.push(message);
    if (relay.queuedTurnId) {
      removeTurnFromQueue(room, relay.queuedTurnId);
    }
    room.pendingRelay = null;

    if (revisionForApprovalId && message.content.trim().length > 0) {
      const revTarget = store.approvals.find(
        (a) => a.id === revisionForApprovalId && a.status === 'pending'
      );
      if (revTarget) {
        revTarget.revisionSubmitted = true;
      }
    }

    const pendingEvents: OrchestratorEvent[] = [];
    if (agent) {
      maybeExtractArtifactAndProposalInTx(
        store,
        room,
        agent,
        message,
        pendingEvents,
        revisionForApprovalId
      );
    }

    let blockedByApproval = hasPendingApprovalGate(store, room.id);
    if (requiresApprovalAfter && !blockedByApproval) {
      const approval: ApprovalRequest = {
        id: createId('apr'),
        roomId: room.id,
        requestingAgentId: relay.agentId,
        requestingAgentName: `${relay.agentName} (${relay.role})`,
        actionType: 'proceed_workflow_step',
        title: `Review ${relay.roundLabel || `${relay.agentName}'s Turn`}`,
        summary: `Approve ${relay.agentName}'s relayed output before executing the remaining queued turns.`,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };
      const gateTurn: QueuedTurn = {
        id: createId('qt'),
        type: 'approval_gate',
        label: approval.title,
        directive: approval.summary,
        approvalId: approval.id,
        status: 'awaiting_approval',
        updatedAt: new Date().toISOString(),
      };
      store.approvals.unshift(approval);
      room.turnQueue.unshift(gateTurn);
      appendAuditEvent(store, {
        roomId: room.id,
        protocol: 'ACP',
        method: 'session/request_permission',
        actor: 'Core Orchestrator',
        summary: `Created required approval gate after manual relay (${relay.agentName})`,
        payload: {
          jsonrpc: '2.0',
          method: 'session/request_permission',
          params: { approvalId: approval.id, gate: gateTurn.label },
        },
      });
      pendingEvents.push({ type: 'approval.requested', roomId: room.id, approval });
      blockedByApproval = true;
    }

    const hasActivePeerRunning = room.turnQueue.some((t) => t.status === 'running');
    const nextIsRevisionTurn = isEligibleRevisionTurn(store, room.id, room.turnQueue[0]);
    room.runState =
      blockedByApproval && !nextIsRevisionTurn
        ? 'awaiting_approval'
        : hasActivePeerRunning
          ? 'running'
          : 'idle';
    room.updatedAt = new Date().toISOString();

    appendAuditEvent(store, {
      roomId: room.id,
      protocol: 'QUORUM',
      method: 'conductor.relay_submitted',
      actor: `Human Conductor → ${relay.agentName}`,
      summary: `Recorded manual relay response for ${relay.agentName} (${relay.role})`,
      payload: {
        messageId: message.id,
        adapterId: relay.adapterId,
      },
    });

    pendingEvents.push({ type: 'turn.completed', roomId: room.id, message });
    pendingEvents.push({ type: 'run.done', roomId: room.id, runState: room.runState });

    return {
      room: structuredClone(room),
      message,
      pendingEvents,
      shouldResumeQueue:
        Boolean(options.continueQueue) &&
        room.turnQueue.length > 0 &&
        (!blockedByApproval || nextIsRevisionTurn) &&
        !hasActivePeerRunning,
    };
  });

  emitEvents(tx.pendingEvents);

  if (tx.shouldResumeQueue) {
    void runRoomQueue(roomId).catch(() => undefined);
  }

  return { room: tx.room, message: tx.message };
}

export function submitApprovalRevision(
  approvalId: string,
  revision: {
    proposedContent?: string;
    targetPath?: string;
    title?: string;
    summary?: string;
  }
): { approval: ApprovalRequest; room?: Room } {
  // Strictly validate revision substance BEFORE entering transaction or flipping revisionSubmitted
  const rawPayload = revision ?? {};
  const trimmedTitle = typeof rawPayload.title === 'string' ? rawPayload.title.trim() : undefined;
  const trimmedSummary =
    typeof rawPayload.summary === 'string' ? rawPayload.summary.trim() : undefined;
  const trimmedContent =
    typeof rawPayload.proposedContent === 'string' ? rawPayload.proposedContent.trim() : undefined;

  if (rawPayload.title !== undefined && !trimmedTitle) {
    throw new Error('Revision title cannot be blank whitespace.');
  }
  if (rawPayload.summary !== undefined && !trimmedSummary) {
    throw new Error('Revision summary cannot be empty or whitespace-only.');
  }
  if (rawPayload.proposedContent !== undefined && !trimmedContent) {
    throw new Error('Revised proposedContent cannot be empty or whitespace-only.');
  }

  const committed = updateStore((store) => {
    const original = store.approvals.find((a) => a.id === approvalId);
    if (!original) {
      throw new Error('Approval request not found.');
    }
    if (original.status !== 'revision_requested' && original.status !== 'pending') {
      throw new Error(
        `Cannot submit revision for approval ${original.id} in status "${original.status}".`
      );
    }

    const room = store.rooms.find((r) => r.id === original.roomId);
    const nowIso = new Date().toISOString();

    let targetApproval =
      original.status === 'pending'
        ? original
        : store.approvals.find(
            (a) => a.status === 'pending' && a.revisedFromApprovalId === original.id
          );

    const effectiveTargetPath =
      rawPayload.targetPath?.trim() || targetApproval?.targetPath || original.targetPath;
    const isWorkspaceRevision =
      original.actionType === 'apply_workspace_edit' ||
      targetApproval?.actionType === 'apply_workspace_edit' ||
      Boolean(effectiveTargetPath && rawPayload.proposedContent !== undefined);

    if (isWorkspaceRevision) {
      if (!trimmedContent || !effectiveTargetPath) {
        throw new Error(
          'Workspace edit revision requires non-empty proposedContent and targetPath.'
        );
      }
    } else if (!trimmedContent && !trimmedSummary) {
      throw new Error(
        'Revision submission must include non-empty revised content or a substantive proposal summary; changing only the title is not allowed.'
      );
    }

    const previousContent = effectiveTargetPath
      ? readWorkspaceFileIfExists(effectiveTargetPath)
      : undefined;

    if (targetApproval) {
      targetApproval.revisionSubmitted = true;
      if (isWorkspaceRevision && rawPayload.proposedContent !== undefined && effectiveTargetPath) {
        targetApproval.actionType = 'apply_workspace_edit';
        targetApproval.targetPath = effectiveTargetPath;
        targetApproval.proposedContent = rawPayload.proposedContent;
        targetApproval.previousContent = previousContent;
      } else if (rawPayload.proposedContent !== undefined) {
        targetApproval.proposedContent = rawPayload.proposedContent;
      }
      if (trimmedTitle) targetApproval.title = trimmedTitle;
      if (trimmedSummary) targetApproval.summary = trimmedSummary;
    } else {
      targetApproval = {
        id: createId('apr'),
        roomId: original.roomId,
        requestingAgentId: original.requestingAgentId,
        requestingAgentName: original.requestingAgentName,
        actionType: isWorkspaceRevision ? 'apply_workspace_edit' : original.actionType,
        title: trimmedTitle || `Revision: ${original.title}`,
        summary: trimmedSummary || original.summary,
        targetPath: effectiveTargetPath,
        proposedContent: rawPayload.proposedContent,
        previousContent,
        revisedFromApprovalId: original.id,
        revisionSubmitted: true,
        status: 'pending',
        createdAt: nowIso,
      };
      store.approvals.unshift(targetApproval);
    }

    if (room) {
      if (room.runState !== 'running' && room.runState !== 'awaiting_manual_relay') {
        room.runState = 'awaiting_approval';
      }
      room.updatedAt = nowIso;
    }

    appendAuditEvent(store, {
      roomId: original.roomId,
      protocol: 'ACP',
      method: 'session/request_permission',
      actor: 'Human Conductor',
      summary: `Submitted revised proposal for approval: ${targetApproval.title}`,
      payload: {
        approvalId: targetApproval.id,
        revisedFromApprovalId: original.id,
        targetPath: targetApproval.targetPath ?? null,
      },
    });

    return {
      approval: structuredClone(targetApproval),
      room: room ? structuredClone(room) : undefined,
      roomId: original.roomId,
    };
  });

  emitEvent({ type: 'approval.requested', roomId: committed.roomId, approval: committed.approval });
  return { approval: committed.approval, room: committed.room };
}

export function resolveApprovalRequest(
  approvalId: string,
  decision: 'approved' | 'rejected' | 'revision_requested',
  decisionNote?: string,
  options: { resumeQueue?: boolean } = {}
): { approval: ApprovalRequest; room?: Room } {
  const preStore = loadStore();
  const preApproval = preStore.approvals.find((a) => a.id === approvalId);
  if (!preApproval) {
    throw new Error('Approval request not found.');
  }
  if (preApproval.status !== 'pending') {
    throw new Error(
      `Approval request ${preApproval.id} is already ${preApproval.status} and cannot be replayed.`
    );
  }
  if (decision === 'approved' && preApproval.revisionSubmitted === false) {
    throw new Error(
      `Cannot approve revision request ${preApproval.id}: no revised proposal or revision turn has been submitted yet.`
    );
  }

  const resolvedAt = new Date().toISOString();
  const trimmedNote = decisionNote?.trim() || undefined;
  const isWorkspaceWrite =
    decision === 'approved' &&
    preApproval.actionType === 'apply_workspace_edit' &&
    Boolean(preApproval.targetPath) &&
    typeof preApproval.proposedContent === 'string';

  let priorFileExisted = false;
  let priorFileContent: string | undefined;
  let wroteWorkspaceFile = false;

  if (isWorkspaceWrite && preApproval.targetPath && typeof preApproval.proposedContent === 'string') {
    const currentContent = readWorkspaceFileIfExists(preApproval.targetPath);
    if (currentContent !== preApproval.previousContent) {
      throw new Error(
        `Workspace conflict: "${preApproval.targetPath}" changed since approval ${preApproval.id} was created.`
      );
    }
    priorFileExisted = currentContent !== undefined;
    priorFileContent = currentContent;

    writeApprovalTransaction({
      approvalId: preApproval.id,
      roomId: preApproval.roomId,
      targetPath: preApproval.targetPath,
      proposedContent: preApproval.proposedContent,
      previousContent: preApproval.previousContent,
      decision: 'approved',
      decisionNote: trimmedNote,
      resolvedAt,
    });

    try {
      writeWorkspaceFile(preApproval.targetPath, preApproval.proposedContent);
      wroteWorkspaceFile = true;
    } catch (writeErr) {
      const diskAfterWriteErr = tryReadWorkspaceFile(preApproval.targetPath);
      if (diskAfterWriteErr === priorFileContent) {
        clearApprovalTransaction();
      }
      throw writeErr;
    }
  }

  let committed: {
    approval: ApprovalRequest;
    room?: Room;
    revisionApproval?: ApprovalRequest;
    shouldResumeQueue: boolean;
  };

  try {
    committed = updateStore((store) => {
      const approval = store.approvals.find((a) => a.id === approvalId);
      if (!approval) throw new Error('Approval request not found.');
      if (approval.status !== 'pending') {
        throw new Error(
          `Approval request ${approval.id} is already ${approval.status} and cannot be replayed.`
        );
      }

      const room = store.rooms.find((r) => r.id === approval.roomId);

      if (isWorkspaceWrite && approval.targetPath) {
        appendAuditEvent(store, {
          roomId: approval.roomId,
          protocol: 'MCP',
          method: 'workspace.writeFile',
          actor: 'Human Conductor (Approved)',
          summary: `Applied approved edit to ${approval.targetPath}`,
          payload: {
            approvalId: approval.id,
            targetPath: approval.targetPath,
          },
        });
      }

      approval.status = decision;
      approval.decisionNote = trimmedNote;
      approval.resolvedAt = resolvedAt;

      let revisionApproval: ApprovalRequest | undefined;
      if (room) {
        const decisionLabel =
          decision === 'approved'
            ? 'Approved'
            : decision === 'revision_requested'
              ? 'Requested Revision'
              : 'Rejected';

        const gateTurn = room.turnQueue.find(
          (t) => t.type === 'approval_gate' && t.approvalId === approval.id
        );
        if (decision === 'revision_requested') {
          revisionApproval = {
            id: createId('apr'),
            roomId: room.id,
            requestingAgentId: approval.requestingAgentId,
            requestingAgentName: approval.requestingAgentName,
            actionType:
              approval.actionType === 'apply_workspace_edit'
                ? 'apply_workspace_edit'
                : 'proceed_workflow_step',
            title: `Revision Required: ${approval.title}`,
            summary: trimmedNote
              ? `Revise proposal addressing: ${trimmedNote}`
              : 'Revise and approve proposal before advancing workflow.',
            targetPath: approval.targetPath,
            revisedFromApprovalId: approval.id,
            revisionSubmitted: false,
            status: 'pending',
            createdAt: resolvedAt,
          };
          store.approvals.unshift(revisionApproval);
          if (gateTurn) {
            gateTurn.approvalId = revisionApproval.id;
            gateTurn.status = 'awaiting_approval';
            gateTurn.updatedAt = resolvedAt;
          }
        } else if (gateTurn) {
          removeTurnFromQueue(room, gateTurn.id);
        }

        if (decision === 'rejected') {
          room.turnQueue = [];
        }

        room.messages.push({
          id: createId('msg'),
          roomId: room.id,
          senderType: 'system',
          senderId: 'approval_gate',
          senderName: 'Approval Gate',
          roundLabel: decisionLabel,
          content: `**${decisionLabel}:** ${approval.title}${
            trimmedNote ? `\n\nConductor note: ${trimmedNote}` : ''
          }`,
          createdAt: resolvedAt,
          status: 'complete',
        });

        const hasPendingAfterDecision = hasPendingApprovalGate(store, room.id);
        if (room.runState === 'running') {
          // Live execution is still finishing; leave runState as 'running' until runRoomQueue derives final state
        } else if (hasPendingAfterDecision || decision === 'revision_requested') {
          room.runState = 'awaiting_approval';
        } else if (room.runState === 'awaiting_approval') {
          room.runState = decision === 'rejected' ? 'interrupted' : 'idle';
        }
        room.updatedAt = resolvedAt;
      }

      appendAuditEvent(store, {
        roomId: approval.roomId,
        protocol: 'ACP',
        method: 'session/permission_response',
        actor: 'Human Conductor',
        summary: `${decision.toUpperCase()}: ${approval.title}`,
        payload: {
          jsonrpc: '2.0',
          result: { approvalId: approval.id, outcome: decision, note: trimmedNote ?? null },
        },
      });

      const finalStillHasPending = room ? hasPendingApprovalGate(store, room.id) : false;
      const shouldResumeQueue =
        Boolean(room) &&
        decision === 'approved' &&
        !finalStillHasPending &&
        Boolean(options.resumeQueue) &&
        room!.turnQueue.length > 0 &&
        room!.runState !== 'running';

      return {
        approval: structuredClone(approval),
        room: room ? structuredClone(room) : undefined,
        revisionApproval: revisionApproval ? structuredClone(revisionApproval) : undefined,
        shouldResumeQueue,
      };
    });

    if (isWorkspaceWrite) {
      clearApprovalTransaction();
    }
  } catch (saveErr) {
    if (wroteWorkspaceFile && preApproval.targetPath) {
      try {
        if (priorFileExisted && typeof priorFileContent === 'string') {
          writeWorkspaceFile(preApproval.targetPath, priorFileContent);
        } else {
          deleteWorkspaceFile(preApproval.targetPath);
        }
        clearApprovalTransaction();
      } catch {
        // Leave approval-tx.json intact so startup recovery can reconcile
      }
    }
    throw saveErr;
  }

  if (committed.revisionApproval && committed.room) {
    emitEvent({
      type: 'approval.requested',
      roomId: committed.room.id,
      approval: committed.revisionApproval,
    });
  }

  if (committed.shouldResumeQueue && committed.room) {
    void runRoomQueue(committed.room.id).catch(() => undefined);
  }

  return { approval: committed.approval, room: committed.room };
}

export function interruptRoomRun(roomId: string): Room | null {
  activeRunGenerations.set(roomId, ++runGenerationSeq);
  const controller = activeAbortControllers.get(roomId);
  if (controller) {
    controller.abort();
    activeAbortControllers.delete(roomId);
  }

  const interruptedRoom = updateStore((store) => {
    const room = store.rooms.find((r) => r.id === roomId);
    if (!room) return null;
    const nowIso = new Date().toISOString();
    for (const turn of room.turnQueue) {
      if (turn.status === 'running') {
        turn.status = 'interrupted';
        turn.updatedAt = nowIso;
      }
    }
    for (const msg of room.messages) {
      if (msg.status === 'streaming') {
        msg.status = 'interrupted';
        if (!msg.content.trim()) {
          msg.content = '[Turn interrupted by human conductor]';
        }
      }
    }
    room.runState = 'interrupted';
    room.pendingRelay = null;
    room.updatedAt = nowIso;
    appendAuditEvent(store, {
      roomId: room.id,
      protocol: 'ACP',
      method: 'session/cancel',
      actor: 'Human Conductor',
      summary: 'Interrupted active room execution',
      payload: { jsonrpc: '2.0', method: 'session/cancel', params: { roomId } },
    });
    return structuredClone(room);
  });

  if (interruptedRoom) {
    emitEvent({ type: 'run.done', roomId, runState: 'interrupted' });
  }
  return interruptedRoom;
}
