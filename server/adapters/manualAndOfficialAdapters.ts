import type {
  AdapterCapabilities,
  AdapterRuntimeType,
  AgentInstance,
  ProviderAdapterConfig,
  Room,
} from '../../src/shared/types.ts';
import { buildPortableRelayPacket } from './promptBuilder.ts';
import type {
  AdapterHealthResult,
  AdapterStreamCallbacks,
  AdapterTaskInput,
  AdapterTaskResult,
  ProviderAdapter,
} from './types.ts';

function createRelayCapableAdapter(
  runtimeType: AdapterRuntimeType,
  relayExplanation: (config: ProviderAdapterConfig) => string
): ProviderAdapter {
  return {
    runtimeType,

    async initialize(): Promise<void> {
      // Ready immediately
    },

    async startSession(agent: AgentInstance, room: Room): Promise<string> {
      return agent.sessionId || `${runtimeType}_${room.id}_${agent.id}`;
    },

    async resumeSession(): Promise<boolean> {
      return true;
    },

    async submitTask(
      input: AdapterTaskInput,
      callbacks: AdapterStreamCallbacks
    ): Promise<AdapterTaskResult> {
      callbacks.onStatus?.(`Prepared neutral context packet for ${input.agent.name}`);
      return {
        kind: 'manual_relay_required',
        assembledPrompt: buildPortableRelayPacket(input),
        relayReason: relayExplanation(input.config),
      };
    },

    getCapabilities(config: ProviderAdapterConfig): AdapterCapabilities {
      return config.capabilities;
    },

    async healthCheck(config: ProviderAdapterConfig): Promise<AdapterHealthResult> {
      if (runtimeType === 'manual_relay') {
        return {
          status: 'ready',
          detail: 'Neutral Manual Relay is active and requires zero external credentials.',
        };
      }
      return {
        status: 'relay_ready',
        detail: `Compliant ${config.protocol} adapter specification active. Copy assembled turn context into your local ${config.officialRuntime} session and relay responses cleanly.`,
      };
    },

    async terminateSession(): Promise<void> {
      // Nothing to tear down
    },
  };
}

export const manualRelayAdapter = createRelayCapableAdapter(
  'manual_relay',
  () =>
    'Neutral Manual Conductor turn: copy the assembled context prompt to any AI tool (ChatGPT, Claude, Gemini, Codex, Ollama) or write a response directly, then submit it into the room.'
);

export const codexAcpAdapter = createRelayCapableAdapter(
  'codex_acp',
  (cfg) =>
    `Official OpenAI Codex adapter (${cfg.cliCommand ?? 'codex --json'}) is operating in compliant Manual Relay mode inside this container. Run this context in your local Codex CLI/IDE session and paste the output below.`
);

export const antigravitySdkAdapter = createRelayCapableAdapter(
  'antigravity_sdk',
  (cfg) =>
    `Official Google Antigravity adapter (${cfg.cliCommand ?? 'agy acp --stdio'}) is operating in compliant Manual Relay mode inside this container. Run this context in your local Antigravity runtime and paste the output below.`
);

export const claudeCodeAdapter = createRelayCapableAdapter(
  'claude_code_headless',
  (cfg) =>
    `Official Anthropic Claude Code adapter (${cfg.cliCommand ?? 'claude -p --output-format stream-json'}) is operating in compliant Manual Relay mode inside this container. Run this context in your local Claude Code session and paste the output below.`
);
