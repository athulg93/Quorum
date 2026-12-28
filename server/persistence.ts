import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AdapterRuntimeType,
  ApprovalRequest,
  Artifact,
  AuditEvent,
  PlayerProfile,
  ProviderAdapterConfig,
  QuorumStoreState,
  Room,
  WorkflowDefinition,
} from '../src/shared/types.ts';
import { ensureWorkspaceReady, readWorkspaceFileIfExists } from './workspace.ts';
import { readCodexLocalCatalog } from './adapters/modelCatalog.ts';
import {
  getApprovalTxFilePath,
  getBackupStoreFilePath,
  getQuorumDataDir,
  getStoreFilePath,
} from './dataPaths.ts';

function getDataDir(): string {
  return getQuorumDataDir();
}

function getStorePath(): string {
  return getStoreFilePath();
}

function getBackupStorePath(): string {
  return getBackupStoreFilePath();
}

function getApprovalTxPath(): string {
  return getApprovalTxFilePath();
}

export interface ApprovalTransactionRecord {
  approvalId: string;
  roomId: string;
  targetPath: string;
  proposedContent: string;
  previousContent?: string;
  decision: 'approved';
  decisionNote?: string;
  resolvedAt: string;
}

export function writeApprovalTransaction(tx: ApprovalTransactionRecord): void {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const txPath = getApprovalTxPath();
  const txTemp = `${txPath}.tmp`;
  fs.writeFileSync(txTemp, JSON.stringify(tx, null, 2), 'utf-8');
  fs.renameSync(txTemp, txPath);
}

