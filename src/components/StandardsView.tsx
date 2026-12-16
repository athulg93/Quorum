import React, { useEffect, useState } from 'react';
import { Check, Copy, ShieldCheck, Terminal } from 'lucide-react';
import { api, type DaemonInfo } from '../api/client';
import type { AuditEvent, Room } from '../shared/types';

interface StandardsViewProps {
  rooms: Room[];
  activeRoomId: string | null;
  auditEvents: AuditEvent[];
}

const SDK_SNIPPET = `// Quorum Public API & SDK Example (Apache 2.0)
// Core orchestration is provider-neutral and HTTP/SSE accessible.

// 1. Register a multi-agent collaboration room
const { room } = await fetch('/api/v1/rooms', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    title: 'API Security Review',
    mode: 'manual_conductor',
    agents: [
      { name: 'Elena', role: 'Software Architect', adapterId: 'adapter_codex_acp' },
      { name: 'Marcus', role: 'Security Reviewer', adapterId: 'adapter_claude_code' },
      { name: 'Devon', role: 'Code Reviewer', adapterId: 'adapter_ollama' }
    ]
  })
}).then(r => r.json());

// 2. Subscribe to real-time ACP/A2A lifecycle events via SSE
const stream = new EventSource(\`/api/v1/rooms/\${room.id}/events\`);
stream.onmessage = (e) => console.log('Quorum Event:', JSON.parse(e.data));

// 3. Manually conduct the next speaker with a directed handoff
await fetch(\`/api/v1/rooms/\${room.id}/conduct/prompt-agent\`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    agentId: room.agents[0].id,
    directive: 'Draft the idempotency contract for review.'
  })
});`;

