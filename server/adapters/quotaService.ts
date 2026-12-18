import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  AdapterQuotaSnapshot,
  AgentTokenUsageSummary,
  ProviderAdapterConfig,
  QuotaWindow,
  QuorumStoreState,
  UsageReport,
} from '../../src/shared/types.ts';
import { detectOfficialRuntimeBinary } from './runtimeDetect.ts';

interface CapturedRateLimitEntry {
  windows: QuotaWindow[];
  updatedAt: string;
}

const capturedHttpRateLimits = new Map<string, CapturedRateLimitEntry>();

export function recordHttpRateLimitHeaders(
  adapterId: string,
  headers: Headers,
  provider: 'openai' | 'anthropic'
): void {
  const windows: QuotaWindow[] = [];

  if (provider === 'openai') {
    const remTok = headers.get('x-ratelimit-remaining-tokens');
    const limTok = headers.get('x-ratelimit-limit-tokens');
    const resetTok = headers.get('x-ratelimit-reset-tokens');
    if (remTok && limTok) {
      const rem = Number(remTok);
      const lim = Number(limTok);
      if (Number.isFinite(rem) && Number.isFinite(lim) && lim > 0) {
        const remainingPercent = Math.max(0, Math.min(100, Math.round((rem / lim) * 100)));
        windows.push({
          label: 'TPM Remaining',
          remainingPercent,
          usedPercent: 100 - remainingPercent,
          detail: `${rem.toLocaleString()} / ${lim.toLocaleString()} tokens${resetTok ? ` (resets ${resetTok})` : ''}`,
        });
      }
    }
    const remReq = headers.get('x-ratelimit-remaining-requests');
    const limReq = headers.get('x-ratelimit-limit-requests');
    if (remReq && limReq) {
      const rem = Number(remReq);
      const lim = Number(limReq);
      if (Number.isFinite(rem) && Number.isFinite(lim) && lim > 0) {
        const remainingPercent = Math.max(0, Math.min(100, Math.round((rem / lim) * 100)));
        windows.push({
          label: 'RPM Remaining',
          remainingPercent,
          usedPercent: 100 - remainingPercent,
          detail: `${rem.toLocaleString()} / ${lim.toLocaleString()} requests`,
        });
      }
    }
  } else {
    const remTok = headers.get('anthropic-ratelimit-tokens-remaining');
    const limTok = headers.get('anthropic-ratelimit-tokens-limit');
    const resetTok = headers.get('anthropic-ratelimit-tokens-reset');
    if (remTok && limTok) {
      const rem = Number(remTok);
      const lim = Number(limTok);
      if (Number.isFinite(rem) && Number.isFinite(lim) && lim > 0) {
        const remainingPercent = Math.max(0, Math.min(100, Math.round((rem / lim) * 100)));
        windows.push({
          label: 'Token Rate Window',
          remainingPercent,
          usedPercent: 100 - remainingPercent,
          resetsAt: resetTok || undefined,
          detail: `${rem.toLocaleString()} / ${lim.toLocaleString()} tokens`,
        });
      }
    }
  }

  if (windows.length > 0) {
    capturedHttpRateLimits.set(adapterId, {
      windows,
      updatedAt: new Date().toISOString(),
    });
  }
}

interface CachedAgyUsage {
  windows: QuotaWindow[];
  note?: string;
  fetchedAtMs: number;
}

const AGY_USAGE_CACHE_TTL_MS = 60_000;
let agyUsageCache: CachedAgyUsage | null = null;

function readAntigravityUsage(forceRefresh = false): Promise<{
  windows: QuotaWindow[];
  note?: string;
}> {
  const bin = detectOfficialRuntimeBinary('agy');
  if (!bin.detected || !bin.resolvedPath) {
    return Promise.resolve({
      windows: [],
      note: 'Install and connect the local agy CLI to inspect live quota windows.',
    });
  }

  if (
    !forceRefresh &&
    agyUsageCache &&
    Date.now() - agyUsageCache.fetchedAtMs < AGY_USAGE_CACHE_TTL_MS
  ) {
    return Promise.resolve({
      windows: agyUsageCache.windows,
      note: agyUsageCache.note,
    });
  }

  return new Promise((resolve) => {
    execFile(
      bin.resolvedPath!,
      ['usage'],
      { encoding: 'utf-8', timeout: 20_000, windowsHide: true },
      (err, stdout) => {
        if (err && !stdout) {
          resolve({
            windows: agyUsageCache?.windows ?? [],
            note: 'Unable to query `agy usage` right now (sign in with `agy login` if needed).',
          });
          return;
        }

        const windows: QuotaWindow[] = [];
        for (const rawLine of (stdout || '').split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const parts = line.split('\t').map((p) => p.trim());
          if (parts.length >= 3) {
            const pctMatch = parts[2].match(/(\d+(?:\.\d+)?)%/);
            if (pctMatch) {
              const remainingPercent = Math.max(0, Math.min(100, Number(pctMatch[1])));
              windows.push({
                label: `${parts[0]} · ${parts[1].replace(/\s*Remaining$/i, '')}`,
                remainingPercent,
                usedPercent: Math.max(0, Math.min(100, 100 - remainingPercent)),
                resetsAt: parts[3] || undefined,
              });
            }
          }
        }
        const result = {
          windows,
          note:
            windows.length === 0
              ? 'No quota lines returned by `agy usage`.'
              : undefined,
        };
        if (windows.length > 0) {
          agyUsageCache = { ...result, fetchedAtMs: Date.now() };
        }
        resolve(result);
      }
    );
  });
}

