import type {
  AgentInstance,
  ApprovalRequest,
  Artifact,
  CollaborationMode,
  PlayerProfile,
  ProviderAdapterConfig,
  QueuedTurn,
  QuorumStoreState,
  ReasoningLevel,
  Room,
  UsageReport,
  WorkflowDefinition,
  WorkspaceFileDetail,
  WorkspaceFileEntry,
} from '../shared/types';

export interface HydratedState extends QuorumStoreState {
  workspaceRoot: string;
  workspaceFiles: WorkspaceFileEntry[];
}

export interface DaemonInfo {
  version: string;
  pid: number;
  host: string;
  port: number;
  localOnly: boolean;
  socketPath: string | null;
  manifestPaths: string[];
  authRequired: boolean;
  originGuardEnabled: boolean;
  startedAt: string;
}

// Held strictly in JS memory — never persisted to localStorage or sessionStorage
let memorySessionToken: string | null = null;
let pendingTokenPromise: Promise<string> | null = null;

const pathSegment = (value: string) => encodeURIComponent(value);

async function ensureSessionToken(forceRefresh = false): Promise<string> {
  if (memorySessionToken && !forceRefresh) return memorySessionToken;
  if (pendingTokenPromise) return pendingTokenPromise;

  if (forceRefresh) memorySessionToken = null;

  pendingTokenPromise = (async () => {
    const res = await fetch('/api/v1/session', {
      method: 'GET',
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
    if (!res.ok || !data.token) {
      throw new Error(data.error || `Unable to establish local session (${res.status})`);
    }
    memorySessionToken = data.token;
    return data.token;
  })().finally(() => {
    pendingTokenPromise = null;
  });

  return pendingTokenPromise;
}

async function requestJson<T>(url: string, init?: RequestInit, allowRetry = true): Promise<T> {
  const token = await ensureSessionToken();
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });

  if (res.status === 401 && allowRetry) {
    if (memorySessionToken === token) {
      memorySessionToken = null;
    }
    await ensureSessionToken();
    return requestJson<T>(url, init, false);
  }

  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  getState: () => requestJson<HydratedState>('/api/v1/state'),
  getDaemonInfo: () => requestJson<{ daemon: DaemonInfo }>('/api/v1/daemon/info'),
  createSseTicket: (roomId: string) =>
    requestJson<{ ticket: string; expiresInMs: number }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/events/ticket`,
      { method: 'POST' }
    ),
  resetDemo: () => requestJson<HydratedState>('/api/v1/reset', { method: 'POST' }),

  createPlayer: (payload: {
    name: string;
    role: string;
    seniority?: string;
    tags?: string[];
    description: string;
    adapterId: string;
    model: string;
    reasoningLevel?: ReasoningLevel;
    permissions?: AgentInstance['permissions'];
    isSupervisor?: boolean;
  }) =>
    requestJson<{ player: PlayerProfile }>('/api/v1/players', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updatePlayer: (
    playerId: string,
    patch: Partial<
      Pick<
        PlayerProfile,
        | 'name'
        | 'role'
        | 'seniority'
        | 'tags'
        | 'description'
        | 'adapterId'
        | 'model'
        | 'reasoningLevel'
        | 'permissions'
        | 'isSupervisor'
      >
    > & { syncToRooms?: boolean }
  ) =>
    requestJson<{ player: PlayerProfile }>(`/api/v1/players/${pathSegment(playerId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deletePlayer: (playerId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/players/${pathSegment(playerId)}`, { method: 'DELETE' }),

  createRoom: (payload: {
    title: string;
    description?: string;
    mode: CollaborationMode;
    sharedContext?: string;
    attachedWorkspaceFiles?: string[];
    customWorkflowId?: string;
    agents: Partial<AgentInstance>[];
  }) => requestJson<{ room: Room }>('/api/v1/rooms', { method: 'POST', body: JSON.stringify(payload) }),

  updateRoom: (
    roomId: string,
    patch: Partial<
      Pick<
        Room,
        | 'title'
        | 'description'
        | 'mode'
        | 'customWorkflowId'
        | 'sharedContext'
        | 'attachedWorkspaceFiles'
        | 'agents'
        | 'turnQueue'
      >
    >
  ) => requestJson<{ room: Room }>(`/api/v1/rooms/${pathSegment(roomId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  deleteRoom: (roomId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/rooms/${pathSegment(roomId)}`, { method: 'DELETE' }),

  sendHumanMessage: (
    roomId: string,
    payload: {
      content: string;
      mentionedAgentIds?: string[];
      autoRun?: boolean;
      stepOnly?: boolean;
    }
  ) =>
    requestJson<{ room: Room; plannedTurns: QueuedTurn[] }>(`/api/v1/rooms/${pathSegment(roomId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  promptAgent: (
    roomId: string,
    payload: { agentId: string; directive?: string; handoffFromMessageId?: string }
  ) =>
    requestJson<{ room: Room }>(`/api/v1/rooms/${pathSegment(roomId)}/conduct/prompt-agent`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  conductQueue: (roomId: string, action: 'step' | 'run' | 'clear') =>
    requestJson<{ room: Room }>(`/api/v1/rooms/${pathSegment(roomId)}/conduct/queue`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  submitRelay: (roomId: string, payload: { content: string; continueQueue?: boolean }) =>
    requestJson<{ room: Room }>(`/api/v1/rooms/${pathSegment(roomId)}/conduct/relay`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  interruptRoom: (roomId: string) =>
    requestJson<{ room: Room }>(`/api/v1/rooms/${pathSegment(roomId)}/interrupt`, { method: 'POST' }),

  resolveApproval: (
    approvalId: string,
    payload: {
      decision: 'approved' | 'rejected' | 'revision_requested';
      decisionNote?: string;
      resumeQueue?: boolean;
    }
  ) =>
    requestJson<{ approval: ApprovalRequest; room?: Room; workspaceFiles: WorkspaceFileEntry[] }>(
      `/api/v1/approvals/${pathSegment(approvalId)}/resolve`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),

  proposeArtifactToWorkspace: (artifactId: string, targetPath?: string) =>
    requestJson<{ approval: ApprovalRequest }>(`/api/v1/artifacts/${pathSegment(artifactId)}/propose-workspace`, {
      method: 'POST',
      body: JSON.stringify({ targetPath }),
    }),

  createArtifact: (payload: Omit<Artifact, 'id' | 'createdAt' | 'version'>) =>
    requestJson<{ artifact: Artifact }>('/api/v1/artifacts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createWorkflow: (payload: Omit<WorkflowDefinition, 'id' | 'createdAt'>) =>
    requestJson<{ workflow: WorkflowDefinition }>('/api/v1/workflows', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateWorkflow: (workflowId: string, patch: Partial<WorkflowDefinition>) =>
    requestJson<{ workflow: WorkflowDefinition }>(`/api/v1/workflows/${pathSegment(workflowId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteWorkflow: (workflowId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/workflows/${pathSegment(workflowId)}`, { method: 'DELETE' }),

  updateAdapter: (
    adapterId: string,
    patch: Partial<Pick<ProviderAdapterConfig, 'defaultModel' | 'cliCommand' | 'isEnabled' | 'availableModels'>>
  ) =>
    requestJson<{ adapter: ProviderAdapterConfig }>(`/api/v1/adapters/${pathSegment(adapterId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  checkAdapterHealth: (adapterId: string) =>
    requestJson<{ adapter: ProviderAdapterConfig }>(`/api/v1/adapters/${pathSegment(adapterId)}/health`, {
      method: 'POST',
    }),

  connectAdapter: (
    adapterId: string,
    payload: { mode: 'native_runtime' | 'relay_session' | 'server_env'; accountLabel?: string }
  ) =>
    requestJson<{
      adapter: ProviderAdapterConfig;
      binaryCheck?: { binaryName: string; detected: boolean; resolvedPath?: string };
      authStatus?: { checked: boolean; authenticated: boolean; detail?: string };
    }>(`/api/v1/adapters/${pathSegment(adapterId)}/connect`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  launchAdapterLogin: (adapterId: string) =>
    requestJson<{ launched: boolean; resolvedPath: string; command: string }>(
      `/api/v1/adapters/${pathSegment(adapterId)}/login`,
      { method: 'POST' }
    ),

  refreshAdapterModels: (adapterId: string) =>
    requestJson<{ adapter: ProviderAdapterConfig }>(
      `/api/v1/adapters/${pathSegment(adapterId)}/models/refresh`,
      { method: 'POST' }
    ),

  getUsageReport: (roomId?: string, forceRefresh = false) => {
    const params = new URLSearchParams();
    if (roomId) params.set('roomId', roomId);
    if (forceRefresh) params.set('refresh', '1');
    const qs = params.toString();
    return requestJson<UsageReport>(qs ? `/api/v1/usage?${qs}` : '/api/v1/usage');
  },

  disconnectAdapter: (adapterId: string) =>
    requestJson<{ adapter: ProviderAdapterConfig }>(`/api/v1/adapters/${pathSegment(adapterId)}/disconnect`, {
      method: 'POST',
    }),

  getSecretsStatus: () =>
    requestJson<{ secrets: Record<string, boolean> }>('/api/v1/secrets'),

  saveSecret: (key: string, value: string) =>
    requestJson<{ secrets: Record<string, boolean>; adapters: ProviderAdapterConfig[] }>(
      '/api/v1/secrets',
      {
        method: 'PUT',
        body: JSON.stringify({ key, value }),
      }
    ),

  addCustomRole: (role: string) =>
    requestJson<{ customRoles: string[] }>('/api/v1/roles', {
      method: 'POST',
      body: JSON.stringify({ role }),
    }),

  getWorkspaceFile: (filePath: string) =>
    requestJson<{ file: WorkspaceFileDetail }>(
      `/api/v1/workspace/file?path=${encodeURIComponent(filePath)}`
    ),

  saveWorkspaceFile: (filePath: string, content: string) =>
    requestJson<{ file: WorkspaceFileDetail; files: WorkspaceFileEntry[] }>('/api/v1/workspace/file', {
      method: 'PUT',
      body: JSON.stringify({ path: filePath, content }),
    }),

  deleteWorkspaceFile: (filePath: string) =>
    requestJson<{ ok: boolean; files: WorkspaceFileEntry[] }>(
      `/api/v1/workspace/file?path=${encodeURIComponent(filePath)}`,
      { method: 'DELETE' }
    ),

  getA2ACards: (roomId: string) =>
    requestJson<{ roomId: string; roomTitle: string; agentCards: Record<string, unknown>[] }>(
      `/api/v1/rooms/${pathSegment(roomId)}/a2a-cards`
    ),
};
