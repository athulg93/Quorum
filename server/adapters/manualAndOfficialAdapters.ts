import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import path from 'path';
import type {
  AdapterCapabilities,
  AdapterRuntimeType,
  AgentInstance,
  MessageUsage,
  ProviderAdapterConfig,
  Room,
} from '../../src/shared/types.ts';
import {
  buildPortableRelayPacket,
  buildSystemPrompt,
  buildTurnPrompt,
} from './promptBuilder.ts';
import { detectOfficialRuntimeBinary } from './runtimeDetect.ts';
import {
  assertSafeWindowsCmdArgs,
  buildChildCliEnv,
  CliExecutionError,
  getCliExecutionLimits,
  killProcessTree,
  validateCliEffortArg,
  validateCliModelArg,
  type CliExecutionLimits,
} from './cliSecurity.ts';
import { ensureWorkspaceReady, getWorkspaceRoot } from '../workspace.ts';
import { QUORUM_VERSION } from '../version.ts';
import type {
  AdapterHealthResult,
  AdapterStreamCallbacks,
  AdapterTaskInput,
  AdapterTaskResult,
  ProviderAdapter,
} from './types.ts';

export function resolveNativeWorkspaceCwd(): string {
  ensureWorkspaceReady();
  return getWorkspaceRoot();
}

function spawnResolvedBinary(
  resolvedPath: string,
  args: string[],
  cwd: string
): ChildProcessWithoutNullStreams {
  const env = buildChildCliEnv();
  const ext = path.extname(resolvedPath).toLowerCase();
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    assertSafeWindowsCmdArgs([resolvedPath, ...args]);
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawn(comspec, ['/d', '/s', '/c', resolvedPath, ...args], {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }
  return spawn(resolvedPath, args, {
    cwd,
    env,
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function makeAbortError(): Error {
  return new CliExecutionError('CLI_ABORTED', 'Turn interrupted by human conductor.');
}

function buildCombinedCliPrompt(input: AdapterTaskInput): string {
  const system = buildSystemPrompt(input);
  const turn = buildTurnPrompt(input);
  return `${system}\n\n---\n\n${turn}`;
}

export function runNdjsonCli(
  resolvedPath: string,
  args: string[],
  stdinText: string,
  signal: AbortSignal,
  onLine: (line: string) => void,
  onResult: () => { text: string; usage?: MessageUsage },
  limitOverrides?: Partial<CliExecutionLimits>
): Promise<AdapterTaskResult> {
  return new Promise((resolve, reject) => {
    const startTime = Date.now();
    if (signal.aborted) {
      reject(makeAbortError());
      return;
    }

    const limits = getCliExecutionLimits(limitOverrides);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnResolvedBinary(resolvedPath, args, resolveNativeWorkspaceCwd());
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(child);
      reject(
        new CliExecutionError(
          'CLI_TIMEOUT',
          `Native CLI timed out after ${limits.timeoutMs}ms.`
        )
      );
    }, limits.timeoutMs);
    timeoutTimer.unref();

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', onAbort);
    };

    const failWithLimit = (stream: 'stdout' | 'stderr', maxBytes: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(child);
      reject(
        new CliExecutionError(
          'CLI_OUTPUT_LIMIT',
          `Native CLI ${stream} exceeded maximum allowed output (${maxBytes} bytes).`
        )
      );
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(child);
      reject(makeAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits before stdin finishes writing
    });

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      if (settled) return;
      stdoutBytes += Buffer.byteLength(chunk, 'utf-8');
      if (stdoutBytes > limits.maxStdoutBytes) {
        failWithLimit('stdout', limits.maxStdoutBytes);
        return;
      }
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed);
      }
    });

    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      if (settled) return;
      stderrBytes += Buffer.byteLength(chunk, 'utf-8');
      if (stderrBytes > limits.maxStderrBytes) {
        failWithLimit('stderr', limits.maxStderrBytes);
        return;
      }
      stderrBuf += chunk;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (stdoutBuf.trim()) {
        onLine(stdoutBuf.trim());
      }

      let result: { text: string; usage?: MessageUsage };
      try {
        result = onResult();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (code !== 0 && !result.text) {
        const detail = stderrBuf.trim() || `Process exited with code ${code ?? 'unknown'}.`;
        reject(new Error(detail));
        return;
      }

      resolve({
        kind: 'completed',
        content: result.text.trim(),
        usage: {
          ...result.usage,
          durationMs: Date.now() - startTime,
        },
      });
    });

    if (stdinText) {
      child.stdin.write(stdinText, 'utf-8');
    }
    child.stdin.end();
  });
}