export function clearApprovalTransaction(): void {
  try {
    fs.rmSync(getApprovalTxPath(), { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

export function createDefaultAdapters(): ProviderAdapterConfig[] {
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
  const hasOpenAIKey = Boolean(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim().length > 0);
  const hasAnthropicKey = Boolean(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim().length > 0);
  return [
    {
      id: 'adapter_manual_relay',
      name: 'Manual Relay (Neutral)',
      provider: 'Human / Any External Tool',
      runtimeType: 'manual_relay',
      officialRuntime: 'Neutral Human Conductor Bridge',
      protocol: 'Manual',
      description:
        'Provider-free neutral adapter. Assembles structured room context so you can copy it to any external AI runtime or enter a response directly—zero vendor lock-in.',
      defaultModel: 'human-relay',
      availableModels: ['human-relay', 'external-paste'],
      supportedLevels: ['auto'],
      defaultLevel: 'auto',
      authMode: 'none',
      status: 'ready',
      statusDetail: 'Always available offline with zero external account required',
      capabilities: {
        streaming: false,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: false,
        localExecution: true,
        byoSubscription: true,
      },
      complianceNotes: '100% local and user-directed. Compatible with any external AI subscription without automation or scraping.',
      isEnabled: true,
    },
    {
      id: 'adapter_ollama',
      name: 'Ollama Local Runtime',
      provider: 'Local Models',
      runtimeType: 'ollama_http',
      officialRuntime: 'Ollama HTTP API',
      protocol: 'HTTP',
      description:
        'Connects to a locally running Ollama daemon via its official /api/chat streaming endpoint for private, offline multi-agent execution.',
      defaultModel: 'llama3.2',
      availableModels: [
        'llama3.2',
        'llama3.3',
        'qwen2.5-coder:14b',
        'qwen2.5-coder:32b',
        'deepseek-r1:14b',
        'deepseek-r1:32b',
        'mistral',
        'gemma3',
      ],
      supportedLevels: ['auto'],
      defaultLevel: 'auto',
      endpointUrl: 'http://127.0.0.1:11434',
      loginCommand: 'ollama serve && ollama pull llama3.2',
      localBinaryName: 'ollama',
      envVarName: 'OLLAMA_BASE_URL',
      officialDocsUrl: 'https://ollama.com',
      authMode: 'none',
      status: 'unconfigured',
      statusDetail: 'Point OLLAMA_BASE_URL to your local Ollama server (default http://127.0.0.1:11434) or connect via Manual Relay',
      capabilities: {
        streaming: true,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: true,
        localExecution: true,
        byoSubscription: true,
      },
      complianceNotes: 'Uses official Ollama local HTTP API. Runs entirely on user hardware with no cloud dependency.',
      isEnabled: true,
    },
    {
      id: 'adapter_codex_acp',
      name: 'OpenAI Codex',
      provider: 'OpenAI',
      runtimeType: 'codex_acp',
      officialRuntime: 'Codex CLI / SDK',
      protocol: 'ACP / JSON-RPC',
      description:
        'Connects to your official OpenAI Codex subscription runtime over ACP JSON-RPC or CLI. Codex manages its own OpenAI sign-in and usage limits natively.',
      defaultModel: 'codex-default',
      availableModels: [
        'codex-default',
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6.1-terra',
        'gpt-6.1-sol',
        'gpt-5-codex',
        'o4-mini-codex',
      ],
      supportedLevels: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'auto',
      cliCommand: 'codex exec --json',
      loginCommand: 'codex login',
      localBinaryName: 'codex',
      officialDocsUrl: 'https://developers.openai.com/codex',
      authMode: 'none',
      status: 'unconfigured',
      statusDetail: 'Sign in with your official OpenAI Codex CLI (`codex login`) or activate a compliant relay session',
      capabilities: {
        streaming: true,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: true,
        localExecution: true,
        byoSubscription: true,
      },
      complianceNotes:
        'Interacts only with the official unmodified Codex runtime. Never scrapes consumer web UIs or extracts OAuth tokens.',
      isEnabled: true,
    },
    {
      id: 'adapter_antigravity_sdk',
      name: 'Google Antigravity',
      provider: 'Google',
      runtimeType: 'antigravity_sdk',
      officialRuntime: 'Antigravity CLI (agy) / SDK',
      protocol: 'ACP / JSON-RPC',
      description:
        'Connects to your official Google Antigravity agent runtime via ACP JSON-RPC or SDK while Antigravity manages Google account sign-in and quotas independently.',
      defaultModel: 'gemini-4-hydrogen-medium',
      availableModels: [
        'gemini-4-hydrogen-high',
        'gemini-4-hydrogen-medium',
        'gemini-4-hydrogen-low',
        'gemini-4-hydrogen-xhigh',
        'antigravity-agent',
        'antigravity-fast',
      ],
      supportedLevels: ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'auto',
      cliCommand: 'agy acp',
      loginCommand: 'agy login',
      localBinaryName: 'agy',
      officialDocsUrl: 'https://antigravity.google',
      authMode: 'none',
      status: 'unconfigured',
      statusDetail: 'Sign in through the official Antigravity CLI (`agy login`) or activate a compliant relay session',
      capabilities: {
        streaming: true,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: true,
        localExecution: true,
        byoSubscription: true,
      },
      complianceNotes:
        'Delegates tasks through official Antigravity runtime interfaces without reusing tokens or bypassing subscription limits.',
      isEnabled: true,
    },
    {
      id: 'adapter_claude_code',
      name: 'Anthropic Claude Code',
      provider: 'Anthropic',
      runtimeType: 'claude_code_headless',
      officialRuntime: 'Claude Code CLI / Agent SDK',
      protocol: 'CLI / JSON',
      description:
        'Connects to Anthropic Claude Code using its official headless JSON stream (`claude -p --output-format stream-json`) or ACP wrapper. Claude Code manages its own Anthropic sign-in.',
      defaultModel: 'sonnet',
      availableModels: [
        'sonnet',
        'opus',
        'haiku',
        'claude-opus-4-20250514',
        'claude-sonnet-4-20250514',
        'claude-haiku-4-5-20251001',
      ],
      supportedLevels: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'auto',
      cliCommand: 'claude -p --output-format stream-json',
      loginCommand: 'claude auth login',
      localBinaryName: 'claude',
      officialDocsUrl: 'https://docs.anthropic.com/en/docs/claude-code',
      authMode: 'none',
      status: 'unconfigured',
      statusDetail: 'Sign in with your official Claude Code CLI (`claude auth login`) or activate a compliant relay session',
      capabilities: {
        streaming: true,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: true,
        localExecution: true,
        byoSubscription: true,
      },
      complianceNotes:
        'Uses official Claude Code headless CLI/Agent SDK only. Each runtime manages its own credentials, sessions, and limits.',
      isEnabled: true,
    },
    {
      id: 'adapter_openai_api',
      name: 'OpenAI API (Direct)',
      provider: 'OpenAI (API)',
      runtimeType: 'openai_api',
      officialRuntime: 'OpenAI Chat Completions API',
      protocol: 'HTTP',
      description:
        'Direct server-side OpenAI API streaming with no local Codex CLI required. Authenticates strictly via the server OPENAI_API_KEY environment secret.',
      defaultModel: 'gpt-4.1-mini',
      availableModels: [
        'gpt-4.1',
        'gpt-4.1-mini',
        'gpt-4.1-nano',
        'o4-mini',
        'o3',
        'gpt-4o',
        'gpt-4o-mini',
      ],
      supportedLevels: ['auto', 'low', 'medium', 'high'],
      defaultLevel: 'auto',
      officialDocsUrl: 'https://platform.openai.com/docs',
      envVarName: 'OPENAI_API_KEY',
      authMode: hasOpenAIKey ? 'server_env' : 'none',
      connectedAccountLabel: hasOpenAIKey ? 'Server OPENAI_API_KEY' : undefined,
      status: hasOpenAIKey ? 'ready' : 'unconfigured',
      statusDetail: hasOpenAIKey
        ? 'Connected via server OPENAI_API_KEY secret and ready to stream'
        : 'Configure OPENAI_API_KEY via Connect API (or local .env)',
      capabilities: {
        streaming: true,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: true,
        localExecution: false,
        byoSubscription: false,
      },
      complianceNotes:
        'Uses official OpenAI REST API strictly from the server. Separate developer API billing; keys never touch the browser.',
      isEnabled: true,
    },
    {
      id: 'adapter_anthropic_api',
      name: 'Anthropic API (Direct)',
      provider: 'Anthropic (API)',
      runtimeType: 'anthropic_api',
      officialRuntime: 'Anthropic Messages API',
      protocol: 'HTTP',
      description:
        'Direct server-side Anthropic Claude API streaming with no local Claude Code CLI required. Authenticates strictly via the server ANTHROPIC_API_KEY environment secret.',
      defaultModel: 'claude-sonnet-4-20250514',
      availableModels: [
        'claude-opus-4-20250514',
        'claude-sonnet-4-20250514',
        'claude-3-7-sonnet-latest',
        'claude-3-5-haiku-latest',
      ],
      supportedLevels: ['auto', 'low', 'medium', 'high'],
      defaultLevel: 'auto',
      officialDocsUrl: 'https://docs.anthropic.com/en/api/messages',
      envVarName: 'ANTHROPIC_API_KEY',
      authMode: hasAnthropicKey ? 'server_env' : 'none',
      connectedAccountLabel: hasAnthropicKey ? 'Server ANTHROPIC_API_KEY' : undefined,
      status: hasAnthropicKey ? 'ready' : 'unconfigured',
      statusDetail: hasAnthropicKey
        ? 'Connected via server ANTHROPIC_API_KEY secret and ready to stream'
        : 'Configure ANTHROPIC_API_KEY via Connect API (or local .env)',
      capabilities: {
        streaming: true,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: true,
        localExecution: false,
        byoSubscription: false,
      },
      complianceNotes:
        'Uses official Anthropic Messages API strictly from the server. Separate developer API billing; keys never touch the browser.',
      isEnabled: true,
    },
    {
      id: 'adapter_gemini_sdk',
      name: 'Gemini API (Direct)',
      provider: 'Google (API)',
      runtimeType: 'gemini_sdk',
      officialRuntime: '@google/genai Server Adapter',
      protocol: 'SDK',
      description:
        'Direct server-side Gemini API adapter powered by the official @google/genai SDK with no local CLI required. Uses server environment credentials—never browser forms.',
      defaultModel: 'gemini-4-hydrogen',
      availableModels: [
        'gemini-4-hydrogen',
        'gemini-3.5-flash-lite',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
        'gemini-2.5-flash-lite',
      ],
      supportedLevels: ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      defaultLevel: 'auto',
      officialDocsUrl: 'https://ai.google.dev/gemini-api/docs',
      envVarName: 'GEMINI_API_KEY',
      authMode: hasGeminiKey ? 'server_env' : 'none',
      connectedAccountLabel: hasGeminiKey ? 'Server GEMINI_API_KEY' : undefined,
      status: hasGeminiKey ? 'ready' : 'unconfigured',
      statusDetail: hasGeminiKey
        ? 'Connected via server GEMINI_API_KEY secret (optional pluggable adapter)'
        : 'Configure GEMINI_API_KEY via Connect API (or local .env)',
      capabilities: {
        streaming: true,
        persistentSessions: true,
        interruptible: true,
        approvalRequests: true,
        usageReporting: true,
        localExecution: false,
        byoSubscription: false,
      },
      complianceNotes:
        'Official @google/genai SDK invoked strictly server-side. Interchangeable with any other ProviderAdapter.',
      isEnabled: true,
    },
  ];
}

function createSeedWorkflows(): WorkflowDefinition[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'wf_product_validation',
      name: 'Startup Idea Validation Roundtable',
      description:
        'Product Manager frames the opportunity, Business Analyst evaluates unit economics, Critical Reviewer challenges core assumptions, followed by a human review checkpoint and synthesis.',
      createdAt: now,
      isBuiltIn: true,
      steps: [
        {
          id: 'step_pv_1',
          label: 'Frame Problem & Wedge',
          targetRole: 'Product Manager',
          executionType: 'sequential',
          directive: 'Define the target user pain point, initial wedge, and measurable success criteria.',
          requireHumanApproval: false,
        },
        {
          id: 'step_pv_2',
          label: 'Market & Unit Economics',
          targetRole: 'Business Analyst',
          executionType: 'sequential',
          directive: 'Evaluate pricing power, willingness to pay, competitive moat, and distribution channels.',
          requireHumanApproval: false,
        },
        {
          id: 'step_pv_3',
          label: 'Adversarial Assumption Audit',
          targetRole: 'Critic',
          executionType: 'sequential',
          directive: 'Challenge the weakest 3 assumptions from prior turns and propose falsifiable validation experiments.',
          requireHumanApproval: true,
          stoppingCondition: 'Human reviews key risks before final synthesis',
        },
        {
          id: 'step_pv_4',
          label: 'Decision Brief Synthesis',
          targetRole: 'Product Manager',
          executionType: 'sequential',
          directive: 'Synthesize agreements, unresolved disagreements, and a 2-week validation checklist as a structured brief.',
          requireHumanApproval: false,
        },
      ],
    },
    {
      id: 'wf_software_delivery',
      name: 'Architecture, Review & Gated Implementation',
      description:
        'Software Architect proposes a design, Security Reviewer audits threats, Human approves the design gate, Developer implements code, and Security Reviewer performs final verification.',
      createdAt: now,
      isBuiltIn: true,
      steps: [
        {
          id: 'step_sd_1',
          label: 'Architecture Proposal',
          targetRole: 'Software Architect',
          executionType: 'sequential',
          directive: 'Draft a clear technical architecture with interfaces, failure modes, and data boundaries.',
          requireHumanApproval: false,
        },
        {
          id: 'step_sd_2',
          label: 'Security & Edge-Case Review',
          targetRole: 'Security Reviewer',
          executionType: 'sequential',
          directive: 'Audit the architecture for race conditions, auth boundaries, and operational risks.',
          requireHumanApproval: true,
          stoppingCondition: 'Human approves architecture before implementation begins',
        },
        {
          id: 'step_sd_3',
          label: 'Scoped Implementation',
          targetRole: 'Developer',
          executionType: 'sequential',
          directive: 'Implement the approved design in clean, well-typed code with unit test cases.',
          requireHumanApproval: true,
          stoppingCondition: 'Human approves code artifact before writing to sandbox workspace',
        },
      ],
    },
    {
      id: 'wf_parallel_audit',
      name: 'Parallel Multi-Lens Review',
      description:
        'Dispatches a single prompt concurrently across every role in the room without cross-contamination, producing independent assessments.',
      createdAt: now,
      isBuiltIn: true,
      steps: [
        {
          id: 'step_pa_1',
          label: 'Independent Parallel Assessment',
          targetRole: 'All Agents',
          executionType: 'parallel',
          directive: 'Provide an independent evaluation strictly from your assigned role and constraints.',
          requireHumanApproval: false,
        },
      ],
    },
  ];
}

export function createSeedPlayers(hasGemini: boolean): PlayerProfile[] {
  const now = new Date().toISOString();
  const liveOrRelay = hasGemini ? 'adapter_gemini_sdk' : 'adapter_manual_relay';
  const liveOrRelayModel = hasGemini ? 'gemini-4-hydrogen' : 'human-relay';
  const fastOrRelayModel = hasGemini ? 'gemini-3.5-flash-lite' : 'human-relay';

  return [
    {
      id: 'player_jordan',
      name: 'Jordan Park',
      role: 'Senior Developer',
      seniority: 'Senior',
      tags: ['backend', 'review'],
      description:
        '10+ years in backend & distributed systems. Reviews work for reliability, edge cases, and clean design before signing off. Mentors junior teammates with concrete, constructive feedback.',
      adapterId: liveOrRelay,
      model: liveOrRelayModel,
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: true,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'player_samira',
      name: 'Samira Lee',
      role: 'Junior Developer',
      seniority: 'Junior',
      tags: ['drafting', 'junior'],
      description:
        'Fast-learning junior developer. Drafts clean first-pass implementations quickly, explains reasoning openly, asks clarifying questions on edge cases, and iterates promptly on senior review.',
      adapterId: liveOrRelay,
      model: fastOrRelayModel,
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: true,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'player_maya',
      name: 'Maya Chen',
      role: 'Product Manager',
      seniority: 'Lead',
      tags: ['strategy', 'positioning'],
      description:
        'Focuses on customer workflow friction, sharp positioning, and measurable adoption signals. Keeps scope tight around highest-impact outcomes.',
      adapterId: liveOrRelay,
      model: liveOrRelayModel,
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: false,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'player_devon',
      name: 'Devon Brooks',
      role: 'Business Analyst',
      seniority: 'Senior',
      tags: ['finance', 'pricing'],
      description:
        'Evaluates willingness to pay, unit economics, pricing tiers, margins, and realistic acquisition channels.',
      adapterId: 'adapter_manual_relay',
      model: 'human-relay',
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: false,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'player_claire',
      name: 'Claire Morales',
      role: 'Marketing Lead',
      seniority: 'Senior',
      tags: ['marketing', 'copy'],
      description:
        'Shapes clear audience messaging, launch campaigns, and positioning narratives grounded in concrete customer proof rather than jargon.',
      adapterId: liveOrRelay,
      model: liveOrRelayModel,
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: false,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'player_soren',
      name: 'Soren Lind',
      role: 'Critic',
      seniority: 'Principal',
      tags: ['critic', 'assumptions'],
      description:
        'Rigorous skeptical reviewer. Exposes unvalidated assumptions, hidden retention risks, and demands falsifiable tests rather than optimistic hand-waving.',
      adapterId: liveOrRelay,
      model: liveOrRelayModel,
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: false,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'player_elena',
      name: 'Elena Vance',
      role: 'Software Architect',
      seniority: 'Principal',
      tags: ['architecture', 'systems'],
      description:
        'Designs failure-tolerant systems with explicit state transitions, clear boundaries, and pragmatic operational trade-offs.',
      adapterId: liveOrRelay,
      model: liveOrRelayModel,
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: true,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'player_marcus',
      name: 'Marcus Cole',
      role: 'Legal & Risk Reviewer',
      seniority: 'Principal',
      tags: ['legal', 'risk'],
      description:
        'Audits compliance boundaries, security/privacy exposure, contractual risks, and operational failure modes before sign-off.',
      adapterId: 'adapter_codex_acp',
      model: 'codex-default',
      permissions: {
        canReadWorkspace: true,
        canProposeEdits: false,
        canRequestCommands: false,
        requiresApproval: true,
      },
      isSupervisor: false,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

function createInitialStore(): QuorumStoreState {
  const now = new Date();
  const t1 = new Date(now.getTime() - 1000 * 60 * 18).toISOString();
  const t2 = new Date(now.getTime() - 1000 * 60 * 14).toISOString();
  const t3 = new Date(now.getTime() - 1000 * 60 * 10).toISOString();
  const t4 = new Date(now.getTime() - 1000 * 60 * 6).toISOString();
  const nowIso = now.toISOString();

  const adapters = createDefaultAdapters();
  const hasGemini = adapters.find((a) => a.id === 'adapter_gemini_sdk')?.status === 'ready';
  const liveOrRelay = hasGemini ? 'adapter_gemini_sdk' : 'adapter_manual_relay';
  const liveOrRelayModel = hasGemini ? 'gemini-4-hydrogen' : 'human-relay';
  const fastOrRelayModel = hasGemini ? 'gemini-3.5-flash-lite' : 'human-relay';
  const players = createSeedPlayers(hasGemini);

  const roomDevPairId = 'room_dev_pair_review';
  const roomProductId = 'room_product_validation';
  const roomArchId = 'room_payment_arch';

  const artifactDecisionId = 'art_validation_brief';
  const artifactIdempotencyId = 'art_idempotency_impl';
  const approvalId = 'apr_payment_gate';

  const rooms: Room[] = [
    {
      id: roomDevPairId,
      title: 'Senior & Junior Dev Pair — Webhook Retry Queue',
      description:
        'Samira (Junior Developer) drafts the implementation and Jordan (Senior Developer) reviews for edge cases and production resilience.',
      mode: 'manual_conductor',
      sharedContext:
        'Design and implement a lightweight TypeScript exponential-backoff retry queue for outbound webhooks with max 5 attempts and dead-letter logging.',
      attachedWorkspaceFiles: ['src/payment/idempotency.ts'],
      runState: 'idle',
      createdAt: t1,
      updatedAt: t3,
      agents: [
        {
          id: 'ag_jordan',
          playerId: 'player_jordan',
          name: 'Jordan Park',
          role: 'Senior Developer',
          seniority: 'Senior',
          customInstructions:
            '10+ years in backend & distributed systems. Reviews pull requests for concurrency safety, clean abstractions, and production reliability before signing off. Mentors junior devs with concrete, constructive code feedback.',
          adapterId: liveOrRelay,
          model: liveOrRelayModel,
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: true,
            canRequestCommands: false,
            requiresApproval: true,
          },
          sessionId: 'sess_jordan_01',
          individualContext: 'Focus on jitter, idempotency, and graceful shutdown.',
          isSupervisor: true,
        },
        {
          id: 'ag_samira',
          playerId: 'player_samira',
          name: 'Samira Lee',
          role: 'Junior Developer',
          seniority: 'Junior',
          customInstructions:
            'Energetic junior full-stack developer. Drafts clean first-pass implementations quickly, explains her reasoning openly, asks clarifying questions when requirements are ambiguous, and iterates promptly on senior code review.',
          adapterId: liveOrRelay,
          model: fastOrRelayModel,
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: true,
            canRequestCommands: false,
            requiresApproval: true,
          },
          sessionId: 'sess_samira_01',
          individualContext: 'Write clear starter code first and welcome senior review notes.',
          isSupervisor: false,
        },
      ],
      turnQueue: [
        {
          id: 'qt_pair_1',
          type: 'agent',
          agentId: 'ag_jordan',
          label: 'Jordan Park (Senior Developer) — Review Samira’s first draft',
          directive:
            'Review Samira’s retry helper for thundering-herd jitter, AbortSignal cleanup, and dead-letter handling. Give actionable senior feedback.',
        },
      ],
      messages: [
        {
          id: 'msg_dp_1',
          roomId: roomDevPairId,
          senderType: 'human',
          senderId: 'human_conductor',
          senderName: 'You (Conductor)',
          roundLabel: 'Task Brief',
          content:
            '@Samira Lee draft a clean TypeScript helper for retrying failed webhook POSTs up to 5 times with exponential backoff. Then we will have @Jordan Park review it before merging.',
          createdAt: t1,
          status: 'complete',
        },
        {
          id: 'msg_dp_2',
          roomId: roomDevPairId,
          senderType: 'agent',
          senderId: 'ag_samira',
          senderName: 'Samira Lee',
          role: 'Junior Developer',
          adapterId: liveOrRelay,
          adapterName: hasGemini ? 'Gemini API (Direct)' : 'Manual Relay (Neutral)',
          model: fastOrRelayModel,
          roundLabel: 'First Draft',
          content: `Here is a first-pass TypeScript implementation using exponential backoff (\`baseMs * 2 ** attempt\`).

\`\`\`typescript
export async function deliverWebhookWithRetry(
  url: string,
  payload: unknown,
  maxAttempts = 5,
  baseDelayMs = 500
): Promise<{ delivered: boolean; attempts: number }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) return { delivered: true, attempts: attempt };
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** (attempt - 1)));
    }
  }
  return { delivered: false, attempts: maxAttempts };
}
\`\`\`

**Quick questions for @Jordan Park:**
- Should we stop retrying immediately on \`400\`/\`401\` client errors instead of retrying all non-2xx responses?
- Should I add randomized jitter so multiple failing webhooks don't retry at the exact same millisecond?`,
          createdAt: t2,
          status: 'complete',
          usage: { inputTokens: 210, outputTokens: 195, durationMs: 920 },
        },
      ],
    },
    {
      id: roomProductId,
      title: 'Startup Validation Roundtable',
      description:
        'Evaluate a local-first developer sync engine across product, business economics, and adversarial critique under neutral human conducting.',
      mode: 'manual_conductor',
      customWorkflowId: 'wf_product_validation',
      sharedContext:
        'Evaluating a local-first CRDT sync CLI + optional zero-knowledge encrypted relay for small engineering teams ($18/seat/month target). Ground feedback in specs/startup-validation-brief.md.',
      attachedWorkspaceFiles: ['specs/startup-validation-brief.md'],
      runState: 'idle',
      createdAt: t1,
      updatedAt: t3,
      agents: [
        {
          id: 'ag_maya',
          name: 'Maya',
          role: 'Product Manager',
          customInstructions:
            'Focus on user workflow friction, sharp wedge positioning, and measurable adoption signals. Be concrete and concise.',
          adapterId: liveOrRelay,
          model: liveOrRelayModel,
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: false,
            canRequestCommands: false,
            requiresApproval: true,
          },
          sessionId: 'sess_maya_01',
          individualContext: 'Prioritize developer ergonomics and time-to-first-value under 5 minutes.',
        },
        {
          id: 'ag_devon',
          name: 'Devon',
          role: 'Business Analyst',
          customInstructions:
            'Analyze willingness to pay, unit economics, open-core monetization tension, and realistic distribution channels.',
          adapterId: 'adapter_manual_relay',
          model: 'human-relay',
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: false,
            canRequestCommands: false,
            requiresApproval: true,
          },
          sessionId: 'sess_devon_01',
          individualContext: 'Benchmark against Git-based tools, Linear, and self-hosted developer utilities.',
        },
        {
          id: 'ag_soren',
          name: 'Soren',
          role: 'Critic',
          customInstructions:
            'Act as a rigorous skeptical reviewer. Expose unvalidated assumptions, hidden retention risks, and distribution traps.',
          adapterId: liveOrRelay,
          model: liveOrRelayModel,
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: false,
            canRequestCommands: false,
            requiresApproval: true,
          },
          sessionId: 'sess_soren_01',
          individualContext: 'Always demand falsifiable experiments rather than optimistic hand-waving.',
        },
      ],
      turnQueue: [
        {
          id: 'qt_seed_1',
          type: 'agent',
          agentId: 'ag_soren',
          label: 'Soren (Critic) — Challenge pricing & Git replacement assumption',
          directive:
            'Challenge Maya’s positioning and stress-test whether teams actually experience enough pain with Git to pay $18/seat.',
        },
        {
          id: 'qt_seed_2',
          type: 'agent',
          agentId: 'ag_devon',
          label: 'Devon (Business Analyst) — Relay commercial model check',
          directive:
            'Using Manual Relay (or switch Devon’s adapter in the right panel), evaluate the open-core conversion funnel and pricing tiers.',
        },
      ],
      messages: [
        {
          id: 'msg_pv_1',
          roomId: roomProductId,
          senderType: 'human',
          senderId: 'human_conductor',
          senderName: 'You (Conductor)',
          roundLabel: 'Opening Brief',
          content:
            'We want to validate the startup brief in `specs/startup-validation-brief.md`. Maya, start by framing the sharpest wedge and what user behavior proves demand before we let Soren challenge the assumptions.',
          createdAt: t1,
          status: 'complete',
          attachedFiles: ['specs/startup-validation-brief.md'],
        },
        {
          id: 'msg_pv_2',
          roomId: roomProductId,
          senderType: 'agent',
          senderId: 'ag_maya',
          senderName: 'Maya',
          role: 'Product Manager',
          adapterId: liveOrRelay,
          adapterName: hasGemini ? 'Gemini SDK Adapter (Optional)' : 'Manual Relay (Neutral)',
          model: liveOrRelayModel,
          roundLabel: 'Conductor Turn 1',
          content: `### Recommended Wedge: Live Working-State Sync (Not a Git Replacement)

Positioning against Git creates unnecessary friction—developers trust Git for immutable history. The real underserved gap is **ephemeral working state**: local agent sessions, scratch specs, environment notes, and work-in-progress decisions across laptops.

**Strongest validation criteria:**
1. **Repeat weekly pulls**: At least 3 teammates syncing non-committed workspace state 4+ times/week.
2. **Zero-config onboarding**: First encrypted peer sync succeeds in under 3 minutes without creating a cloud org.
3. **Clear paid boundary**: Individuals use local CLI free forever; teams pay for encrypted relay availability, SSO, and audit exports.

Next, I recommend handing this to **Soren** to attack the $18/seat willingness-to-pay assumption and the zero-knowledge relay operational burden.`,
          artifactId: artifactDecisionId,
          createdAt: t2,
          status: 'complete',
          usage: { inputTokens: 318, outputTokens: 174, durationMs: 1180 },
        },
      ],
    },
    {
      id: roomArchId,
      title: 'Payment Gateway Architecture & Review',
      description:
        'Design, security-audit, and gate implementation of an idempotent checkout charge service with sandboxed workspace diffs.',
      mode: 'human_in_the_loop',
      customWorkflowId: 'wf_software_delivery',
      sharedContext:
        'Review architecture/payment-gateway-rfc.md and harden src/payment/idempotency.ts against concurrent retry race conditions and stale leases.',
      attachedWorkspaceFiles: ['architecture/payment-gateway-rfc.md', 'src/payment/idempotency.ts'],
      runState: 'awaiting_approval',
      createdAt: t1,
      updatedAt: t4,
      agents: [
        {
          id: 'ag_elena',
          name: 'Elena',
          role: 'Software Architect',
          customInstructions:
            'Design clean, failure-tolerant distributed systems with explicit state transitions and clear invariants.',
          adapterId: liveOrRelay,
          model: liveOrRelayModel,
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: true,
            canRequestCommands: false,
            requiresApproval: true,
          },
          sessionId: 'sess_elena_01',
          individualContext: 'Optimize for transactional clarity and zero double-charges.',
          isSupervisor: true,
        },
        {
          id: 'ag_marcus',
          name: 'Marcus',
          role: 'Security Reviewer',
          customInstructions:
            'Identify concurrency bugs, replay vulnerabilities, timing side channels, and unhandled upstream timeouts.',
          adapterId: 'adapter_codex_acp',
          model: 'codex-default',
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: false,
            canRequestCommands: false,
            requiresApproval: true,
          },
          sessionId: 'sess_marcus_01',
          individualContext: 'Check lease expiry, constant-time hash checks, and idempotency key scoping per tenant.',
        },
        {
          id: 'ag_kenji',
          name: 'Kenji',
          role: 'Developer',
          customInstructions:
            'Write minimal, idiomatic TypeScript implementations that strictly satisfy approved architectural constraints.',
          adapterId: liveOrRelay,
          model: liveOrRelayModel,
          permissions: {
            canReadWorkspace: true,
            canProposeEdits: true,
            canRequestCommands: true,
            requiresApproval: true,
          },
          sessionId: 'sess_kenji_01',
          individualContext: 'Produce clean code blocks ready for approval-gated workspace application.',
        },
      ],
      turnQueue: [
        {
          id: 'qt_arch_next',
          type: 'agent',
          agentId: 'ag_kenji',
          label: 'Kenji (Developer) — Write unit test suite after gate approval',
          directive: 'Generate unit tests covering concurrent in-flight lock contention, lease expiry, and payload mismatch conflicts.',
        },
      ],
      messages: [
        {
          id: 'msg_arch_1',
          roomId: roomArchId,
          senderType: 'human',
          senderId: 'human_conductor',
          senderName: 'You (Conductor)',
          roundLabel: 'Requirement',
          content:
            'Audit `src/payment/idempotency.ts` against `architecture/payment-gateway-rfc.md`. Elena, propose the state-machine upgrade; Marcus, flag any race conditions before we approve writing code.',
          createdAt: t1,
          status: 'complete',
          attachedFiles: ['architecture/payment-gateway-rfc.md', 'src/payment/idempotency.ts'],
        },
        {
          id: 'msg_arch_2',
          roomId: roomArchId,
          senderType: 'agent',
          senderId: 'ag_elena',
          senderName: 'Elena',
          role: 'Software Architect',
          adapterId: liveOrRelay,
          adapterName: hasGemini ? 'Gemini SDK Adapter (Optional)' : 'Manual Relay (Neutral)',
          model: liveOrRelayModel,
          roundLabel: 'Step 1 · Architecture',
          content: `### State-Machine Hardening Proposal

The current \`resolveIdempotencyKey\` helper performs a read-only check and returns \`replay\` even when an existing record is still \`in_flight\`, which breaks concurrent retries.

**Proposed contract changes:**
- Scope every idempotency key by \`tenantId\` to prevent cross-tenant collisions.
- Add explicit \`in_flight\` handling returning \`retry_later\` (HTTP \`409\` or \`425\`) while a valid \`leaseExpiresAt\` lock is active.
- Require reconciliation when \`status === 'in_flight'\` and \`leaseExpiresAt\` has elapsed rather than blindly re-charging.`,
          createdAt: t2,
          status: 'complete',
        },
        {
          id: 'msg_arch_3',
          roomId: roomArchId,
          senderType: 'agent',
          senderId: 'ag_marcus',
          senderName: 'Marcus',
          role: 'Security Reviewer',
          adapterId: 'adapter_codex_acp',
          adapterName: 'OpenAI Codex (ACP / CLI)',
          model: 'codex-default',
          roundLabel: 'Step 2 · Security Review',
          content: `### Security & Concurrency Audit Findings

1. **Tenant isolation (Required):** Composite key \`\${tenantId}:\${key}\` must be enforced before lookup so an attacker cannot probe another merchant's idempotency keys.
2. **Stale lease take-over:** Returning \`reconcile_upstream\` when a lease expires avoids both deadlocks and duplicate charges.
3. **Human Gate Requested:** I've attached a proposed hardened revision for \`src/payment/idempotency.ts\`. Execution is paused pending your approval before writing to the sandboxed workspace.`,
          artifactId: artifactIdempotencyId,
          createdAt: t4,
          status: 'complete',
        },
      ],
    },
  ];

  const proposedIdempotencyCode = `export interface IdempotencyRecord {
  tenantId: string;
  key: string;
  requestHash: string;
  status: 'in_flight' | 'completed' | 'failed';
  leaseExpiresAt?: string;
  responseStatus?: number;
  responseBody?: string;
  createdAt: string;
}

export type IdempotencyDecision =
  | { action: 'proceed'; compositeKey: string }
  | { action: 'replay'; record: IdempotencyRecord }
  | { action: 'conflict'; reason: 'payload_mismatch' | 'in_flight_locked'; record: IdempotencyRecord }
  | { action: 'reconcile_upstream'; record: IdempotencyRecord };

export async function resolveIdempotencyKey(
  tenantId: string,
  key: string,
  requestHash: string,
  lookup: (compositeKey: string) => Promise<IdempotencyRecord | null>,
  now: Date = new Date()
): Promise<IdempotencyDecision> {
  const compositeKey = \`\${tenantId}:\${key}\`;
  const existing = await lookup(compositeKey);
  if (!existing) {
    return { action: 'proceed', compositeKey };
  }
  if (existing.requestHash !== requestHash) {
    return { action: 'conflict', reason: 'payload_mismatch', record: existing };
  }
  if (existing.status === 'in_flight') {
    const expired = existing.leaseExpiresAt
      ? new Date(existing.leaseExpiresAt).getTime() <= now.getTime()
      : false;
    return expired
      ? { action: 'reconcile_upstream', record: existing }
      : { action: 'conflict', reason: 'in_flight_locked', record: existing };
  }
  return { action: 'replay', record: existing };
}
`;

  const artifacts: Artifact[] = [
    {
      id: artifactDecisionId,
      roomId: roomProductId,
      title: 'Local-First Sync Positioning Brief',
      type: 'decision_brief',
      language: 'markdown',
      authorName: 'Maya',
      authorRole: 'Product Manager',
      version: 1,
      targetWorkspacePath: 'specs/positioning-brief.md',
      createdAt: t2,
      content: `# Local-First Sync Positioning Brief

## Core Wedge
Synchronize ephemeral developer working state (agent transcripts, scratch specs, design notes) across machines in under 3 minutes without competing with Git history.

## Open Questions for Review
- Will small engineering teams pay $18/seat/month for encrypted relay + SSO?
- What is the minimum viable open-source CLI experience that drives organic team upgrades?
`,
    },
    {
      id: artifactIdempotencyId,
      roomId: roomArchId,
      title: 'Hardened Tenant-Scoped Idempotency Resolver',
      type: 'code',
      language: 'typescript',
      authorName: 'Marcus',
      authorRole: 'Security Reviewer',
      version: 1,
      targetWorkspacePath: 'src/payment/idempotency.ts',
      createdAt: t4,
      content: proposedIdempotencyCode,
    },
  ];

  const approvals: ApprovalRequest[] = [
    {
      id: approvalId,
      roomId: roomArchId,
      requestingAgentId: 'ag_marcus',
      requestingAgentName: 'Marcus (Security Reviewer)',
      actionType: 'apply_workspace_edit',
      title: 'Apply tenant-scoped idempotency lock to src/payment/idempotency.ts',
      summary:
        'Adds tenant-scoped composite keys, in-flight lock contention detection, and expired-lease upstream reconciliation before Kenji generates unit tests.',
      targetPath: 'src/payment/idempotency.ts',
      proposedContent: proposedIdempotencyCode,
      previousContent: `export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  status: 'in_flight' | 'completed' | 'failed';
  responseStatus?: number;
  responseBody?: string;
  createdAt: string;
}

export async function resolveIdempotencyKey(
  key: string,
  requestHash: string,
  lookup: (key: string) => Promise<IdempotencyRecord | null>
): Promise<{ action: 'proceed' | 'replay' | 'conflict'; record?: IdempotencyRecord }> {
  const existing = await lookup(key);
  if (!existing) {
    return { action: 'proceed' };
  }
  if (existing.requestHash !== requestHash) {
    return { action: 'conflict', record: existing };
  }
  return { action: 'replay', record: existing };
}
`,
      status: 'pending',
      createdAt: t4,
    },
  ];

  const auditEvents: AuditEvent[] = [
    {
      id: 'evt_seed_1',
      roomId: roomArchId,
      timestamp: t2,
      protocol: 'ACP',
      method: 'session/prompt',
      actor: 'Core Orchestrator',
      summary: 'Dispatched Step 1 turn to Elena (Software Architect)',
      payload: {
        jsonrpc: '2.0',
        method: 'session/prompt',
        params: { sessionId: 'sess_elena_01', mode: 'human_in_the_loop', role: 'Software Architect' },
      },
    },
    {
      id: 'evt_seed_2',
      roomId: roomArchId,
      timestamp: t4,
      protocol: 'ACP',
      method: 'session/request_permission',
      actor: 'Marcus (Security Reviewer)',
      summary: 'Paused room run awaiting human approval to modify src/payment/idempotency.ts',
      payload: {
        jsonrpc: '2.0',
        method: 'session/request_permission',
        params: {
          approvalId,
          action: 'workspace.writeFile',
          targetPath: 'src/payment/idempotency.ts',
        },
      },
    },
    {
      id: 'evt_seed_3',
      roomId: roomProductId,
      timestamp: nowIso,
      protocol: 'A2A',
      method: 'agentCard.published',
      actor: 'Quorum Room Registry',
      summary: 'Published neutral Agent Cards for 3 participants in Startup Validation Roundtable',
      payload: {
        roomId: roomProductId,
        participants: ['Maya (Product Manager)', 'Devon (Business Analyst)', 'Soren (Critic)'],
        orchestrationMode: 'manual_conductor',
      },
    },
  ];

  return {
    version: 2,
    players,
    rooms,
    workflows: createSeedWorkflows(),
    artifacts,
    approvals,
    adapters,
    auditEvents,
    customRoles: ['Solutions Architect', 'DevOps Engineer', 'Technical Writer'],
    preferences: {
      defaultMode: 'manual_conductor',
      autoExtractArtifacts: true,
      requireWorkspaceApproval: true,
      showProtocolEnvelopes: true,
    },
  };
}

