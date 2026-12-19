export type CollaborationMode =
  | 'manual_conductor'
  | 'parallel'
  | 'sequential'
  | 'roundtable'
  | 'debate'
  | 'supervisor'
  | 'consensus'
  | 'human_in_the_loop'
  | 'custom';

export const BUILT_IN_ROLES = [
  'Strategist',
  'Researcher',
  'Business Analyst',
  'Financial Analyst',
  'Marketing Lead',
  'Content Editor',
  'Legal Reviewer',
  'Operations Manager',
  'Product Manager',
  'Senior Developer',
  'Junior Developer',
  'Software Architect',
  'Reviewer',
  'Critic',
  'Moderator',
] as const;

export const SENIORITY_LEVELS = [
  'Junior',
  'Mid-Level',
  'Senior',
  'Lead',
  'Principal',
  'Director / Executive',
] as const;

export type AdapterRuntimeType =
  | 'manual_relay'
  | 'ollama_http'
  | 'codex_acp'
  | 'antigravity_sdk'
  | 'claude_code_headless'
  | 'openai_api'
  | 'anthropic_api'
  | 'gemini_sdk';

export type AdapterProtocol =
  | 'Manual'
  | 'HTTP'
  | 'ACP / JSON-RPC'
  | 'CLI / JSON'
  | 'SDK';

export interface AdapterCapabilities {
  streaming: boolean;
  persistentSessions: boolean;
  interruptible: boolean;
  approvalRequests: boolean;
  usageReporting: boolean;
  localExecution: boolean;
  byoSubscription: boolean;
}

export type ReasoningLevel =
  | 'auto'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export const REASONING_LEVEL_OPTIONS: Array<{
  id: ReasoningLevel;
  label: string;
  shortLabel: string;
}> = [
  { id: 'auto', label: 'Auto (Default)', shortLabel: 'Auto' },
  { id: 'minimal', label: 'Light / Minimal', shortLabel: 'Light' },
  { id: 'low', label: 'Low', shortLabel: 'Low' },
  { id: 'medium', label: 'Medium', shortLabel: 'Medium' },
  { id: 'high', label: 'High', shortLabel: 'High' },
  { id: 'xhigh', label: 'Extra High', shortLabel: 'XHigh' },
  { id: 'max', label: 'Max', shortLabel: 'Max' },
];

export interface ProviderAdapterConfig {
  id: string;
  name: string;
  provider: string;
  runtimeType: AdapterRuntimeType;
  officialRuntime: string;
  protocol: AdapterProtocol;
  description: string;
  defaultModel: string;
  availableModels: string[];
  supportedLevels?: ReasoningLevel[];
  defaultLevel?: ReasoningLevel;
  endpointUrl?: string;
  cliCommand?: string;
  loginCommand?: string;
  officialDocsUrl?: string;
  localBinaryName?: string;
  binaryDetected?: boolean;
  envVarName?: string;
  authMode?: 'native_runtime' | 'relay_session' | 'server_env' | 'none';
  connectedAccountLabel?: string;
  connectedAt?: string;
  status: 'ready' | 'relay_ready' | 'unconfigured' | 'unreachable';
  statusDetail: string;
  capabilities: AdapterCapabilities;
  complianceNotes: string;
  isEnabled: boolean;
}

export interface AgentPermissions {
  canReadWorkspace: boolean;
  canProposeEdits: boolean;
  canRequestCommands: boolean;
  requiresApproval: boolean;
}