export function buildClaudeCodeArgs(mappedModel?: string, effort?: string): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--tools',
    '',
  ];
  const safeModel = validateCliModelArg(mappedModel);
  if (safeModel) {
    args.push('--model', safeModel);
  }
  const safeEffort = validateCliEffortArg(effort);
  if (safeEffort) {
    args.push('--effort', safeEffort === 'minimal' ? 'low' : safeEffort);
  }
  return args;
}

async function runClaudeCodeNative(
  resolvedPath: string,
  input: AdapterTaskInput,
  callbacks: AdapterStreamCallbacks,
  signal: AbortSignal
): Promise<AdapterTaskResult> {
  const level = input.agent.reasoningLevel;
  const effort =
    level && level !== 'auto' ? (level === 'minimal' ? 'low' : level) : undefined;
  const rawModel = input.agent.model?.trim();
  const mappedModel =
    rawModel === 'claude-sonnet'
      ? 'sonnet'
      : rawModel === 'claude-opus'
        ? 'opus'
        : rawModel === 'claude-haiku'
          ? 'haiku'
          : rawModel;

  callbacks.onStatus?.(
    `Running local Claude Code CLI (${mappedModel || 'default'}${effort ? ` · ${effort}` : ''})`
  );

  let streamedText = '';
  let fallbackResultText = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;

  const args = buildClaudeCodeArgs(mappedModel, effort);

  return runNdjsonCli(
    resolvedPath,
    args,
    buildCombinedCliPrompt(input),
    signal,
    (line) => {
      try {
        const event = JSON.parse(line) as {
          type?: string;
          event?: {
            type?: string;
            delta?: { type?: string; text?: string };
          };
          delta?: { type?: string; text?: string };
          message?: { content?: Array<{ type?: string; text?: string }> };
          result?: string;
          usage?: { input_tokens?: number; output_tokens?: number };
        };

        const deltaObj =
          event.type === 'stream_event' && event.event?.type === 'content_block_delta'
            ? event.event.delta
            : event.type === 'content_block_delta'
              ? event.delta
              : undefined;

        if (deltaObj?.type === 'text_delta' && deltaObj.text) {
          streamedText += deltaObj.text;
          callbacks.onDelta(deltaObj.text);
        } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) {
            if (block.type === 'text' && block.text) {
              const delta = block.text.startsWith(streamedText)
                ? block.text.slice(streamedText.length)
                : block.text;
              if (delta) {
                streamedText += delta;
                callbacks.onDelta(delta);
              }
            }
          }
        } else if (event.type === 'result') {
          if (typeof event.result === 'string' && event.result.trim()) {
            fallbackResultText = event.result.trim();
          }
          if (event.usage) {
            inputTokens = event.usage.input_tokens;
            outputTokens = event.usage.output_tokens;
          }
        }
      } catch {
        // Ignore non-JSON diagnostic lines
      }
    },
    () => ({
      text: streamedText || fallbackResultText,
      usage:
        inputTokens !== undefined || outputTokens !== undefined
          ? { inputTokens, outputTokens }
          : undefined,
    })
  );
}

export function buildCodexExecArgs(
  modelRaw: string | undefined,
  level: AgentInstance['reasoningLevel']
): string[] {
  // Always confine native Codex turns to read-only sandbox so all workspace writes
  // flow exclusively through Quorum's extracted artifacts and human approval gates.
  const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only'];
  const model = validateCliModelArg(modelRaw);
  if (model && model !== 'codex-default') {
    args.push('--model', model);
  }
  const safeEffort = validateCliEffortArg(level);
  if (safeEffort) {
    const mappedLevel = safeEffort === 'minimal' ? 'low' : safeEffort;
    args.push('-c', `model_reasoning_effort=${mappedLevel}`);
  }
  args.push('-');
  return args;
}

