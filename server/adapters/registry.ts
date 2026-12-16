import type { AdapterRuntimeType, ProviderAdapterConfig } from '../../src/shared/types.ts';
import { anthropicApiAdapter } from './anthropicApiAdapter.ts';
import { geminiAdapter } from './geminiAdapter.ts';
import {
  antigravitySdkAdapter,
  claudeCodeAdapter,
  codexAcpAdapter,
  manualRelayAdapter,
} from './manualAndOfficialAdapters.ts';
import { ollamaAdapter } from './ollamaAdapter.ts';
import { openaiApiAdapter } from './openaiApiAdapter.ts';
import type { ProviderAdapter } from './types.ts';

const ADAPTER_REGISTRY = new Map<AdapterRuntimeType, ProviderAdapter>([
  ['manual_relay', manualRelayAdapter],
  ['ollama_http', ollamaAdapter],
  ['codex_acp', codexAcpAdapter],
  ['antigravity_sdk', antigravitySdkAdapter],
  ['claude_code_headless', claudeCodeAdapter],
  ['openai_api', openaiApiAdapter],
  ['anthropic_api', anthropicApiAdapter],
  ['gemini_sdk', geminiAdapter],
]);

export function resolveAdapter(config: ProviderAdapterConfig): ProviderAdapter {
  const adapter = ADAPTER_REGISTRY.get(config.runtimeType);
  if (!adapter) {
    return manualRelayAdapter;
  }
  return adapter;
}

export function listRegisteredRuntimeTypes(): AdapterRuntimeType[] {
  return Array.from(ADAPTER_REGISTRY.keys());
}
