import crypto from 'crypto';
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

function getEnvFilePath(): string {
  return path.resolve(process.cwd(), '.env');
}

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

function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

/**
 * Validates OLLAMA_BASE_URL with a loopback-first SSRF policy.
 * Remote hosts require explicit opt-in via `QUORUM_ALLOW_REMOTE_OLLAMA=true`.
 */
export function validateOllamaBaseUrl(rawUrl: string): string {
  const cleaned = rawUrl.replace(/[\r\n\0]/g, '').trim();
  if (!cleaned) return '';

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error('OLLAMA_BASE_URL must be a valid http:// or https:// URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OLLAMA_BASE_URL must use http:// or https://.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('OLLAMA_BASE_URL must not contain embedded credentials.');
  }

  const allowRemote = process.env.QUORUM_ALLOW_REMOTE_OLLAMA === 'true';
  if (!allowRemote && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      'OLLAMA_BASE_URL must point to a loopback address (127.0.0.1, localhost, or ::1). Set QUORUM_ALLOW_REMOTE_OLLAMA=true to allow remote hosts.'
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

function sanitizeEnvValue(key: AllowedSecretKey, rawValue: string): string {
  const cleaned = rawValue.replace(/[\r\n\0]/g, '').trim();
  if (!cleaned) return '';
  if (key === 'OLLAMA_BASE_URL') {
    return validateOllamaBaseUrl(cleaned);
  }
  return cleaned;
}

function quoteEnvValue(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`')}"`;
}

export function setLocalEnvSecret(key: AllowedSecretKey, rawValue: string): boolean {
  const value = sanitizeEnvValue(key, rawValue);
  const envFilePath = getEnvFilePath();

  if (value) {
    process.env[key] = value;
  } else {
    delete process.env[key];
  }

  let existing = '';
  if (fs.existsSync(envFilePath)) {
    existing = fs.readFileSync(envFilePath, 'utf-8');
  } else {
    const examplePath = path.resolve(process.cwd(), '.env.example');
    if (fs.existsSync(examplePath)) {
      existing = fs.readFileSync(examplePath, 'utf-8');
    }
  }

  const lines = existing ? existing.split(/\r?\n/) : [];
  const linePattern = new RegExp(`^\\s*(?:export\\s+)?${key}=`);
  let replaced = false;
  const updatedLines = lines.map((line) => {
    if (linePattern.test(line)) {
      replaced = true;
      return `${key}=${quoteEnvValue(value)}`;
    }
    return line;
  });

  if (!replaced) {
    updatedLines.push(`${key}=${quoteEnvValue(value)}`);
  }

  const output = `${updatedLines.join('\n').replace(/\n+$/, '')}\n`;
  const tmpPath = `${envFilePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, output, { encoding: 'utf-8', mode: 0o600 });
  if (process.platform !== 'win32') {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, envFilePath);
  if (process.platform !== 'win32') {
    fs.chmodSync(envFilePath, 0o600);
  }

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
    cfg.connectedAt = hasKey ? cfg.connectedAt || new Date().toISOString() : undefined;
    cfg.statusDetail = hasKey
      ? `Connected via server ${envName} secret and ready to stream.`
      : `Configure ${envName} via Connect API (saves to local .env) to enable direct server-side streaming.`;
  } else if (cfg.runtimeType === 'ollama_http') {
    const hasUrl = Boolean(process.env.OLLAMA_BASE_URL?.trim());
    if (hasUrl) {
      cfg.authMode = 'server_env';
      cfg.status = 'ready';
      cfg.connectedAccountLabel = labelOverride || process.env.OLLAMA_BASE_URL;
      cfg.connectedAt = cfg.connectedAt || new Date().toISOString();
      cfg.statusDetail = `Configured local Ollama endpoint (${process.env.OLLAMA_BASE_URL}). Click Test to verify models.`;
    } else if (cfg.authMode === 'server_env') {
      cfg.authMode = 'none';
      cfg.status = 'relay_ready';
      cfg.connectedAccountLabel = undefined;
      cfg.connectedAt = undefined;
      cfg.statusDetail =
        'Set OLLAMA_BASE_URL (e.g. http://127.0.0.1:11434) in Connect / Manage Sign-In or .env for direct streaming.';
    }
  }
}
