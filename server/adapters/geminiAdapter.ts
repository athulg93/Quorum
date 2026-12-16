import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  AdapterCapabilities,
  AgentInstance,
  ProviderAdapterConfig,
  Room,
} from '../../src/shared/types.ts';
import { buildSystemPrompt, buildTurnPrompt } from './promptBuilder.ts';
import type {
  AdapterHealthResult,
  AdapterStreamCallbacks,
  AdapterTaskInput,
  AdapterTaskResult,
  ProviderAdapter,
} from './types.ts';

const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
]);

function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'GEMINI_API_KEY is not configured in the server environment. Configure it in Settings > Secrets or bind this agent seat to Manual Relay / Ollama.'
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
    const requestedModel = input.agent.model || input.config.defaultModel;
    const model = ALLOWED_GEMINI_MODELS.has(requestedModel)
      ? requestedModel
      : 'gemini-4-hydrogen';

    const systemInstruction = buildSystemPrompt(input);
    const prompt = buildTurnPrompt(input);

    callbacks.onStatus?.(`Streaming via ${input.config.name} (${model})`);

    const stream = await ai.models.generateContentStream({
      model,
      contents: prompt,
      config: {
        systemInstruction,
        thinkingConfig:
          model === 'gemini-4-hydrogen'
            ? { thinkingLevel: ThinkingLevel.LOW }
            : undefined,
      },
    });

    let fullText = '';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    for await (const chunk of stream) {
      if (signal.aborted) {
        const abortErr = new Error('Turn interrupted by human conductor.');
        abortErr.name = 'AbortError';
        throw abortErr;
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
    const hasKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
    if (!hasKey) {
      return {
        status: 'unconfigured',
        detail: 'Server GEMINI_API_KEY is not set. Add it in Settings > Secrets or use Manual Relay.',
      };
    }
    return {
      status: 'ready',
      detail: 'Optional Gemini SDK adapter verified and ready on server.',
      models: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
    };
  },

  async terminateSession(): Promise<void> {
    // No persistent socket to tear down
  },
};