export interface PlayerProfile {
  id: string;
  name: string;
  role: string;
  seniority?: string;
  tags?: string[];
  description: string;
  adapterId: string;
  model: string;
  reasoningLevel?: ReasoningLevel;
  permissions: AgentPermissions;
  isSupervisor?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AgentInstance {
  id: string;
  playerId?: string;
  name: string;
  role: string;
  seniority?: string;
  tags?: string[];
  customInstructions: string;
  adapterId: string;
  model: string;
  reasoningLevel?: ReasoningLevel;
  permissions: AgentPermissions;
  sessionId: string;
  individualContext: string;
  isSupervisor?: boolean;
}

export type QueuedTurnStatus =
  | 'queued'
  | 'running'
  | 'awaiting_manual_relay'
  | 'awaiting_approval'
  | 'interrupted'
  | 'failed';

export interface QueuedTurn {
  id: string;
  type: 'agent' | 'approval_gate';
  agentId?: string;
  agentIds?: string[];
  label: string;
  directive: string;
  handoffFromMessageId?: string;
  requireApprovalAfter?: boolean;
  status?: QueuedTurnStatus;
  attempts?: number;
  lastError?: string;
  approvalId?: string;
  revisionForApprovalId?: string;
  startedAt?: string;
  updatedAt?: string;
}

export interface MessageUsage {
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
}

export interface Message {
  id: string;
  roomId: string;
  senderType: 'human' | 'agent' | 'system';
  senderId: string;
  senderName: string;
  role?: string;
  adapterId?: string;
  adapterName?: string;
  model?: string;
  roundLabel?: string;
  handoffFromMessageId?: string;
  content: string;
  artifactId?: string;
  createdAt: string;
  status: 'complete' | 'streaming' | 'interrupted' | 'error';
  usage?: MessageUsage;
  attachedFiles?: string[];
}

export type ApprovalActionType =
  | 'apply_workspace_edit'
  | 'approve_architecture'
  | 'proceed_workflow_step'
  | 'execute_tool';

export interface ApprovalRequest {
  id: string;
  roomId: string;
  requestingAgentId: string;
  requestingAgentName: string;
  actionType: ApprovalActionType;
  title: string;
  summary: string;
  targetPath?: string;
  proposedContent?: string;
  previousContent?: string;
  revisedFromApprovalId?: string;
  revisionSubmitted?: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'revision_requested';
  decisionNote?: string;
  createdAt: string;
  resolvedAt?: string;
}

export type ArtifactType =
  | 'architecture_doc'
  | 'code'
  | 'review_report'
  | 'decision_brief'
  | 'test_plan';

export interface Artifact {
  id: string;
  roomId: string;
  title: string;
  type: ArtifactType;
  language: string;
  content: string;
  authorName: string;
  authorRole: string;
  version: number;
  targetWorkspacePath?: string;
  createdAt: string;
}

export interface WorkflowStep {
  id: string;
  label: string;
  targetRole: string;
  executionType: 'sequential' | 'parallel';
  directive: string;
  requireHumanApproval: boolean;
  stoppingCondition?: string;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  steps: WorkflowStep[];
  createdAt: string;
  isBuiltIn?: boolean;
}

export interface AuditEvent {
  id: string;
  roomId?: string;
  timestamp: string;
  protocol: 'QUORUM' | 'ACP' | 'MCP' | 'A2A';
  method: string;
  actor: string;
  summary: string;
  payload: Record<string, unknown>;
}

export interface ManualRelayPrompt {
  id: string;
  roomId: string;
  queuedTurnId?: string;
  revisionForApprovalId?: string;
  requireApprovalAfter?: boolean;
  agentId: string;
  agentName: string;
  role: string;
  adapterId: string;
  adapterName: string;
  model: string;
  directive: string;
  roundLabel?: string;
  assembledPrompt: string;
  createdAt: string;
}

export type RoomRunState =
  | 'idle'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_manual_relay'
  | 'interrupted';

export interface Room {
  id: string;
  title: string;
  description: string;
  mode: CollaborationMode;
  customWorkflowId?: string;
  sharedContext: string;
  attachedWorkspaceFiles: string[];
  agents: AgentInstance[];
  messages: Message[];
  turnQueue: QueuedTurn[];
  pendingRelay?: ManualRelayPrompt | null;
  runState: RoomRunState;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  size: number;
  updatedAt: string;
  language: string;
}

export interface WorkspaceFileDetail extends WorkspaceFileEntry {
  content: string;
}

export interface UserPreferences {
  defaultMode: CollaborationMode;
  autoExtractArtifacts: boolean;
  requireWorkspaceApproval: boolean;
  showProtocolEnvelopes: boolean;
}

export interface QuorumStoreState {
  version: number;
  players: PlayerProfile[];
  rooms: Room[];
  workflows: WorkflowDefinition[];
  artifacts: Artifact[];
  approvals: ApprovalRequest[];
  adapters: ProviderAdapterConfig[];
  auditEvents: AuditEvent[];
  customRoles: string[];
  preferences: UserPreferences;
}

export interface QuotaWindow {
  label: string;
  remainingPercent?: number;
  usedPercent?: number;
  resetsAt?: string;
  detail?: string;
}

export interface AdapterQuotaSnapshot {
  adapterId: string;
  adapterName: string;
  provider: string;
  source: 'live_cli' | 'local_telemetry' | 'http_headers' | 'session_tokens' | 'unavailable';
  planLabel?: string;
  windows: QuotaWindow[];
  sessionInputTokens: number;
  sessionOutputTokens: number;
  sessionTurns: number;
  updatedAt: string;
  note?: string;
}

export interface AgentTokenUsageSummary {
  agentId: string;
  agentName: string;
  role: string;
  adapterId: string;
  adapterName: string;
  model: string;
  reasoningLevel: ReasoningLevel;
  inputTokens: number;
  outputTokens: number;
  turns: number;
}

export interface UsageReport {
  generatedAt: string;
  adapters: AdapterQuotaSnapshot[];
  roomAgents: AgentTokenUsageSummary[];
}

export interface ModeMetadata {
  id: CollaborationMode;
  label: string;
  shortLabel: string;
  description: string;
  orchestrationType: 'Human-directed' | 'Deterministic rule';
}

export const COLLABORATION_MODES: ModeMetadata[] = [
  {
    id: 'manual_conductor',
    label: 'Manual Conductor',
    shortLabel: 'Manual',
    description: 'You explicitly choose who speaks next, queue turns, and hand off context step by step.',
    orchestrationType: 'Human-directed',
  },
  {
    id: 'parallel',
    label: 'Parallel',
    shortLabel: 'Parallel',
    description: 'Dispatch the same prompt to all room agents independently for side-by-side perspectives.',
    orchestrationType: 'Deterministic rule',
  },
  {
    id: 'sequential',
    label: 'Sequential',
    shortLabel: 'Sequential',
    description: 'Agents execute in strict roster order, each building on the previous turn.',
    orchestrationType: 'Deterministic rule',
  },
  {
    id: 'roundtable',
    label: 'Roundtable',
    shortLabel: 'Roundtable',
    description: 'Structured shared discussion where each agent contributes and reacts to peers.',
    orchestrationType: 'Deterministic rule',
  },
  {
    id: 'debate',
    label: 'Debate',
    shortLabel: 'Debate',
    description: 'Propose, challenge assumptions, and rebut across distinct agent roles.',
    orchestrationType: 'Deterministic rule',
  },
  {
    id: 'supervisor',
    label: 'Supervisor',
    shortLabel: 'Supervisor',
    description: 'Designated supervisor seat frames tasks, specialists respond, and supervisor synthesizes.',
    orchestrationType: 'Deterministic rule',
  },
  {
    id: 'consensus',
    label: 'Consensus',
    shortLabel: 'Consensus',
    description: 'Agents state positions, reconcile conflicts, and produce a shared recommendation brief.',
    orchestrationType: 'Deterministic rule',
  },
  {
    id: 'human_in_the_loop',
    label: 'Human-in-the-Loop',
    shortLabel: 'Approval Gate',
    description: 'Pauses with an explicit human approval gate after key agent proposals before continuing.',
    orchestrationType: 'Human-directed',
  },
  {
    id: 'custom',
    label: 'Custom Workflow',
    shortLabel: 'Custom',
    description: 'Runs a user-defined multi-step workflow pipeline with custom role ordering and gates.',
    orchestrationType: 'Deterministic rule',
  },
];