let cachedStore: QuorumStoreState | null = null;
let cachedStoreDir: string | null = null;

export function resetCachedStore(): void {
  cachedStore = null;
  cachedStoreDir = null;
}

function isValidStoreShape(value: unknown): value is QuorumStoreState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<QuorumStoreState>;
  return (
    Array.isArray(candidate.adapters) &&
    Array.isArray(candidate.rooms) &&
    Array.isArray(candidate.approvals) &&
    Array.isArray(candidate.auditEvents)
  );
}

function hydrateLoadedStore(parsed: QuorumStoreState): {
  state: QuorumStoreState;
  recoveredDirtyRuns: boolean;
  shouldClearApprovalTxAfterSave: boolean;
} {
  // Refresh dynamic environment availability without overwriting user config
  const freshDefaults = createDefaultAdapters();
  const envKeyReady: Record<string, boolean> = {
    gemini_sdk: Boolean(process.env.GEMINI_API_KEY?.trim()),
    openai_api: Boolean(process.env.OPENAI_API_KEY?.trim()),
    anthropic_api: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
  };
  parsed.adapters = parsed.adapters.map((a) => {
    const def = freshDefaults.find((d) => d.id === a.id);
    const codexLocal = a.runtimeType === 'codex_acp' ? readCodexLocalCatalog() : null;
    const mergedModels = Array.from(
      new Set([
        ...(codexLocal?.models ?? []),
        ...(a.availableModels ?? []),
        ...(def?.availableModels ?? []),
      ])
    );
    const merged = {
      ...def,
      ...a,
      availableModels: mergedModels,
      supportedLevels: codexLocal?.supportedLevels ?? a.supportedLevels ?? def?.supportedLevels,
      defaultLevel: a.defaultLevel ?? def?.defaultLevel,
      loginCommand: a.loginCommand ?? def?.loginCommand,
      officialDocsUrl: a.officialDocsUrl ?? def?.officialDocsUrl,
      localBinaryName: a.localBinaryName ?? def?.localBinaryName,
      envVarName: a.envVarName ?? def?.envVarName,
    };
    if (
      merged.runtimeType === 'gemini_sdk' ||
      merged.runtimeType === 'openai_api' ||
      merged.runtimeType === 'anthropic_api'
    ) {
      const isSet = envKeyReady[merged.runtimeType];
      const varName = merged.envVarName ?? 'API_KEY';
      return {
        ...merged,
        name: def?.name ?? merged.name,
        authMode: isSet ? 'server_env' : 'none',
        connectedAccountLabel: isSet ? `Server ${varName}` : undefined,
        status: isSet ? 'ready' : 'unconfigured',
        statusDetail: isSet
          ? `Connected via server ${varName} secret and ready to stream`
          : `Configure ${varName} via Connect API (or local .env)`,
      };
    }
    return merged;
  });

  // Ensure any new default adapter exists
  for (const def of freshDefaults) {
    if (!parsed.adapters.some((a) => a.id === def.id)) {
      parsed.adapters.push(def);
    }
  }

  // Backward-compatible hydration for reusable Players roster (migrate legacy team -> tags)
  const seededPlayers = createSeedPlayers(envKeyReady.gemini_sdk);
  if (!Array.isArray(parsed.players) || parsed.players.length === 0) {
    parsed.players = seededPlayers;
  } else {
    parsed.players = parsed.players.map((rawPlayer) => {
      const legacy = rawPlayer as PlayerProfile & { team?: string };
      const { team: legacyTeam, ...rest } = legacy;
      if (Array.isArray(rest.tags)) return rest;
      const seed = seededPlayers.find((s) => s.id === rest.id);
      if (seed?.tags) return { ...rest, tags: seed.tags };
      return {
        ...rest,
        tags: legacyTeam?.trim() ? [legacyTeam.trim().toLowerCase()] : [],
      };
    });
  }

  // Crash recovery: any room left in 'running' or message in 'streaming' from a prior process is now interrupted
  let recoveredDirtyRuns = false;
  const recoveredAt = new Date().toISOString();
  for (const room of parsed.rooms) {
    let roomModified = false;
    for (const turn of room.turnQueue) {
      if (turn.status === 'running') {
        turn.status = 'interrupted';
        turn.updatedAt = recoveredAt;
        roomModified = true;
      }
    }
    for (const msg of room.messages) {
      if (msg.status === 'streaming') {
        msg.status = 'interrupted';
        if (!msg.content.trim()) {
          msg.content = '[Turn interrupted by server restart]';
        }
        roomModified = true;
      }
    }
    if (room.runState === 'running') {
      room.runState = 'interrupted';
      room.pendingRelay = null;
      roomModified = true;
    }
    if (roomModified) {
      room.updatedAt = recoveredAt;
      recoveredDirtyRuns = true;
      appendAuditEvent(parsed, {
        roomId: room.id,
        protocol: 'QUORUM',
        method: 'orchestrator.crash_recovery',
        actor: 'Core Persistence',
        summary: 'Recovered stale running/streaming state as interrupted on startup',
        payload: { roomId: room.id },
      });
    }
  }

  // Forward-recover any pending approval workspace write transaction interrupted before store save.
  // Never delete approval-tx.json until recovered state is durably persisted via saveStore().
  let shouldClearApprovalTxAfterSave = false;
  const txPath = getApprovalTxPath();
  if (fs.existsSync(txPath)) {
    try {
      const tx = JSON.parse(fs.readFileSync(txPath, 'utf-8')) as ApprovalTransactionRecord;
      const pendingApproval = parsed.approvals.find(
        (a) => a.id === tx.approvalId && a.status === 'pending'
      );
      if (pendingApproval && tx.targetPath) {
        const diskContent = readWorkspaceFileIfExists(tx.targetPath);
        if (diskContent === tx.proposedContent) {
          pendingApproval.status = 'approved';
          pendingApproval.decisionNote = tx.decisionNote;
          pendingApproval.resolvedAt = tx.resolvedAt;
          const room = parsed.rooms.find((r) => r.id === pendingApproval.roomId);
          const stillHasPending = parsed.approvals.some(
            (a) => a.roomId === pendingApproval.roomId && a.status === 'pending'
          );
          if (room) {
            room.turnQueue = room.turnQueue.filter((t) => t.approvalId !== pendingApproval.id);
            room.messages.push({
              id: createId('msg'),
              roomId: room.id,
              senderType: 'system',
              senderId: 'approval_gate',
              senderName: 'Approval Gate',
              roundLabel: 'Approved',
              content: `**Approved (Recovered):** ${pendingApproval.title}`,
              createdAt: tx.resolvedAt,
              status: 'complete',
            });
            if (stillHasPending) {
              room.runState = 'awaiting_approval';
            } else if (room.runState === 'awaiting_approval') {
              room.runState = 'idle';
            }
            room.updatedAt = recoveredAt;
          }
          appendAuditEvent(parsed, {
            roomId: pendingApproval.roomId,
            protocol: 'QUORUM',
            method: 'approval.tx_recovered',
            actor: 'Core Persistence',
            summary: `Completed forward recovery for approved edit to ${tx.targetPath}`,
            payload: { approvalId: pendingApproval.id, targetPath: tx.targetPath },
          });
          recoveredDirtyRuns = true;
          shouldClearApprovalTxAfterSave = true;
        } else if (diskContent === tx.previousContent) {
          // File was never changed or cleanly rolled back; safe to remove obsolete WAL record
          shouldClearApprovalTxAfterSave = true;
        }
      } else {
        // Approval was already resolved in store.json
        shouldClearApprovalTxAfterSave = true;
      }
    } catch {
      // Retain malformed tx file only? If unparseable JSON, leave or ignore without masking save failures
    }
  }

  return { state: parsed, recoveredDirtyRuns, shouldClearApprovalTxAfterSave };
}