async function runCodexNative(
  resolvedPath: string,
  input: AdapterTaskInput,
  callbacks: AdapterStreamCallbacks,
  signal: AbortSignal
): Promise<AdapterTaskResult> {
  const level = input.agent.reasoningLevel;
  const effortLabel = level && level !== 'auto' ? ` · ${level}` : '';
  callbacks.onStatus?.(`Running local OpenAI Codex CLI (${input.agent.model}${effortLabel})`);

  let fullText = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;

  const args = buildCodexExecArgs(input.agent.model, level);

  return runNdjsonCli(
    resolvedPath,
    args,
    buildCombinedCliPrompt(input),
    signal,
    (line) => {
      try {
        const event = JSON.parse(line) as {
          type?: string;
          item?: { type?: string; text?: string };
          msg?: { type?: string; message?: string };
          delta?: string;
          usage?: { input_tokens?: number; output_tokens?: number };
        };

        if (
          (event.type === 'item.completed' || event.type === 'item.updated') &&
          event.item?.type === 'agent_message' &&
          typeof event.item.text === 'string'
        ) {
          const delta = event.item.text.startsWith(fullText)
            ? event.item.text.slice(fullText.length)
            : event.item.text;
          if (delta) {
            fullText += delta;
            callbacks.onDelta(delta);
          }
        } else if (event.msg?.type === 'agent_message' && typeof event.msg.message === 'string') {
          fullText += event.msg.message;
          callbacks.onDelta(event.msg.message);
        } else if (typeof event.delta === 'string' && event.delta) {
          fullText += event.delta;
          callbacks.onDelta(event.delta);
        } else if (event.type === 'turn.completed' && event.usage) {
          inputTokens = event.usage.input_tokens;
          outputTokens = event.usage.output_tokens;
        }
      } catch {
        // Ignore non-JSON diagnostic lines
      }
    },
    () => ({
      text: fullText,
      usage:
        inputTokens !== undefined || outputTokens !== undefined
          ? { inputTokens, outputTokens }
          : undefined,
    })
  );
}

export function resolveAntigravityPrintArgs(
  modelRaw: string | undefined,
  level: AgentInstance['reasoningLevel'],
  promptText: string
): string[] {
  const model = validateCliModelArg(modelRaw) || '';
  const effortSuffixRegex = /-(minimal|low|medium|high|xhigh|max)$/i;
  // Always run in read-only plan + sandbox mode so Antigravity proposes changes
  // through Quorum's approval gates rather than mutating files or running commands directly.
  const args = ['--output-format', 'stream-json', '--mode', 'plan', '--sandbox'];

  const safeEffort = validateCliEffortArg(level);
  const normalizedEffort = safeEffort
    ? safeEffort === 'minimal'
      ? 'low'
      : safeEffort
    : undefined;

  if (model && model !== 'antigravity-agent' && model !== 'antigravity-fast') {
    if (effortSuffixRegex.test(model) && normalizedEffort) {
      // agy rejects combining suffixed model IDs (e.g. gemini-4-hydrogen-medium) with --effort,
      // so map the requested level onto the matching model variant suffix directly.
      const mappedSuffix = normalizedEffort === 'max' ? 'xhigh' : normalizedEffort;
      args.push('--model', model.replace(effortSuffixRegex, `-${mappedSuffix}`));
    } else {
      args.push('--model', model);
      if (normalizedEffort) {
        args.push('--effort', normalizedEffort);
      }
    }
  } else if (normalizedEffort) {
    args.push('--effort', normalizedEffort);
  }

  args.push('-p', promptText);
  return args;
}