function readCodexLocalRateLimits(): {
  planLabel?: string;
  windows: QuotaWindow[];
  note?: string;
} {
  try {
    const sessionsRoot = path.join(os.homedir(), '.codex', 'sessions');
    if (!fs.existsSync(sessionsRoot)) {
      return {
        windows: [],
        note: 'Run at least one Codex turn locally to populate rate-limit telemetry.',
      };
    }

    const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 4) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          candidates.push({ filePath: full, mtimeMs: fs.statSync(full).mtimeMs });
        }
      }
    };
    walk(sessionsRoot, 0);
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const file of candidates.slice(0, 5)) {
      const lines = fs.readFileSync(file.filePath, 'utf-8').trim().split(/\r?\n/).reverse();
      for (const line of lines) {
        if (!line.includes('rate_limits')) continue;
        try {
          const parsed = JSON.parse(line) as {
            payload?: {
              rate_limits?: {
                plan_type?: string | null;
                primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
                secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
              };
            };
          };
          const rl = parsed.payload?.rate_limits;
          if (!rl) continue;
          const windows: QuotaWindow[] = [];

          const pushWindow = (
            raw: { used_percent?: number; window_minutes?: number; resets_at?: number } | undefined,
            fallbackLabel: string
          ) => {
            if (!raw || typeof raw.used_percent !== 'number') return;
            const used = Math.max(0, Math.min(100, raw.used_percent));
            const remaining = Math.max(0, Math.min(100, 100 - used));
            const mins = raw.window_minutes;
            const windowName =
              mins === 300
                ? '5-Hour Window'
                : mins === 10080
                  ? 'Weekly Window'
                  : mins
                    ? `${Math.round(mins / 60)}h Window`
                    : fallbackLabel;
            windows.push({
              label: windowName,
              remainingPercent: remaining,
              usedPercent: used,
              resetsAt:
                typeof raw.resets_at === 'number'
                  ? new Date(raw.resets_at * 1000).toISOString()
                  : undefined,
            });
          };

          pushWindow(rl.primary, 'Primary Window');
          pushWindow(rl.secondary, 'Secondary Window');

          if (windows.length > 0) {
            return {
              planLabel: rl.plan_type ? `ChatGPT ${rl.plan_type}` : undefined,
              windows,
            };
          }
        } catch {
          // Continue scanning
        }
      }
    }

    return {
      windows: [],
      note: 'No Codex rate-limit telemetry found yet in local sessions.',
    };
  } catch {
    return {
      windows: [],
      note: 'Unable to read local Codex session telemetry.',
    };
  }
}

