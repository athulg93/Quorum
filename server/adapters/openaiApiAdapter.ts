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

const OPENAI_CHAT_URL = 'https://api.openai.com/v1/chat/completions';

function getOpenAIApiKey(): string {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) {
    throw new Error(
      'OPENAI_API_KEY is not configured in the server environment. Configure it via Vendors & Runtimes → Connect API (or .env), or switch this seat to OpenAI Codex (Local Runtime) / Manual Relay.'
    );
  }
  return key;
}

export const openaiApiAdapter: ProviderAdapter = {
  runtimeType: 'openai_api',

  async initialize(): Promise<void> {
    // Stateless per-request HTTP client using server environment secret
  },

  async startSession(agent: AgentInstance, room: Room): Promise<string> {
    return agent.sessionId || `openai_${room.id}_${agent.id}`;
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
    const apiKey = getOpenAIApiKey();
    const model = input.agent.model || input.config.defaultModel || 'gpt-4.1-mini';

    const level = input.agent.reasoningLevel;
    const isReasoningModel = /^(o[134]|gpt-5|gpt-6)/i.test(model);
    const reasoningEffort =
      isReasoningModel && level && level !== 'auto'
        ? level === 'minimal'
          ? 'low'
          : level === 'xhigh' || level === 'max'
            ? 'high'
            : level
        : undefined;

    callbacks.onStatus?.(
      `Streaming via OpenAI API (${model}${reasoningEffort ? ` · ${reasoningEffort}` : ''})`
    );

    const res = await fetch(OPENAI_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      redirect: 'error',
      signal,
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [
          { role: 'system', content: buildSystemPrompt(input) },
          { role: 'user', content: buildTurnPrompt(input) },
        ],
      }),
    });

    recordHttpRateLimitHeaders(input.config.id, res.headers, 'openai');

    if (!res.ok || !res.body) {
      const errBody = await res.text().catch(() => '');
      let message = `OpenAI API returned HTTP ${res.status}`;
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
        if (!payload || payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          const delta = parsed.choices?.[0]?.delta?.content ?? '';
          if (delta) {
            fullText += delta;
            callbacks.onDelta(delta);
          }
          if (parsed.usage) {
            inputTokens = parsed.usage.prompt_tokens;
            outputTokens = parsed.usage.completion_tokens;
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
    const hasKey = Boolean(process.env.OPENAI_API_KEY?.trim());
    if (!hasKey) {
      return {
        status: 'unconfigured',
        detail: 'Configure OPENAI_API_KEY via Connect API (saves to local .env) to enable direct OpenAI API streaming.',
      };
    }
    const discovered = await discoverModelsForAdapter(config);
    return {
      status: 'ready',
      detail: `OpenAI API configured (${discovered.models.length} models available).`,
      models: discovered.models,
    };
  },

  async terminateSession(): Promise<void> {
    // HTTP stream closes on completion or abort
  },
};
