import fs from 'fs';
import http from 'http';
import type { DaemonManifest } from './daemon.ts';
import type {
  ApprovalRequest,
  Message,
  PlayerProfile,
  QuorumStoreState,
  Room,
  WorkspaceFileEntry,
} from '../src/shared/types.ts';

export type DaemonRequestFn = <T>(
  manifest: DaemonManifest,
  method: string,
  apiPath: string,
  body?: unknown
) => Promise<{ status: number; transport: 'unix_socket' | 'loopback_http'; data: T }>;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function writeRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) return;
  writeRpc({ jsonrpc: '2.0', id, result });
}

function sendError(
  id: string | number | null | undefined,
  code: number,
  message: string
): void {
  if (id === undefined) return;
  writeRpc({ jsonrpc: '2.0', id, error: { code, message } });
}

function startStdioLineLoop(onMessage: (req: JsonRpcRequest) => Promise<void>): void {
  let buffer = '';
  let inFlight = 0;
  let stdinEnded = false;

  const maybeExit = () => {
    if (stdinEnded && inFlight === 0) {
      process.exit(0);
    }
  };

  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(line) as JsonRpcRequest;
      } catch {
        sendError(null, -32700, 'Parse error');
        continue;
      }
      inFlight += 1;
      void onMessage(parsed).finally(() => {
        inFlight -= 1;
        maybeExit();
      });
    }
  });
  process.stdin.on('end', () => {
    if (buffer.trim()) {
      const line = buffer.trim();
      buffer = '';
      try {
        const parsed = JSON.parse(line) as JsonRpcRequest;
        inFlight += 1;
        void onMessage(parsed).finally(() => {
          inFlight -= 1;
          maybeExit();
        });
      } catch {
        sendError(null, -32700, 'Parse error');
      }
    }
    stdinEnded = true;
    maybeExit();
  });
}

export const MCP_TOOLS = [
  {
    name: 'quorum_list_players',
    description: 'List or search registered AI player personas in the running Quorum daemon.',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Optional name, role, or tag filter.' },
      },
    },
  },
  {
    name: 'quorum_list_rooms',
    description: 'List collaboration rooms, active modes, participants, and pending approval counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'quorum_get_room',
    description: 'Inspect a specific collaboration room, its messages, queue, and pending relay.',
    inputSchema: {
      type: 'object',
      properties: { roomId: { type: 'string' } },
      required: ['roomId'],
    },
  },
  {
    name: 'quorum_send_prompt',
    description: 'Post a human conductor prompt into a Quorum room and optionally queue/run turns.',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string' },
        content: { type: 'string' },
        mentionedAgentIds: { type: 'array', items: { type: 'string' } },
        autoRun: { type: 'boolean' },
      },
      required: ['roomId', 'content'],
    },
  },
  {
    name: 'quorum_submit_relay',
    description: 'Submit a Manual Relay response for a paused agent turn in a Quorum room.',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string' },
        content: { type: 'string' },
        continueQueue: { type: 'boolean' },
      },
      required: ['roomId', 'content'],
    },
  },
  {
    name: 'quorum_list_workspace_files',
    description: 'List files inside Quorum confined sandbox workspace (.quorum-data/workspace).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'quorum_read_workspace_file',
    description: 'Read a file from Quorum confined sandbox workspace.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
];