export async function buildUsageReport(
  store: QuorumStoreState,
  roomId?: string,
  forceRefresh = false
): Promise<UsageReport> {
  const now = new Date().toISOString();

  // Aggregate Quorum-tracked session token usage per adapter across the target room(s)
  const targetRooms = roomId
    ? store.rooms.filter((r) => r.id === roomId)
    : store.rooms;

  const adapterTotals = new Map<
    string,
    { inputTokens: number; outputTokens: number; turns: number }
  >();
  const seatedAdapterIds = new Set<string>();
  for (const room of targetRooms) {
    for (const ag of room.agents) {
      seatedAdapterIds.add(ag.adapterId);
    }
    for (const msg of room.messages) {
      if (msg.senderType !== 'agent' || !msg.adapterId) continue;
      const cur = adapterTotals.get(msg.adapterId) ?? {
        inputTokens: 0,
        outputTokens: 0,
        turns: 0,
      };
      cur.inputTokens += msg.usage?.inputTokens ?? 0;
      cur.outputTokens += msg.usage?.outputTokens ?? 0;
      cur.turns += 1;
      adapterTotals.set(msg.adapterId, cur);
    }
  }

  // Only show adapters that are onboarded/connected AND (when viewing a room) used by players in this chat
  const relevantAdapters = store.adapters.filter((ad) => {
    if (!ad.isEnabled || ad.runtimeType === 'manual_relay') return false;
    const isOnboarded = ad.status === 'ready' || ad.status === 'relay_ready';
    if (!isOnboarded) return false;
    if (roomId) {
      return seatedAdapterIds.has(ad.id);
    }
    return true;
  });

  const needsAgy = relevantAdapters.some((ad) => ad.runtimeType === 'antigravity_sdk');
  const needsCodex = relevantAdapters.some((ad) => ad.runtimeType === 'codex_acp');

  const agyUsage = needsAgy
    ? await readAntigravityUsage(forceRefresh)
    : { windows: [] as QuotaWindow[] };
  const codexLimits = needsCodex
    ? readCodexLocalRateLimits()
    : { windows: [] as QuotaWindow[] };

  const adapterSnapshots: AdapterQuotaSnapshot[] = relevantAdapters.map(
    (ad: ProviderAdapterConfig) => {
      const totals = adapterTotals.get(ad.id) ?? {
        inputTokens: 0,
        outputTokens: 0,
        turns: 0,
      };

      if (ad.runtimeType === 'antigravity_sdk') {
        return {
          adapterId: ad.id,
          adapterName: ad.name,
          provider: ad.provider,
          source: agyUsage.windows.length > 0 ? 'live_cli' : 'session_tokens',
          windows: agyUsage.windows,
          sessionInputTokens: totals.inputTokens,
          sessionOutputTokens: totals.outputTokens,
          sessionTurns: totals.turns,
          updatedAt: now,
          note: agyUsage.note,
        };
      }

      if (ad.runtimeType === 'codex_acp') {
        return {
          adapterId: ad.id,
          adapterName: ad.name,
          provider: ad.provider,
          source: codexLimits.windows.length > 0 ? 'local_telemetry' : 'session_tokens',
          planLabel: codexLimits.planLabel,
          windows: codexLimits.windows,
          sessionInputTokens: totals.inputTokens,
          sessionOutputTokens: totals.outputTokens,
          sessionTurns: totals.turns,
          updatedAt: now,
          note: codexLimits.note,
        };
      }

      if (ad.runtimeType === 'openai_api' || ad.runtimeType === 'anthropic_api') {
        const captured = capturedHttpRateLimits.get(ad.id);
        return {
          adapterId: ad.id,
          adapterName: ad.name,
          provider: ad.provider,
          source: captured ? 'http_headers' : 'session_tokens',
          windows: captured?.windows ?? [],
          sessionInputTokens: totals.inputTokens,
          sessionOutputTokens: totals.outputTokens,
          sessionTurns: totals.turns,
          updatedAt: captured?.updatedAt ?? now,
          note: captured
            ? 'Live TPM/RPM rate-limit window from last API call (billing dollar balance is managed on vendor dashboard).'
            : 'Vendors do not expose remaining dollar balance via chat APIs; live TPM/RPM window appears after a turn runs.',
        };
      }

      if (ad.runtimeType === 'gemini_sdk') {
        return {
          adapterId: ad.id,
          adapterName: ad.name,
          provider: ad.provider,
          source: 'session_tokens',
          windows: [],
          sessionInputTokens: totals.inputTokens,
          sessionOutputTokens: totals.outputTokens,
          sessionTurns: totals.turns,
          updatedAt: now,
          note: 'Gemini API tracks per-turn tokens below; remaining account quota is managed in Google AI Studio.',
        };
      }

      return {
        adapterId: ad.id,
        adapterName: ad.name,
        provider: ad.provider,
        source: 'session_tokens',
        windows: [],
        sessionInputTokens: totals.inputTokens,
        sessionOutputTokens: totals.outputTokens,
        sessionTurns: totals.turns,
        updatedAt: now,
        note:
          ad.runtimeType === 'ollama_http'
            ? 'Local hardware execution — no external token quota.'
            : ad.runtimeType === 'manual_relay'
              ? 'Manual Relay — zero API token consumption in Quorum.'
              : 'Claude Code CLI does not expose remaining subscription % externally; showing Quorum session tokens.',
      };
    });

  const roomAgents: AgentTokenUsageSummary[] = [];
  for (const room of targetRooms) {
    for (const ag of room.agents) {
      const ad = store.adapters.find((a) => a.id === ag.adapterId);
      let inputTokens = 0;
      let outputTokens = 0;
      let turns = 0;
      for (const msg of room.messages) {
        if (msg.senderType === 'agent' && msg.senderId === ag.id) {
          inputTokens += msg.usage?.inputTokens ?? 0;
          outputTokens += msg.usage?.outputTokens ?? 0;
          turns += 1;
        }
      }
      roomAgents.push({
        agentId: ag.id,
        agentName: ag.name,
        role: ag.role,
        adapterId: ag.adapterId,
        adapterName: ad?.name ?? ag.adapterId,
        model: ag.model,
        reasoningLevel: ag.reasoningLevel ?? 'auto',
        inputTokens,
        outputTokens,
        turns,
      });
    }
  }

  return {
    generatedAt: now,
    adapters: adapterSnapshots,
    roomAgents,
  };
}
