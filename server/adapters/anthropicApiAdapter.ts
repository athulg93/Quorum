import type {
  AdapterCapabilities,
  AgentInstance,
  ProviderAdapterConfig,
  Room,
} from '../../src/shared/types.ts';
import { discoverModelsForAdapter } from './modelCatalog.ts';
import { buildSystemPrompt, buildTurnPrompt } from './promptBuilder.ts';
import { recordHttpRateLimitHeaders } from './quotaService.ts';
import type {
  AdapterHealthResult,
  AdapterStreamCallbacks,
  AdapterTaskInput,
  AdapterTaskResult,
  ProviderAdapter,
} from './types.ts';

const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';

function getAnthropicApiKey(): string {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) {
    throw new Error(
      'ANTHROPIC_API_KEY is not configured in the server environment. Configure it via Vendors & Runtimes → Connect API (or .env), or switch this seat to Anthropic Claude Code (Local Runtime) / Manual Relay.'
    );
  }
  return key;
}

export const anthropicApiAdapter: ProviderAdapter = {
  runtimeType: 'anthropic_api',

  async initialize(): Promise<void> {
    // Stateless per-request HTTP client using server environment secret
  },

  async startSession(agent: AgentInstance, room: Room): Promise<string> {
    return agent.sessionId || `anthropic_${room.id}_${agent.id}`;
  },

  async resumeSession(): Promise<boolean> {
    return true;
  },

  async submitTask(
    input: AdapterTaskInput,
    callbacks: AdapterStreamCallbacks,
    signal: AbortSignal
  ): Promise<AdapterTaskResult> {
    const startTime = Date.now();
    const apiKey = getAnthropicApiKey();
    const model = input.agent.model || input.config.defaultModel || 'claude-sonnet-4-20250514';

    const level = input.agent.reasoningLevel;
    const supportsThinking = /claude-(sonnet-4|opus-4|3-7-sonnet)/i.test(model);
    const thinkingBudget =
      supportsThinking && level && level !== 'auto'
        ? level === 'minimal' || level === 'low'
          ? 1024
          : level === 'medium'
            ? 4096
            : 8192
        : undefined;

    callbacks.onStatus?.(
      `Streaming via Anthropic API (${model}${thinkingBudget ? ` · ${level}` : ''})`
    );

    const res = await fetch(ANTHROPIC_MESSAGES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      redirect: 'error',
      signal,
      body: JSON.stringify({
        model,
        max_tokens: thinkingBudget ? thinkingBudget + 2048 : 2048,
        stream: true,
        ...(thinkingBudget
          ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } }
          : {}),
        system: buildSystemPrompt(input),
        messages: [{ role: 'user', content: buildTurnPrompt(input) }],
      }),
    });

    recordHttpRateLimitHeaders(input.config.id, res.headers, 'anthropic');

    if (!res.ok || !res.body) {
      const errBody = await res.text().catch(() => '');
      let message = `Anthropic API returned HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(errBody) as { error?: { message?: string } };
        if (parsed.error?.message) message = parsed.error.message;
      } catch {
        // Keep HTTP status message
      }
      throw new Error(message);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    while (true) {
      if (signal.aborted) {
        const abortErr = new Error('Turn interrupted by human conductor.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        try {
          const parsed = JSON.parse(payload) as {
            type?: string;
            delta?: { type?: string; text?: string };
            message?: { usage?: { input_tokens?: number } };
            usage?: { output_tokens?: number };
          };
          if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta' && parsed.delta.text) {
            fullText += parsed.delta.text;
            callbacks.onDelta(parsed.delta.text);
          } else if (parsed.type === 'message_start' && parsed.message?.usage?.input_tokens) {
            inputTokens = parsed.message.usage.input_tokens;
          } else if (parsed.type === 'message_delta' && parsed.usage?.output_tokens) {
            outputTokens = parsed.usage.output_tokens;
          }
        } catch {
          // Ignore malformed SSE fragment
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

  async healthCheck(config: ProviderAdapterConfig): Promise<AdapterHealthResult> {
    const hasKey = Boolean(process.env.ANTHROPIC_API_KEY?.trim());
    if (!hasKey) {
      return {
        status: 'unconfigured',
        detail: 'Configure ANTHROPIC_API_KEY via Connect API (saves to local .env) to enable direct Anthropic API streaming.',
      };
    }
    const discovered = await discoverModelsForAdapter(config);
    return {
      status: 'ready',
      detail: `Anthropic API configured (${discovered.models.length} models available).`,
      models: discovered.models,
    };
  },

  async terminateSession(): Promise<void> {
    // HTTP stream closes on completion or abort
  },
};
