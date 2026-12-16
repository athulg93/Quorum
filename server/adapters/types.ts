import type {
  AdapterCapabilities,
  AgentInstance,
  MessageUsage,
  ProviderAdapterConfig,
  Room,
} from '../../src/shared/types.ts';

export interface WorkspaceContextSnippet {
  path: string;
  content: string;
}

export interface AdapterTaskInput {
  room: Room;
  agent: AgentInstance;
  config: ProviderAdapterConfig;
  directive: string;
  roundLabel?: string;
  handoffContext?: string;
  workspaceSnippets: WorkspaceContextSnippet[];
}

export interface AdapterStreamCallbacks {
  onDelta: (chunk: string) => void;
  onStatus?: (statusText: string) => void;
}

export interface AdapterTaskResult {
  kind: 'completed' | 'manual_relay_required';
  content?: string;
  assembledPrompt?: string;
  relayReason?: string;
  usage?: MessageUsage;
}

export interface AdapterHealthResult {
  status: ProviderAdapterConfig['status'];
  detail: string;
  models?: string[];
}

/**
 * Provider-independent adapter contract.
 * The Core Orchestration Engine communicates exclusively through this interface
 * and has zero direct coupling to any AI vendor SDK.
 */
export interface ProviderAdapter {
  readonly runtimeType: ProviderAdapterConfig['runtimeType'];
  initialize(config: ProviderAdapterConfig): Promise<void>;
  startSession(agent: AgentInstance, room: Room): Promise<string>;
  resumeSession(sessionId: string): Promise<boolean>;
  submitTask(
    input: AdapterTaskInput,
    callbacks: AdapterStreamCallbacks,
    signal: AbortSignal
  ): Promise<AdapterTaskResult>;
  getCapabilities(config: ProviderAdapterConfig): AdapterCapabilities;
  healthCheck(config: ProviderAdapterConfig): Promise<AdapterHealthResult>;
  terminateSession(sessionId: string): Promise<void>;
}
