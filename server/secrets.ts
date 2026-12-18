import fs from 'fs';
import path from 'path';
import type { ProviderAdapterConfig } from '../src/shared/types.ts';

export const ALLOWED_SECRET_KEYS = [
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OLLAMA_BASE_URL',
] as const;

export type AllowedSecretKey = (typeof ALLOWED_SECRET_KEYS)[number];

const ENV_FILE_PATH = path.resolve(process.cwd(), '.env');

export function isAllowedSecretKey(key: string): key is AllowedSecretKey {
  return (ALLOWED_SECRET_KEYS as readonly string[]).includes(key);
}

export function getSecretsStatus(): Record<AllowedSecretKey, boolean> {
  return {
    GEMINI_API_KEY: Boolean(process.env.GEMINI_API_KEY?.trim()),
    OPENAI_API_KEY: Boolean(process.env.OPENAI_API_KEY?.trim()),
    ANTHROPIC_API_KEY: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
    OLLAMA_BASE_URL: Boolean(process.env.OLLAMA_BASE_URL?.trim()),
  };
}

function sanitizeEnvValue(key: AllowedSecretKey, rawValue: string): string {
  const cleaned = rawValue.replace(/[\r\n\0]/g, '').trim();
  if (!cleaned) return '';
  if (key === 'OLLAMA_BASE_URL') {
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      throw new Error('OLLAMA_BASE_URL must be a valid http:// or https:// URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('OLLAMA_BASE_URL must use http:// or https://.');
    }
    return parsed.origin;
  }
  return cleaned;
}

function quoteEnvValue(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function setLocalEnvSecret(key: AllowedSecretKey, rawValue: string): boolean {
  const value = sanitizeEnvValue(key, rawValue);

  if (value) {
    process.env[key] = value;
  } else {
    delete process.env[key];
  }

  let existing = '';
  if (fs.existsSync(ENV_FILE_PATH)) {
    existing = fs.readFileSync(ENV_FILE_PATH, 'utf-8');
  } else {
    const examplePath = path.resolve(process.cwd(), '.env.example');
    if (fs.existsSync(examplePath)) {
      existing = fs.readFileSync(examplePath, 'utf-8');
    }
  }

  const lines = existing ? existing.split(/\r?\n/) : [];
  const prefix = `${key}=`;
  let replaced = false;
  const updatedLines = lines.map((line) => {
    if (line.trimStart().startsWith(prefix)) {
      replaced = true;
      return `${key}=${quoteEnvValue(value)}`;
    }
    return line;
  });

  if (!replaced) {
    updatedLines.push(`${key}=${quoteEnvValue(value)}`);
  }

  const output = `${updatedLines.join('\n').replace(/\n+$/, '')}\n`;
  fs.writeFileSync(ENV_FILE_PATH, output, { encoding: 'utf-8', mode: 0o600 });

  return Boolean(value);
}

export function syncAdapterConfigWithEnv(
  cfg: ProviderAdapterConfig,
  labelOverride?: string
): void {
  if (
    cfg.runtimeType === 'gemini_sdk' ||
    cfg.runtimeType === 'openai_api' ||
    cfg.runtimeType === 'anthropic_api'
  ) {
    const envName =
      cfg.runtimeType === 'openai_api'
        ? 'OPENAI_API_KEY'
        : cfg.runtimeType === 'anthropic_api'
          ? 'ANTHROPIC_API_KEY'
          : 'GEMINI_API_KEY';
    const hasKey = Boolean(process.env[envName]?.trim());
    cfg.authMode = hasKey ? 'server_env' : 'none';
    cfg.status = hasKey ? 'ready' : 'unconfigured';
    cfg.connectedAccountLabel = hasKey ? labelOverride || `Server ${envName}` : undefined;
    cfg.connectedAt = hasKey ? new Date().toISOString() : undefined;
    cfg.statusDetail = hasKey
      ? `Connected via server ${envName} secret and ready to stream.`
      : `Configure ${envName} via Connect API (saves to local .env) to enable direct server-side streaming.`;
  } else if (cfg.runtimeType === 'ollama_http') {
    const hasUrl = Boolean(process.env.OLLAMA_BASE_URL?.trim());
    if (hasUrl) {
      cfg.authMode = 'server_env';
      cfg.status = 'ready';
      cfg.connectedAccountLabel = labelOverride || process.env.OLLAMA_BASE_URL;
      cfg.connectedAt = new Date().toISOString();
      cfg.statusDetail = `Configured local Ollama endpoint (${process.env.OLLAMA_BASE_URL}). Click Test to verify models.`;
    } else if (cfg.authMode === 'server_env') {
      cfg.authMode = 'none';
      cfg.status = 'relay_ready';
      cfg.connectedAccountLabel = undefined;
      cfg.statusDetail =
        'Set OLLAMA_BASE_URL (e.g. http://127.0.0.1:11434) in Connect / Manage Sign-In or .env for direct streaming.';
    }
  }
}