function preserveCorruptFile(filePath: string, prefix: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const corruptPath = path.resolve(path.dirname(filePath), `${prefix}.${stamp}.json`);
    fs.copyFileSync(filePath, corruptPath);
    return corruptPath;
  } catch {
    return null;
  }
}

function tryRecoverStoreFromBackup(
  dataDir: string,
  backupPath: string,
  reasonSummary: string,
  corruptBackup: string | null
): QuorumStoreState | null {
  if (!fs.existsSync(backupPath)) return null;

  let hydratedBackup: ReturnType<typeof hydrateLoadedStore>;
  try {
    const bakRaw = fs.readFileSync(backupPath, 'utf-8');
    const bakParsed: unknown = JSON.parse(bakRaw);
    if (!isValidStoreShape(bakParsed)) {
      throw new Error('Backup store JSON missing required top-level arrays.');
    }
    hydratedBackup = hydrateLoadedStore(bakParsed);
  } catch (bakErr) {
    preserveCorruptFile(backupPath, 'store.bak.corrupt');
    console.error(
      `[Quorum] Backup store.bak.json is also unreadable: ${
        bakErr instanceof Error ? bakErr.message : String(bakErr)
      }`
    );
    return null;
  }

  const { state, shouldClearApprovalTxAfterSave } = hydratedBackup;
  appendAuditEvent(state, {
    protocol: 'QUORUM',
    method: 'storage.recovered_from_backup',
    actor: 'Core Persistence',
    summary: reasonSummary,
    payload: { corruptBackup },
  });

  // Restore store.json outside the backup-validation catch block so temporary write errors
  // propagate cleanly without marking store.bak.json corrupt or initializing fresh seed data.
  try {
    saveStore(state);
  } catch (saveErr) {
    cachedStore = null;
    cachedStoreDir = null;
    throw saveErr;
  }

  if (shouldClearApprovalTxAfterSave) {
    clearApprovalTransaction();
  }
  cachedStore = state;
  cachedStoreDir = dataDir;
  return cachedStore;
}