export function runMcpStdioBridge(
  manifest: DaemonManifest,
  daemonRequest: DaemonRequestFn
): void {
  startStdioLineLoop(async (req) => {
    const { id, method, params = {} } = req;
    if (!method) {
      sendError(id, -32600, 'Invalid Request');
      return;
    }

    try {
      if (method === 'initialize') {
        sendResult(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'quorum', version: '0.1.0' },
        });
        return;
      }

      if (method === 'notifications/initialized') {
        return;
      }

      if (method === 'ping') {
        sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        sendResult(id, { tools: MCP_TOOLS });
        return;
      }

      if (method === 'tools/call') {
        const toolName = String(params.name || '');
        const args = (params.arguments as Record<string, unknown>) || {};
        const okText = (data: unknown) =>
          sendResult(id, {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          });
        const errText = (message: string) =>
          sendResult(id, {
            isError: true,
            content: [{ type: 'text', text: message }],
          });

        switch (toolName) {
          case 'quorum_list_players': {
            const res = await daemonRequest<{ players: PlayerProfile[] }>(
              manifest,
              'GET',
              '/api/v1/players'
            );
            const q = String(args.search || '').trim().toLowerCase().replace(/^#+/, '');
            const filtered = q
              ? res.data.players.filter(
                  (p) =>
                    p.name.toLowerCase().includes(q) ||
                    p.role.toLowerCase().includes(q) ||
                    (p.tags ?? []).some((t) => t.toLowerCase().includes(q))
                )
              : res.data.players;
            okText({ players: filtered });
            return;
          }
          case 'quorum_list_rooms': {
            const res = await daemonRequest<QuorumStoreState>(manifest, 'GET', '/api/v1/state');
            okText({
              rooms: res.data.rooms.map((r) => ({
                id: r.id,
                title: r.title,
                mode: r.mode,
                runState: r.runState,
                agents: r.agents.map((a) => ({ id: a.id, name: a.name, role: a.role })),
                pendingApprovals: res.data.approvals.filter(
                  (a) => a.roomId === r.id && a.status === 'pending'
                ).length,
              })),
            });
            return;
          }
          case 'quorum_get_room': {
            const roomId = String(args.roomId || '');
            const res = await daemonRequest<QuorumStoreState>(manifest, 'GET', '/api/v1/state');
            const room = res.data.rooms.find((r) => r.id === roomId);
            if (!room) {
              errText(`Room not found: ${roomId}`);
              return;
            }
            okText({
              room,
              approvals: res.data.approvals.filter((a) => a.roomId === roomId),
            });
            return;
          }
          case 'quorum_send_prompt': {
            const roomId = String(args.roomId || '');
            const res = await daemonRequest<Record<string, unknown>>(
              manifest,
              'POST',
              `/api/v1/rooms/${encodeURIComponent(roomId)}/messages`,
              {
                content: String(args.content || ''),
                mentionedAgentIds: Array.isArray(args.mentionedAgentIds)
                  ? args.mentionedAgentIds
                  : undefined,
                autoRun: args.autoRun ?? true,
              }
            );
            if (res.status >= 400) {
              errText(JSON.stringify(res.data));
              return;
            }
            okText(res.data);
            return;
          }
          case 'quorum_submit_relay': {
            const roomId = String(args.roomId || '');
            const res = await daemonRequest<Record<string, unknown>>(
              manifest,
              'POST',
              `/api/v1/rooms/${encodeURIComponent(roomId)}/conduct/relay`,
              {
                content: String(args.content || ''),
                continueQueue: Boolean(args.continueQueue),
              }
            );
            if (res.status >= 400) {
              errText(JSON.stringify(res.data));
              return;
            }
            okText(res.data);
            return;
          }
          case 'quorum_list_workspace_files': {
            const res = await daemonRequest<{ workspaceRoot: string; files: WorkspaceFileEntry[] }>(
              manifest,
              'GET',
              '/api/v1/workspace/files'
            );
            okText(res.data);
            return;
          }
          case 'quorum_read_workspace_file': {
            const filePath = String(args.path || '');
            const res = await daemonRequest<Record<string, unknown>>(
              manifest,
              'GET',
              `/api/v1/workspace/file?path=${encodeURIComponent(filePath)}`
            );
            if (res.status >= 400) {
              errText(JSON.stringify(res.data));
              return;
            }
            okText(res.data);
            return;
          }
          default:
            sendError(id, -32601, `Unknown tool: ${toolName}`);
            return;
        }
      }

      sendError(id, -32601, `Method not found: ${method}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendError(id, -32000, msg);
    }
  });
}

function subscribeRoomSse(
  manifest: DaemonManifest,
  roomId: string,
  onEvent: (event: Record<string, unknown>) => void,
  onStreamEnd: (err?: Error) => void,
  onConnected?: () => void,
  onConnectError?: (err: Error) => void,
  connectTimeoutMs = 5000
): () => void {
  const apiPath = `/api/v1/rooms/${encodeURIComponent(roomId)}/events`;
  const headers = {
    Accept: 'text/event-stream',
    Authorization: `Bearer ${manifest.token}`,
  };

  let options: http.RequestOptions;
  if (manifest.socketPath && fs.existsSync(manifest.socketPath)) {
    options = { socketPath: manifest.socketPath, path: apiPath, method: 'GET', headers };
  } else {
    const parsedUrl = new URL(apiPath, manifest.baseUrl);
    options = {
      hostname: parsedUrl.hostname,
      port: Number(parsedUrl.port) || manifest.port,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      headers,
    };
  }

  let closed = false;
  let connectedSettled = false;

  const failConnect = (err: Error) => {
    if (connectedSettled) return;
    connectedSettled = true;
    clearTimeout(connectTimer);
    onConnectError?.(err);
  };

  const connectTimer = setTimeout(() => {
    if (closed || connectedSettled) return;
    closed = true;
    req.destroy();
    failConnect(new Error(`SSE subscription timed out after ${connectTimeoutMs}ms`));
  }, connectTimeoutMs);

  const req = http.request(options, (res) => {
    const status = res.statusCode ?? 200;
    if (status >= 400) {
      res.resume();
      closed = true;
      req.destroy();
      failConnect(new Error(`SSE subscription failed (HTTP ${status})`));
      return;
    }

    if (!connectedSettled) {
      connectedSettled = true;
      clearTimeout(connectTimer);
      onConnected?.();
    }

    let buffer = '';
    res.setEncoding('utf-8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        for (const line of frame.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            onEvent(JSON.parse(raw) as Record<string, unknown>);
          } catch {
            // Ignore malformed SSE event
          }
        }
      }
    });
    res.on('error', (err) => {
      clearTimeout(connectTimer);
      if (!closed) {
        closed = true;
        onStreamEnd(err instanceof Error ? err : new Error(String(err)));
      }
    });
    res.on('end', () => {
      clearTimeout(connectTimer);
      if (!closed) {
        closed = true;
        onStreamEnd();
      }
    });
  });

  req.on('error', (err) => {
    clearTimeout(connectTimer);
    const error = err instanceof Error ? err : new Error(String(err));
    if (!connectedSettled) {
      closed = true;
      failConnect(error);
      return;
    }
    if (!closed) {
      closed = true;
      onStreamEnd(error);
    }
  });
  req.end();

  return () => {
    closed = true;
    clearTimeout(connectTimer);
    req.destroy();
  };
}

export function runAcpStdioBridge(
  manifest: DaemonManifest,
  daemonRequest: DaemonRequestFn,
  bridgeOptions: { sseConnectTimeoutMs?: number } = {}
): void {
  startStdioLineLoop(async (req) => {
    const { id, method, params = {} } = req;
    if (!method) {
      sendError(id, -32600, 'Invalid Request');
      return;
    }

    try {
      if (method === 'initialize') {
        sendResult(id, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: 'quorum', version: '0.1.0' },
        });
        return;
      }

      if (method === 'session/new') {
        const meta = (params._meta as Record<string, unknown> | undefined) ?? {};
        const requestedRoomId = typeof meta.roomId === 'string' ? meta.roomId : undefined;
        const stateRes = await daemonRequest<QuorumStoreState>(manifest, 'GET', '/api/v1/state');
        if (stateRes.status !== 200) {
          sendError(id, -32000, `Daemon error (${stateRes.status})`);
          return;
        }

        if (requestedRoomId && stateRes.data.rooms.some((r) => r.id === requestedRoomId)) {
          sendResult(id, { sessionId: requestedRoomId });
          return;
        }

        const existingRoom = stateRes.data.rooms[0];
        if (existingRoom && meta.reuseExisting !== false) {
          sendResult(id, { sessionId: existingRoom.id });
          return;
        }

        const starterPlayers = stateRes.data.players.slice(0, 2).map((p) => ({
          playerId: p.id,
          name: p.name,
          role: p.role,
          seniority: p.seniority,
          tags: p.tags ?? [],
          customInstructions: p.description,
          adapterId: p.adapterId,
          model: p.model,
          permissions: p.permissions,
          isSupervisor: p.isSupervisor,
        }));
        const created = await daemonRequest<{ room: Room }>(manifest, 'POST', '/api/v1/rooms', {
          title: 'ACP Collaboration Session',
          mode: 'sequential',
          agents: starterPlayers,
        });
        if (created.status >= 400 || !created.data.room) {
          sendError(id, -32000, 'Failed to create Quorum room for ACP session.');
          return;
        }
        sendResult(id, { sessionId: created.data.room.id });
        return;
      }

      if (method === 'session/load') {
        const sessionId = String(params.sessionId || '');
        const stateRes = await daemonRequest<QuorumStoreState>(manifest, 'GET', '/api/v1/state');
        if (!stateRes.data.rooms.some((r) => r.id === sessionId)) {
          sendError(id, -32001, `Unknown ACP session/room: ${sessionId}`);
          return;
        }
        sendResult(id, {});
        return;
      }

      if (method === 'session/cancel') {
        const sessionId = String(params.sessionId || '');
        await daemonRequest(
          manifest,
          'POST',
          `/api/v1/rooms/${encodeURIComponent(sessionId)}/interrupt`
        );
        sendResult(id, {});
        return;
      }

      if (method === 'session/prompt') {
        const sessionId = String(params.sessionId || '');
        const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
        const text = promptBlocks
          .map((block) =>
            block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
              ? (block as { text: string }).text
              : ''
          )
          .filter(Boolean)
          .join('\n')
          .trim();

        if (!text) {
          sendError(id, -32602, 'Prompt text is required.');
          return;
        }

        const emitChunk = (chunkText: string) => {
          writeRpc({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: chunkText },
              },
            },
          });
        };

        await new Promise<void>((resolve, reject) => {
          let finished = false;
          let sseConnected = false;
          let lastRunError: string | null = null;
          let resolveConnected!: () => void;
          let rejectConnected!: (err: Error) => void;
          const connectedPromise = new Promise<void>((resConn, rejConn) => {
            resolveConnected = resConn;
            rejectConnected = rejConn;
          });
          // Avoid unhandled rejection noise if fail() rejects the outer promise first
          connectedPromise.catch(() => undefined);

          const finish = (stopReason: string) => {
            if (finished) return;
            finished = true;
            unsubscribe();
            sendResult(id, { stopReason });
            resolve();
          };

          const fail = (err: Error) => {
            if (finished) return;
            finished = true;
            unsubscribe();
            reject(err);
          };

          const unsubscribe = subscribeRoomSse(
            manifest,
            sessionId,
            (evt) => {
              const type = String(evt.type || '');
              if (type === 'connected') {
                sseConnected = true;
                resolveConnected();
                return;
              }
              if (type === 'turn.started') {
                const msg = evt.message as Message | undefined;
                if (msg) {
                  emitChunk(`\n**${msg.senderName}${msg.role ? ` (${msg.role})` : ''}:**\n`);
                }
              } else if (type === 'turn.delta' && typeof evt.delta === 'string') {
                emitChunk(evt.delta);
              } else if (type === 'relay.required') {
                const reason = String(evt.reason || 'Manual relay required.');
                emitChunk(`\n[Manual Relay Required] ${reason}\n`);
                finish('pause_turn');
              } else if (type === 'approval.requested') {
                const approval = evt.approval as ApprovalRequest | undefined;
                emitChunk(
                  `\n[Approval Gate] ${approval?.title ?? 'Human approval required'} (${approval?.id ?? ''})\n`
                );
              } else if (type === 'turn.completed') {
                const msg = evt.message as Message | undefined;
                if (msg?.status === 'error' && msg.content) {
                  lastRunError = msg.content;
                }
              } else if (type === 'run.error') {
                lastRunError = String(evt.error || 'Run failed.');
                emitChunk(`\n[Error] ${lastRunError}\n`);
              } else if (type === 'run.done') {
                const rs = String(evt.runState || 'idle');
                if (lastRunError !== null) {
                  fail(new Error(lastRunError));
                } else {
                  finish(rs === 'interrupted' ? 'cancelled' : 'end_turn');
                }
              }
            },
            (streamErr) => {
              fail(
                streamErr ??
                  new Error(
                    sseConnected
                      ? 'SSE stream terminated unexpectedly before run completion.'
                      : 'SSE connection closed before subscription was established.'
                  )
              );
            },
            () => {
              sseConnected = true;
              resolveConnected();
            },
            (err) => {
              rejectConnected(err);
              fail(err);
            },
            bridgeOptions.sseConnectTimeoutMs ?? 5000
          );

          void connectedPromise
            .then(() =>
              daemonRequest<{ plannedTurns?: unknown[] }>(
                manifest,
                'POST',
                `/api/v1/rooms/${encodeURIComponent(sessionId)}/messages`,
                { content: text, autoRun: true }
              )
            )
            .then((postRes) => {
              if (postRes.status >= 400) {
                fail(new Error(`Failed to submit prompt (HTTP ${postRes.status})`));
                return;
              }
              if (Array.isArray(postRes.data.plannedTurns) && postRes.data.plannedTurns.length === 0) {
                emitChunk(
                  'Message recorded in room (Manual Conductor mode — no automatic turns queued).\n'
                );
                finish('end_turn');
              }
            })
            .catch((err) => {
              fail(err instanceof Error ? err : new Error(String(err)));
            });
        });
        return;
      }

      sendError(id, -32601, `Method not found: ${method}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendError(id, -32000, msg);
    }
  });
}