async function runAntigravityAcpNative(
  resolvedPath: string,
  input: AdapterTaskInput,
  callbacks: AdapterStreamCallbacks,
  signal: AbortSignal
): Promise<AdapterTaskResult> {
  const model = input.agent.model?.trim();
  const level = input.agent.reasoningLevel;
  const fullPrompt = buildCombinedCliPrompt(input);
  const ext = path.extname(resolvedPath).toLowerCase();
  const isWinBatch = process.platform === 'win32' && (ext === '.cmd' || ext === '.bat');
  // Never pass arbitrary prompt text as a CLI argument through cmd.exe on Windows batch shims.
  const usePrintMode =
    !isWinBatch &&
    fullPrompt.length <= 28_000 &&
    ((Boolean(model) && model !== 'antigravity-agent' && model !== 'antigravity-fast') ||
      (Boolean(level) && level !== 'auto'));

  if (usePrintMode) {
    callbacks.onStatus?.(
      `Streaming via Google Antigravity CLI (${model || 'default'}${
        level && level !== 'auto' ? ` · ${level}` : ''
      })`
    );

    const args = resolveAntigravityPrintArgs(model, level, fullPrompt);
    let streamedText = '';
    let fallbackResultText = '';
    let resultError: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    return runNdjsonCli(
      resolvedPath,
      args,
      '',
      signal,
      (line) => {
        try {
          const payload = JSON.parse(line) as {
            event?: string;
            step_update?: {
              step_type?: string;
              text_delta?: string;
              usage?: { input_tokens?: number; output_tokens?: number };
            };
            result?: {
              status?: string;
              response?: string;
              error?: string;
              usage?: { input_tokens?: number; output_tokens?: number };
            };
          };

          if (payload.event === 'step_update' && payload.step_update) {
            if (
              payload.step_update.step_type === 'agent_response' &&
              typeof payload.step_update.text_delta === 'string' &&
              payload.step_update.text_delta
            ) {
              streamedText += payload.step_update.text_delta;
              callbacks.onDelta(payload.step_update.text_delta);
            }
            if (payload.step_update.usage) {
              inputTokens = payload.step_update.usage.input_tokens;
              outputTokens = payload.step_update.usage.output_tokens;
            }
          } else if (payload.event === 'result' && payload.result) {
            if (payload.result.status === 'ERROR' && payload.result.error) {
              resultError = payload.result.error;
            }
            if (typeof payload.result.response === 'string' && payload.result.response.trim()) {
              fallbackResultText = payload.result.response.trim();
            }
            if (payload.result.usage) {
              inputTokens = payload.result.usage.input_tokens;
              outputTokens = payload.result.usage.output_tokens;
            }
          }
        } catch {
          // Ignore non-JSON lines
        }
      },
      () => {
        if (resultError && !streamedText && !fallbackResultText) {
          throw new Error(resultError);
        }
        return {
          text: streamedText || fallbackResultText,
          usage:
            inputTokens !== undefined || outputTokens !== undefined
              ? { inputTokens, outputTokens }
              : undefined,
        };
      }
    );
  }

  callbacks.onStatus?.(`Streaming via Google Antigravity ACP (${input.agent.model})`);

  return new Promise((resolve, reject) => {
    const startTime = Date.now();
    if (signal.aborted) {
      reject(makeAbortError());
      return;
    }

    const limits = getCliExecutionLimits();
    const nativeWorkspaceCwd = resolveNativeWorkspaceCwd();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnResolvedBinary(resolvedPath, ['acp', '--sandbox'], nativeWorkspaceCwd);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let fullText = '';
    let acpSessionId: string | null = null;
    let settled = false;

    const sendRpc = (payload: Record<string, unknown>) => {
      if (!child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf-8');
      }
    };

    const timeoutTimer = setTimeout(() => {
      finish(
        new CliExecutionError(
          'CLI_TIMEOUT',
          `Antigravity ACP timed out after ${limits.timeoutMs}ms.`
        )
      );
    }, limits.timeoutMs);
    timeoutTimer.unref();

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', onAbort);
      killProcessTree(child);
      if (err) reject(err);
      else {
        resolve({
          kind: 'completed',
          content: fullText.trim(),
          usage: { durationMs: Date.now() - startTime },
        });
      }
    };

    const onAbort = () => {
      if (acpSessionId) {
        try {
          sendRpc({
            jsonrpc: '2.0',
            method: 'session/cancel',
            params: { sessionId: acpSessionId },
          });
        } catch {
          // Ignore
        }
      }
      finish(makeAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits before stdin write finishes
    });

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      if (settled) return;
      stdoutBytes += Buffer.byteLength(chunk, 'utf-8');
      if (stdoutBytes > limits.maxStdoutBytes) {
        finish(
          new CliExecutionError(
            'CLI_OUTPUT_LIMIT',
            `Antigravity ACP stdout exceeded maximum allowed output (${limits.maxStdoutBytes} bytes).`
          )
        );
        return;
      }
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: {
              update?: {
                sessionUpdate?: string;
                content?: { type?: string; text?: string };
                delta?: string;
              };
            };
            result?: { sessionId?: string; stopReason?: string };
            error?: { message?: string };
          };

          if (msg.error) {
            finish(new Error(msg.error.message || 'Antigravity ACP error.'));
            return;
          }

          if (msg.id === 1 && msg.result) {
            sendRpc({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd: nativeWorkspaceCwd, mcpServers: [] },
            });
          } else if (msg.id === 2 && msg.result?.sessionId) {
            acpSessionId = msg.result.sessionId;
            sendRpc({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/prompt',
              params: {
                sessionId: acpSessionId,
                prompt: [{ type: 'text', text: buildCombinedCliPrompt(input) }],
              },
            });
          } else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
            // Deny direct filesystem/shell mutations from ACP; edits must go through Quorum approval gates
            sendRpc({
              jsonrpc: '2.0',
              id: msg.id,
              result: { outcome: { outcome: 'cancelled' } },
            });
          } else if (msg.method === 'session/update' && msg.params?.update) {
            const u = msg.params.update;
            const delta =
              u.sessionUpdate === 'agent_message_chunk'
                ? u.content?.text ?? u.delta ?? ''
                : '';
            if (delta) {
              fullText += delta;
              callbacks.onDelta(delta);
            }
          } else if (msg.id === 3 && msg.result) {
            finish();
            return;
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      if (settled) return;
      stderrBytes += Buffer.byteLength(chunk, 'utf-8');
      if (stderrBytes > limits.maxStderrBytes) {
        finish(
          new CliExecutionError(
            'CLI_OUTPUT_LIMIT',
            `Antigravity ACP stderr exceeded maximum allowed output (${limits.maxStderrBytes} bytes).`
          )
        );
        return;
      }
      stderrBuf += chunk;
    });

    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (!settled) {
        if (fullText.trim() && code === 0) {
          finish();
        } else {
          finish(
            new Error(
              stderrBuf.trim() || `Antigravity ACP exited unexpectedly (code ${code ?? 'unknown'}).`
            )
          );
        }
      }
    });

    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'quorum', version: QUORUM_VERSION },
      },
    });
  });
}

