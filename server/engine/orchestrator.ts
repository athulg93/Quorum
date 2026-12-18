import type {
  AgentInstance,
  ApprovalRequest,
  Artifact,
  ManualRelayPrompt,
  Message,
  ProviderAdapterConfig,
  QueuedTurn,
  Room,
} from '../../src/shared/types.ts';
import {
  extractArtifactCandidate,
  VERBATIM_MESSAGE_WINDOW,
} from '../adapters/promptBuilder.ts';
import { resolveAdapter } from '../adapters/registry.ts';
import { detectOfficialRuntimeBinary } from '../adapters/runtimeDetect.ts';
import type { WorkspaceContextSnippet } from '../adapters/types.ts';
import { appendAuditEvent, createId, loadStore, saveStore } from '../persistence.ts';
import { tryReadWorkspaceFile, writeWorkspaceFile } from '../workspace.ts';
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

function collectWorkspaceSnippets(room: Room): WorkspaceContextSnippet[] {
  const snippets: WorkspaceContextSnippet[] = [];
  for (const filePath of room.attachedWorkspaceFiles) {
    const content = tryReadWorkspaceFile(filePath);
    if (content !== undefined) {
      snippets.push({ path: filePath, content });
    }
  }
  return snippets;
}

function findAdapterConfig(adapterId: string): ProviderAdapterConfig {
  const store = loadStore();
  return (
    store.adapters.find((a) => a.id === adapterId) ??
    store.adapters.find((a) => a.runtimeType === 'manual_relay') ??
    store.adapters[0]
  );
}

function maybeExtractArtifactAndProposal(
  room: Room,
  agent: AgentInstance,
  message: Message
): { artifact?: Artifact; approval?: ApprovalRequest } {
  const store = loadStore();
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

  emitEvent({ type: 'artifact.created', roomId: room.id, artifact });

  let approval: ApprovalRequest | undefined;
  if (
    candidate.targetWorkspacePath &&
    agent.permissions.canProposeEdits &&
    (agent.permissions.requiresApproval || store.preferences.requireWorkspaceApproval)
  ) {
    const previousContent = tryReadWorkspaceFile(candidate.targetWorkspacePath);
    approval = {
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
    store.approvals.unshift(approval);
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
          approvalId: approval.id,
          action: 'workspace.writeFile',
          targetPath: candidate.targetWorkspacePath,
        },
      },
    });
    emitEvent({ type: 'approval.requested', roomId: room.id, approval });
  }

  return { artifact, approval };
}