export function loadStore(): QuorumStoreState {
  const dataDir = getDataDir();
  const storePath = getStorePath();
  const backupPath = getBackupStorePath();

  if (cachedStore && cachedStoreDir === dataDir) {
    return cachedStore;
  }

  ensureWorkspaceReady();
  fs.mkdirSync(dataDir, { recursive: true });

  let corruptBackup: string | null = null;
  let primaryFailedReason: string | null = null;

  if (fs.existsSync(storePath)) {
    let hydrated: ReturnType<typeof hydrateLoadedStore> | null = null;
    try {
      const raw = fs.readFileSync(storePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!isValidStoreShape(parsed)) {
        throw new Error('Store JSON missing required top-level arrays.');
      }
      hydrated = hydrateLoadedStore(parsed);
    } catch (err) {
      corruptBackup = preserveCorruptFile(storePath, 'store.corrupt');
      primaryFailedReason = err instanceof Error ? err.message : String(err);
      console.error(
        `[Quorum] Corrupted store detected at ${storePath}: ${primaryFailedReason}.${
          corruptBackup ? ` Preserved at ${corruptBackup}.` : ''
        }`
      );
    }

    if (hydrated) {
      const { state, recoveredDirtyRuns, shouldClearApprovalTxAfterSave } = hydrated;
      if (recoveredDirtyRuns) {
        try {
          saveStore(state);
        } catch (saveErr) {
          // Do not clear approval-tx.json or treat save failure as store corruption
          cachedStore = null;
          cachedStoreDir = null;
          throw saveErr;
        }
      }
      if (shouldClearApprovalTxAfterSave) {
        clearApprovalTransaction();
      }
      cachedStore = state;
      cachedStoreDir = dataDir;
      return cachedStore;
    }
  }

  // Always check store.bak.json whether primary store.json was missing OR corrupted
  const recoverySummary = primaryFailedReason
    ? `Recovered store.bak.json after store.json corruption${
        corruptBackup ? ` (corrupt file saved to ${path.basename(corruptBackup)})` : ''
      }`
    : 'Recovered store.bak.json because primary store.json was missing';

  const recoveredFromBackup = tryRecoverStoreFromBackup(
    dataDir,
    backupPath,
    recoverySummary,
    corruptBackup
  );
  if (recoveredFromBackup) {
    return recoveredFromBackup;
  }

  const fresh = createInitialStore();
  if (primaryFailedReason || corruptBackup) {
    appendAuditEvent(fresh, {
      protocol: 'QUORUM',
      method: 'storage.corrupt_preserved',
      actor: 'Core Persistence',
      summary: `Initialized clean store after unrecoverable corruption; corrupt data preserved at ${
        corruptBackup ? path.basename(corruptBackup) : 'store.corrupt'
      }`,
      payload: { corruptBackup },
    });
  }
  cachedStore = fresh;
  cachedStoreDir = dataDir;
  saveStore(cachedStore);
  return cachedStore;
}