function createRelayOrNativeAdapter(
  runtimeType: AdapterRuntimeType,
  relayExplanation: (config: ProviderAdapterConfig) => string,
  nativeRunner?: (
    resolvedPath: string,
    input: AdapterTaskInput,
    callbacks: AdapterStreamCallbacks,
    signal: AbortSignal
  ) => Promise<AdapterTaskResult>
): ProviderAdapter {
  return {
    runtimeType,

    async initialize(): Promise<void> {
      // Ready immediately
    },

    async startSession(agent: AgentInstance, room: Room): Promise<string> {
      return agent.sessionId || `${runtimeType}_${room.id}_${agent.id}`;
    },

    async resumeSession(): Promise<boolean> {
      return true;
    },

    async submitTask(
      input: AdapterTaskInput,
      callbacks: AdapterStreamCallbacks,
      signal: AbortSignal
    ): Promise<AdapterTaskResult> {
      if (nativeRunner && input.config.authMode === 'native_runtime') {
        const binaryCheck = detectOfficialRuntimeBinary(input.config.localBinaryName);
        if (binaryCheck.detected && binaryCheck.resolvedPath) {
          return nativeRunner(binaryCheck.resolvedPath, input, callbacks, signal);
        }
      }

      callbacks.onStatus?.(`Prepared neutral context packet for ${input.agent.name}`);
      return {
        kind: 'manual_relay_required',
        assembledPrompt: buildPortableRelayPacket(input),
        relayReason: relayExplanation(input.config),
      };
    },

    getCapabilities(config: ProviderAdapterConfig): AdapterCapabilities {
      return config.capabilities;
    },

    async healthCheck(config: ProviderAdapterConfig): Promise<AdapterHealthResult> {
      if (runtimeType === 'manual_relay') {
        return {
          status: 'ready',
          detail: 'Neutral Manual Relay is active and requires zero external credentials.',
        };
      }

      const binaryCheck = detectOfficialRuntimeBinary(config.localBinaryName);
      if (binaryCheck.detected && binaryCheck.resolvedPath) {
        return {
          status: config.authMode === 'native_runtime' ? 'ready' : 'relay_ready',
          detail:
            config.authMode === 'native_runtime'
              ? `Official binary detected at ${binaryCheck.resolvedPath} and ready via ${config.protocol}.`
              : `Official binary detected at ${binaryCheck.resolvedPath}. Click "Detect & Connect" to switch from Relay to native CLI execution.`,
        };
      }

      return {
        status: 'relay_ready',
        detail: `Local "${config.localBinaryName}" CLI not found on PATH; compliant Manual Relay mode is ready for ${config.officialRuntime}.`,
      };
    },

    async terminateSession(): Promise<void> {
      // Stateless per-turn subprocesses exit on completion or abort
    },
  };
}

export const manualRelayAdapter = createRelayOrNativeAdapter(
  'manual_relay',
  () =>
    'Neutral Manual Conductor turn: copy the assembled context prompt to any AI tool (ChatGPT, Claude, Gemini, Codex, Ollama) or write a response directly, then submit it into the room.'
);