export function StandardsView({ rooms, activeRoomId, auditEvents }: StandardsViewProps) {
  const [selectedRoomId, setSelectedRoomId] = useState<string>(
    activeRoomId ?? rooms[0]?.id ?? ''
  );
  const [a2aCards, setA2aCards] = useState<Record<string, unknown>[]>([]);
  const [loadingCards, setLoadingCards] = useState(false);
  const [daemonInfo, setDaemonInfo] = useState<DaemonInfo | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getDaemonInfo()
      .then((res) => {
        if (!cancelled) setDaemonInfo(res.daemon);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedRoomId) return;
    let cancelled = false;
    setLoadingCards(true);
    api
      .getA2ACards(selectedRoomId)
      .then((res) => {
        if (!cancelled) setA2aCards(res.agentCards);
      })
      .catch(() => {
        if (!cancelled) setA2aCards([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingCards(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRoomId]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // Ignore
    }
  };

  const recentAcpEvents = auditEvents.filter((e) => e.protocol === 'ACP').slice(0, 6);

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full bg-white overflow-hidden">
      <header className="h-14 shrink-0 px-6 border-b border-slate-200 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-slate-400">Quorum</span>
          <span className="text-slate-300">/</span>
          <h1 className="font-display font-semibold text-slate-900">Open Standards & SDK</h1>
        </div>
        <span className="text-xs font-mono text-slate-500">Apache 2.0 · ACP · MCP · A2A</span>
      </header>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-5xl space-y-8">
          {/* Phase 1: Local Daemon Security & CLI Foundation */}
          <section className="space-y-3">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-600" />
                  <span>Local Daemon Security & CLI Foundation</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  All local IDE clients, MCP/ACP bridges, and CLI tools authenticate via an ephemeral 256-bit bearer token (0600 manifest) with strict Origin/Host protection and optional POSIX Unix socket IPC.
                </p>
              </div>
              {daemonInfo && (
                <span className="text-xs font-mono text-emerald-700 whitespace-nowrap">
                  PID {daemonInfo.pid} · Auth Enforced
                </span>
              )}
            </div>

            {daemonInfo && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50 space-y-1">
                  <div className="text-[11px] font-medium text-slate-500">HTTP Bind Address</div>
                  <div className="font-mono text-slate-900">
                    {daemonInfo.host}:{daemonInfo.port}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {daemonInfo.localOnly
                      ? 'Loopback-only (local machine)'
                      : 'Use `quorum start` on desktop for 127.0.0.1 loopback'}
                  </div>
                </div>
                <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50 space-y-1">
                  <div className="text-[11px] font-medium text-slate-500">Local IPC Socket (0600)</div>
                  <div className="font-mono text-slate-900 truncate" title={daemonInfo.socketPath ?? 'Disabled'}>
                    {daemonInfo.socketPath ?? 'Loopback HTTP only'}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Zero-TCP OS-permissioned IPC for CLI & IDE bridges
                  </div>
                </div>
                <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50 space-y-1">
                  <div className="text-[11px] font-medium text-slate-500">Discovery Manifest (0600)</div>
                  <div
                    className="font-mono text-slate-900 truncate"
                    title={daemonInfo.manifestPaths[0] ?? 'Not written'}
                  >
                    {daemonInfo.manifestPaths[0] ?? '.quorum-data/daemon.json'}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Auto-discovered by CLI · Ephemeral token never exposed to web UI
                  </div>
                </div>
              </div>
            )}

            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700 flex items-center gap-1.5">
                  <Terminal className="w-3.5 h-3.5 text-slate-500" />
                  <span>Quorum CLI Commands</span>
                </span>
                <span className="font-mono text-[11px] text-slate-500">bin/quorum.ts</span>
              </div>
              <div className="divide-y divide-slate-100 bg-white text-xs">
                {[
                  {
                    key: 'cli_status',
                    cmd: 'npm run quorum -- status',
                    desc: 'Verify daemon health, Unix socket IPC, and workspace counts',
                  },
                  {
                    key: 'cli_start',
                    cmd: 'npm run quorum -- start --host 127.0.0.1 --port 3000',
                    desc: 'Launch Quorum bound strictly to local loopback (127.0.0.1)',
                  },
                  {
                    key: 'cli_players',
                    cmd: 'npm run quorum -- players --search #legal',
                    desc: 'Search registered Players by name or #tag over authenticated IPC',
                  },
                  {
                    key: 'cli_rooms',
                    cmd: 'npm run quorum -- rooms',
                    desc: 'List active collaboration chats and pending approval gates',
                  },
                ].map((item) => (
                  <div
                    key={item.key}
                    className="px-4 py-2.5 flex items-center justify-between gap-4 flex-wrap"
                  >
                    <div className="min-w-0">
                      <code className="font-mono text-slate-900">{item.cmd}</code>
                      <p className="text-[11px] text-slate-500 mt-0.5">{item.desc}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyText(item.key, item.cmd)}
                      className="h-7 inline-flex items-center gap-1 px-2.5 text-[11px] font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer shrink-0"
                    >
                      {copiedKey === item.key ? (
                        <Check className="w-3 h-3 text-emerald-600" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      <span>{copiedKey === item.key ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </section>

          {/* Open Standards Architecture Table */}
          <section className="space-y-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Open Protocol Alignment
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Quorum aligns each architectural boundary with complementary open standards instead of inventing proprietary lock-in protocols.
              </p>
            </div>

            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500">
                    <th className="py-2.5 px-4">Standard</th>
                    <th className="py-2.5 px-4">Architectural Layer</th>
                    <th className="py-2.5 px-4">How Quorum Uses It</th>
                    <th className="py-2.5 px-4">Core Primitives</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  <tr>
                    <td className="py-3 px-4 font-display font-semibold text-slate-900 whitespace-nowrap">
                      ACP (Agent Client Protocol)
                    </td>
                    <td className="py-3 px-4 text-slate-700">Provider Adapter Layer</td>
                    <td className="py-3 px-4 text-slate-600 leading-relaxed">
                      JSON-RPC 2.0 lifecycle for official local coding runtimes (Codex, Antigravity, Claude Code) with cooperative human permission prompts.
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600">
                      initialize · session/new · session/prompt · session/update · session/request_permission
                    </td>
                  </tr>
                  <tr>
                    <td className="py-3 px-4 font-display font-semibold text-slate-900 whitespace-nowrap">
                      MCP (Model Context Protocol)
                    </td>
                    <td className="py-3 px-4 text-slate-700">Shared Workspace & Tools (Vertical)</td>
                    <td className="py-3 px-4 text-slate-600 leading-relaxed">
                      Vertical grounding connecting agents to sandboxed workspace resources, diffs, and approval-gated file write tools.
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600">
                      resources/read · tools/call · workspace.writeFile
                    </td>
                  </tr>
                  <tr>
                    <td className="py-3 px-4 font-display font-semibold text-slate-900 whitespace-nowrap">
                      A2A (Agent2Agent Protocol)
                    </td>
                    <td className="py-3 px-4 text-slate-700">Multi-Agent Rooms (Horizontal)</td>
                    <td className="py-3 px-4 text-slate-600 leading-relaxed">
                      Horizontal peer discovery via structured Agent Cards, stateful room tasks, and inspectable cross-agent artifacts.
                    </td>
                    <td className="py-3 px-4 font-mono text-[11px] text-slate-600">
                      AgentCard · Task · Message · Artifact
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          {/* Dynamic A2A Agent Card Generator */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Live A2A Agent Cards
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Dynamically generated from the active room roster at{' '}
                  <code className="font-mono text-slate-700">GET /api/v1/rooms/:id/a2a-cards</code>.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={selectedRoomId}
                  onChange={(e) => setSelectedRoomId(e.target.value)}
                  className="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                >
                  {rooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void copyText('a2a', JSON.stringify(a2aCards, null, 2))}
                  className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  {copiedKey === 'a2a' ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedKey === 'a2a' ? 'Copied JSON' : 'Copy JSON'}</span>
                </button>
              </div>
            </div>

            <pre className="max-h-72 overflow-auto p-4 rounded-lg border border-slate-200 bg-slate-50 font-mono text-xs text-slate-800 leading-relaxed">
              {loadingCards
                ? 'Loading A2A Agent Cards...'
                : JSON.stringify(a2aCards, null, 2)}
            </pre>
          </section>

          {/* Recent ACP JSON-RPC Envelopes */}
          {recentAcpEvents.length > 0 && (
            <section className="space-y-3">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Recent ACP JSON-RPC Envelopes
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Live lifecycle and permission messages recorded from your rooms.
                </p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {recentAcpEvents.map((ev) => (
                  <div
                    key={ev.id}
                    className="border border-slate-200 rounded-lg bg-slate-50 overflow-hidden"
                  >
                    <div className="px-3.5 py-2 bg-white border-b border-slate-200 flex items-center justify-between text-xs">
                      <span className="font-mono font-semibold text-slate-800">{ev.method}</span>
                      <span className="text-slate-500 truncate ml-2">{ev.actor}</span>
                    </div>
                    <pre className="p-3 font-mono text-[11px] text-slate-700 overflow-x-auto">
                      {JSON.stringify(ev.payload, null, 2)}
                    </pre>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Public API / SDK Snippet */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Public REST & SDK Extension Layer
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Build custom UIs, CLI clients, workflows, or third-party provider adapters against Quorum’s local API.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void copyText('sdk', SDK_SNIPPET)}
                className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
              >
                {copiedKey === 'sdk' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                <span>{copiedKey === 'sdk' ? 'Copied' : 'Copy Example'}</span>
              </button>
            </div>
            <pre className="p-4 rounded-lg border border-slate-200 bg-slate-50 font-mono text-xs text-slate-800 overflow-x-auto leading-relaxed">
              {SDK_SNIPPET}
            </pre>
          </section>
        </div>
      </div>
    </div>
  );
}