let lastStoreWriteDurationMs = 0;
let storeWriteFailureCount = 0;

export function getPersistenceDiagnostics(): {
  lastWriteDurationMs: number;
  writeFailureCount: number;
} {
  return {
    lastWriteDurationMs: lastStoreWriteDurationMs,
    writeFailureCount: storeWriteFailureCount,
  };
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const tempPath = `${targetPath}.tmp`;
  const fd = fs.openSync(tempPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, targetPath);
}

export function saveStore(state: QuorumStoreState): void {
  const start = Date.now();
  const dataDir = getDataDir();
  const storePath = getStorePath();
  const backupPath = getBackupStorePath();
  fs.mkdirSync(dataDir, { recursive: true });

  // Preserve previous valid store.json into rolling store.bak.json before overwriting
  if (fs.existsSync(storePath)) {
    try {
      const existingRaw = fs.readFileSync(storePath, 'utf-8');
      const existingParsed: unknown = JSON.parse(existingRaw);
      if (isValidStoreShape(existingParsed)) {
        writeFileAtomicSync(backupPath, existingRaw);
      }
    } catch {
      // Never overwrite a good store.bak.json with corrupt store.json bytes
    }
  }

  try {
    writeFileAtomicSync(storePath, JSON.stringify(state, null, 2));
    lastStoreWriteDurationMs = Date.now() - start;
    cachedStore = state;
    cachedStoreDir = dataDir;
  } catch (err) {
    storeWriteFailureCount += 1;
    throw err;
  }
}

