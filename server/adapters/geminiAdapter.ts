import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  AdapterCapabilities,
  AgentInstance,
  ProviderAdapterConfig,
  ReasoningLevel,
  Room,
} from '../../src/shared/types.ts';
import { createTimeoutAbortSignal, makeAbortError } from './httpStream.ts';
import { discoverModelsForAdapter } from './modelCatalog.ts';
import { buildSystemPrompt, buildTurnPrompt } from './promptBuilder.ts';
import type {
  AdapterHealthResult,
  AdapterStreamCallbacks,
  AdapterTaskInput,
  AdapterTaskResult,
  ProviderAdapter,
} from './types.ts';

function resolveGeminiThinkingLevel(level?: ReasoningLevel): ThinkingLevel | undefined {
  switch (level) {
    case 'minimal':
      return ThinkingLevel.MINIMAL;
    case 'low':
      return ThinkingLevel.LOW;
    case 'medium':
      return ThinkingLevel.MEDIUM;
    case 'high':
      return ThinkingLevel.HIGH;
    case 'xhigh':
    case 'max':
      return ThinkingLevel.XHIGH;
    default:
      return undefined;
  }
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'GEMINI_API_KEY is not configured in the server environment. Configure it via Vendors & Runtimes → Connect API (or .env) or bind this agent seat to Manual Relay / Ollama.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * Optional interchangeable Gemini SDK adapter.
 * Implements the exact same ProviderAdapter contract as all other runtimes
 * and is never coupled to the Core Orchestration Engine.
 */
export const geminiAdapter: ProviderAdapter = {
  runtimeType: 'gemini_sdk',

  async initialize(): Promise<void> {
    // Stateless client initialization per request using server environment key
  },

  async startSession(agent: AgentInstance, room: Room): Promise<string> {
    return agent.sessionId || `gemini_${room.id}_${agent.id}`;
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
    const ai = createGeminiClient();
    const requestedModel = (input.agent.model || input.config.defaultModel || 'gemini-4-hydrogen').trim();
    const model = /^gemini-/i.test(requestedModel) ? requestedModel : 'gemini-4-hydrogen';
    const explicitThinking = resolveGeminiThinkingLevel(input.agent.reasoningLevel);
    const thinkingLevel =
      explicitThinking ?? (model.includes('gemini-4') ? ThinkingLevel.LOW : undefined);

    const systemInstruction = buildSystemPrompt(input);
    const prompt = buildTurnPrompt(input);

    callbacks.onStatus?.(
      `Streaming via ${input.config.name} (${model}${
        input.agent.reasoningLevel && input.agent.reasoningLevel !== 'auto'
          ? ` · ${input.agent.reasoningLevel}`
          : ''
      })`
    );

    const timeout = createTimeoutAbortSignal(signal);
    let fullText = '';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    try {
      const stream = await ai.models.generateContentStream({
        model,
        contents: prompt,
        config: {
          abortSignal: timeout.signal,
          systemInstruction,
          thinkingConfig: thinkingLevel ? { thinkingLevel } : undefined,
        },
      });

      for await (const chunk of stream) {
        if (timeout.signal.aborted) {
          throw timeout.signal.reason instanceof Error ? timeout.signal.reason : makeAbortError();
        }
        const delta = chunk.text ?? '';
        if (delta) {
          fullText += delta;
          callbacks.onDelta(delta);
        }
        if (chunk.usageMetadata) {
          inputTokens = chunk.usageMetadata.promptTokenCount;
          outputTokens = chunk.usageMetadata.candidatesTokenCount;
        }
      }
    } finally {
      timeout.cleanup();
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
    const hasKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
    if (!hasKey) {
      return {
        status: 'unconfigured',
        detail: 'Server GEMINI_API_KEY is not set. Configure it via Connect API (saves to .env) or use Manual Relay.',
      };
    }
    const discovered = await discoverModelsForAdapter(config);
    return {
      status: 'ready',
      detail: `Gemini SDK verified (${discovered.models.length} models available).`,
      models: discovered.models,
    };
  },

  async terminateSession(): Promise<void> {
    // No persistent socket to tear down
  },
};
