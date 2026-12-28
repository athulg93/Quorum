import { GoogleGenAI } from '@google/genai';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ProviderAdapterConfig, ReasoningLevel } from '../../src/shared/types.ts';
import { validateOllamaBaseUrl } from '../secrets.ts';
import { assertSafeWindowsCmdArgs, buildChildCliEnv } from './cliSecurity.ts';
import { detectOfficialRuntimeBinary } from './runtimeDetect.ts';

export interface ModelDiscoveryResult {
  models: string[];
  supportedLevels?: ReasoningLevel[];
  defaultModel?: string;
}

const VALID_LEVELS = new Set<ReasoningLevel>([
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function execFileAsync(
  filePath: string,
  args: string[],
  timeoutMs = 7000
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const ext = path.extname(filePath).toLowerCase();
    const isWinBatch = process.platform === 'win32' && (ext === '.cmd' || ext === '.bat');
    if (isWinBatch) {
      try {
        assertSafeWindowsCmdArgs([filePath, ...args]);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
    const bin = isWinBatch ? process.env.ComSpec || 'cmd.exe' : filePath;
    const finalArgs = isWinBatch ? ['/d', '/s', '/c', filePath, ...args] : args;

    execFile(
      bin,
      finalArgs,
      {
        encoding: 'utf-8',
        env: buildChildCliEnv(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(err);
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

export function readCodexLocalCatalog(): ModelDiscoveryResult | null {
  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
    if (!fs.existsSync(cachePath)) return null;
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as {
      models?: Array<{
        slug?: string;
        visibility?: string;
        supported_reasoning_levels?: Array<{ effort?: string }>;
      }>;
    };
    const entries = (raw.models ?? []).filter(
      (m) => m.slug && m.visibility !== 'hide'
    );
    if (entries.length === 0) return null;

    const models = Array.from(
      new Set(entries.map((m) => m.slug!).filter(Boolean))
    );
    const levels = new Set<ReasoningLevel>(['auto']);
    for (const entry of entries) {
      for (const lvl of entry.supported_reasoning_levels ?? []) {
        if (lvl.effort && VALID_LEVELS.has(lvl.effort as ReasoningLevel)) {
          levels.add(lvl.effort as ReasoningLevel);
        }
      }
    }
    return {
      models,
      supportedLevels: Array.from(levels),
      defaultModel: models[0],
    };
  } catch {
    return null;
  }
}

export async function discoverAntigravityModels(): Promise<ModelDiscoveryResult | null> {
  const bin = detectOfficialRuntimeBinary('agy');
  if (!bin.detected || !bin.resolvedPath) return null;

  try {
    const { stdout } = await execFileAsync(bin.resolvedPath, ['models'], 8000);
    const parsed = stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/)[0])
      .filter((id) => Boolean(id) && !id.startsWith('Fetching'));
    if (parsed.length === 0) return null;
    const models = Array.from(new Set(parsed));
    return {
      models,
      supportedLevels: ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultModel: models.includes('gemini-4-hydrogen-medium')
        ? 'gemini-4-hydrogen-medium'
        : models[0],
    };
  } catch {
    return null;
  }
}

export async function discoverModelsForAdapter(
  cfg: ProviderAdapterConfig
): Promise<ModelDiscoveryResult> {
  switch (cfg.runtimeType) {
    case 'codex_acp': {
      const local = readCodexLocalCatalog();
      if (local) return local;
      return {
        models: [
          'codex-default',
          'gpt-6.3-astra',
          'gpt-6.2-astra',
          'gpt-6.1-sol',
          'gpt-5-codex',
          'o4-mini-codex',
        ],
        supportedLevels: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
      };
    }

    case 'antigravity_sdk': {
      const live = await discoverAntigravityModels();
      if (live) return live;
      return {
        models: [
          'gemini-4-hydrogen-high',
          'gemini-4-hydrogen-medium',
          'gemini-4-hydrogen-low',
          'gemini-4-hydrogen-xhigh',
          'antigravity-agent',
          'antigravity-fast',
        ],
        supportedLevels: ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      };
    }

    case 'gemini_sdk': {
      const curated = [
        'gemini-4-hydrogen',
        'gemini-3.5-flash-lite',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
        'gemini-2.5-flash-lite',
      ];
      const apiKey = process.env.GEMINI_API_KEY?.trim();
      if (apiKey) {
        try {
          const ai = new GoogleGenAI({ apiKey });
          const pager = await ai.models.list({ config: { pageSize: 50 } });
          const discovered: string[] = [];
          for await (const model of pager) {
            const name = (model.name || '').replace(/^models\//, '');
            const actions = model.supportedActions ?? [];
            if (
              name.startsWith('gemini-') &&
              (actions.length === 0 || actions.includes('generateContent'))
            ) {
              discovered.push(name);
            }
          }
          if (discovered.length > 0) {
            return {
              models: Array.from(new Set([...curated, ...discovered])),
              supportedLevels: ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh'],
            };
          }
        } catch {
          // Fall back to curated Gemini models
        }
      }
      return {
        models: curated,
        supportedLevels: ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      };
    }

    case 'openai_api': {
      const curated = [
        'gpt-4.1',
        'gpt-4.1-mini',
        'gpt-4.1-nano',
        'o4-mini',
        'o3',
        'gpt-4o',
        'gpt-4o-mini',
      ];
      const apiKey = process.env.OPENAI_API_KEY?.trim();
      if (apiKey) {
        try {
          const res = await fetch('https://api.openai.com/v1/models', {
            headers: { Authorization: `Bearer ${apiKey}` },
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          });
          if (res.ok) {
            const body = (await res.json()) as { data?: Array<{ id?: string }> };
            const live = (body.data ?? [])
              .map((m) => m.id || '')
              .filter(
                (id) =>
                  /^(gpt-4|gpt-5|gpt-6|o1|o3|o4|chatgpt-4o)/i.test(id) &&
                  !/audio|realtime|transcribe|tts|image|search/i.test(id)
              )
              .sort();
            if (live.length > 0) {
              return {
                models: Array.from(new Set([...curated, ...live])),
                supportedLevels: ['auto', 'low', 'medium', 'high'],
              };
            }
          }
        } catch {
          // Fall back to curated OpenAI models
        }
      }
      return {
        models: curated,
        supportedLevels: ['auto', 'low', 'medium', 'high'],
      };
    }

    case 'anthropic_api': {
      const curated = [
        'claude-opus-4-20250514',
        'claude-sonnet-4-20250514',
        'claude-3-7-sonnet-latest',
        'claude-3-5-haiku-latest',
      ];
      const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
      if (apiKey) {
        try {
          const res = await fetch('https://api.anthropic.com/v1/models', {
            headers: {
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
            },
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          });
          if (res.ok) {
            const body = (await res.json()) as { data?: Array<{ id?: string }> };
            const live = (body.data ?? [])
              .map((m) => m.id || '')
              .filter(Boolean);
            if (live.length > 0) {
              return {
                models: Array.from(new Set([...curated, ...live])),
                supportedLevels: ['auto', 'low', 'medium', 'high'],
              };
            }
          }
        } catch {
          // Fall back to curated Anthropic models
        }
      }
      return {
        models: curated,
        supportedLevels: ['auto', 'low', 'medium', 'high'],
      };
    }

    case 'claude_code_headless':
      return {
        models: [
          'sonnet',
          'opus',
          'haiku',
          'claude-opus-4-20250514',
          'claude-sonnet-4-20250514',
          'claude-haiku-4-5-20251001',
        ],
        supportedLevels: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
      };

    case 'ollama_http': {
      const curated = [
        'llama3.2',
        'llama3.3',
        'qwen2.5-coder:14b',
        'qwen2.5-coder:32b',
        'deepseek-r1:14b',
        'deepseek-r1:32b',
        'mistral',
        'gemma3',
      ];
      const baseUrl = process.env.OLLAMA_BASE_URL?.trim();
      if (baseUrl) {
        try {
          const safeUrl = validateOllamaBaseUrl(baseUrl);
          if (safeUrl) {
            const res = await fetch(`${safeUrl}/api/tags`, {
              redirect: 'error',
              signal: AbortSignal.timeout(5000),
            });
            if (res.ok) {
              const body = (await res.json()) as { models?: Array<{ name: string }> };
              const live = (body.models ?? []).map((m) => m.name).filter(Boolean);
              if (live.length > 0) {
                return {
                  models: Array.from(new Set([...live, ...curated])),
                  supportedLevels: ['auto'],
                };
              }
            }
          }
        } catch {
          // Fall back to curated Ollama models
        }
      }
      return { models: curated, supportedLevels: ['auto'] };
    }

    case 'manual_relay':
    default:
      return {
        models: ['human-relay', 'external-paste'],
        supportedLevels: ['auto'],
      };
  }
}