/**
 * Authoritative transactional store mutation helper.
 * Retrieves the latest store, applies mutator synchronously against an isolated clone,
 * and persists atomically—preserving the prior consistent state on any error.
 */
export function updateStore<T>(mutator: (store: QuorumStoreState) => T): T {
  const current = loadStore();
  const draft = structuredClone(current);
  const result = mutator(draft);
  saveStore(draft);
  return result;
}

export function appendAuditEvent(
  store: QuorumStoreState,
  event: Omit<AuditEvent, 'id' | 'timestamp'>
): AuditEvent {
  const fullEvent: AuditEvent = {
    id: createId('evt'),
    timestamp: new Date().toISOString(),
    ...event,
  };
  store.auditEvents.unshift(fullEvent);
  if (store.auditEvents.length > 250) {
    store.auditEvents = store.auditEvents.slice(0, 250);
  }
  return fullEvent;
}

export function resetStoreToSeed(): QuorumStoreState {
  const fresh = createInitialStore();
  saveStore(fresh);
  return fresh;
}

export function getAdapterLabelByRuntime(runtimeType: AdapterRuntimeType): string {
  switch (runtimeType) {
    case 'manual_relay':
      return 'Manual Relay';
    case 'ollama_http':
      return 'Ollama Local';
    case 'codex_acp':
      return 'OpenAI Codex';
    case 'antigravity_sdk':
      return 'Google Antigravity';
    case 'claude_code_headless':
      return 'Claude Code';
    case 'openai_api':
      return 'OpenAI API';
    case 'anthropic_api':
      return 'Anthropic API';
    case 'gemini_sdk':
      return 'Gemini API';
  }
}
