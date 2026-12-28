import { spawn, type ChildProcess } from 'child_process';

export type CliErrorCode =
  | 'CLI_TIMEOUT'
  | 'CLI_OUTPUT_LIMIT'
  | 'CLI_ABORTED'
  | 'CLI_INVALID_ARG';

export class CliExecutionError extends Error {
  public readonly code: CliErrorCode;

  constructor(code: CliErrorCode, message: string) {
    super(message);
    this.name = code === 'CLI_ABORTED' ? 'AbortError' : 'CliExecutionError';
    this.code = code;
  }
}

export const DEFAULT_CLI_TIMEOUT_MS = 180_000;
export const DEFAULT_CLI_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_CLI_MAX_STDERR_BYTES = 512 * 1024;

export interface CliExecutionLimits {
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
}

export function getCliExecutionLimits(overrides?: Partial<CliExecutionLimits>): CliExecutionLimits {
  const envTimeout = Number(process.env.QUORUM_CLI_TIMEOUT_MS);
  const envMaxOut = Number(process.env.QUORUM_CLI_MAX_OUTPUT_BYTES);
  return {
    timeoutMs:
      overrides?.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_CLI_TIMEOUT_MS),
    maxStdoutBytes:
      overrides?.maxStdoutBytes ??
      (Number.isFinite(envMaxOut) && envMaxOut > 0 ? envMaxOut : DEFAULT_CLI_MAX_STDOUT_BYTES),
    maxStderrBytes: overrides?.maxStderrBytes ?? DEFAULT_CLI_MAX_STDERR_BYTES,
  };
}

const ALLOWED_CHILD_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
]);

/**
 * Builds a minimal, allowlisted environment object for child AI CLI processes.
 * Prevents leaking Quorum API keys (GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY)
 * or QUORUM_DAEMON_TOKEN to unrelated third-party CLI binaries.
 */
export function buildChildCliEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (ALLOWED_CHILD_ENV_KEYS.has(key.toUpperCase())) {
      result[key] = value;
    }
  }
  return result;
}

const MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ALLOWED_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function validateCliModelArg(modelRaw: string | undefined): string | undefined {
  if (!modelRaw) return undefined;
  const trimmed = modelRaw.trim();
  if (!trimmed) return undefined;
  if (!MODEL_ID_REGEX.test(trimmed)) {
    throw new CliExecutionError(
      'CLI_INVALID_ARG',
      `Invalid model identifier "${trimmed.slice(0, 48)}". Model IDs must start with an alphanumeric character and contain only letters, digits, '.', '_', ':', '/', or '-'.`
    );
  }
  return trimmed;
}

export function validateCliEffortArg(effortRaw: string | undefined): string | undefined {
  if (!effortRaw) return undefined;
  const trimmed = effortRaw.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto') return undefined;
  if (!ALLOWED_EFFORTS.has(trimmed)) {
    throw new CliExecutionError(
      'CLI_INVALID_ARG',
      `Invalid reasoning effort "${trimmed.slice(0, 32)}".`
    );
  }
  return trimmed;
}

const WIN_CMD_META_REGEX = /[&|^%><\r\n\0"]/;

/**
 * Rejects arguments containing cmd.exe metacharacters when invoking `.cmd` / `.bat` shims
 * on Windows via `cmd.exe /d /s /c`.
 */
export function assertSafeWindowsCmdArgs(args: string[]): void {
  for (const arg of args) {
    if (WIN_CMD_META_REGEX.test(arg)) {
      throw new CliExecutionError(
        'CLI_INVALID_ARG',
        'Refusing to pass argument containing Windows cmd.exe metacharacters to batch shim.'
      );
    }
  }
}

/**
 * Terminates a child process and its descendants where supported, escalating to SIGKILL
 * after a short grace period on POSIX.
 */
export function killProcessTree(child: ChildProcess, graceMs = 1500): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill();
    } catch {
      // Ignore
    }
    return;
  }

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        detached: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
    return;
  }

  // Kill the detached process group first; fall back to direct child kill if not group leader.
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }

  const escalate = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
  }, graceMs);
  escalate.unref();
}