export const codexAcpAdapter = createRelayOrNativeAdapter(
  'codex_acp',
  (cfg) =>
    `Official OpenAI Codex adapter (${cfg.cliCommand ?? 'codex exec --json'}) is operating in compliant Manual Relay mode. Run this context in your local Codex CLI/IDE session and paste the output below, or connect a local \`codex\` binary.`,
  runCodexNative
);

export const antigravitySdkAdapter = createRelayOrNativeAdapter(
  'antigravity_sdk',
  (cfg) =>
    `Official Google Antigravity adapter (${cfg.cliCommand ?? 'agy acp'}) is operating in compliant Manual Relay mode. Run this context in your local Antigravity runtime and paste the output below, or connect a local \`agy\` binary.`,
  runAntigravityAcpNative
);

export const claudeCodeAdapter = createRelayOrNativeAdapter(
  'claude_code_headless',
  (cfg) =>
    `Official Anthropic Claude Code adapter (${cfg.cliCommand ?? 'claude -p --output-format stream-json'}) is operating in compliant Manual Relay mode. Run this context in your local Claude Code session and paste the output below, or connect a local \`claude\` binary.`,
  runClaudeCodeNative
);

export function checkNativeCliAuthStatus(
  runtimeType: AdapterRuntimeType,
  resolvedPath: string
): Promise<{ checked: boolean; authenticated: boolean; detail?: string }> {
  if (runtimeType !== 'codex_acp' && runtimeType !== 'claude_code_headless') {
    return Promise.resolve({ checked: false, authenticated: true });
  }

  const args = runtimeType === 'claude_code_headless' ? ['auth', 'status'] : ['login', 'status'];

  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnResolvedBinary(resolvedPath, args, resolveNativeWorkspaceCwd());
    } catch {
      resolve({ checked: false, authenticated: true });
      return;
    }
    let output = '';
    let outputBytes = 0;
    const maxAuthOutputBytes = 64 * 1024;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      resolve({ checked: false, authenticated: true });
    }, 4000);
    timer.unref();

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits immediately
    });
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    const appendOutput = (d: string) => {
      if (settled || outputBytes >= maxAuthOutputBytes) return;
      const remaining = maxAuthOutputBytes - outputBytes;
      const buf = Buffer.from(d, 'utf-8');
      const slice = buf.subarray(0, remaining);
      outputBytes += slice.length;
      output += slice.toString('utf-8');
    };
    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ checked: false, authenticated: true });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = output.trim();

      if (runtimeType === 'claude_code_headless') {
        try {
          const parsed = JSON.parse(text) as {
            loggedIn?: boolean;
            authMethod?: string;
            email?: string;
            subscriptionType?: string;
          };
          const loggedIn = Boolean(parsed.loggedIn);
          const summary = loggedIn
            ? [parsed.subscriptionType, parsed.authMethod, parsed.email].filter(Boolean).join(' · ') ||
              'Logged in to Claude Code'
            : 'Not signed in';
          resolve({ checked: true, authenticated: loggedIn, detail: summary });
          return;
        } catch {
          // Fall through to text check
        }
      }

      const loggedIn = code === 0 && /logged in/i.test(text);
      resolve({
        checked: true,
        authenticated: loggedIn,
        detail: text || undefined,
      });
    });
    child.stdin.end();
  });
}

export function launchNativeCliLogin(
  runtimeType: AdapterRuntimeType,
  resolvedPath: string
): boolean {
  if (
    runtimeType !== 'codex_acp' &&
    runtimeType !== 'antigravity_sdk' &&
    runtimeType !== 'claude_code_headless'
  ) {
    return false;
  }

  const loginArgs =
    runtimeType === 'claude_code_headless' ? ['auth', 'login'] : ['login'];
  const env = buildChildCliEnv();

  if (process.platform === 'win32') {
    assertSafeWindowsCmdArgs([resolvedPath, ...loginArgs]);
    const comspec = process.env.ComSpec || 'cmd.exe';
    const child = spawn(comspec, ['/c', 'start', '""', resolvedPath, ...loginArgs], {
      detached: true,
      env,
      stdio: 'ignore',
      shell: false,
    });
    child.unref();
    return true;
  }

  const child = spawn(resolvedPath, loginArgs, {
    detached: true,
    env,
    stdio: 'ignore',
    shell: false,
  });
  child.unref();
  return true;
}