async function executeSingleAgentTurn(
  room: Room,
  agent: AgentInstance,
  turn: QueuedTurn,
  signal: AbortSignal
): Promise<'completed' | 'manual_relay_required' | 'interrupted' | 'error'> {
  const store = loadStore();
  const adapterConfig = findAdapterConfig(agent.adapterId);
  const adapter = resolveAdapter(adapterConfig);

  const handoffMsg = turn.handoffFromMessageId
    ? room.messages.find((m) => m.id === turn.handoffFromMessageId)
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
    summary: `Dispatched "${turn.label}" to ${agent.name} via ${adapterConfig.name}`,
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

  const placeholderMsg: Message = {
    id: createId('msg'),
    roomId: room.id,
    senderType: 'agent',
    senderId: agent.id,
    senderName: agent.name,
    role: agent.role,
    adapterId: adapterConfig.id,
    adapterName: adapterConfig.name,
    model: agent.model || adapterConfig.defaultModel,
    roundLabel: turn.label,
    handoffFromMessageId: turn.handoffFromMessageId,
    content: '',
    createdAt: new Date().toISOString(),
    status: 'streaming',
  };

  let pushedPlaceholder = false;
  const ensurePlaceholder = () => {
    if (!pushedPlaceholder) {
      room.messages.push(placeholderMsg);
      pushedPlaceholder = true;
      emitEvent({ type: 'turn.started', roomId: room.id, message: { ...placeholderMsg } });
    }
  };

  try {
    const result = await adapter.submitTask(
      {
        room,
        agent,
        config: adapterConfig,
        directive: turn.directive,
        roundLabel: turn.label,
        handoffContext,
        workspaceSnippets: collectWorkspaceSnippets(room),
      },
      {
        onDelta: (delta) => {
          ensurePlaceholder();
          placeholderMsg.content += delta;
          emitEvent({
            type: 'turn.delta',
            roomId: room.id,
            messageId: placeholderMsg.id,
            delta,
          });
        },
      },
      signal
    );

    if (result.kind === 'manual_relay_required') {
      // Remove empty placeholder if nothing streamed
      if (pushedPlaceholder && !placeholderMsg.content) {
        room.messages = room.messages.filter((m) => m.id !== placeholderMsg.id);
      }
      const relay: ManualRelayPrompt = {
        id: createId('relay'),
        roomId: room.id,
        queuedTurnId: turn.id,
        agentId: agent.id,
        agentName: agent.name,
        role: agent.role,
        adapterId: adapterConfig.id,
        adapterName: adapterConfig.name,
        model: agent.model || adapterConfig.defaultModel,
        directive: turn.directive,
        roundLabel: turn.label,
        assembledPrompt: result.assembledPrompt ?? turn.directive,
        createdAt: new Date().toISOString(),
      };
      room.pendingRelay = relay;
      room.runState = 'awaiting_manual_relay';
      room.updatedAt = new Date().toISOString();

      appendAuditEvent(store, {
        roomId: room.id,
        protocol: 'QUORUM',
        method: 'conductor.awaiting_manual_relay',
        actor: `${agent.name} (${adapterConfig.name})`,
        summary: `Paused turn for neutral manual relay (${agent.name})`,
        payload: {
          relayId: relay.id,
          adapterId: adapterConfig.id,
          reason: result.relayReason,
        },
      });
      saveStore(store);
      emitEvent({
        type: 'relay.required',
        roomId: room.id,
        relay,
        reason: result.relayReason ?? 'Enter or paste the agent response to continue.',
      });
      return 'manual_relay_required';
    }

    ensurePlaceholder();
    placeholderMsg.content = result.content ?? placeholderMsg.content;
    placeholderMsg.status = 'complete';
    placeholderMsg.usage = result.usage;

    maybeExtractArtifactAndProposal(room, agent, placeholderMsg);
    room.updatedAt = new Date().toISOString();
    saveStore(store);

    emitEvent({ type: 'turn.completed', roomId: room.id, message: { ...placeholderMsg } });
    return 'completed';
  } catch (err: unknown) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    if (isAbort || signal.aborted) {
      if (pushedPlaceholder) {
        placeholderMsg.status = 'interrupted';
        if (!placeholderMsg.content) {
          placeholderMsg.content = '[Turn interrupted by human conductor]';
        }
        emitEvent({ type: 'turn.completed', roomId: room.id, message: { ...placeholderMsg } });
      }
      room.runState = 'interrupted';
      room.updatedAt = new Date().toISOString();
      saveStore(store);
      return 'interrupted';
    }

    const errorMessage = err instanceof Error ? err.message : 'Adapter execution failed.';
    ensurePlaceholder();
    placeholderMsg.status = 'error';
    placeholderMsg.content = `Adapter error (${adapterConfig.name}): ${errorMessage}`;
    room.runState = 'idle';
    room.updatedAt = new Date().toISOString();
    appendAuditEvent(store, {
      roomId: room.id,
      protocol: 'QUORUM',
      method: 'adapter.error',
      actor: adapterConfig.name,
      summary: errorMessage,
      payload: { agentId: agent.id, adapterId: adapterConfig.id },
    });
    saveStore(store);
    emitEvent({ type: 'turn.completed', roomId: room.id, message: { ...placeholderMsg } });
    emitEvent({ type: 'run.error', roomId: room.id, error: errorMessage });
    return 'error';
  }
}

