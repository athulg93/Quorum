import type {
  AdapterCapabilities,
  AgentInstance,
  ProviderAdapterConfig,
  Room,
} from '../../src/shared/types.ts';
import {
  buildPortableRelayPacket,
  buildSystemPrompt,
  buildTurnPrompt,
} from './promptBuilder.ts';
import type {
  AdapterHealthResult,
  AdapterStreamCallbacks,
  AdapterTaskInput,
  AdapterTaskResult,
  ProviderAdapter,
} from './types.ts';

/**
 * Only reads OLLAMA_BASE_URL from the trusted local server environment
 * (never fetches arbitrary user-supplied URLs from browser requests).
 */
function getTrustedOllamaBaseUrl(): string | null {
  const envUrl = process.env.OLLAMA_BASE_URL?.trim();
  if (!envUrl) return null;
  try {
    const parsed = new URL(envUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export const ollamaAdapter: ProviderAdapter = {
  runtimeType: 'ollama_http',

  async initialize(): Promise<void> {
    // Configured via server OLLAMA_BASE_URL when running locally
  },

  async startSession(agent: AgentInstance, room: Room): Promise<string> {
    return agent.sessionId || `ollama_${room.id}_${agent.id}`;
  },

  async resumeSession(): Promise<boolean> {
    return true;
  },

  async submitTask(
    input: AdapterTaskInput,
    callbacks: AdapterStreamCallbacks,
    signal: AbortSignal
  ): Promise<AdapterTaskResult> {
    const baseUrl = getTrustedOllamaBaseUrl();
    if (!baseUrl) {
      return {
        kind: 'manual_relay_required',
        assembledPrompt: buildPortableRelayPacket(input),
        relayReason:
          'Local OLLAMA_BASE_URL is not configured in this server environment. Copy the context packet below into your local Ollama CLI (`ollama run ' +
          (input.agent.model || input.config.defaultModel) +
          '`) and submit the response, or configure OLLAMA_BASE_URL in your local .env.',
      };
    }

    const startTime = Date.now();
    const model = input.agent.model || input.config.defaultModel || 'llama3.2';
    callbacks.onStatus?.(`Streaming via Ollama (${model})`);

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal,
      body: JSON.stringify({
        model,
        stream: true,
        messages: [
          { role: 'system', content: buildSystemPrompt(input) },
          { role: 'user', content: buildTurnPrompt(input) },
        ],
      }),
    });

    if (!res.ok || !res.body) {
      throw new Error(`Ollama server returned HTTP ${res.status}. Verify that model "${model}" is pulled locally.`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            message?: { content?: string };
            prompt_eval_count?: number;
            eval_count?: number;
          };
          const delta = parsed.message?.content ?? '';
          if (delta) {
            fullText += delta;
            callbacks.onDelta(delta);
          }
          if (typeof parsed.prompt_eval_count === 'number') {
            inputTokens = parsed.prompt_eval_count;
          }
          if (typeof parsed.eval_count === 'number') {
            outputTokens = parsed.eval_count;
          }
        } catch {
          // Ignore partial NDJSON fragments
        }
      }
    }

    return {
      kind: 'completed',
      content: fullText.trim(),
      usage: {
        inputTokens,
        outputTokens,
        durationMs: Date.now() - startTime,
      },
    };
  },

  getCapabilities(config: ProviderAdapterConfig): AdapterCapabilities {
    return config.capabilities;
  },

  async healthCheck(): Promise<AdapterHealthResult> {
    const baseUrl = getTrustedOllamaBaseUrl();
    if (!baseUrl) {
      return {
        status: 'relay_ready',
        detail:
          'Set OLLAMA_BASE_URL (e.g., http://127.0.0.1:11434) in your local .env for direct streaming; Manual Relay handoff is ready now.',
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${baseUrl}/api/tags`, {
        redirect: 'error',
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          status: 'unreachable',
          detail: `Ollama responded with HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as { models?: Array<{ name: string }> };
      const models = (data.models ?? []).map((m) => m.name);
      return {
        status: 'ready',
        detail: `Connected to local Ollama (${models.length} local model${models.length === 1 ? '' : 's'} detected).`,
        models: models.length > 0 ? models : undefined,
      };
    } catch {
      return {
        status: 'unreachable',
        detail: 'Could not reach local Ollama daemon. Ensure `ollama serve` is running locally.',
      };
    } finally {
      clearTimeout(timeout);
    }
  },

  async terminateSession(): Promise<void> {
    // HTTP streaming session closes on stream completion or abort
  },
};
