import React, { useMemo, useState } from 'react';
import { ScrollText, Search } from 'lucide-react';
import type { AuditEvent, Room } from '../shared/types';

interface LogsViewProps {
  rooms: Room[];
  activeRoomId: string | null;
  auditEvents: AuditEvent[];
}

function formatTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function LogsView({ rooms, activeRoomId, auditEvents }: LogsViewProps) {
  const [roomFilter, setRoomFilter] = useState<string>(activeRoomId ?? 'all');
  const [protocolFilter, setProtocolFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const roomTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rooms) map.set(r.id, r.title);
    return map;
  }, [rooms]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return auditEvents.filter((ev) => {
      if (roomFilter !== 'all') {
        if (roomFilter === 'global' && ev.roomId) return false;
        if (roomFilter !== 'global' && ev.roomId !== roomFilter) return false;
      }
      if (protocolFilter !== 'all' && ev.protocol !== protocolFilter) return false;
      if (q) {
        return (
          ev.method.toLowerCase().includes(q) ||
          ev.actor.toLowerCase().includes(q) ||
          ev.summary.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [auditEvents, roomFilter, protocolFilter, query]);

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full bg-white overflow-hidden">
      <header className="h-14 shrink-0 px-6 border-b border-slate-200 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-slate-400">Settings &amp; Dev</span>
          <span className="text-slate-300">/</span>
          <h1 className="font-display font-semibold text-slate-900 flex items-center gap-2">
            <ScrollText className="w-4 h-4 text-slate-500" />
            <span>Protocol &amp; Audit Logs</span>
          </h1>
        </div>
        <span className="text-xs font-mono text-slate-500 tabular-nums">
          {filtered.length} / {auditEvents.length} event{auditEvents.length === 1 ? '' : 's'}
        </span>
      </header>

      <div className="px-6 py-3 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={roomFilter}
            onChange={(e) => setRoomFilter(e.target.value)}
            aria-label="Filter logs by chat"
            className="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
          >
            <option value="all">All Chats &amp; System</option>
            <option value="global">Global / System Only</option>
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
              </option>
            ))}
          </select>

          <div className="inline-flex items-center p-0.5 bg-slate-200/70 rounded-md">
            {(['all', 'QUORUM', 'ACP', 'MCP', 'A2A'] as const).map((proto) => (
              <button
                key={proto}
                type="button"
                onClick={() => setProtocolFilter(proto)}
                className={`px-2.5 py-1 text-[11px] font-mono rounded cursor-pointer transition-colors ${
                  protocolFilter === proto
                    ? 'bg-white text-slate-900 shadow-xs font-semibold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {proto === 'all' ? 'All' : proto}
              </button>
            ))}
          </div>
        </div>

        <div className="relative w-64">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by method, actor, summary..."
            className="w-full h-8 pl-8 pr-2.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-5xl space-y-2.5">
          {filtered.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">
              No audit or protocol events match the selected filter.
            </div>
          ) : (
            filtered.map((ev) => {
              const isOpen = expandedId === ev.id;
              const roomName = ev.roomId ? roomTitles.get(ev.roomId) : undefined;
              return (
                <div
                  key={ev.id}
                  className="bg-white border border-slate-200 rounded-lg overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => setExpandedId((prev) => (prev === ev.id ? null : ev.id))}
                    className="w-full text-left px-4 py-3 hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <div className="flex items-center gap-2 text-xs font-mono">
                        <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold text-[11px]">
                          {ev.protocol}
                        </span>
                        <span className="font-semibold text-slate-900">{ev.method}</span>
                        <span className="text-slate-400">·</span>
                        <span className="font-sans text-slate-600">{ev.actor}</span>
                        {roomName && (
                          <>
                            <span className="text-slate-400">·</span>
                            <span className="font-sans text-[11px] text-blue-700">{roomName}</span>
                          </>
                        )}
                      </div>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                        {formatTimestamp(ev.timestamp)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-700 mt-1.5 leading-relaxed">{ev.summary}</p>
                  </button>
                  {isOpen && (
                    <pre className="px-4 py-3 border-t border-slate-100 bg-slate-50 text-[11px] font-mono text-slate-700 overflow-x-auto">
                      {JSON.stringify(ev.payload, null, 2)}
                    </pre>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