async function executeQueuedTurn(
  room: Room,
  turn: QueuedTurn,
  signal: AbortSignal
): Promise<'continue' | 'pause'> {
  const store = loadStore();

  if (turn.type === 'approval_gate') {
    const approval: ApprovalRequest = {
      id: createId('apr'),
      roomId: room.id,
      requestingAgentId: 'core_orchestrator',
      requestingAgentName: 'Core Orchestrator',
      actionType: 'proceed_workflow_step',
      title: turn.label,
      summary: turn.directive,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    store.approvals.unshift(approval);
    room.runState = 'awaiting_approval';
    room.updatedAt = new Date().toISOString();
    appendAuditEvent(store, {
      roomId: room.id,
      protocol: 'ACP',
      method: 'session/request_permission',
      actor: 'Core Orchestrator',
      summary: `Paused queue at approval gate: ${turn.label}`,
      payload: {
        jsonrpc: '2.0',
        method: 'session/request_permission',
        params: { approvalId: approval.id, gate: turn.label },
      },
    });
    saveStore(store);
    emitEvent({ type: 'approval.requested', roomId: room.id, approval });
    return 'pause';
  }

  // Parallel dispatch across multiple agent seats
  if (turn.agentIds && turn.agentIds.length > 0) {
    const selectedAgents = turn.agentIds
      .map((id) => room.agents.find((a) => a.id === id))
      .filter((a): a is AgentInstance => Boolean(a));

    // Separate live streaming adapters from relay-required adapters so parallel runs stay deterministic
    const liveAgents: AgentInstance[] = [];
    const relayAgents: AgentInstance[] = [];
    for (const ag of selectedAgents) {
      const cfg = findAdapterConfig(ag.adapterId);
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

      if (isLiveApi || isLiveOllama || isLiveNativeCli) {
        liveAgents.push(ag);
      } else {
        relayAgents.push(ag);
      }
    }

    if (liveAgents.length > 0) {
      await Promise.all(
        liveAgents.map((ag) =>
          executeSingleAgentTurn(
            room,
            ag,
            { ...turn, label: `${turn.label} · ${ag.name}` },
            signal
          )
        )
      );
    }

    // If any parallel agents require Manual Relay, enqueue them individually at the front of the queue
    if (relayAgents.length > 0 && !signal.aborted) {
      const individualTurns: QueuedTurn[] = relayAgents.map((ag) => ({
        id: createId('qt'),
        type: 'agent',
        agentId: ag.id,
        label: `${turn.label} · ${ag.name}`,
        directive: turn.directive,
      }));
      const first = individualTurns.shift()!;
      room.turnQueue = [...individualTurns, ...room.turnQueue];
      const outcome = await executeSingleAgentTurn(room, relayAgents[0], first, signal);
      if (outcome !== 'completed') {
        return 'pause';
      }
    }

    return signal.aborted ? 'pause' : 'continue';
  }

  const agent = room.agents.find((a) => a.id === turn.agentId);
  if (!agent) return 'continue';

  const outcome = await executeSingleAgentTurn(room, agent, turn, signal);
  if (outcome !== 'completed') {
    return 'pause';
  }

  if (turn.requireApprovalAfter) {
    const gate: QueuedTurn = {
      id: createId('qt'),
      type: 'approval_gate',
      label: `Review ${agent.name}'s Turn`,
      directive: `Approve ${agent.name}'s output before executing the remaining queued turns.`,
    };
    room.turnQueue.unshift(gate);
  }

  // If an approval gate was generated by a workspace edit proposal, pause for human review
  const hasNewPendingApproval = store.approvals.some(
    (a) => a.roomId === room.id && a.status === 'pending'
  );
  if (hasNewPendingApproval && room.mode === 'human_in_the_loop') {
    room.runState = 'awaiting_approval';
    saveStore(store);
    return 'pause';
  }

  return 'continue';
}

export async function runRoomQueue(
  roomId: string,
  options: { singleStep?: boolean } = {}
): Promise<Room> {
  const store = loadStore();
  const room = store.rooms.find((r) => r.id === roomId);
  if (!room) {
    throw new Error('Room not found.');
  }

  if (activeAbortControllers.has(roomId)) {
    activeAbortControllers.get(roomId)?.abort();
    activeAbortControllers.delete(roomId);
  }

  const controller = new AbortController();
  activeAbortControllers.set(roomId, controller);

  room.runState = 'running';
  room.pendingRelay = null;
  room.updatedAt = new Date().toISOString();
  saveStore(store);

  emitEvent({ type: 'run.started', roomId, mode: room.mode });

  try {
    while (room.turnQueue.length > 0) {
      if (controller.signal.aborted) {
        room.runState = 'interrupted';
        break;
      }

      const nextTurn = room.turnQueue.shift()!;
      saveStore(store);

      const status = await executeQueuedTurn(room, nextTurn, controller.signal);
      if (status === 'pause') {
        break;
      }

      if (options.singleStep) {
        break;
      }
    }

    if (room.runState === 'running') {
      room.runState = 'idle';
    }
    room.updatedAt = new Date().toISOString();
    saveStore(store);
    emitEvent({ type: 'run.done', roomId, runState: room.runState });
    return room;
  } finally {
    activeAbortControllers.delete(roomId);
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
  const store = loadStore();
  const room = store.rooms.find((r) => r.id === roomId);
  if (!room) throw new Error('Room not found.');

  const humanMessage: Message = {
    id: createId('msg'),
    roomId: room.id,
    senderType: 'human',
    senderId: 'human_conductor',
    senderName: 'You (Conductor)',
    roundLabel: room.mode === 'manual_conductor' ? 'Shared to Everyone' : undefined,
    content: content.trim(),
    createdAt: new Date().toISOString(),
    status: 'complete',
    attachedFiles: room.attachedWorkspaceFiles.length > 0 ? [...room.attachedWorkspaceFiles] : undefined,
  };

  room.messages.push(humanMessage);
  room.updatedAt = new Date().toISOString();

  const customWorkflow = room.customWorkflowId
    ? store.workflows.find((w) => w.id === room.customWorkflowId) ?? null
    : null;

  const plannedTurns = planTurnsForPrompt(room, content.trim(), {
    mentionedAgentIds: options.mentionedAgentIds,
    customWorkflow,
  });

  if (plannedTurns.length > 0) {
    room.turnQueue.push(...plannedTurns);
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
  saveStore(store);

  if (options.autoRun !== false && plannedTurns.length > 0) {
    // Fire execution asynchronously so HTTP caller can return immediately while SSE streams deltas
    void runRoomQueue(roomId, { singleStep: options.stepOnly });
  }

  return { room, humanMessage, plannedTurns };
}

export async function promptSingleAgentNow(
  roomId: string,
  agentId: string,
  directive?: string,
  handoffFromMessageId?: string
): Promise<Room> {
  const store = loadStore();
  const room = store.rooms.find((r) => r.id === roomId);
  if (!room) throw new Error('Room not found.');

  const agent = room.agents.find((a) => a.id === agentId);
  if (!agent) throw new Error('Agent not found in room.');

  const fallbackDirective =
    directive?.trim() ||
    (handoffFromMessageId
      ? 'Review and respond directly to the handed-off message from your assigned role.'
      : 'Contribute the next turn in this room based on the shared context and recent conversation.');

  const turn: QueuedTurn = {
    id: createId('qt'),
    type: 'agent',
    agentId: agent.id,
    label: handoffFromMessageId
      ? `Handoff → ${agent.name} (${agent.role})`
      : `Conductor Turn · ${agent.name} (${agent.role})`,
    directive: fallbackDirective,
    handoffFromMessageId,
  };

  room.turnQueue.unshift(turn);
  saveStore(store);

  void runRoomQueue(roomId, { singleStep: true });
  return room;
}

export async function submitManualRelay(
  roomId: string,
  content: string,
  options: { continueQueue?: boolean } = {}
): Promise<{ room: Room; message: Message }> {
  const store = loadStore();
  const room = store.rooms.find((r) => r.id === roomId);
  if (!room) throw new Error('Room not found.');
  if (!room.pendingRelay) throw new Error('No pending manual relay turn for this room.');

  const relay = room.pendingRelay;
  const agent = room.agents.find((a) => a.id === relay.agentId);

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
  room.pendingRelay = null;
  room.runState = 'idle';
  room.updatedAt = new Date().toISOString();

  if (agent) {
    maybeExtractArtifactAndProposal(room, agent, message);
  }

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
  saveStore(store);

  emitEvent({ type: 'turn.completed', roomId: room.id, message });
  emitEvent({ type: 'run.done', roomId: room.id, runState: room.runState });

  if (options.continueQueue && room.turnQueue.length > 0) {
    void runRoomQueue(roomId);
  }

  return { room, message };
}

export function resolveApprovalRequest(
  approvalId: string,
  decision: 'approved' | 'rejected' | 'revision_requested',
  decisionNote?: string,
  options: { resumeQueue?: boolean } = {}
): { approval: ApprovalRequest; room?: Room } {
  const store = loadStore();
  const approval = store.approvals.find((a) => a.id === approvalId);
  if (!approval) {
    throw new Error('Approval request not found.');
  }

  approval.status = decision;
  approval.decisionNote = decisionNote?.trim() || undefined;
  approval.resolvedAt = new Date().toISOString();

  const room = store.rooms.find((r) => r.id === approval.roomId);

  if (
    decision === 'approved' &&
    approval.actionType === 'apply_workspace_edit' &&
    approval.targetPath &&
    typeof approval.proposedContent === 'string'
  ) {
    writeWorkspaceFile(approval.targetPath, approval.proposedContent);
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

  if (room) {
    const decisionLabel =
      decision === 'approved'
        ? 'Approved'
        : decision === 'revision_requested'
          ? 'Requested Revision'
          : 'Rejected';

    room.messages.push({
      id: createId('msg'),
      roomId: room.id,
      senderType: 'system',
      senderId: 'approval_gate',
      senderName: 'Approval Gate',
      roundLabel: decisionLabel,
      content: `**${decisionLabel}:** ${approval.title}${
        decisionNote?.trim() ? `\n\nConductor note: ${decisionNote.trim()}` : ''
      }`,
      createdAt: new Date().toISOString(),
      status: 'complete',
    });

    if (room.runState === 'awaiting_approval') {
      room.runState = 'idle';
    }
    room.updatedAt = new Date().toISOString();
  }

  appendAuditEvent(store, {
    roomId: approval.roomId,
    protocol: 'ACP',
    method: 'session/permission_response',
    actor: 'Human Conductor',
    summary: `${decision.toUpperCase()}: ${approval.title}`,
    payload: {
      jsonrpc: '2.0',
      result: { approvalId: approval.id, outcome: decision, note: decisionNote ?? null },
    },
  });

  saveStore(store);

  if (
    room &&
    decision === 'approved' &&
    options.resumeQueue &&
    room.turnQueue.length > 0
  ) {
    void runRoomQueue(room.id);
  }

  return { approval, room };
}

export function interruptRoomRun(roomId: string): Room | null {
  const controller = activeAbortControllers.get(roomId);
  if (controller) {
    controller.abort();
    activeAbortControllers.delete(roomId);
  }
  const store = loadStore();
  const room = store.rooms.find((r) => r.id === roomId);
  if (!room) return null;
  room.runState = 'interrupted';
  room.pendingRelay = null;
  room.updatedAt = new Date().toISOString();
  appendAuditEvent(store, {
    roomId: room.id,
    protocol: 'ACP',
    method: 'session/cancel',
    actor: 'Human Conductor',
    summary: 'Interrupted active room execution',
    payload: { jsonrpc: '2.0', method: 'session/cancel', params: { roomId } },
  });
  saveStore(store);
  emitEvent({ type: 'run.done', roomId, runState: 'interrupted' });
  return room;
}
